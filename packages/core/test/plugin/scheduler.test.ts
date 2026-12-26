import { describe, expect, test } from "bun:test"
import fs from "node:fs/promises"
import path from "path"
import type { Plugin } from "@opencode/plugin/effect"
import { Effect, Option, Schema, Stream } from "effect"
import { Agent } from "@opencode/core/agent"
import { Flag } from "@opencode/core/flag"
import { Model } from "@opencode/core/model"
import { Provider } from "@opencode/core/provider"
import { Scheduler } from "@opencode/core/scheduler"
import { boot, GoalPlugin } from "@opencode/core/plugin/goal"
import { PluginHost } from "@opencode/core/plugin/host"
import { KV } from "@opencode/core/kv"
import { SchedulerPlugin } from "@opencode/core/plugin/scheduler"
import { SubagentRank } from "@opencode/core/session/subagent-rank"
import { Session } from "@opencode/core/session"
import { Database } from "@opencode/core/database/database"
import { SessionContext } from "@opencode/core/session/context"
import { AbsolutePath } from "@opencode/core/schema"
import { ConfigOrchestration } from "@opencode/schema/config/orchestration"
import { Goal } from "@opencode/schema/goal"
import { TaskGraph } from "@opencode/schema/task-graph"
import { TaskScheduler } from "@opencode/schema/task-scheduler"
import { it } from "../lib/effect"
import { tmpdirScoped } from "../fixture/tmpdir"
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
  metadata: Partial<
    Pick<
      TaskGraph.Task,
      | "agent"
      | "profile"
      | "tier"
      | "model"
      | "modelReason"
      | "paths"
      | "acceptance"
      | "verify"
      | "priority"
      | "isolation"
      | "merge"
    >
  > = {},
): TaskGraph.Task {
  return { id, title: `Task ${id}`, status, dependsOn, ...metadata }
}

