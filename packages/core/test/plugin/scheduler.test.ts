import { describe, expect } from "bun:test"
import type { Plugin } from "@opencode/plugin/effect"
import { Effect, Option, Schema, Stream } from "effect"
import { Flag } from "@opencode/core/flag"
import { Scheduler } from "@opencode/core/scheduler"
import { GoalPlugin } from "@opencode/core/plugin/goal"
import { PluginHost } from "@opencode/core/plugin/host"
import { KV } from "@opencode/core/kv"
import { SchedulerPlugin } from "@opencode/core/plugin/scheduler"
import { Session } from "@opencode/core/session"
import { Goal } from "@opencode/schema/goal"
import { TaskGraph } from "@opencode/schema/task-graph"
import { TaskScheduler } from "@opencode/schema/task-scheduler"
import { it } from "../lib/effect"
import { host } from "./host"

const parentID = Session.ID.make("ses_scheduler_parent")
const goalState = (overrides: Partial<Goal.State> = {}): Goal.State => ({
  id: "goal-scheduler",
  objective: "Ship the feature",
  status: "active",
  rounds: 0,
  maxRounds: 50,
  boot: "current",
  orchestration: true,
  updatedAt: 0,
  ...overrides,
})

function graphTask(
  id: string,
  status: TaskGraph.Status = "pending",
  dependsOn: string[] = [],
): TaskGraph.Task {
  return { id, title: `Task ${id}`, status, dependsOn }
}

function makeHarness(options: {
  readonly graph?: ReadonlyArray<TaskGraph.Task>
  readonly state?: TaskScheduler.State
  readonly rawState?: unknown
  readonly goal?: Goal.State
  readonly verifyCommand?: boolean
  readonly maxConcurrent?: number
  readonly timeoutMs?: number
  readonly maxAttempts?: number
  readonly verify?: (task: TaskScheduler.Task) => Scheduler.VerificationOutcome
}) {
  let now = 0
  let stored = options.state
  const graph = options.graph ?? []
  const goal = options.goal ?? goalState()
  const spawns: Array<{ readonly taskID: string; readonly childID: Session.ID }> = []
  const interrupts: Session.ID[] = []
  const saves: TaskScheduler.State[] = []
  const wakes: Session.ID[] = []
  const verifications: string[] = []
  let sequence = 0
  const deps: SchedulerPlugin.SchedulerTickDeps = {
    now: Effect.sync(() => now),
    readGoal: () => Effect.succeed(goal),
    readGraph: () => Effect.succeed(graph),
    loadState: () =>
      Effect.sync(() =>
        options.rawState !== undefined
          ? Scheduler.decodeState(options.rawState)
          : stored === undefined
            ? undefined
            : Scheduler.decodeState(Scheduler.encodeState(stored)),
      ),
    saveState: (_sessionID, state) =>
      Effect.sync(() => {
        stored = state
        saves.push(state)
      }),
    spawn: ({ task }) =>
      Effect.sync(() => {
        const childID = Session.ID.make(`ses_scheduler_child_${++sequence}`)
        spawns.push({ taskID: task.id, childID })
        return childID
      }),
    interrupt: (_sessionID, childID) =>
      Effect.sync(() => {
        interrupts.push(childID)
      }),
    verify: ({ task }) =>
      Effect.sync(() => {
        verifications.push(task.id)
        return options.verify?.(task) ?? { status: "passed" as const, detail: "ok" }
      }),
    wake: (sessionID) =>
      Effect.sync(() => {
        wakes.push(sessionID)
      }),
    verifyCommand: options.verifyCommand ?? true,
    ...(options.maxConcurrent === undefined ? {} : { maxConcurrent: options.maxConcurrent }),
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    ...(options.maxAttempts === undefined ? {} : { maxAttempts: options.maxAttempts }),
  }
  return {
    deps,
    spawns,
    interrupts,
    saves,
    wakes,
    verifications,
    advance: (ms: number) => {
      now += ms
    },
    state: () => stored,
    task: (id: string) => stored?.tasks.find((task) => task.id === id),
    run: (outcome?: SchedulerPlugin.SchedulerTickInput["outcome"]) =>
      SchedulerPlugin.tick({ sessionID: parentID, ...(outcome === undefined ? {} : { outcome }) }, deps),
  }
}

