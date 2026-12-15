export * as SchedulerPlugin from "./scheduler.js"

import { define } from "@opencode/plugin/effect/plugin"
import { Goal } from "@opencode/schema/goal"
import { TaskGraph } from "@opencode/schema/task-graph"
import { TaskScheduler } from "@opencode/schema/task-scheduler"
import { Cause, Clock, Duration, Effect, FiberMap, Option, Schema, Stream } from "effect"
import { Agent } from "../agent.js"
import { Config } from "../config.js"
import { KeyedMutex } from "../effect/keyed-mutex.js"
import { Flag } from "../flag.js"
import { KV } from "../kv.js"
import { Permission } from "../permission.js"
import { Scheduler } from "../scheduler.js"
import { Session } from "../session.js"
import { SubagentDepth } from "../session/subagent-depth.js"
import { SubagentJob } from "../session/subagent-job.js"
import { SessionSchema } from "../session/schema.js"
import { run } from "../tool/plugin/test-run-affected.js"
import { PluginHost } from "./host.js"
import { GOAL_PLUGIN_ID, GOAL_PREFIX, SCHEDULER_PLUGIN_ID } from "./ids.js"
import { findTypecheckDirectory, typecheck, type CheckStatus, type TestStatus } from "./verify.js"

export const PLUGIN_ID = SCHEDULER_PLUGIN_ID
export const DEFAULT_MAX_CONCURRENT = 3
export const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000
export const DEFAULT_MAX_ATTEMPTS = Scheduler.DEFAULT_MAX_ATTEMPTS

const MAX_DETAIL = 2_000
const clipDetail = (text: string) => {
  const trimmed = text.trim()
  return trimmed.length <= MAX_DETAIL ? trimmed : `…\n${trimmed.slice(-MAX_DETAIL)}`
}

type Task = TaskScheduler.Task
type State = TaskScheduler.State

/**
 * Keeps Core-owned scheduler statuses when the model's task graph still shows an older declaration. Structural fields
 * come from the graph; done, active, and blocked statuses survive until the scheduler or the model ends them.
 */
function graphForScheduler(
  graph: ReadonlyArray<TaskGraph.Task>,
  previous: State | undefined,
): ReadonlyArray<TaskGraph.Task> {
  if (previous === undefined) return graph
  const byID = new Map(previous.tasks.map((task) => [task.id, task]))
  return graph.map((task) => {
    const prior = byID.get(task.id)
    if (prior === undefined) return task
    if (prior.status === "done") return { ...task, status: "done" as const }
    if (prior.status === "active") {
      if (task.status === "blocked" || task.status === "cancelled") return task
      return { ...task, status: "active" as const }
    }
    if (prior.status === "blocked") {
      if (task.status === "cancelled") return task
      // A model-declared blocked task can be reopened by a later taskwrite; Core-blocks from retries stay blocked.
      return prior.attempts > 0 ? { ...task, status: "blocked" as const } : task
    }
    return task
  })
}

/** Merges the transcript graph into scheduler state without losing Core-owned task status. */
export function syncState(
  graph: ReadonlyArray<TaskGraph.Task>,
  previous: State | undefined,
  now: number,
): State {
  return Scheduler.fromGraph(graphForScheduler(graph, previous), previous, now)
}

export type ObservedOutcome =
  | { readonly type: "success" }
  | { readonly type: "failure"; readonly reason?: string }
  | { readonly type: "interrupted"; readonly reason?: string }
  | { readonly type: "timeout"; readonly reason?: string }

export interface SchedulerTickInput {
  readonly sessionID: SessionSchema.ID
  readonly outcome?: {
    readonly childSessionID: SessionSchema.ID
    readonly outcome: ObservedOutcome
  }
}

