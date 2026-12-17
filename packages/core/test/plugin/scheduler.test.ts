import { describe, expect } from "bun:test"
import type { Plugin } from "@opencode/plugin/effect"
import { Effect, Option, Schema, Stream } from "effect"
import { Agent } from "@opencode/core/agent"
import { Flag } from "@opencode/core/flag"
import { Model } from "@opencode/core/model"
import { Provider } from "@opencode/core/provider"
import { Scheduler } from "@opencode/core/scheduler"
import { GoalPlugin } from "@opencode/core/plugin/goal"
import { PluginHost } from "@opencode/core/plugin/host"
import { KV } from "@opencode/core/kv"
import { SchedulerPlugin } from "@opencode/core/plugin/scheduler"
import { Session } from "@opencode/core/session"
import { ConfigOrchestration } from "@opencode/schema/config/orchestration"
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
  metadata: Partial<Pick<TaskGraph.Task, "agent" | "profile" | "tier" | "model" | "paths" | "acceptance" | "verify" | "priority">> = {},
): TaskGraph.Task {
  return { id, title: `Task ${id}`, status, dependsOn, ...metadata }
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
  readonly maxPerProvider?: number
  readonly allowParallelWithoutPaths?: boolean
  readonly verification?: "off" | "typecheck" | "task" | "integration"
  readonly profiles?: Readonly<Record<string, { readonly agent?: string; readonly tier?: "small" | "medium" | "strong"; readonly model?: string; readonly verify?: "off" | "typecheck" | "task" | "integration" }>>
  readonly maxCostPerTask?: number
  readonly maxTokensPerTask?: number
  readonly resolveExecution?: (task: TaskScheduler.Task) => TaskScheduler.Execution | undefined
  readonly usage?: (childID: Session.ID) => { readonly cost: number; readonly tokens: number } | undefined
  readonly verify?: (task: TaskScheduler.Task, mode?: string) => Scheduler.VerificationOutcome
}) {
  let now = 0
  let stored = options.state
  const graph = options.graph ?? []
  const goal = options.goal ?? goalState()
  const spawns: Array<{
    readonly taskID: string
    readonly childID: Session.ID
    readonly execution?: TaskScheduler.Execution
    readonly dependencies?: ReadonlyArray<Scheduler.DependencyBrief>
  }> = []
  const interrupts: Session.ID[] = []
  const saves: TaskScheduler.State[] = []
  const wakes: Array<{ readonly sessionID: Session.ID; readonly reason?: string }> = []
  const verifications: Array<{ readonly taskID: string; readonly mode?: string }> = []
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
    spawn: (input) =>
      Effect.sync(() => {
        const childID = Session.ID.make(`ses_scheduler_child_${++sequence}`)
        spawns.push({
          taskID: input.task.id,
          childID,
          ...(input.execution === undefined ? {} : { execution: input.execution }),
          ...(input.dependencies === undefined ? {} : { dependencies: input.dependencies }),
        })
        return childID
      }),
    interrupt: (_sessionID, childID) =>
      Effect.sync(() => {
        interrupts.push(childID)
      }),
    verify: (input) =>
      Effect.sync(() => {
        verifications.push({
          taskID: input.task.id,
          ...(input.mode === undefined ? {} : { mode: input.mode }),
        })
        return options.verify?.(input.task, input.mode) ?? { status: "passed" as const, detail: "ok" }
      }),
    wake: (sessionID, reason) =>
      Effect.sync(() => {
        wakes.push({ sessionID, ...(reason === undefined ? {} : { reason }) })
      }),
    ...(options.resolveExecution === undefined
      ? {}
      : {
          resolveExecution: ({ task }: { readonly task: TaskScheduler.Task }) =>
            Effect.sync(() => options.resolveExecution?.(task)),
        }),
    ...(options.usage === undefined
      ? {}
      : {
          usage: (childID: Session.ID) => Effect.sync(() => options.usage?.(childID)),
        }),
    verifyCommand: options.verifyCommand ?? true,
    ...(options.maxConcurrent === undefined ? {} : { maxConcurrent: options.maxConcurrent }),
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    ...(options.maxAttempts === undefined ? {} : { maxAttempts: options.maxAttempts }),
    ...(options.maxPerProvider === undefined ? {} : { maxPerProvider: options.maxPerProvider }),
    ...(options.allowParallelWithoutPaths === undefined
      ? {}
      : { allowParallelWithoutPaths: options.allowParallelWithoutPaths }),
    ...(options.verification === undefined ? {} : { verification: options.verification }),
    ...(options.profiles === undefined ? {} : { profiles: options.profiles }),
    ...(options.maxCostPerTask === undefined ? {} : { maxCostPerTask: options.maxCostPerTask }),
    ...(options.maxTokensPerTask === undefined ? {} : { maxTokensPerTask: options.maxTokensPerTask }),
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
      expect(h.wakes.map((item) => item.sessionID)).toEqual([parentID])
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
      expect(h.verifications).toEqual([{ taskID: "a", mode: "task" }])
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

describe("Scheduler configuration and execution", () => {
  it.effect("merges orchestration config over schema defaults and resolves task verification modes", () =>
    Effect.gen(function* () {
      const defaults = SchedulerPlugin.resolveSettings(undefined)
      expect(defaults).toMatchObject({
        maxConcurrent: 3,
        maxPerProvider: 2,
        timeoutMs: 10 * 60_000,
        maxAttempts: 3,
        verification: "task",
        maxParallelVerifications: 1,
        allowParallelWithoutPaths: true,
        profiles: {},
      })
      const configured = SchedulerPlugin.resolveSettings(
        new ConfigOrchestration.Info({
          scheduler: new ConfigOrchestration.Scheduler({
            max_concurrent: 2,
            max_per_provider: 1,
            task_timeout_minutes: 4,
            max_attempts: 5,
            verification: "integration",
            max_parallel_verifications: 2,
            allow_parallel_without_paths: false,
            max_cost_per_task: 1.5,
            max_tokens_per_task: 1_000,
          }),
          tasks: {
            quick: new ConfigOrchestration.TaskProfile({
              agent: "explore",
              tier: "small",
              verify: "typecheck",
            }),
          },
        }),
      )
      expect(configured).toMatchObject({
        maxConcurrent: 2,
        maxPerProvider: 1,
        timeoutMs: 4 * 60_000,
        maxAttempts: 5,
        verification: "integration",
        maxParallelVerifications: 2,
        allowParallelWithoutPaths: false,
        maxCostPerTask: 1.5,
        maxTokensPerTask: 1_000,
      })
      expect(configured.profiles.quick).toMatchObject({ agent: "explore", tier: "small", verify: "typecheck" })
      const task = graphTask("a", "pending", [], { verify: "off", profile: "quick" })
      expect(SchedulerPlugin.verificationMode(task, configured)).toBe("off")
      expect(SchedulerPlugin.verificationMode({ ...task, verify: undefined }, configured)).toBe("typecheck")
      expect(SchedulerPlugin.verificationMode(graphTask("b"), configured)).toBe("integration")
      expect(SchedulerPlugin.verificationMode(graphTask("b"), defaults)).toBe("task")
    }),
  )

  it.effect("enforces max_per_provider without spawning duplicate tasks", () =>
    Effect.gen(function* () {
      const h = makeHarness({
        graph: [graphTask("a"), graphTask("b")],
        maxConcurrent: 2,
        maxPerProvider: 1,
        resolveExecution: (task) => ({
          agent: "general",
          model: `openai/${task.id}`,
          provider: "openai",
        }),
      })
      yield* h.run()
      expect(h.spawns.map((item) => item.taskID)).toEqual(["a"])
      expect(h.task("a")).toMatchObject({ execution: { agent: "general", model: "openai/a", provider: "openai" } })
      yield* h.run({ childSessionID: h.spawns[0]!.childID, outcome: { type: "success" } })
      expect(h.spawns.map((item) => item.taskID)).toEqual(["a", "b"])
      expect(h.spawns[1]!.execution?.provider).toBe("openai")
    }),
  )

  it.effect("honors allow_parallel_without_paths and path conflicts when selecting ready tasks", () =>
    Effect.gen(function* () {
      const serialized = makeHarness({
        graph: [graphTask("a"), graphTask("b")],
        maxConcurrent: 2,
        allowParallelWithoutPaths: false,
      })
      yield* serialized.run()
      expect(serialized.spawns.map((item) => item.taskID)).toEqual(["a"])
      yield* serialized.run({ childSessionID: serialized.spawns[0]!.childID, outcome: { type: "success" } })
      expect(serialized.spawns.map((item) => item.taskID)).toEqual(["a", "b"])

      const scoped = makeHarness({
        graph: [
          graphTask("a", "pending", [], { paths: ["src"], priority: "normal" }),
          graphTask("b", "pending", [], { paths: ["src/a.ts"], priority: "high" }),
          graphTask("c", "pending", [], { paths: ["test"] }),
        ],
        maxConcurrent: 3,
      })
      yield* scoped.run()
      expect(scoped.spawns.map((item) => item.taskID)).toEqual(["b", "c"])
    }),
  )

  it.effect("passes resolved execution, acceptance, failure history, and bounded dependency results to the child", () =>
    Effect.gen(function* () {
      const h = makeHarness({
        graph: [
          graphTask("dep", "done"),
          graphTask("a", "pending", ["dep"], { acceptance: "Report done" }),
        ],
        state: {
          tasks: [
            {
              ...graphTask("dep", "done"),
              attempts: 1,
              verification: { status: "passed", at: 5 },
              result: "dependency summary",
              resultAt: 5,
            },
            {
              ...graphTask("a", "pending", ["dep"], { acceptance: "Report done" }),
              attempts: 0,
              lastFailure: { kind: "execution", reason: "old failure" },
            },
          ],
          updatedAt: 5,
        },
        resolveExecution: () => ({ agent: "general", model: "openai/gpt-5", provider: "openai" }),
      })
      yield* h.run()
      expect(h.spawns).toHaveLength(1)
      expect(h.spawns[0]!.execution).toEqual({ agent: "general", model: "openai/gpt-5", provider: "openai" })
      expect(h.spawns[0]!.dependencies).toEqual([
        {
          id: "dep",
          title: "Task dep",
          status: "done",
          result: "dependency summary",
          verificationStatus: "passed",
        },
      ])
      const prompt = SchedulerPlugin.taskPrompt(
        {
          ...graphTask("a", "pending", ["dep"], { acceptance: "Report done" }),
          attempts: 0,
          lastFailure: { kind: "execution", reason: "old failure" },
        },
        h.spawns[0]!.dependencies!,
      )
      expect(prompt).toContain("Acceptance: Report done")
      expect(prompt).toContain("Previous failure (execution): old failure")
      expect(prompt).toContain("Dependency results")
      expect(prompt).toContain("dependency summary")
    }),
  )

  it.effect("skips verification for off mode and typecheck mode runs only typecheck", () =>
    Effect.gen(function* () {
      const off = makeHarness({
        graph: [graphTask("a", "pending", [], { verify: "off" })],
      })
      yield* off.run()
      yield* off.run({ childSessionID: off.spawns[0]!.childID, outcome: { type: "success" } })
      expect(off.verifications).toEqual([])
      expect(off.task("a")).toMatchObject({
        status: "done",
        verification: { status: "skipped", detail: "verification disabled/off" },
      })

      const typecheck = makeHarness({
        graph: [graphTask("a", "pending", [], { profile: "quick" })],
        profiles: { quick: { verify: "typecheck" } },
      })
      yield* typecheck.run()
      yield* typecheck.run({ childSessionID: typecheck.spawns[0]!.childID, outcome: { type: "success" } })
      expect(typecheck.verifications).toEqual([{ taskID: "a", mode: "typecheck" }])
      expect(typecheck.task("a")).toMatchObject({ status: "done", verification: { status: "passed" } })

      const schedulerOff = makeHarness({
        graph: [graphTask("a")],
        verification: "off",
      })
      yield* schedulerOff.run()
      yield* schedulerOff.run({ childSessionID: schedulerOff.spawns[0]!.childID, outcome: { type: "success" } })
      expect(schedulerOff.verifications).toEqual([])
      expect(schedulerOff.task("a")).toMatchObject({
        status: "done",
        verification: { status: "skipped", detail: "verification disabled/off" },
      })
    }),
  )

  it.effect("defers integration verification, keeps failed integration open, and reruns until passed", () =>
    Effect.gen(function* () {
      let integrationRuns = 0
      const h = makeHarness({
        graph: [graphTask("a", "pending", [], { verify: "integration" })],
        verify: (_task, mode) => {
          if (mode !== "integration") return { status: "passed", detail: "task ok" }
          integrationRuns++
          return integrationRuns === 1
            ? { status: "failed", detail: "integration tests failed" }
            : { status: "passed", detail: "integration tests passed" }
        },
      })
      yield* h.run()
      yield* h.run({ childSessionID: h.spawns[0]!.childID, outcome: { type: "success" } })
      expect(h.task("a")).toMatchObject({
        status: "done",
        verification: { status: "skipped", detail: "Integration verification deferred" },
      })
      expect(h.state()?.integration).toMatchObject({ status: "failed", attempts: 1 })
      expect(h.wakes.at(-1)?.reason).toContain("Integration verification failed")
      expect(h.verifications).toEqual([{ taskID: "a", mode: "integration" }])

      yield* h.run()
      expect(h.state()?.integration).toMatchObject({ status: "passed", attempts: 2 })
      expect(integrationRuns).toBe(2)
      const calls = h.verifications.length
      yield* h.run()
      expect(h.verifications.length).toBe(calls)
    }),
  )

  it.effect("classifies transient failures, records lastFailure, and retries with fallback execution", () =>
    Effect.gen(function* () {
      const executions: TaskScheduler.Execution[] = []
      const h = makeHarness({
        graph: [graphTask("a")],
        maxAttempts: 2,
        resolveExecution: (task) => {
          const execution: TaskScheduler.Execution =
            task.lastFailure?.kind === "transient"
              ? { agent: "general", model: "anthropic/fallback", provider: "anthropic" }
              : { agent: "general", model: "openai/primary", provider: "openai" }
          executions.push(execution)
          return execution
        },
      })
      yield* h.run()
      expect(h.spawns[0]!.execution).toEqual({ agent: "general", model: "openai/primary", provider: "openai" })
      yield* h.run({
        childSessionID: h.spawns[0]!.childID,
        outcome: { type: "failure", reason: "429 rate limit exceeded" },
      })
      expect(h.task("a")).toMatchObject({
        status: "active",
        attempts: 2,
        execution: { provider: "anthropic" },
        lastFailure: { kind: "transient", reason: "429 rate limit exceeded" },
      })
      expect(h.spawns[1]!.execution).toEqual({
        agent: "general",
        model: "anthropic/fallback",
        provider: "anthropic",
      })
      yield* h.run({
        childSessionID: h.spawns[1]!.childID,
        outcome: { type: "failure", reason: "fatal crash" },
      })
      expect(h.spawns).toHaveLength(2)
      expect(h.task("a")).toMatchObject({
        status: "blocked",
        attempts: 2,
        lastFailure: { kind: "execution", reason: "fatal crash" },
      })
      expect(SchedulerPlugin.classifyFailure("temporary network timeout")).toBe("transient")
      expect(SchedulerPlugin.classifyFailure("exit code 1")).toBe("execution")
    }),
  )

  it.effect("cancels an active child when taskwrite marks its task cancelled externally", () =>
    Effect.gen(function* () {
      const graph: TaskGraph.Task[] = [graphTask("a")]
      const h = makeHarness({ graph, timeoutMs: 500 })
      yield* h.run()
      const child = h.spawns[0]!.childID
      graph[0] = graphTask("a", "cancelled")
      yield* h.run()
      expect(h.interrupts).toEqual([child])
      expect(h.spawns).toHaveLength(1)
      expect(h.task("a")).toMatchObject({ status: "cancelled", attempts: 1 })
      expect(h.task("a")?.childSessionID).toBeUndefined()
    }),
  )

  it.effect("blocks a task that exceeds its token or cost budget", () =>
    Effect.gen(function* () {
      const h = makeHarness({
        graph: [graphTask("a")],
        maxTokensPerTask: 100,
        usage: () => ({ cost: 0.01, tokens: 150 }),
      })
      yield* h.run()
      yield* h.run({ childSessionID: h.spawns[0]!.childID, outcome: { type: "success" } })
      expect(h.spawns).toHaveLength(1)
      expect(h.task("a")).toMatchObject({
        status: "blocked",
        lastFailure: { kind: "execution", reason: "Task exceeded token budget (150 > 100)" },
      })
      expect(h.task("a")?.verification).toBeUndefined()
    }),
  )

  it.effect("syncState never trusts unverified model done while preserving scheduler-verified completions", () =>
    Effect.gen(function* () {
      const previous: TaskScheduler.State = {
        tasks: [
          {
            ...graphTask("verified", "done"),
            attempts: 1,
            verification: { status: "passed", at: 5 },
          },
          {
            ...graphTask("active", "active"),
            attempts: 1,
            childSessionID: Session.ID.make("ses_active"),
            startedAt: 1,
          },
        ],
        updatedAt: 5,
      }
      const synced = SchedulerPlugin.syncState(
        [
          graphTask("verified", "pending"),
          graphTask("active", "done"),
          graphTask("modelOnly", "done"),
        ],
        previous,
        10,
      )
      expect(synced.tasks.find((task) => task.id === "verified")?.status).toBe("done")
      expect(synced.tasks.find((task) => task.id === "active")).toMatchObject({
        status: "active",
        childSessionID: Session.ID.make("ses_active"),
      })
      expect(synced.tasks.find((task) => task.id === "modelOnly")?.status).toBe("pending")
    }),
  )

  it.effect("resolveTaskExecution selects agents/models from task, profile, tier, and fallback with preflight", () =>
    Effect.gen(function* () {
      const general = {
        ...Agent.Info.default(Agent.ID.make("general")),
        name: Agent.Name.make("general"),
        mode: "subagent" as const,
      }
      const writer = {
        ...Agent.Info.default(Agent.ID.make("writer")),
        name: Agent.Name.make("writer"),
        mode: "subagent" as const,
        model: Model.Ref.make({
          providerID: Provider.ID.make("openai"),
          id: Model.ID.make("gpt-5"),
        }),
      }
      const primary = {
        ...Agent.Info.default(Agent.ID.make("build")),
        name: Agent.Name.make("build"),
        mode: "primary" as const,
      }
      const available = [
        Model.Info.default(Provider.ID.make("openai"), Model.ID.make("gpt-5")),
        Model.Info.default(Provider.ID.make("anthropic"), Model.ID.make("claude")),
      ]
      const tierProviders: string[] = []
      const agents = {
        resolve: (id?: string) => {
          const found = [general, writer, primary].find((agent) => agent.id === id)
          return Effect.succeed(found)
        },
      }
      const models = {
        available: () => Effect.succeed(available),
        tier: (providerID: Provider.ID, tier: "small" | "medium" | "strong") => {
          tierProviders.push(providerID)
          return Effect.succeed(
            providerID === Provider.ID.make("openai")
              ? Model.Info.default(providerID, Model.ID.make(`${tier}-model`))
              : undefined,
          )
        },
      }
      const parent = { model: Model.Ref.make({ providerID: Provider.ID.make("anthropic"), id: Model.ID.make("claude") }) }
      const task = (overrides: Partial<TaskScheduler.Task>): TaskScheduler.Task => ({
        ...graphTask("a"),
        attempts: 0,
        ...overrides,
      })
      const explicit = yield* SchedulerPlugin.resolveTaskExecution({
        task: task({ model: "openai/gpt-5" }),
        parent,
        profiles: {},
        fallback: [],
        agents,
        models,
      })
      expect(explicit).toEqual({ agent: "general", model: "openai/gpt-5", provider: "openai" })

      const profile = yield* SchedulerPlugin.resolveTaskExecution({
        task: task({ profile: "impl" }),
        parent,
        profiles: {
          impl: new ConfigOrchestration.TaskProfile({ agent: "writer", model: "anthropic/claude" }),
        },
        fallback: [],
        agents,
        models,
      })
      expect(profile).toEqual({ agent: "writer", model: "anthropic/claude", provider: "anthropic" })

      const tier = yield* SchedulerPlugin.resolveTaskExecution({
        task: task({ agent: "writer", tier: "small" }),
        parent,
        profiles: {},
        fallback: [],
        agents,
        models,
      })
      expect(tier).toEqual({ agent: "writer", model: "openai/small-model", provider: "openai" })
      expect(tierProviders).toEqual(["openai"])

      const unavailable = yield* SchedulerPlugin.resolveTaskExecution({
        task: task({ model: "openai/missing" }),
        parent,
        profiles: {},
        fallback: [],
        agents,
        models,
      })
      expect(unavailable).toBeUndefined()
      const primaryAgent = yield* SchedulerPlugin.resolveTaskExecution({
        task: task({ agent: "build" }),
        parent,
        profiles: {},
        fallback: [],
        agents,
        models,
      })
      expect(primaryAgent).toBeUndefined()

      const fallback = yield* SchedulerPlugin.resolveTaskExecution({
        task: task({
          model: "openai/gpt-5",
          attempts: 1,
          lastFailure: { kind: "transient", reason: "429" },
          execution: { agent: "general", model: "openai/gpt-5", provider: "openai" },
        }),
        parent,
        profiles: {},
        fallback: [{ providerID: Provider.ID.make("anthropic"), model: Model.ID.make("claude") }],
        agents,
        models,
      })
      expect(fallback).toEqual({ agent: "general", model: "anthropic/claude", provider: "anthropic" })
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
      expect(run.judged).toEqual([])
      expect(run.goal()).toMatchObject({
        status: "complete",
        reason: "All 2 tasks are done and verified.",
      })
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
      expect(blockedRun.goal()).toMatchObject({
        status: "complete",
        reason: "The task graph is closed: 0 done, 1 blocked, 1 cancelled.",
      })
      expect(blockedRun.judged).toEqual([])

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

  it.effect("waits for deferred integration verification and completes deterministically once it passes", () =>
    Effect.gen(function* () {
      const base = {
        tasks: [
          {
            ...graphTask("a", "done", [], { verify: "integration" as const }),
            attempts: 1,
            verification: { status: "skipped" as const, at: 5, detail: "Integration verification deferred" },
          },
        ],
        updatedAt: 6,
      }
      const run = yield* runGoal({
        overrides: "task_scheduler,task-graph,orchestration_keyword,verify_command",
        schedulerState: {
          ...base,
          integration: { status: "failed", at: 6, detail: "integration failed", attempts: 1 },
        },
      })
      yield* run.idle()
      expect(run.judged).toEqual([])
      expect(run.goal()).toMatchObject({ status: "active" })

      yield* run.setScheduler({
        ...base,
        integration: { status: "passed", at: 7, detail: "integration ok", attempts: 2 },
        updatedAt: 7,
      })
      yield* run.idle()
      expect(run.judged).toEqual([])
      expect(run.goal()).toMatchObject({ status: "complete", reason: "The task is done and verified." })
    }),
  )

  it.effect("waits while a task's verification is pending without calling the judge", () =>
    Effect.gen(function* () {
      const run = yield* runGoal({
        overrides: "task_scheduler,task-graph,orchestration_keyword",
        schedulerState: {
          tasks: [
            {
              ...graphTask("a", "done"),
              attempts: 1,
              verification: { status: "pending", at: 5 },
            },
          ],
          updatedAt: 5,
        },
      })
      yield* run.idle()
      expect(run.judged).toEqual([])
      expect(run.goal()).toMatchObject({ status: "active" })
    }),
  )

  it.effect("falls back to the judge for unverified done tasks and empty scheduler graphs", () =>
    Effect.gen(function* () {
      const unverified = yield* runGoal({
        overrides: "task_scheduler,task-graph,orchestration_keyword",
        schedulerState: {
          tasks: [{ ...graphTask("a", "done"), attempts: 1 }],
          updatedAt: 1,
        },
      })
      yield* unverified.idle()
      expect(unverified.judged).toHaveLength(1)
      expect(unverified.goal()).toMatchObject({ status: "complete", reason: "All tasks are done." })

      const empty = yield* runGoal({
        overrides: "task_scheduler,task-graph,orchestration_keyword",
        schedulerState: { tasks: [], updatedAt: 1 },
      })
      yield* empty.idle()
      expect(empty.judged).toHaveLength(1)
      expect(empty.synthetic.some((message) => message.text.includes("No task graph has been declared yet"))).toBe(true)
    }),
  )
})