describe("SchedulerPlugin.tick", () => {
  it.effect("starts only dependency-ready pending tasks and respects maxConcurrent", () =>
    Effect.gen(function* () {
      const h = makeHarness({
        graph: [
          graphTask("a"),
          graphTask("b", "pending", ["a"]),
          graphTask("c"),
          graphTask("d", "pending", ["c"]),
        ],
        maxConcurrent: 2,
        timeoutMs: 100,
      })
      yield* h.run()
      expect(h.spawns.map((item) => item.taskID)).toEqual(["a", "c"])
      expect(h.state()).toMatchObject({
        tasks: [
          { id: "a", status: "active", attempts: 1, childSessionID: h.spawns[0]!.childID },
          { id: "b", status: "pending", attempts: 0 },
          { id: "c", status: "active", attempts: 1, childSessionID: h.spawns[1]!.childID },
          { id: "d", status: "pending", attempts: 0 },
        ],
      })
      expect(h.saves.length).toBeGreaterThanOrEqual(2)

      const savesBefore = h.saves.length
      yield* h.run()
      expect(h.spawns.map((item) => item.taskID)).toEqual(["a", "c"])
      expect(h.saves.length).toBe(savesBefore)
    }),
  )

  it.effect("preserves an active child across graph syncs and starts dependents only after success", () =>
    Effect.gen(function* () {
      const h = makeHarness({
        graph: [graphTask("a"), graphTask("b", "pending", ["a"])],
        maxConcurrent: 3,
        timeoutMs: 100,
      })
      yield* h.run()
      expect(h.spawns.map((item) => item.taskID)).toEqual(["a"])
      const firstChild = h.spawns[0]!.childID

      // The transcript graph still says pending; syncing must not spawn a duplicate or lose the child.
      yield* h.run()
      expect(h.spawns).toHaveLength(1)
      expect(h.task("a")).toMatchObject({ status: "active", childSessionID: firstChild, attempts: 1 })

      yield* h.run({ childSessionID: firstChild, outcome: { type: "success" } })
      expect(h.task("a")).toMatchObject({ status: "done", verification: { status: "passed" } })
      expect(h.spawns.map((item) => item.taskID)).toEqual(["a", "b"])
      expect(h.wakes).toEqual([parentID])
    }),
  )

  it.effect("times out active children, interrupts them, retries, and blocks after maxAttempts", () =>
    Effect.gen(function* () {
      const h = makeHarness({
        graph: [graphTask("a")],
        maxConcurrent: 1,
        timeoutMs: 100,
        maxAttempts: 2,
      })
      yield* h.run()
      const first = h.spawns[0]!.childID
      expect(h.task("a")).toMatchObject({ status: "active", attempts: 1, childSessionID: first, deadlineAt: 100 })

      h.advance(100)
      yield* h.run()
      expect(h.interrupts).toEqual([first])
      const second = h.spawns[1]!.childID
      expect(h.task("a")).toMatchObject({ status: "active", attempts: 2, childSessionID: second, deadlineAt: 200 })

      h.advance(100)
      yield* h.run()
      expect(h.interrupts).toEqual([first, second])
      expect(h.spawns).toHaveLength(2)
      expect(h.task("a")).toMatchObject({ status: "blocked", attempts: 2, reason: "Child task timed out" })
    }),
  )

  it.effect("retries a failed child and blocks after maxAttempts", () =>
    Effect.gen(function* () {
      const h = makeHarness({ graph: [graphTask("a")], maxConcurrent: 1, timeoutMs: 100, maxAttempts: 2 })
      yield* h.run()
      const first = h.spawns[0]!.childID
      yield* h.run({ childSessionID: first, outcome: { type: "failure", reason: "exit 1" } })
      const second = h.spawns[1]!.childID
      expect(h.task("a")).toMatchObject({ status: "active", attempts: 2, childSessionID: second })

      yield* h.run({ childSessionID: second, outcome: { type: "failure", reason: "exit 1" } })
      expect(h.spawns).toHaveLength(2)
      expect(h.task("a")).toMatchObject({ status: "blocked", attempts: 2, reason: "exit 1" })
    }),
  )

  it.effect("marks a verified task done", () =>
    Effect.gen(function* () {
      const h = makeHarness({
        graph: [graphTask("a")],
        verify: () => ({ status: "passed", detail: "tests: passed, typecheck: passed" }),
      })
      yield* h.run()
      const child = h.spawns[0]!.childID
      yield* h.run({ childSessionID: child, outcome: { type: "success" } })
      expect(h.verifications).toEqual(["a"])
      expect(h.task("a")).toMatchObject({
        status: "done",
        attempts: 1,
        verification: { status: "passed", detail: "tests: passed, typecheck: passed" },
      })
      expect(h.spawns).toHaveLength(1)
    }),
  )

  it.effect("retries failed verification and blocks after maxAttempts", () =>
    Effect.gen(function* () {
      const h = makeHarness({
        graph: [graphTask("a")],
        maxConcurrent: 1,
        maxAttempts: 2,
        verify: () => ({ status: "failed", detail: "tests failed" }),
      })
      yield* h.run()
      yield* h.run({ childSessionID: h.spawns[0]!.childID, outcome: { type: "success" } })
      expect(h.task("a")).toMatchObject({ status: "active", attempts: 2 })
      yield* h.run({ childSessionID: h.spawns[1]!.childID, outcome: { type: "success" } })
      expect(h.spawns).toHaveLength(2)
      expect(h.task("a")).toMatchObject({
        status: "blocked",
        attempts: 2,
        reason: "Verification failed: tests failed",
        verification: { status: "failed", detail: "tests failed" },
      })
    }),
  )

  it.effect("skips verification when verify_command is off and marks the task done", () =>
    Effect.gen(function* () {
      const h = makeHarness({ graph: [graphTask("a")], verifyCommand: false })
      yield* h.run()
      const child = h.spawns[0]!.childID
      yield* h.run({ childSessionID: child, outcome: { type: "success" } })
      expect(h.verifications).toEqual([])
      expect(h.task("a")).toMatchObject({
        status: "done",
        verification: { status: "skipped" },
      })
    }),
  )

  it.effect("recovers malformed stored state from the latest task graph", () =>
    Effect.gen(function* () {
      const h = makeHarness({ graph: [graphTask("a")], rawState: { tasks: "broken", updatedAt: "now" } })
      yield* h.run()
      expect(h.spawns.map((item) => item.taskID)).toEqual(["a"])
      expect(h.task("a")).toMatchObject({ status: "active", attempts: 1 })
      expect(h.saves).toHaveLength(2)
    }),
  )

  it.effect("does nothing without an active orchestrated goal", () =>
    Effect.gen(function* () {
      const h = makeHarness({ graph: [graphTask("a")], goal: goalState({ status: "paused" }) })
      yield* h.run()
      expect(h.spawns).toEqual([])
      expect(h.state()).toBeUndefined()
    }),
  )

  it.effect("does not activate scheduler behavior when task_scheduler is off", () =>
    Effect.gen(function* () {
      // SAFETY: the flag check returns before the effect accesses the host's internal services.
      const activate = SchedulerPlugin.Plugin.effect as unknown as (context: Plugin.Context) => Effect.Effect<void>
      yield* activate(
        host({
          storage: {
            get: () => Effect.die("storage must not be read while the flag is off"),
            set: () => Effect.die("storage must not be written while the flag is off"),
            remove: () => Effect.die("storage must not be removed while the flag is off"),
            scan: () => Effect.die("storage must not be scanned while the flag is off"),
          },
        }),
      ).pipe(Effect.provide(Flag.testLayer([], { overrides: "-task_scheduler" })))
    }),
  )
})