export interface SchedulerTickDeps {
  readonly now: Effect.Effect<number>
  readonly readGoal: (sessionID: SessionSchema.ID) => Effect.Effect<Goal.State | undefined>
  readonly readGraph: (sessionID: SessionSchema.ID) => Effect.Effect<ReadonlyArray<TaskGraph.Task>>
  readonly loadState: (sessionID: SessionSchema.ID) => Effect.Effect<State | undefined>
  readonly saveState: (sessionID: SessionSchema.ID, state: State) => Effect.Effect<void>
  readonly spawn: (input: {
    readonly sessionID: SessionSchema.ID
    readonly task: Task
  }) => Effect.Effect<SessionSchema.ID | undefined>
  readonly interrupt: (sessionID: SessionSchema.ID, childSessionID: SessionSchema.ID) => Effect.Effect<void>
  readonly verify: (input: {
    readonly sessionID: SessionSchema.ID
    readonly task: Task
  }) => Effect.Effect<Scheduler.VerificationOutcome>
  readonly wake: (sessionID: SessionSchema.ID) => Effect.Effect<void>
  readonly verifyCommand: boolean
  readonly maxConcurrent?: number
  readonly timeoutMs?: number
  readonly maxAttempts?: number
}

/**
 * Reconciles one orchestrated goal's scheduler state: observes a child outcome, enforces deadlines, and starts ready
 * tasks up to the concurrency limit. Every transition is persisted before the next one so a restart sees the latest
 * child assignment and retry count.
 */
export function tick(input: SchedulerTickInput, deps: SchedulerTickDeps): Effect.Effect<State | undefined> {
  return Effect.gen(function* () {
    const goal = yield* deps.readGoal(input.sessionID)
    if (goal?.status !== "active" || goal.orchestration !== true) return undefined
    const graph = yield* deps.readGraph(input.sessionID)
    const loaded = yield* deps.loadState(input.sessionID)
    const now = yield* deps.now
    const synced = syncState(graph, loaded, now)
    const maxAttempts = deps.maxAttempts ?? DEFAULT_MAX_ATTEMPTS
    const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS
    const maxConcurrent = deps.maxConcurrent ?? DEFAULT_MAX_CONCURRENT
    const signature = (value: State) => JSON.stringify(value.tasks)
    let state = loaded !== undefined && signature(loaded) === signature(synced) ? loaded : synced
    let persisted = loaded === undefined ? undefined : signature(loaded)
    const saveIfChanged = Effect.gen(function* () {
      const next = signature(state)
      if (next === persisted) return
      if (persisted === undefined && state.tasks.length === 0) return
      persisted = next
      yield* deps.saveState(input.sessionID, state)
    })

    yield* saveIfChanged
    let settled = false

    if (input.outcome !== undefined) {
      const task = state.tasks.find(
        (item) => item.status === "active" && item.childSessionID === input.outcome!.childSessionID,
      )
      if (task !== undefined) {
        const observedAt = yield* deps.now
        const result =
          input.outcome.outcome.type === "success"
            ? Scheduler.verificationOutcome(
                state,
                task.id,
                deps.verifyCommand
                  ? yield* deps.verify({ sessionID: input.sessionID, task })
                  : { status: "skipped", detail: "Verification is disabled (verify_command)" },
                observedAt,
                { maxAttempts },
              )
            : Scheduler.settle(state, task.id, input.outcome.outcome, observedAt, { maxAttempts })
        if (result.ok) {
          state = result.state
          settled = true
          yield* saveIfChanged
        }
      }
    }

    const expiredAt = yield* deps.now
    for (const expired of Scheduler.expired(state, expiredAt)) {
      if (expired.childSessionID !== undefined) {
        yield* deps.interrupt(input.sessionID, expired.childSessionID).pipe(Effect.ignore)
      }
      const result = Scheduler.settle(state, expired.id, { type: "timeout" }, expiredAt, { maxAttempts })
      if (!result.ok) continue
      state = result.state
      settled = true
      yield* saveIfChanged
    }

    for (const task of Scheduler.ready(state, maxConcurrent)) {
      const startedAt = yield* deps.now
      const childSessionID = yield* deps.spawn({ sessionID: input.sessionID, task })
      if (childSessionID === undefined) {
        // Start then settle with a placeholder so retry/block accounting uses the same rules as a failed child.
        const provisional = Scheduler.start(state, task.id, SessionSchema.ID.make("ses_scheduler_spawn_failed"), startedAt, timeoutMs)
        if (provisional.ok) {
          const result = Scheduler.settle(
            provisional.state,
            task.id,
            { type: "failure", reason: "Failed to spawn a subagent for the task" },
            startedAt,
            { maxAttempts },
          )
          if (result.ok) {
            state = result.state
            settled = true
          }
        }
        yield* saveIfChanged
        continue
      }
      const started = Scheduler.start(state, task.id, childSessionID, startedAt, timeoutMs)
      if (!started.ok) continue
      state = started.state
      yield* saveIfChanged
    }

    if (settled) yield* deps.wake(input.sessionID)
    return state
  })
}