function makeHarness(options: {
  readonly graph?: ReadonlyArray<TaskGraph.Task>
  readonly state?: TaskScheduler.State
  readonly rawState?: unknown
  readonly goal?: Goal.State
  readonly maxConcurrent?: number
  readonly timeoutMs?: number
  readonly maxAttempts?: number
  readonly maxPerProvider?: number
  readonly allowParallelWithoutPaths?: boolean
  readonly verification?: "off" | "typecheck" | "task" | "integration"
  readonly profiles?: Readonly<Record<string, { readonly agent?: string; readonly tier?: "small" | "medium" | "strong"; readonly model?: string; readonly verify?: "off" | "typecheck" | "task" | "integration" }>>
  readonly maxCostPerTask?: number
  readonly maxTokensPerTask?: number
  readonly resolveExecution?: (
    task: TaskScheduler.Task,
  ) => TaskScheduler.Execution | SchedulerPlugin.ResolveExecutionFailure | undefined
  readonly usage?: (childID: Session.ID) => { readonly cost: number; readonly tokens: number } | undefined
  readonly verify?: (task: TaskScheduler.Task, mode?: string, directory?: string) => Scheduler.VerificationOutcome
  readonly agentWorkspaces?: boolean
  readonly isolation?: ConfigOrchestration.Isolation
  readonly workspaceRoot?: string
  readonly workspaceTtlMs?: number
  readonly workspaceSetup?: ReadonlyArray<string>
  readonly keepFailedWorkspaces?: boolean
  readonly workspaceOps?: SchedulerPlugin.SchedulerWorkspaceOps
  readonly workspaceDirectory?: string
  readonly childResult?: (childID: Session.ID) => string | undefined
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
    readonly workspace?: TaskScheduler.Workspace
    readonly isolation?: TaskGraph.Isolation
    readonly merge?: TaskGraph.MergeMode
  }> = []
  const interrupts: Session.ID[] = []
  const saves: TaskScheduler.State[] = []
  const wakes: Array<{ readonly sessionID: Session.ID; readonly reason?: string }> = []
  const verifications: Array<{ readonly taskID: string; readonly mode?: string; readonly directory?: string }> = []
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
          ...(input.workspace === undefined ? {} : { workspace: input.workspace }),
          ...(input.isolation === undefined ? {} : { isolation: input.isolation }),
          ...(input.merge === undefined ? {} : { merge: input.merge }),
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
          ...(input.directory === undefined ? {} : { directory: input.directory }),
        })
        return (
          options.verify?.(input.task, input.mode, input.directory) ??
          { status: "passed" as const, detail: "ok" }
        )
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
    ...(options.childResult === undefined
      ? {}
      : {
          childResult: (childID: Session.ID) => Effect.sync(() => options.childResult?.(childID)),
        }),
    workspaceDirectory: () => Effect.succeed(options.workspaceDirectory ?? "/workspace"),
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
    ...(options.agentWorkspaces === undefined ? {} : { agentWorkspaces: options.agentWorkspaces }),
    ...(options.isolation === undefined ? {} : { isolation: options.isolation }),
    ...(options.workspaceRoot === undefined ? {} : { workspaceRoot: options.workspaceRoot }),
    ...(options.workspaceTtlMs === undefined ? {} : { workspaceTtlMs: options.workspaceTtlMs }),
    ...(options.workspaceSetup === undefined ? {} : { workspaceSetup: options.workspaceSetup }),
    ...(options.keepFailedWorkspaces === undefined
      ? {}
      : { keepFailedWorkspaces: options.keepFailedWorkspaces }),
    ...(options.workspaceOps === undefined ? {} : { workspaceOps: options.workspaceOps }),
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
    tick: (trigger?: SchedulerPlugin.SchedulerTickInput["trigger"]) =>
      SchedulerPlugin.tick({ sessionID: parentID, ...(trigger === undefined ? {} : { trigger }) }, deps),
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

  it.effect("warms one same-profile child before starting its sibling so the shared prefix can cache", () =>
    Effect.gen(function* () {
      const h = makeHarness({
        graph: [
          graphTask("a", "pending", [], { profile: "impl" }),
          graphTask("b", "pending", [], { profile: "impl" }),
        ],
        maxConcurrent: 2,
        timeoutMs: 10_000,
      })
      yield* h.run()
      expect(h.spawns.map((item) => item.taskID)).toEqual(["a"])
      h.advance(SchedulerPlugin.CACHE_WARM_MS)
      yield* h.run()
      expect(h.spawns.map((item) => item.taskID)).toEqual(["a", "b"])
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
      })
      expect(defaults.profiles).toMatchObject({
        research: { agent: "explore", tier: "small" },
        implement: { agent: "general", tier: "medium", verify: "task" },
        review: { agent: "reviewer", tier: "strong", verify: "typecheck" },
        docs: { agent: "general", tier: "small", verify: "off" },
      })
      expect(defaults.profiles.research?.verify).toBeUndefined()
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
            research: new ConfigOrchestration.TaskProfile({ tier: "strong" }),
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
      // Partial overrides keep the other built-in fields; untouched built-ins remain available.
      expect(configured.profiles.research).toMatchObject({ agent: "explore", tier: "strong" })
      expect(configured.profiles.research?.verify).toBeUndefined()
      expect(configured.profiles.review).toMatchObject({
        agent: "reviewer",
        tier: "strong",
        verify: "typecheck",
      })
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
      expect(prompt).not.toContain("Efficiency rules:")
      expect(prompt).not.toContain("Prefer grep/glob/read tools over shell grep/cat/sed/find")
      expect(prompt).not.toContain("Pass workdir instead of cd")
      expect(prompt).not.toContain("No repeated exports or whole-repo checks; run narrow checks once to verify")
      expect(prompt).not.toContain("Stop when the request is answered and return a concise report")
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

  it.effect("verifies affected scoped package directories derived from task paths", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      const alpha = path.join(tmp.path, "packages", "alpha")
      const beta = path.join(tmp.path, "packages", "beta")
      yield* Effect.promise(async () => {
        await fs.mkdir(path.join(alpha, "src"), { recursive: true })
        await fs.mkdir(path.join(beta, "src"), { recursive: true })
        await fs.writeFile(path.join(tmp.path, "package.json"), JSON.stringify({ name: "root" }))
        await fs.writeFile(path.join(alpha, "package.json"), JSON.stringify({ name: "alpha" }))
        await fs.writeFile(path.join(beta, "package.json"), JSON.stringify({ name: "beta" }))
      })
      const h = makeHarness({
        graph: [
          graphTask("a", "pending", [], {
            paths: ["packages/beta/src/file.ts", "README.md", "packages/alpha/src/file.ts", "packages/alpha"],
          }),
        ],
        workspaceDirectory: tmp.path,
        verify: (_task, _mode, directory) => ({
          status: "passed",
          detail: directory === undefined ? "missing dir" : `passed ${path.basename(directory)}`,
        }),
      })
      yield* h.run()
      yield* h.run({ childSessionID: h.spawns[0]!.childID, outcome: { type: "success" } })
      expect(h.verifications).toEqual([
        { taskID: "a", mode: "task", directory: alpha },
        { taskID: "a", mode: "task", directory: beta },
      ])
      expect(h.task("a")).toMatchObject({ status: "done", verification: { status: "passed" } })
      const detail = h.task("a")?.verification?.detail
      expect(detail).toContain("Ignored paths outside scoped packages: README.md (repository root).")
      expect(detail).toContain(`[${alpha}] passed alpha`)
      expect(detail).toContain(`[${beta}] passed beta`)
    }),
  )

  it.effect("keeps a middle failing package header and failure lines within the scoped detail budget", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      const alpha = path.join(tmp.path, "packages", "alpha")
      const beta = path.join(tmp.path, "packages", "beta")
      const gamma = path.join(tmp.path, "packages", "gamma")
      yield* Effect.promise(async () => {
        await fs.mkdir(path.join(alpha, "src"), { recursive: true })
        await fs.mkdir(path.join(beta, "src"), { recursive: true })
        await fs.mkdir(path.join(gamma, "src"), { recursive: true })
        await fs.writeFile(path.join(tmp.path, "package.json"), JSON.stringify({ name: "root" }))
        await fs.writeFile(path.join(alpha, "package.json"), JSON.stringify({ name: "alpha" }))
        await fs.writeFile(path.join(beta, "package.json"), JSON.stringify({ name: "beta" }))
        await fs.writeFile(path.join(gamma, "package.json"), JSON.stringify({ name: "gamma" }))
      })
      const failingLine = "FAILING BETA: expected 1 to equal 2"
      const h = makeHarness({
        graph: [
          graphTask("a", "pending", [], {
            paths: [
              "packages/alpha/src/file.ts",
              "packages/beta/src/file.ts",
              "packages/gamma/src/file.ts",
              "README.md",
            ],
          }),
        ],
        workspaceDirectory: tmp.path,
        maxAttempts: 1,
        verify: (_task, _mode, directory) =>
          directory === beta
            ? {
                status: "failed",
                detail: `tests: failed, typecheck: passed\n${failingLine}\n${"b".repeat(3_000)}`,
              }
            : { status: "passed", detail: `tests: passed, typecheck: passed\n${"x".repeat(3_000)}` },
      })
      yield* h.run()
      yield* h.run({ childSessionID: h.spawns[0]!.childID, outcome: { type: "success" } })
      expect(h.task("a")).toMatchObject({ status: "blocked", verification: { status: "failed" } })
      const detail = h.task("a")?.verification?.detail
      expect(detail).toContain(`[${beta}]`)
      expect(detail).toContain(failingLine)
      expect(detail).toContain("Ignored paths outside scoped packages: README.md (repository root).")
      expect(detail!.length).toBeLessThanOrEqual(2_000)
    }),
  )

  it.effect("keeps every failing package header and failure line when scoped package details are large", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      const alpha = path.join(tmp.path, "packages", "alpha")
      const beta = path.join(tmp.path, "packages", "beta")
      const gamma = path.join(tmp.path, "packages", "gamma")
      yield* Effect.promise(async () => {
        await fs.mkdir(path.join(alpha, "src"), { recursive: true })
        await fs.mkdir(path.join(beta, "src"), { recursive: true })
        await fs.mkdir(path.join(gamma, "src"), { recursive: true })
        await fs.writeFile(path.join(tmp.path, "package.json"), JSON.stringify({ name: "root" }))
        await fs.writeFile(path.join(alpha, "package.json"), JSON.stringify({ name: "alpha" }))
        await fs.writeFile(path.join(beta, "package.json"), JSON.stringify({ name: "beta" }))
        await fs.writeFile(path.join(gamma, "package.json"), JSON.stringify({ name: "gamma" }))
      })
      const h = makeHarness({
        graph: [
          graphTask("a", "pending", [], {
            paths: [
              "packages/alpha/src/file.ts",
              "packages/beta/src/file.ts",
              "packages/gamma/src/file.ts",
            ],
          }),
        ],
        workspaceDirectory: tmp.path,
        maxAttempts: 1,
        verify: (_task, _mode, directory) => {
          if (directory === beta)
            return { status: "passed", detail: `tests: passed, typecheck: passed\n${"x".repeat(3_000)}` }
          const name = directory === alpha ? "ALPHA" : "GAMMA"
          return {
            status: "failed",
            detail: `tests: failed, typecheck: passed\nFAILING ${name}: expected 1 to equal 2\n${"f".repeat(3_000)}`,
          }
        },
      })
      yield* h.run()
      yield* h.run({ childSessionID: h.spawns[0]!.childID, outcome: { type: "success" } })
      expect(h.task("a")).toMatchObject({ status: "blocked", verification: { status: "failed" } })
      const detail = h.task("a")?.verification?.detail
      expect(detail).toContain(`[${alpha}]`)
      expect(detail).toContain(`[${gamma}]`)
      expect(detail).toContain("FAILING ALPHA: expected 1 to equal 2")
      expect(detail).toContain("FAILING GAMMA: expected 1 to equal 2")
      expect(detail!.length).toBeLessThanOrEqual(2_000)
    }),
  )

  it.effect("falls back to the repository directory with detail when task paths have no scoped package", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      yield* Effect.promise(() =>
        fs.writeFile(path.join(tmp.path, "package.json"), JSON.stringify({ name: "root" })),
      )
      const h = makeHarness({
        graph: [graphTask("a", "pending", [], { paths: ["README.md"] })],
        workspaceDirectory: tmp.path,
      })
      yield* h.run()
      yield* h.run({ childSessionID: h.spawns[0]!.childID, outcome: { type: "success" } })
      expect(h.verifications).toEqual([{ taskID: "a", mode: "task", directory: tmp.path }])
      const detail = h.task("a")?.verification?.detail
      expect(detail).toContain(`Fallback to repository directory ${tmp.path}`)
      expect(detail).toContain("only matched the repository root")
    }),
  )

  it.effect("scopes isolated workspace verification relative to the workspace path", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      const workspacePath = path.join(tmp.path, "worktree")
      const pkg = path.join(workspacePath, "packages", "alpha")
      yield* Effect.promise(async () => {
        await fs.mkdir(path.join(pkg, "src"), { recursive: true })
        await fs.writeFile(path.join(workspacePath, "package.json"), JSON.stringify({ name: "root" }))
        await fs.writeFile(path.join(pkg, "package.json"), JSON.stringify({ name: "alpha" }))
      })
      const fake = createFakeOps({
        create: (input) => Effect.succeed(fakeWorkspace(input, { path: workspacePath })),
      })
      const h = makeHarness({
        graph: [
          graphTask("a", "pending", [], {
            paths: ["packages/alpha/src/file.ts"],
            isolation: "worktree",
          }),
        ],
        agentWorkspaces: true,
        workspaceOps: fake.ops,
        workspaceDirectory: tmp.path,
      })
      yield* h.run()
      yield* h.run({ childSessionID: h.spawns[0]!.childID, outcome: { type: "success" } })
      expect(h.verifications).toEqual([{ taskID: "a", mode: "task", directory: pkg }])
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

  it.effect("syncState retains omitted done and active tasks when later graphs omit or re-declare them", () =>
    Effect.gen(function* () {
      const previous: TaskScheduler.State = {
        tasks: [
          {
            ...graphTask("done", "done"),
            attempts: 2,
            verification: { status: "passed", at: 5, detail: "ok" },
            result: "done result",
            resultAt: 6,
          },
          {
            ...graphTask("active", "active"),
            attempts: 1,
            childSessionID: Session.ID.make("ses_active_retained"),
            startedAt: 1,
          },
          { ...graphTask("pending", "pending"), attempts: 0 },
        ],
        updatedAt: 6,
      }
      const omitted = SchedulerPlugin.syncState([], previous, 10)
      expect(omitted.tasks.map((task) => task.id)).toEqual(["done", "active"])
      expect(omitted.tasks.find((task) => task.id === "done")).toMatchObject({
        status: "done",
        attempts: 2,
        verification: { status: "passed", at: 5, detail: "ok" },
        result: "done result",
        resultAt: 6,
      })
      expect(omitted.tasks.find((task) => task.id === "active")).toMatchObject({
        status: "active",
        attempts: 1,
        childSessionID: Session.ID.make("ses_active_retained"),
        startedAt: 1,
      })

      const redeclared = SchedulerPlugin.syncState(
        [graphTask("done", "pending"), graphTask("active", "pending")],
        omitted,
        20,
      )
      expect(redeclared.tasks.find((task) => task.id === "done")).toMatchObject({
        status: "done",
        attempts: 2,
        verification: { status: "passed", at: 5, detail: "ok" },
      })
      expect(redeclared.tasks.find((task) => task.id === "active")).toMatchObject({
        status: "active",
        attempts: 1,
        childSessionID: Session.ID.make("ses_active_retained"),
      })
      expect(Scheduler.ready(redeclared, 10).map((task) => task.id)).toEqual([])
    }),
  )

  it.effect("does not re-dispatch a done task when taskwrite re-declares it pending", () =>
    Effect.gen(function* () {
      const h = makeHarness({
        graph: [graphTask("a", "pending")],
        state: {
          tasks: [
            {
              ...graphTask("a", "done"),
              attempts: 1,
              verification: { status: "passed", at: 5, detail: "ok" },
            },
          ],
          updatedAt: 5,
        },
      })
      yield* h.run()
      expect(h.spawns).toEqual([])
      expect(h.task("a")).toMatchObject({
        status: "done",
        attempts: 1,
        verification: { status: "passed", at: 5, detail: "ok" },
      })
    }),
  )

  it.effect("keeps cancelled tasks terminal across stale declarations while explicit cancellation wins", () =>
    Effect.gen(function* () {
      const previous: TaskScheduler.State = {
        tasks: [
          { ...graphTask("cancelledPending", "cancelled"), attempts: 1 },
          { ...graphTask("cancelledDone", "cancelled"), attempts: 2 },
          {
            ...graphTask("done", "done"),
            attempts: 1,
            verification: { status: "passed", at: 5, detail: "ok" },
          },
          {
            ...graphTask("active", "active"),
            attempts: 1,
            childSessionID: Session.ID.make("ses_active_cancel"),
            startedAt: 1,
          },
        ],
        updatedAt: 5,
      }
      const synced = SchedulerPlugin.syncState(
        [
          graphTask("cancelledPending", "pending"),
          graphTask("cancelledDone", "done"),
          graphTask("done", "cancelled"),
          graphTask("active", "cancelled"),
        ],
        previous,
        10,
      )
      expect(synced.tasks.find((task) => task.id === "cancelledPending")).toMatchObject({
        status: "cancelled",
        attempts: 1,
      })
      expect(synced.tasks.find((task) => task.id === "cancelledDone")).toMatchObject({
        status: "cancelled",
        attempts: 2,
      })
      expect(synced.tasks.find((task) => task.id === "done")).toMatchObject({
        status: "cancelled",
        attempts: 1,
        verification: { status: "passed", at: 5, detail: "ok" },
      })
      expect(synced.tasks.find((task) => task.id === "active")).toMatchObject({
        status: "cancelled",
        attempts: 1,
      })
      expect(synced.tasks.find((task) => task.id === "active")?.childSessionID).toBeUndefined()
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
      expect(explicit).toEqual({
        agent: "general",
        model: "openai/gpt-5",
        provider: "openai",
        selection: "explicit",
      })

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
      expect(profile).toEqual({
        agent: "writer",
        model: "anthropic/claude",
        provider: "anthropic",
        profile: "impl",
        selection: "explicit",
      })

      const tier = yield* SchedulerPlugin.resolveTaskExecution({
        task: task({ agent: "writer", tier: "small" }),
        parent,
        profiles: {},
        fallback: [],
        agents,
        models,
      })
      expect(tier).toEqual({
        agent: "writer",
        model: "openai/small-model",
        provider: "openai",
        selection: "tier",
      })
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
      expect(fallback).toEqual({
        agent: "general",
        model: "anthropic/claude",
        provider: "anthropic",
        selection: "fallback",
        fallbackFrom: "openai/gpt-5",
      })
    }),
  )

  it.effect("enforces task rank ceilings, profile rank precedence, and child model override approval", () =>
    Effect.gen(function* () {
      const ref = (provider: string, id: string) =>
        Model.Ref.make({ providerID: Provider.ID.make(provider), id: Model.ID.make(id) })
      const weak = {
        ...Agent.Info.default(Agent.ID.make("weak")),
        name: Agent.Name.make("weak"),
        mode: "subagent" as const,
        rank: 1,
      }
      const strong = {
        ...Agent.Info.default(Agent.ID.make("strong")),
        name: Agent.Name.make("strong"),
        mode: "subagent" as const,
        rank: 3,
      }
      const unranked = {
        ...Agent.Info.default(Agent.ID.make("unranked")),
        name: Agent.Name.make("unranked"),
        mode: "subagent" as const,
      }
      const available = [
        Model.Info.default(Provider.ID.make("openai"), Model.ID.make("gpt-5")),
        Model.Info.default(Provider.ID.make("anthropic"), Model.ID.make("claude")),
      ]
      const agents = {
        resolve: (id?: string) => Effect.succeed([weak, strong, unranked].find((agent) => agent.id === id)),
      }
      const models = {
        available: () => Effect.succeed(available),
        tier: () => Effect.succeed(undefined),
      }
      const parentModel = ref("anthropic", "claude")
      const task = (overrides: Partial<TaskScheduler.Task>): TaskScheduler.Task => ({
        ...graphTask("a"),
        attempts: 0,
        ...overrides,
      })
      const root = { model: parentModel }
      const child = {
        model: parentModel,
        parentID: Session.ID.make("ses_root"),
        metadata: { [SubagentRank.RANK_KEY]: 2 },
      }

      const low = yield* SchedulerPlugin.resolveTaskExecutionResult({
        task: task({ agent: "weak" }),
        parent: child,
        profiles: {},
        fallback: [],
        agents,
        models,
      })
      expect(low).toMatchObject({ ok: true, execution: { agent: "weak", model: "anthropic/claude" } })

      const high = yield* SchedulerPlugin.resolveTaskExecutionResult({
        task: task({ agent: "strong" }),
        parent: child,
        profiles: {},
        fallback: [],
        agents,
        models,
      })
      expect(high.ok).toBe(false)
      if (!high.ok) expect(high.failure).toContain("exceeds the caller's rank 2")

      const profile = yield* SchedulerPlugin.resolveTaskExecutionResult({
        task: task({ profile: "review", agent: "strong" }),
        parent: child,
        profiles: { review: new ConfigOrchestration.TaskProfile({ rank: 1 }) },
        fallback: [],
        agents,
        models,
      })
      expect(profile).toMatchObject({ ok: true, execution: { agent: "strong", profile: "review" } })

      const override = yield* SchedulerPlugin.resolveTaskExecutionResult({
        task: task({ agent: "unranked", model: "openai/gpt-5" }),
        parent: child,
        profiles: {},
        fallback: [],
        agents,
        models,
      })
      expect(override.ok).toBe(false)
      if (!override.ok) expect(override.failure).toContain("not approved for this subagent")

      const inherited = yield* SchedulerPlugin.resolveTaskExecutionResult({
        task: task({ agent: "unranked" }),
        parent: child,
        profiles: {},
        fallback: [],
        agents,
        models,
      })
      expect(inherited).toMatchObject({ ok: true, execution: { agent: "unranked", model: "anthropic/claude" } })

      const rootHigh = yield* SchedulerPlugin.resolveTaskExecutionResult({
        task: task({ agent: "strong" }),
        parent: root,
        profiles: {},
        fallback: [],
        agents,
        models,
      })
      expect(rootHigh).toMatchObject({ ok: true, execution: { agent: "strong" } })

      const fallback = yield* SchedulerPlugin.resolveTaskExecutionResult({
        task: task({
          agent: "unranked",
          model: "anthropic/claude",
          attempts: 1,
          lastFailure: { kind: "transient", reason: "429" },
          execution: { agent: "unranked", model: "anthropic/claude", provider: "anthropic" },
        }),
        parent: child,
        profiles: {},
        fallback: [{ providerID: Provider.ID.make("openai"), model: Model.ID.make("gpt-5") }],
        agents,
        models,
      })
      expect(fallback.ok).toBe(false)
      if (!fallback.ok) expect(fallback.failure).toContain('configure "rank"')
    }),
  )

  it.effect("resolves candidate-configured agents through ModelSelection and rotates on transient failures", () =>
    Effect.gen(function* () {
      const ref = (provider: string, id: string) =>
        Model.Ref.make({ providerID: Provider.ID.make(provider), id: Model.ID.make(id) })
      const ordered = {
        ...Agent.Info.default(Agent.ID.make("fast")),
        name: Agent.Name.make("fast"),
        mode: "subagent" as const,
        models: [ref("openai", "missing"), ref("anthropic", "claude")],
      }
      const primaryChoice = {
        ...Agent.Info.default(Agent.ID.make("chooser")),
        name: Agent.Name.make("chooser"),
        mode: "subagent" as const,
        selection: "primary" as const,
        models: [ref("openai", "gpt-5"), ref("anthropic", "claude")],
      }
      const available = [
        Model.Info.default(Provider.ID.make("openai"), Model.ID.make("gpt-5")),
        Model.Info.default(Provider.ID.make("anthropic"), Model.ID.make("claude")),
      ]
      const agents = {
        resolve: (id?: string) => Effect.succeed([ordered, primaryChoice].find((agent) => agent.id === id)),
      }
      const models = {
        available: () => Effect.succeed(available),
        tier: () => Effect.succeed(undefined),
      }
      const task = (overrides: Partial<TaskScheduler.Task>): TaskScheduler.Task => ({
        ...graphTask("a"),
        attempts: 0,
        ...overrides,
      })
      const parent = { model: ref("openai", "gpt-5") }

      const firstUsable = yield* SchedulerPlugin.resolveTaskExecutionResult({
        task: task({ agent: "fast" }),
        parent,
        profiles: {},
        fallback: [],
        agents,
        models,
      })
      expect(firstUsable).toEqual({
        ok: true,
        execution: { agent: "fast", model: "anthropic/claude", provider: "anthropic", selection: "ordered" },
      })

      const primaryModel = yield* SchedulerPlugin.resolveTaskExecutionResult({
        task: task({
          agent: "chooser",
          model: "openai/gpt-5",
          modelReason: "frontier reasoning",
        }),
        parent,
        profiles: {},
        fallback: [],
        agents,
        models,
      })
      expect(primaryModel).toEqual({
        ok: true,
        execution: {
          agent: "chooser",
          model: "openai/gpt-5",
          provider: "openai",
          selection: "primary",
          modelReason: "frontier reasoning",
        },
      })

      const primaryOmitted = yield* SchedulerPlugin.resolveTaskExecutionResult({
        task: task({ agent: "chooser" }),
        parent,
        profiles: {},
        fallback: [],
        agents,
        models,
      })
      expect(primaryOmitted).toMatchObject({
        ok: true,
        execution: { agent: "chooser", model: "openai/gpt-5", selection: "ordered" },
      })

      const rejected = yield* SchedulerPlugin.resolveTaskExecutionResult({
        task: task({ agent: "fast", model: "google/gemini" }),
        parent,
        profiles: {},
        fallback: [],
        agents,
        models,
      })
      expect(rejected.ok).toBe(false)
      if (!rejected.ok) {
        expect(rejected.failure).toContain("google/gemini")
        expect(rejected.failure).toContain("openai/missing, anthropic/claude")
      }

      const rotated = yield* SchedulerPlugin.resolveTaskExecutionResult({
        task: task({
          agent: "chooser",
          attempts: 1,
          lastFailure: { kind: "transient", reason: "429 rate limit" },
          execution: { agent: "chooser", model: "openai/gpt-5", provider: "openai", selection: "ordered" },
        }),
        parent,
        profiles: {},
        fallback: [],
        agents,
        models,
      })
      expect(rotated).toMatchObject({
        ok: true,
        execution: {
          agent: "chooser",
          model: "anthropic/claude",
          provider: "anthropic",
          selection: "fallback",
          fallbackFrom: "openai/gpt-5",
        },
      })

      const verificationRetry = yield* SchedulerPlugin.resolveTaskExecutionResult({
        task: task({
          agent: "chooser",
          attempts: 1,
          lastFailure: { kind: "verification", reason: "tests failed" },
          execution: { agent: "chooser", model: "openai/gpt-5", provider: "openai", selection: "primary" },
        }),
        parent,
        profiles: {},
        fallback: [],
        agents,
        models,
      })
      expect(verificationRetry).toMatchObject({
        ok: true,
        execution: { agent: "chooser", model: "openai/gpt-5", selection: "ordered" },
      })

      const exhausted = yield* SchedulerPlugin.resolveTaskExecutionResult({
        task: task({
          agent: "chooser",
          attempts: 1,
          lastFailure: { kind: "transient", reason: "429 rate limit" },
          execution: { agent: "chooser", model: "openai/gpt-5", provider: "openai" },
        }),
        parent,
        profiles: {},
        fallback: [],
        agents,
        models: {
          available: () => Effect.succeed([available[0]!]),
          tier: () => Effect.succeed(undefined),
        },
      })
      expect(exhausted.ok).toBe(false)
      if (!exhausted.ok) expect(exhausted.failure).toContain("no usable fallback candidate")
    }),
  )

  it.effect("blocks a task immediately when candidate preflight fails with an allowed list", () =>
    Effect.gen(function* () {
      const h = makeHarness({
        graph: [graphTask("a", "pending", [], { model: "google/gemini", modelReason: "test" })],
        resolveExecution: () => ({
          failure: "model google/gemini is not a configured candidate; allowed: openai/gpt-5",
        }),
      })
      yield* h.run()
      expect(h.spawns).toEqual([])
      expect(h.task("a")).toMatchObject({
        status: "blocked",
        attempts: 1,
        reason: "model google/gemini is not a configured candidate; allowed: openai/gpt-5",
        modelReason: "test",
      })
      expect(h.wakes.at(-1)?.reason).toContain("allowed: openai/gpt-5")
    }),
  )
})