describe("Goal scheduler integration", () => {
  const decodeGoal = Schema.decodeUnknownOption(Goal.State)

  const runGoal = Effect.fnUntraced(function* (options: {
    readonly overrides: string
    readonly schedulerState?: TaskScheduler.State
    readonly verdict?: string
  }) {
    const goalStored = new Map<string, Schema.Json>()
    const kvStored = new Map<string, Schema.Json>()
    const hooks = new Map<string, (event: unknown) => Effect.Effect<void>>()
    const judged: string[] = []
    const synthetic: Array<{ text: string; metadata?: Record<string, unknown> }> = []
    const kv: KV.Interface = {
      get: (key) => Effect.sync(() => kvStored.get(key)),
      set: (key, value) => Effect.sync(() => void kvStored.set(key, value)),
      remove: (key) => Effect.sync(() => void kvStored.delete(key)),
      scan: (input) =>
        Effect.sync(() => ({
          entries: [...kvStored].flatMap(([key, value]) =>
            key.startsWith(input.prefix) ? [{ key, value }] : [],
          ),
        })),
    }

    const info = {
      id: parentID,
      title: "Goal session",
      agent: "build",
      time: { created: new Date(0) },
    }
    const session: Partial<Plugin.Context["session"]> = {
      hook: ((name: string, callback: (event: unknown) => Effect.Effect<void>) =>
        Effect.sync(() => {
          hooks.set(name, callback)
        })) as never,
      get: (input) =>
        Effect.succeed({
          ...info,
          id: input.sessionID,
          location: { directory: "/workspace" },
        }) as never,
      update: () => Effect.void,
      synthetic: (input) =>
        Effect.sync(() => {
          synthetic.push({
            text: input.text,
            ...(input.metadata === undefined ? {} : { metadata: input.metadata }),
          })
        }) as never,
      context: () => Effect.succeed([]) as never,
      generate: (input) =>
        Effect.sync(() => {
          judged.push(input.prompt)
          return { text: options.verdict ?? '{"verdict":"done","reason":"All tasks are done."}' }
        }) as never,
    }
    yield* GoalPlugin.Plugin.effect(
      host({
        session,
        storage: {
          get: (key) => Effect.sync(() => goalStored.get(key)),
          set: (key, value) => Effect.sync(() => void goalStored.set(key, value)),
          remove: (key) => Effect.sync(() => void goalStored.delete(key)),
          scan: (input) =>
            Effect.sync(() => ({
              entries: [...goalStored].flatMap(([key, value]) =>
                key.startsWith(input.prefix) ? [{ key, value }] : [],
              ),
            })),
        },
        rpc: Object.assign(
          () => {
            throw new Error("unused rpc.client")
          },
          {
            register: ((_definition: unknown, registered: { get?: unknown }) =>
              Effect.sync(() => ({
                dispose: Effect.void,
                events: { emit: () => Effect.void },
                get: registered.get,
              }))) as never,
          },
        ),
        event: { subscribe: () => Stream.empty as never },
        command: {
          list: () => Effect.die("unused command.list"),
          transform: (callback) =>
            Effect.sync(() => callback({ add: () => undefined })) as never,
          reload: () => Effect.die("unused command.reload"),
        },
      }),
    ).pipe(Effect.provide(Flag.testLayer([], { overrides: options.overrides })), Effect.provideService(KV.Service, kv))
    yield* Effect.yieldNow
    const goal = () => Option.getOrUndefined(decodeGoal(goalStored.get(`session:${parentID}`)))
    yield* hooks.get("prompt")!({
      sessionID: parentID,
      messageID: "msg_prompt",
      prompt: { text: "ultrawork Ship the feature" },
      delivery: "steer",
    })
    const setScheduler = (state: TaskScheduler.State) =>
      PluginHost.storage(kv, SchedulerPlugin.PLUGIN_ID).set(Scheduler.key(parentID), Scheduler.encodeState(state))
    if (options.schedulerState !== undefined) yield* setScheduler(options.schedulerState)
    return {
      goal,
      judged,
      synthetic,
      setScheduler,
      idle: () =>
        hooks.get("experimental.idle")!({ sessionID: parentID, background: [] }) as Effect.Effect<void>,
    }
  })

  it.effect("waits while scheduler has active work and completes only after tasks are done", () =>
    Effect.gen(function* () {
      const activeState = Scheduler.fromGraph(
        [graphTask("a"), graphTask("b", "pending", ["a"])],
        undefined,
        1,
      )
      const started = Scheduler.start(activeState, "a", Session.ID.make("ses_goal_child"), 2, 100)
      if (!started.ok) throw new Error(started.reason)
      const run = yield* runGoal({
        overrides: "task_scheduler,task-graph,orchestration_keyword",
        schedulerState: started.state,
      })
      expect(run.goal()).toMatchObject({ status: "active", orchestration: true })

      yield* run.idle()
      expect(run.judged).toEqual([])
      expect(run.goal()).toMatchObject({ status: "active" })

      const doneState: TaskScheduler.State = {
        tasks: [
          { ...graphTask("a", "done"), attempts: 1, verification: { status: "passed", at: 10 } },
          { ...graphTask("b", "done", ["a"]), attempts: 1, verification: { status: "passed", at: 20 } },
        ],
        updatedAt: 20,
      }
      yield* run.setScheduler(doneState)
      yield* run.idle()
      expect(run.judged).toHaveLength(1)
      expect(run.judged[0]).toContain("[done] a: Task a")
      expect(run.goal()).toMatchObject({ status: "complete", reason: "All tasks are done." })
    }),
  )

  it.effect("honors blocked and cancelled tasks and keeps a non-ready pending task open", () =>
    Effect.gen(function* () {
      const blockedRun = yield* runGoal({
        overrides: "task_scheduler,task-graph,orchestration_keyword",
        schedulerState: {
          tasks: [
            {
              ...graphTask("a", "blocked"),
              attempts: 2,
              reason: "Verification failed: tests failed",
              verification: { status: "failed", at: 5, detail: "tests failed" },
            },
            { ...graphTask("b", "cancelled", ["a"]), attempts: 0 },
          ],
          updatedAt: 5,
        },
      })
      yield* blockedRun.idle()
      expect(blockedRun.goal()).toMatchObject({ status: "complete" })

      const pendingRun = yield* runGoal({
        overrides: "task_scheduler,task-graph,orchestration_keyword",
        schedulerState: {
          tasks: [
            { ...graphTask("a", "blocked"), attempts: 2 },
            { ...graphTask("b", "pending", ["a"]), attempts: 0 },
          ],
          updatedAt: 5,
        },
      })
      yield* pendingRun.idle()
      expect(pendingRun.judged).toHaveLength(1)
      expect(pendingRun.goal()).toMatchObject({ status: "active", rounds: 1 })
      expect(pendingRun.synthetic.some((message) => message.text.includes("b (pending)"))).toBe(true)
    }),
  )

  it.effect("ignores scheduler state when task_scheduler is off", () =>
    Effect.gen(function* () {
      const run = yield* runGoal({
        overrides: "-task_scheduler,task-graph,orchestration_keyword",
        schedulerState: {
          tasks: [{ ...graphTask("a", "done"), attempts: 1, verification: { status: "passed", at: 1 } }],
          updatedAt: 1,
        },
      })
      yield* run.idle()
      expect(run.judged).toHaveLength(1)
      expect(run.goal()).toMatchObject({ status: "active", rounds: 1 })
      expect(run.synthetic.some((message) => message.text.includes("No task graph has been declared yet"))).toBe(true)
    }),
  )
})