export function verificationOutcome(input: {
  readonly tests: TestStatus
  readonly typecheck: CheckStatus
  readonly output?: string
}): Scheduler.VerificationOutcome {
  const summary = `tests: ${input.tests}, typecheck: ${input.typecheck}`
  const detail = clipDetail([summary, input.output].filter((part) => part && part.trim().length > 0).join("\n"))
  if (input.tests === "failed" || input.typecheck === "failed") return { status: "failed", detail }
  if (input.tests === "no_tests" && input.typecheck === "skipped") return { status: "skipped", detail }
  return { status: "passed", detail }
}

const verifyDirectory = (directory: string) =>
  Effect.gen(function* () {
    const tests = yield* run(directory)
    const typecheckDirectory = yield* findTypecheckDirectory(directory)
    const check = typecheckDirectory
      ? yield* typecheck(typecheckDirectory)
      : { status: "skipped" as const, output: "" }
    return verificationOutcome({
      tests: tests.status,
      typecheck: check.status,
      output: [tests.status === "failed" ? tests.output : "", check.output].filter(Boolean).join("\n"),
    })
  })

const taskPrompt = (task: Task) =>
  [
    "You are a subagent working on one task from the parent session's task graph.",
    `Task ID: ${task.id}`,
    `Title: ${task.title}`,
    ...(task.dependsOn.length === 0 ? [] : [`Depends on: ${task.dependsOn.join(", ")}`]),
    ...(task.reason === undefined ? [] : [`Previous reason: ${task.reason}`]),
    ...(task.verification?.status === "failed" && task.verification.detail
      ? [`Previous verification failed: ${task.verification.detail}`]
      : []),
    "",
    "Implement the task in the repository, verify the result with the relevant tests or checks, and return a concise",
    "report of what changed and the evidence. Do not modify unrelated work.",
  ].join("\n")