const fakeWorkspace = (
  input: Parameters<SchedulerPlugin.SchedulerWorkspaceOps["create"]>[0],
  overrides: Partial<TaskScheduler.Workspace> = {},
): TaskScheduler.Workspace => ({
  kind: input.preferred === "jj" ? "jj-workspace" : "git-worktree",
  state: "creating",
  path: `/ws/${input.taskID}`,
  name: `ws-${input.taskID}`,
  root: input.root ?? "/ws",
  repository: input.directory,
  taskID: input.taskID,
  ...(input.preferred === "jj"
    ? { bookmark: `task/${input.taskID}`, change: `change-${input.taskID}` }
    : { branch: `task/${input.taskID}` }),
  baseRevision: input.baseRevision ?? "base",
  createdAt: 1,
  updatedAt: 1,
  ...overrides,
})

function createFakeOps(handlers: Partial<SchedulerPlugin.SchedulerWorkspaceOps> = {}) {
  const calls = {
    create: [] as Array<Parameters<SchedulerPlugin.SchedulerWorkspaceOps["create"]>[0]>,
    finalize: [] as Array<Parameters<SchedulerPlugin.SchedulerWorkspaceOps["finalize"]>[0]>,
    integrateAuto: [] as Array<Parameters<SchedulerPlugin.SchedulerWorkspaceOps["integrateAuto"]>[0]>,
    isIntegrated: [] as Array<Parameters<SchedulerPlugin.SchedulerWorkspaceOps["isIntegrated"]>[0]>,
    remove: [] as Array<Parameters<SchedulerPlugin.SchedulerWorkspaceOps["remove"]>[0]>,
    inspect: [] as Array<Parameters<SchedulerPlugin.SchedulerWorkspaceOps["inspect"]>[0]>,
  }
  const defaultCreate = (input: Parameters<SchedulerPlugin.SchedulerWorkspaceOps["create"]>[0]) =>
    Effect.succeed(fakeWorkspace(input))
  const defaultFinalize = (input: Parameters<SchedulerPlugin.SchedulerWorkspaceOps["finalize"]>[0]) =>
    Effect.succeed({
      ...input.workspace,
      resultRevision: `result-${input.workspace.taskID ?? "task"}`,
      updatedAt: 2,
    })
  const defaultIntegrate = (
    input: Parameters<SchedulerPlugin.SchedulerWorkspaceOps["integrateAuto"]>[0],
  ) =>
    Effect.succeed({
      workspace: {
        ...input.workspace,
        state: "integrated" as const,
        integratedAt: 9,
        resultRevision: `integrated-${input.workspace.taskID ?? "task"}`,
      },
      integrated: true,
      alreadyIntegrated: false,
    })
  const ops: SchedulerPlugin.SchedulerWorkspaceOps = {
    create: (input) => {
      calls.create.push(input)
      return (handlers.create ?? defaultCreate)(input)
    },
    finalize: (input) => {
      calls.finalize.push(input)
      return (handlers.finalize ?? defaultFinalize)(input)
    },
    integrateAuto: (input) => {
      calls.integrateAuto.push(input)
      return (handlers.integrateAuto ?? defaultIntegrate)(input)
    },
    isIntegrated: (input) => {
      calls.isIntegrated.push(input)
      return (handlers.isIntegrated ?? (() => Effect.succeed(false)))(input)
    },
    remove: (input) => {
      calls.remove.push(input)
      return (handlers.remove ?? (() => Effect.succeed(undefined)))(input)
    },
    inspect: (input) => {
      calls.inspect.push(input)
      return (handlers.inspect ?? (() => Effect.succeed([])))(input)
    },
    ...(handlers.exists === undefined
      ? {}
      : {
          exists: (input: { readonly workspace: TaskScheduler.Workspace }) => handlers.exists!(input),
        }),
  }
  return { ops, calls }
}

describe("Scheduler workspace isolation", () => {
  it.effect("resolves effective isolation and blocks isolated tasks when agent_workspaces is off", () =>
    Effect.gen(function* () {
      expect(SchedulerPlugin.effectiveIsolation(graphTask("a"), { isolation: "none" })).toBe("share")
      expect(
        SchedulerPlugin.effectiveIsolation(graphTask("a", "pending", [], { isolation: "jj" }), {
          isolation: "none",
        }),
      ).toBe("jj")
      expect(SchedulerPlugin.effectiveIsolation(graphTask("a"), { isolation: "auto" })).toBe("auto")
      const defaults = SchedulerPlugin.resolveSettings(undefined)
      expect(defaults).toMatchObject({
        isolation: "none",
        workspaceTtlMs: 60 * 60_000,
        workspaceSetup: [],
        keepFailedWorkspaces: true,
      })

      const fake = createFakeOps()
      const blocked = makeHarness({
        graph: [graphTask("a", "pending", [], { isolation: "worktree" })],
        agentWorkspaces: false,
        workspaceOps: fake.ops,
      })
      yield* blocked.run()
      expect(blocked.spawns).toHaveLength(0)
      expect(blocked.task("a")).toMatchObject({ status: "blocked" })
      expect(blocked.task("a")?.reason).toContain("agent_workspaces")
      expect(fake.calls.create).toHaveLength(0)

      const auto = makeHarness({
        graph: [graphTask("a")],
        isolation: "auto",
        agentWorkspaces: true,
        workspaceOps: fake.ops,
      })
      yield* auto.run()
      expect(auto.spawns).toHaveLength(1)
      expect(auto.spawns[0]).toMatchObject({ isolation: "auto", merge: "manual" })
      expect(auto.spawns[0]!.workspace).toMatchObject({ kind: "git-worktree", state: "ready", path: "/ws/a" })

      const jj = makeHarness({
        graph: [graphTask("b", "pending", [], { isolation: "jj" })],
        agentWorkspaces: true,
        workspaceOps: fake.ops,
      })
      yield* jj.run()
      expect(jj.spawns[0]!.workspace).toMatchObject({ kind: "jj-workspace", bookmark: "task/b" })
      expect(fake.calls.create.at(-1)?.preferred).toBe("jj")
    }),
  )

  it.effect("schedules overlapping isolated tasks in parallel while shared and isolated paths serialize", () =>
    Effect.gen(function* () {
      const isolated = createFakeOps()
      const parallel = makeHarness({
        graph: [
          graphTask("a", "pending", [], { paths: ["src"], isolation: "worktree" }),
          graphTask("b", "pending", [], { paths: ["src"], isolation: "worktree" }),
        ],
        maxConcurrent: 2,
        agentWorkspaces: true,
        workspaceOps: isolated.ops,
      })
      yield* parallel.run()
      expect(parallel.spawns.map((item) => item.taskID)).toEqual(["a", "b"])

      const mixed = createFakeOps()
      const serialized = makeHarness({
        graph: [
          graphTask("shared", "pending", [], { paths: ["src"] }),
          graphTask("isolated", "pending", [], { paths: ["src"], isolation: "worktree" }),
        ],
        maxConcurrent: 2,
        agentWorkspaces: true,
        workspaceOps: mixed.ops,
      })
      yield* serialized.run()
      expect(serialized.spawns.map((item) => item.taskID)).toEqual(["shared"])
      yield* serialized.run({
        childSessionID: serialized.spawns[0]!.childID,
        outcome: { type: "success" },
      })
      expect(serialized.spawns.map((item) => item.taskID)).toEqual(["shared", "isolated"])
    }),
  )

  it.effect("creates, attaches, finalizes, verifies in the workspace, auto-integrates, and cleans up", () =>
    Effect.gen(function* () {
      const fake = createFakeOps()
      const h = makeHarness({
        graph: [graphTask("a", "pending", [], { isolation: "worktree", merge: "auto" })],
        agentWorkspaces: true,
        workspaceOps: fake.ops,
        workspaceRoot: "/ws-root",
        workspaceSetup: ["bun install"],
        childResult: () => "child final report",
      })
      yield* h.run()
      expect(fake.calls.create[0]).toMatchObject({
        taskID: "a",
        preferred: "worktree",
        root: "/ws-root",
        setup: ["bun install"],
        directory: "/workspace",
      })
      expect(h.spawns[0]).toMatchObject({
        isolation: "worktree",
        merge: "auto",
        workspace: { path: "/ws/a", state: "ready" },
      })
      expect(h.task("a")?.workspace).toMatchObject({ path: "/ws/a", state: "active", root: "/ws-root" })
      const prompt = SchedulerPlugin.taskPrompt(h.task("a")!, [], {
        workspace: h.task("a")!.workspace!,
        isolation: "worktree",
        merge: "auto",
      })
      expect(prompt).toContain("Workspace path: /ws/a")
      expect(prompt).toContain("Branch: task/a")
      expect(prompt).toContain("Base revision: base")

      yield* h.run({
        childSessionID: h.spawns[0]!.childID,
        outcome: { type: "success" },
      })
      expect(fake.calls.finalize).toHaveLength(1)
      expect(h.verifications).toEqual([{ taskID: "a", mode: "task", directory: "/ws/a" }])
      expect(fake.calls.integrateAuto).toHaveLength(1)
      expect(fake.calls.remove).toHaveLength(1)
      expect(h.task("a")).toMatchObject({
        status: "done",
        verification: { status: "passed" },
        result: "child final report",
      })
      expect(h.task("a")?.workspace).toMatchObject({
        state: "removed",
        path: "/ws/a",
        integratedAt: 9,
        removedAt: 0,
      })
    }),
  )

  it.effect("reuses the same workspace when retrying execution or verification failures", () =>
    Effect.gen(function* () {
      const executionFailure = createFakeOps()
      const retry = makeHarness({
        graph: [graphTask("a", "pending", [], { isolation: "worktree", merge: "auto" })],
        maxAttempts: 2,
        agentWorkspaces: true,
        workspaceOps: executionFailure.ops,
      })
      yield* retry.run()
      const firstWorkspace = retry.spawns[0]!.workspace
      expect(firstWorkspace?.path).toBe("/ws/a")
      yield* retry.run({
        childSessionID: retry.spawns[0]!.childID,
        outcome: { type: "failure", reason: "boom" },
      })
      expect(retry.spawns).toHaveLength(2)
      expect(retry.spawns[1]!.workspace).toMatchObject({ path: "/ws/a", state: "ready" })
      expect(executionFailure.calls.create).toHaveLength(1)
      expect(retry.task("a")).toMatchObject({ status: "active", attempts: 2 })

      let verifyRuns = 0
      const verificationFailure = createFakeOps()
      const verify = makeHarness({
        graph: [graphTask("b", "pending", [], { isolation: "worktree", merge: "auto" })],
        maxAttempts: 2,
        agentWorkspaces: true,
        workspaceOps: verificationFailure.ops,
        verify: () => {
          verifyRuns++
          return verifyRuns === 1
            ? { status: "failed", detail: "tests failed" }
            : { status: "passed", detail: "tests passed" }
        },
      })
      yield* verify.run()
      yield* verify.run({
        childSessionID: verify.spawns[0]!.childID,
        outcome: { type: "success" },
      })
      expect(verify.spawns).toHaveLength(2)
      expect(verify.spawns[1]!.workspace).toMatchObject({ path: "/ws/b" })
      expect(verify.task("b")).toMatchObject({
        status: "active",
        attempts: 2,
        verification: { status: "failed", detail: "tests failed" },
      })
      expect(verificationFailure.calls.create).toHaveLength(1)
      yield* verify.run({
        childSessionID: verify.spawns[1]!.childID,
        outcome: { type: "success" },
      })
      expect(verify.task("b")).toMatchObject({ status: "done", verification: { status: "passed" } })
      expect(verificationFailure.calls.create).toHaveLength(1)
    }),
  )

  it.effect("notifies once for manual integration and completes after external integration", () =>
    Effect.gen(function* () {
      let integrated = false
      const fake = createFakeOps({
        isIntegrated: () => Effect.succeed(integrated),
      })
      const h = makeHarness({
        graph: [graphTask("a", "pending", [], { isolation: "worktree" })],
        agentWorkspaces: true,
        workspaceOps: fake.ops,
      })
      yield* h.run()
      yield* h.run({
        childSessionID: h.spawns[0]!.childID,
        outcome: { type: "success" },
      })
      expect(h.task("a")?.status).toBe("active")
      expect(h.task("a")?.childSessionID).toBeUndefined()
      expect(h.task("a")?.workspace).toMatchObject({ state: "verified", manualNotifiedAt: 0 })
      expect(h.task("a")?.verification).toMatchObject({ status: "passed" })
      const notices = h.wakes.filter((item) => item.reason?.includes("needs manual integration") ?? false)
      expect(notices).toHaveLength(1)
      expect(notices[0]!.reason).toContain("/ws/a")
      expect(notices[0]!.reason).toContain("task/a")

      yield* h.run()
      expect(h.task("a")?.status).toBe("active")
      expect(h.spawns).toHaveLength(1)
      expect(h.wakes.filter((item) => item.reason?.includes("needs manual integration") ?? false)).toHaveLength(1)

      integrated = true
      yield* h.run()
      expect(h.task("a")).toMatchObject({ status: "done", verification: { status: "passed" } })
      expect(h.task("a")?.workspace).toMatchObject({ state: "removed", path: "/ws/a" })
      expect(h.spawns).toHaveLength(1)
      expect(h.verifications).toHaveLength(1)
      expect(fake.calls.remove).toHaveLength(1)
    }),
  )

  it.effect("waits on target-dirty and retries integration without spawning the task again", () =>
    Effect.gen(function* () {
      let attempts = 0
      const fake = createFakeOps({
        integrateAuto: (input) => {
          attempts++
          if (attempts === 1)
            return Effect.fail({ code: "target-dirty", reason: "Target working tree has uncommitted changes" })
          return Effect.succeed({
            workspace: {
              ...input.workspace,
              state: "integrated" as const,
              integratedAt: 7,
              resultRevision: "res",
            },
            integrated: true,
            alreadyIntegrated: false,
          })
        },
      })
      const h = makeHarness({
        graph: [graphTask("a", "pending", [], { isolation: "worktree", merge: "auto" })],
        agentWorkspaces: true,
        workspaceOps: fake.ops,
      })
      yield* h.run()
      yield* h.run({
        childSessionID: h.spawns[0]!.childID,
        outcome: { type: "success" },
      })
      expect(h.task("a")?.status).toBe("active")
      expect(h.task("a")?.childSessionID).toBeUndefined()
      expect(h.task("a")?.deadlineAt).toBeUndefined()
      expect(h.task("a")?.workspace).toMatchObject({ state: "verified" })
      expect(h.spawns).toHaveLength(1)
      expect(fake.calls.integrateAuto).toHaveLength(1)

      yield* h.run()
      expect(h.task("a")).toMatchObject({ status: "done", verification: { status: "passed" } })
      expect(h.task("a")?.workspace).toMatchObject({ state: "removed", path: "/ws/a" })
      expect(fake.calls.integrateAuto).toHaveLength(2)
      expect(h.spawns).toHaveLength(1)
    }),
  )

  it.effect("blocks on an integration conflict, keeps the workspace, and reports conflict files", () =>
    Effect.gen(function* () {
      const fake = createFakeOps({
        integrateAuto: () =>
          Effect.fail({
            code: "conflict",
            reason: "Merging task workspace ws-a conflicted in 1 file(s)",
            conflictFiles: ["README.md"],
          }),
      })
      const h = makeHarness({
        graph: [graphTask("a", "pending", [], { isolation: "worktree", merge: "auto" })],
        agentWorkspaces: true,
        workspaceOps: fake.ops,
      })
      yield* h.run()
      yield* h.run({
        childSessionID: h.spawns[0]!.childID,
        outcome: { type: "success" },
      })
      expect(h.task("a")).toMatchObject({
        status: "blocked",
        workspace: {
          state: "conflict",
          path: "/ws/a",
          conflictFiles: ["README.md"],
        },
      })
      expect(h.task("a")?.reason).toContain("README.md")
      expect(fake.calls.remove).toHaveLength(0)
      expect(h.spawns).toHaveLength(1)
    }),
  )

  it.effect("distinguishes deterministic workspace preflight failures from transient setup failures", () =>
    Effect.gen(function* () {
      const unsupported = createFakeOps({
        create: () => Effect.fail({ code: "unsupported-vcs", reason: "Mercurial repositories are not supported" }),
      })
      const blocked = makeHarness({
        graph: [graphTask("a", "pending", [], { isolation: "worktree" })],
        maxAttempts: 3,
        agentWorkspaces: true,
        workspaceOps: unsupported.ops,
      })
      yield* blocked.run()
      expect(blocked.spawns).toHaveLength(0)
      expect(blocked.task("a")).toMatchObject({ status: "blocked" })
      expect(blocked.task("a")?.reason).toContain("preflight failed")
      expect(blocked.task("a")?.reason).toContain("unsupported-vcs")
      expect(unsupported.calls.create).toHaveLength(1)

      const setup = createFakeOps({
        create: () => Effect.fail({ code: "setup-failed", reason: "Setup command exited with status 7" }),
      })
      const retried = makeHarness({
        graph: [graphTask("b", "pending", [], { isolation: "worktree" })],
        maxAttempts: 2,
        agentWorkspaces: true,
        workspaceOps: setup.ops,
      })
      yield* retried.run()
      expect(retried.spawns).toHaveLength(0)
      expect(retried.task("b")).toMatchObject({ status: "pending", attempts: 1 })
      expect(retried.task("b")?.workspace).toBeUndefined()
      yield* retried.run()
      expect(retried.task("b")).toMatchObject({ status: "blocked", attempts: 2 })
      expect(retried.task("b")?.reason).toContain("setup failed")
      expect(setup.calls.create).toHaveLength(2)
    }),
  )

  it.effect("bases dependent workspaces on the parent state after predecessor integration", () =>
    Effect.gen(function* () {
      let head = "base"
      const fake = createFakeOps({
        create: (input) => Effect.succeed(fakeWorkspace({ ...input, baseRevision: head })),
        integrateAuto: (input) =>
          Effect.gen(function* () {
            if (input.workspace.taskID === "a") head = "after-a"
            return {
              workspace: {
                ...input.workspace,
                state: "integrated" as const,
                integratedAt: 5,
                resultRevision: `integrated-${input.workspace.taskID}`,
              },
              integrated: true,
              alreadyIntegrated: false,
            }
          }),
      })
      const h = makeHarness({
        graph: [
          graphTask("a", "pending", [], { isolation: "worktree", merge: "auto" }),
          graphTask("b", "pending", ["a"], { isolation: "worktree", merge: "auto" }),
        ],
        maxConcurrent: 2,
        agentWorkspaces: true,
        workspaceOps: fake.ops,
      })
      yield* h.run()
      expect(h.spawns.map((item) => item.taskID)).toEqual(["a"])
      expect(h.spawns[0]!.workspace?.baseRevision).toBe("base")
      yield* h.run({
        childSessionID: h.spawns[0]!.childID,
        outcome: { type: "success" },
      })
      expect(h.spawns.map((item) => item.taskID)).toEqual(["a", "b"])
      expect(h.spawns[1]!.workspace).toMatchObject({ path: "/ws/b", baseRevision: "after-a" })
      expect(fake.calls.create.map((input) => input.taskID)).toEqual(["a", "b"])
      expect(fake.calls.integrateAuto.map((input) => input.workspace.taskID)).toEqual(["a"])
    }),
  )

  it.effect("cleans up expired failed workspaces and owned orphan workspaces only", () =>
    Effect.gen(function* () {
      const ttl = createFakeOps()
      const failed = {
        ...graphTask("a", "blocked"),
        attempts: 1,
        reason: "failed",
        workspace: {
          kind: "git-worktree" as const,
          state: "failed" as const,
          path: "/ws/a",
          name: "ws-a",
          root: "/ws",
          repository: "/workspace",
          taskID: "a",
          createdAt: 1,
          updatedAt: 1,
        },
      }
      const expired = makeHarness({
        graph: [graphTask("a", "blocked")],
        state: { tasks: [failed], updatedAt: 1 },
        agentWorkspaces: true,
        workspaceOps: ttl.ops,
        workspaceTtlMs: 1_000,
      })
      expired.advance(1_001)
      yield* expired.run()
      expect(ttl.calls.remove).toHaveLength(1)
      expect(ttl.calls.remove[0]!.workspace.path).toBe("/ws/a")
      expect(expired.task("a")?.workspace).toMatchObject({
        state: "removed",
        reason: "Workspace removed after TTL",
        removedAt: 1_001,
      })

      const entries = (owned: boolean, pathValue: string, name: string) => ({
        kind: "git-worktree" as const,
        path: AbsolutePath.make(pathValue),
        name,
        root: AbsolutePath.make("/ws"),
        repository: AbsolutePath.make("/workspace"),
        owned,
        exists: false,
        orphan: true,
        taskID: name,
        createdAt: new Date(1).toISOString(),
        updatedAt: new Date(1).toISOString(),
      })
      const orphan = createFakeOps({
        inspect: () =>
          Effect.succeed([
            entries(true, "/ws/orphan", "orphan"),
            entries(false, "/ws/foreign", "foreign"),
          ]),
      })
      const cleanup = makeHarness({
        graph: [],
        agentWorkspaces: true,
        workspaceOps: orphan.ops,
      })
      yield* cleanup.tick("recovery")
      expect(orphan.calls.remove).toHaveLength(1)
      expect(orphan.calls.remove[0]!.workspace.path).toBe("/ws/orphan")
    }),
  )

  it.effect("reconciles a missing active workspace on recovery by blocking the task", () =>
    Effect.gen(function* () {
      const fake = createFakeOps()
      const childID = Session.ID.make("ses_missing_workspace_child")
      const active = {
        ...graphTask("a", "active"),
        attempts: 1,
        childSessionID: childID,
        startedAt: 1,
        workspace: {
          kind: "git-worktree" as const,
          state: "active" as const,
          path: "/ws/missing",
          name: "ws-missing",
          root: "/ws",
          repository: "/workspace",
          taskID: "a",
          createdAt: 1,
          updatedAt: 1,
        },
      }
      const h = makeHarness({
        graph: [graphTask("a", "active")],
        state: { tasks: [active], updatedAt: 1 },
        agentWorkspaces: true,
        workspaceOps: fake.ops,
      })
      yield* h.tick("recovery")
      expect(h.interrupts).toEqual([childID])
      expect(h.task("a")).toMatchObject({
        status: "blocked",
        workspace: { state: "failed", path: "/ws/missing" },
      })
      expect(h.task("a")?.reason).toContain("missing")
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
    const messages: Array<Record<string, unknown>> = []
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
    ).pipe(
      Effect.provide(Flag.testLayer([], { overrides: options.overrides })),
      Effect.provideService(KV.Service, kv),
      Effect.provideService(Session.Service, {
        messages: () => Effect.succeed(messages) as never,
        inbox: () => Effect.succeed([]) as never,
      } as never),
      Effect.provideService(SessionContext.Service, { replay: () => Effect.succeed([]) } as never),
      Effect.provideService(Database.Service, {
        db: {
          select: () => ({
            from: () => ({
              where: () => ({
                limit: () => ({ get: () => Effect.succeed(undefined) }),
              }),
            }),
          }),
        },
      } as never),
    )
    yield* Effect.yieldNow
    const goal = () => Option.getOrUndefined(decodeGoal(goalStored.get(`session:${parentID}`)))
    const setScheduler = (state: TaskScheduler.State) =>
      PluginHost.storage(kv, SchedulerPlugin.PLUGIN_ID).set(Scheduler.key(parentID), Scheduler.encodeState(state))
    if (options.schedulerState !== undefined) yield* setScheduler(options.schedulerState)
    goalStored.set(
      `session:${parentID}`,
      Goal.State.make({
        id: "goal_1",
        objective: "Ship the feature",
        status: "active",
        rounds: 0,
        maxRounds: 20,
        boot: boot(),
        orchestration: true,
        updatedAt: 1,
      }),
    )
    messages.push({
      id: "msg_prompt",
      sessionID: parentID,
      type: "user",
      text: "Ship the feature",
      metadata: { goalID: "goal_1" },
    })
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
        overrides: "task-graph",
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
        overrides: "task-graph",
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
        overrides: "task-graph",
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
        overrides: "task-graph",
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
        overrides: "task-graph",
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

  it.effect("keeps the goal open for verified, conflicted, or failed workspaces and completes once integrated", () =>
    Effect.gen(function* () {
      const workspace = (state: TaskScheduler.Workspace["state"], extra: Partial<TaskScheduler.Workspace> = {}) => ({
        kind: "git-worktree" as const,
        state,
        path: "/ws/a",
        name: "ws-a",
        root: "/ws",
        repository: "/workspace",
        taskID: "a",
        createdAt: 1,
        updatedAt: 2,
        ...extra,
      })
      const verified = yield* runGoal({
        overrides: "task-graph",
        schedulerState: {
          tasks: [
            {
              ...graphTask("a", "done"),
              attempts: 1,
              verification: { status: "passed", at: 5 },
              workspace: workspace("verified"),
            },
          ],
          updatedAt: 6,
        },
      })
      yield* verified.idle()
      expect(verified.judged).toEqual([])
      expect(verified.goal()).toMatchObject({ status: "active" })

      const conflict = yield* runGoal({
        overrides: "task-graph",
        schedulerState: {
          tasks: [
            {
              ...graphTask("a", "blocked"),
              attempts: 1,
              reason: "Merge conflicted: README.md",
              verification: { status: "passed", at: 5 },
              workspace: workspace("conflict", { conflictFiles: ["README.md"], reason: "conflict" }),
            },
          ],
          updatedAt: 6,
        },
      })
      yield* conflict.idle()
      expect(conflict.judged).toEqual([])
      expect(conflict.goal()).toMatchObject({ status: "active" })

      const failed = yield* runGoal({
        overrides: "task-graph",
        schedulerState: {
          tasks: [
            {
              ...graphTask("a", "blocked"),
              attempts: 2,
              reason: "failed",
              verification: { status: "passed", at: 5 },
              workspace: workspace("failed"),
            },
          ],
          updatedAt: 6,
        },
      })
      yield* failed.idle()
      expect(failed.judged).toEqual([])
      expect(failed.goal()).toMatchObject({ status: "active" })

      const integrated = yield* runGoal({
        overrides: "task-graph",
        schedulerState: {
          tasks: [
            {
              ...graphTask("a", "done"),
              attempts: 1,
              verification: { status: "passed", at: 5 },
              workspace: workspace("removed", { integratedAt: 5, removedAt: 6 }),
            },
          ],
          updatedAt: 6,
        },
      })
      yield* integrated.idle()
      expect(integrated.judged).toEqual([])
      expect(integrated.goal()).toMatchObject({
        status: "complete",
        reason: "The task is done and verified.",
      })
    }),
  )

  it.effect("falls back to the judge for unverified done tasks and empty scheduler graphs", () =>
    Effect.gen(function* () {
      const unverified = yield* runGoal({
        overrides: "task-graph",
        schedulerState: {
          tasks: [{ ...graphTask("a", "done"), attempts: 1 }],
          updatedAt: 1,
        },
      })
      yield* unverified.idle()
      expect(unverified.judged).toHaveLength(1)
      expect(unverified.goal()).toMatchObject({ status: "complete", reason: "All tasks are done." })

      const empty = yield* runGoal({
        overrides: "task-graph",
        schedulerState: { tasks: [], updatedAt: 1 },
      })
      yield* empty.idle()
      expect(empty.judged).toHaveLength(1)
      expect(empty.synthetic.some((message) => message.text.includes("No task graph has been declared yet"))).toBe(true)
    }),
  )
})

describe("SchedulerPlugin.verificationOutcome", () => {
  test("keeps summary plus head and tail of long output", () => {
    const outcome = SchedulerPlugin.verificationOutcome({
      tests: "passed",
      typecheck: "passed",
      output: `head-marker\n${"x".repeat(3_000)}\ntail-marker`,
    })
    expect(outcome.status).toBe("passed")
    expect(outcome.detail).toContain("tests: passed, typecheck: passed")
    expect(outcome.detail).toContain("head-marker")
    expect(outcome.detail).toContain("tail-marker")
    expect(outcome.detail).toContain("\n…\n")
    expect(outcome.detail?.length).toBeLessThanOrEqual(2_000)
  })

  test("keeps failing test output before a long passing typecheck tail", () => {
    const failing = `FAILING TEST: expected 1 to equal 2\n${"f".repeat(3_000)}`
    const passing = `${"t".repeat(3_000)}\nTYPECHECK PASSED TAIL`
    const outcome = SchedulerPlugin.verificationOutcome({
      tests: "failed",
      typecheck: "passed",
      output: [failing, passing].join("\n"),
    })
    expect(outcome.status).toBe("failed")
    expect(outcome.detail).toContain("tests: failed, typecheck: passed")
    expect(outcome.detail).toContain("FAILING TEST: expected 1 to equal 2")
    expect(outcome.detail).toContain("TYPECHECK PASSED TAIL")
    expect(outcome.detail!.indexOf("FAILING TEST")).toBeLessThan(outcome.detail!.indexOf("TYPECHECK PASSED TAIL"))

    const prompt = SchedulerPlugin.taskPrompt(
      {
        ...graphTask("a", "pending"),
        attempts: 1,
        verification: { status: "failed", at: 1, detail: outcome.detail },
      },
      [],
    )
    expect(prompt).toContain("Previous verification failed: tests: failed, typecheck: passed")
    expect(prompt).toContain("FAILING TEST: expected 1 to equal 2")
  })

  test("keeps passed and skipped classification unchanged", () => {
    const passed = SchedulerPlugin.verificationOutcome({
      tests: "passed",
      typecheck: "passed",
      output: "all good",
    })
    expect(passed).toEqual({ status: "passed", detail: "tests: passed, typecheck: passed\nall good" })

    const skipped = SchedulerPlugin.verificationOutcome({ tests: "no_tests", typecheck: "skipped" })
    expect(skipped).toEqual({ status: "skipped", detail: "tests: no_tests, typecheck: skipped" })

    const typecheckFailed = SchedulerPlugin.verificationOutcome({ tests: "passed", typecheck: "failed" })
    expect(typecheckFailed.status).toBe("failed")
  })
})