const truncate = (text: string, max: number) =>
  text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1))}…`

export const Plugin = define({
  id: PLUGIN_ID,
  effect: Effect.fn("SchedulerPlugin")(function* (ctx) {
    if (!(yield* Flag.enabled("task_scheduler"))) return
    const sessions = yield* Session.Service
    const agents = yield* Agent.Service
    const config = yield* Config.Service
    const permission = yield* Permission.Service
    const subagentJobs = yield* SubagentJob.Service
    const kv = yield* KV.Service
    const flags = yield* Flag.Service
    const locks = KeyedMutex.makeUnsafe<SessionSchema.ID>()
    const timers = yield* FiberMap.make<SessionSchema.ID>()
    const decodeGoal = Schema.decodeUnknownOption(Goal.State)
    const goalStorage = PluginHost.storage(kv, GOAL_PLUGIN_ID)
    const childParents = new Map<SessionSchema.ID, SessionSchema.ID>()

    const readGoal = (sessionID: SessionSchema.ID) =>
      goalStorage
        .get(GOAL_PREFIX + sessionID)
        .pipe(Effect.map((value) => Option.getOrUndefined(decodeGoal(value))), Effect.orElseSucceed(() => undefined))

    const readStored = (sessionID: SessionSchema.ID) =>
      ctx.storage
        .get(Scheduler.key(sessionID))
        .pipe(Effect.map((value) => Scheduler.decodeState(value)), Effect.orElseSucceed(() => undefined))

    const sessionDirectory = (sessionID: SessionSchema.ID) =>
      sessions
        .get(sessionID)
        .pipe(
          Effect.map((session) => session.location.directory as string),
          Effect.orElseSucceed(() => process.cwd()),
        )

    const spawn = (input: {
      readonly sessionID: SessionSchema.ID
      readonly task: Task
    }): Effect.Effect<SessionSchema.ID | undefined> =>
      Effect.gen(function* () {
        const parent = yield* sessions.get(input.sessionID)
        const limit = yield* SubagentDepth.reached(parent, sessions, config)
        if (limit !== undefined) return undefined
        const agent = yield* agents.resolve("general")
        if (agent === undefined || agent.mode === "primary") return undefined
        yield* permission.assert({
          action: "subagent",
          resources: [agent.id],
          save: [agent.id],
          sessionID: parent.id,
          agent: parent.agent ?? agent.id,
        })
        const child = yield* sessions.create({
          parentID: parent.id,
          title: truncate(input.task.title, 60),
          agent: agent.id,
          model: agent.model ?? parent.model,
        })
        childParents.set(child.id, parent.id)
        yield* sessions.prompt({ sessionID: child.id, text: taskPrompt(input.task), resume: false })
        yield* subagentJobs.start({
          kind: "subagent",
          parentSessionID: parent.id,
          childSessionID: child.id,
          agent: agent.name,
          description: truncate(input.task.title, 60),
        })
        return child.id
      }).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("failed to spawn a scheduler task child", {
                sessionID: input.sessionID,
                taskID: input.task.id,
                cause,
              }).pipe(Effect.as(undefined)),
        ),
      )

    const baseDeps: Omit<SchedulerTickDeps, "verifyCommand"> = {
      now: Clock.currentTimeMillis,
      readGoal,
      readGraph: (sessionID) =>
        ctx.session
          .context({ sessionID })
          .pipe(Effect.map((messages) => TaskGraph.latest(messages)), Effect.orElseSucceed(() => [])),
      loadState: readStored,
      saveState: (sessionID, state) =>
        ctx.storage.set(Scheduler.key(sessionID), Scheduler.encodeState(state)).pipe(Effect.asVoid),
      spawn,
      interrupt: (_sessionID, childSessionID) =>
        sessions.interrupt(childSessionID).pipe(Effect.asVoid, Effect.ignore),
      verify: (input) =>
        sessionDirectory(input.sessionID).pipe(Effect.flatMap((directory) => verifyDirectory(directory))),
      wake: (sessionID) =>
        Effect.gen(function* () {
          const goal = yield* readGoal(sessionID)
          if (goal?.status !== "active" || goal.orchestration !== true) return
          yield* ctx.session.synthetic({
            sessionID,
            text: "The task scheduler updated the task graph.",
            description: "Task scheduler",
            metadata: { source: "scheduler" },
            resume: true,
          })
        }).pipe(
          Effect.ignore,
          Effect.catchCause((cause) => Effect.logWarning("failed to wake the scheduler goal", { sessionID, cause })),
        ),
    }

    const runTick = (input: SchedulerTickInput) =>
      locks
        .withLock(input.sessionID)(
          Effect.gen(function* () {
            const verifyCommand = yield* flags.enabled("verify_command")
            return yield* tick(input, { ...baseDeps, verifyCommand })
          }),
        )
        .pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.interrupt
              : Effect.logWarning("task scheduler tick failed", { sessionID: input.sessionID, cause }).pipe(
                  Effect.as(undefined),
                ),
          ),
        )

    const earliestDeadline = (state: State | undefined) => {
      if (state === undefined) return undefined
      let earliest: number | undefined
      for (const task of state.tasks) {
        if (task.status !== "active" || task.deadlineAt === undefined) continue
        if (earliest === undefined || task.deadlineAt < earliest) earliest = task.deadlineAt
      }
      return earliest
    }

    const timerLoop = (sessionID: SessionSchema.ID) =>
      Effect.gen(function* () {
        for (;;) {
          const state = yield* readStored(sessionID)
          const deadline = earliestDeadline(state)
          if (deadline === undefined) return
          const now = yield* Clock.currentTimeMillis
          if (deadline > now) yield* Effect.sleep(Duration.millis(deadline - now))
          const goal = yield* readGoal(sessionID)
          if (goal?.status !== "active" || goal.orchestration !== true) return
          yield* runTick({ sessionID })
          const next = earliestDeadline(yield* readStored(sessionID))
          if (next !== undefined && next <= deadline && next <= (yield* Clock.currentTimeMillis)) return
        }
      }).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("task scheduler timer failed", { sessionID, cause }),
        ),
      )

    const refreshTimer = (sessionID: SessionSchema.ID) =>
      Effect.gen(function* () {
        yield* FiberMap.remove(timers, sessionID)
        const state = yield* readStored(sessionID)
        if (earliestDeadline(state) === undefined) return
        yield* FiberMap.run(timers, sessionID, timerLoop(sessionID)).pipe(Effect.asVoid)
      }).pipe(Effect.catchCause((cause) => Effect.logWarning("failed to schedule task timer", { sessionID, cause })))

    const parentOf = (sessionID: SessionSchema.ID) =>
      Effect.gen(function* () {
        const known = childParents.get(sessionID)
        if (known !== undefined) return known
        const session = yield* sessions.get(sessionID).pipe(Effect.option)
        return Option.isSome(session) ? session.value.parentID : undefined
      })

    const handleEvent = (
      event:
        | { readonly type: "session.execution.succeeded"; readonly data: { readonly sessionID: SessionSchema.ID } }
        | {
            readonly type: "session.execution.failed"
            readonly data: { readonly sessionID: SessionSchema.ID; readonly error: { readonly message: string } }
          }
        | {
            readonly type: "session.execution.interrupted"
            readonly data: { readonly sessionID: SessionSchema.ID; readonly reason: string }
          }
        | { readonly type: "session.step.ended"; readonly data: { readonly sessionID: SessionSchema.ID } }
        | { readonly type: "session.deleted"; readonly data: { readonly sessionID: SessionSchema.ID } },
    ) =>
      Effect.gen(function* () {
        if (event.type === "session.deleted") {
          const deleted = event.data.sessionID
          childParents.delete(deleted)
          for (const [child, parent] of childParents) if (parent === deleted) childParents.delete(child)
          yield* FiberMap.remove(timers, deleted)
          yield* ctx.storage.remove(Scheduler.key(deleted)).pipe(Effect.ignore)
          return
        }
        const changed = event.data.sessionID
        const parent = yield* parentOf(changed)
        if (event.type === "session.step.ended" || parent === undefined) {
          const target = event.type === "session.step.ended" ? (parent ?? changed) : changed
          yield* runTick({ sessionID: target })
          yield* refreshTimer(target)
          return
        }
        const outcome: ObservedOutcome =
          event.type === "session.execution.succeeded"
            ? { type: "success" }
            : event.type === "session.execution.failed"
              ? { type: "failure", reason: event.data.error.message }
              : { type: "interrupted", reason: event.data.reason }
        if (event.type !== "session.execution.succeeded" && event.type !== "session.execution.failed" && event.type !== "session.execution.interrupted") return
        yield* runTick({ sessionID: parent, outcome: { childSessionID: changed, outcome } })
        yield* refreshTimer(parent)
      }).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("task scheduler event handling failed", { cause }),
        ),
      )

    yield* ctx.event
      .subscribe({
        types: [
          "session.execution.succeeded",
          "session.execution.failed",
          "session.execution.interrupted",
          "session.step.ended",
          "session.deleted",
        ],
      })
      .pipe(
        Stream.runForEach((event) => handleEvent(event as Parameters<typeof handleEvent>[0])),
        Effect.forkScoped({ startImmediately: true }),
      )

    yield* Effect.gen(function* () {
      const scanned = yield* ctx.storage.scan({ prefix: Scheduler.PREFIX })
      for (const entry of scanned.entries) {
        const sessionID = SessionSchema.ID.make(entry.key.slice(Scheduler.PREFIX.length))
        const goal = yield* readGoal(sessionID)
        if (goal?.status !== "active" || goal.orchestration !== true) continue
        yield* runTick({ sessionID })
        yield* refreshTimer(sessionID)
      }
    }).pipe(
      Effect.catchCause((cause) => Effect.logWarning("failed to recover task scheduler state", { cause })),
      Effect.forkScoped({ startImmediately: true }),
    )
  }),
})
