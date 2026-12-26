import { describe, expect, test } from "bun:test"
import { Scheduler } from "@opencode/core/scheduler"
import { Session } from "@opencode/schema/session"
import { TaskGraph } from "@opencode/schema/task-graph"
import { TaskScheduler } from "@opencode/schema/task-scheduler"

const child = Session.ID.make("ses_child")
const otherChild = Session.ID.make("ses_child_b")

type GraphTaskMetadata = Partial<
  Pick<
    TaskGraph.Task,
    | "agent"
    | "profile"
    | "tier"
    | "model"
    | "paths"
    | "acceptance"
    | "verify"
    | "priority"
    | "isolation"
    | "merge"
  >
>

function graphTask(
  id: string,
  status: TaskGraph.Status = "pending",
  dependsOn: string[] = [],
  metadata: GraphTaskMetadata = {},
): TaskGraph.Task {
  return { id, title: `Task ${id}`, status, dependsOn, ...metadata }
}

function started(result: Scheduler.StartResult): TaskScheduler.State {
  if (!result.ok) throw new Error(`start rejected: ${result.reason}`)
  return result.state
}

function settled(result: Scheduler.SettleResult) {
  if (!result.ok) throw new Error(`settle rejected: ${result.reason}`)
  return result
}

function findTask(state: TaskScheduler.State, id: string): TaskScheduler.Task {
  const task = state.tasks.find((item) => item.id === id)
  if (!task) throw new Error(`missing task ${id}`)
  return task
}

describe("Scheduler state", () => {
  test("empty returns no tasks at the given time", () => {
    expect(Scheduler.empty(42)).toEqual({ tasks: [], updatedAt: 42 })
  })

  test("fromGraph initializes new tasks with zero attempts and graph fields", () => {
    const state = Scheduler.fromGraph(
      [graphTask("a"), graphTask("b", "done", ["a"]), graphTask("c", "blocked", [])],
      undefined,
      100,
    )
    expect(state.updatedAt).toBe(100)
    expect(state.tasks.map((task) => [task.id, task.status, task.dependsOn, task.attempts])).toEqual([
      ["a", "pending", [], 0],
      ["b", "done", ["a"], 0],
      ["c", "blocked", [], 0],
    ])
  })

  test("fromGraph refreshes structural fields while preserving runtime metadata and drops removed tasks", () => {
    const previous: TaskScheduler.State = {
      tasks: [
        {
          id: "a",
          title: "Old title",
          status: "active",
          dependsOn: [],
          attempts: 2,
          childSessionID: child,
          startedAt: 110,
          deadlineAt: 610,
          verification: { status: "failed", at: 150, detail: "nope" },
        },
        { ...graphTask("b"), attempts: 0 },
      ],
      updatedAt: 150,
    }
    const state = Scheduler.fromGraph(
      [
        {
          id: "a",
          title: "New title",
          status: "active",
          dependsOn: [],
          bookmark: "task/a",
          change: "change-a",
          reason: "running",
        },
        graphTask("c", "pending", ["a"]),
      ],
      previous,
      200,
    )
    expect(state.updatedAt).toBe(200)
    expect(state.tasks.map((task) => task.id)).toEqual(["a", "c"])
    expect(findTask(state, "a")).toEqual({
      id: "a",
      title: "New title",
      status: "active",
      dependsOn: [],
      bookmark: "task/a",
      change: "change-a",
      reason: "running",
      attempts: 2,
      childSessionID: child,
      startedAt: 110,
      deadlineAt: 610,
      verification: { status: "failed", at: 150, detail: "nope" },
    })
    expect(findTask(state, "c")).toMatchObject({ status: "pending", dependsOn: ["a"], attempts: 0 })
    expect(findTask(state, "c").childSessionID).toBeUndefined()
    expect(findTask(state, "c").verification).toBeUndefined()
  })

  test("fromGraph clears execution fields when a task becomes non-active but keeps attempts and verification", () => {
    const previous: TaskScheduler.State = {
      tasks: [
        {
          id: "a",
          title: "Task a",
          status: "active",
          dependsOn: [],
          attempts: 2,
          childSessionID: child,
          startedAt: 10,
          deadlineAt: 20,
          verification: { status: "failed", at: 5, detail: "old" },
        },
      ],
      updatedAt: 20,
    }
    const state = Scheduler.fromGraph(
      [{ id: "a", title: "Task a", status: "blocked", dependsOn: [], reason: "Needs input" }],
      previous,
      30,
    )
    const task = findTask(state, "a")
    expect(task).toEqual({
      id: "a",
      title: "Task a",
      status: "blocked",
      dependsOn: [],
      reason: "Needs input",
      attempts: 2,
      verification: { status: "failed", at: 5, detail: "old" },
    })
  })

  test("fromGraph preserves workspace metadata and drops it for removed or re-added tasks", () => {
    const workspace = {
      kind: "git-worktree" as const,
      state: "ready" as const,
      path: "../worktrees/task-a",
      name: "task-a",
      branch: "task/a",
      baseRevision: "abc123",
      createdAt: 10,
      updatedAt: 15,
    }
    const previous: TaskScheduler.State = {
      tasks: [{ ...graphTask("a", "active"), attempts: 1, workspace }],
      updatedAt: 15,
    }
    const synced = Scheduler.fromGraph([graphTask("a", "active")], previous, 20)
    expect(findTask(synced, "a").workspace).toEqual(workspace)
    expect(findTask(synced, "a").attempts).toBe(1)

    const removed = Scheduler.fromGraph([], previous, 30)
    expect(removed.tasks).toEqual([])
    const readded = Scheduler.fromGraph([graphTask("a")], removed, 40)
    expect(findTask(readded, "a").workspace).toBeUndefined()
  })

  test("recordWorkspace sets and clears workspace metadata and updates timestamps", () => {
    const state: TaskScheduler.State = {
      tasks: [{ ...graphTask("a"), attempts: 0 }],
      updatedAt: 5,
    }
    const workspace = {
      kind: "jj-workspace" as const,
      state: "creating" as const,
      path: "../workspaces/task-a",
      bookmark: "task/a",
      createdAt: 10,
      updatedAt: 10,
    }
    const recorded = Scheduler.recordWorkspace(state, "a", workspace, 25)
    expect(findTask(recorded, "a").workspace).toEqual(workspace)
    expect(recorded.updatedAt).toBe(25)
    expect(findTask(state, "a").workspace).toBeUndefined()

    const kept = Scheduler.recordWorkspace(recorded, "missing", workspace, 30)
    expect(kept).toBe(recorded)

    const cleared = Scheduler.recordWorkspace(recorded, "a", undefined, 35)
    expect(findTask(cleared, "a").workspace).toBeUndefined()
    expect(findTask(cleared, "a")).toEqual({ ...graphTask("a"), attempts: 0 })
    expect(cleared.updatedAt).toBe(35)
  })

  test("fromGraph treats a re-added task as new after it was removed", () => {
    const previous: TaskScheduler.State = {
      tasks: [
        {
          id: "a",
          title: "Task a",
          status: "active",
          dependsOn: [],
          attempts: 2,
          childSessionID: child,
          startedAt: 10,
          deadlineAt: 20,
          verification: { status: "passed", at: 5 },
        },
      ],
      updatedAt: 20,
    }
    const removed = Scheduler.fromGraph([], previous, 30)
    expect(removed.tasks).toEqual([])
    const readded = Scheduler.fromGraph([graphTask("a")], removed, 40)
    expect(findTask(readded, "a")).toEqual({
      id: "a",
      title: "Task a",
      status: "pending",
      dependsOn: [],
      attempts: 0,
    })
  })

  test("fromGraph refreshes structural metadata and preserves runtime handoff metadata", () => {
    const previous: TaskScheduler.State = {
      tasks: [
        {
          id: "a",
          title: "Task a",
          status: "done",
          dependsOn: [],
          attempts: 2,
          verification: { status: "passed", at: 10 },
          result: "old result",
          resultAt: 10,
          lastFailure: { kind: "execution", reason: "boom" },
        },
      ],
      updatedAt: 10,
    }
    const state = Scheduler.fromGraph(
      [
        graphTask("a", "done", [], {
          agent: "general",
          profile: "implementation",
          tier: "small",
          model: "openai/gpt-5#high",
          paths: ["src", "test"],
          acceptance: "Tests pass",
          verify: "task",
          priority: "high",
        }),
      ],
      previous,
      20,
    )
    expect(findTask(state, "a")).toEqual({
      id: "a",
      title: "Task a",
      status: "done",
      dependsOn: [],
      agent: "general",
      profile: "implementation",
      tier: "small",
      model: "openai/gpt-5#high",
      paths: ["src", "test"],
      acceptance: "Tests pass",
      verify: "task",
      priority: "high",
      attempts: 2,
      verification: { status: "passed", at: 10 },
      result: "old result",
      resultAt: 10,
      lastFailure: { kind: "execution", reason: "boom" },
    })
  })

  test("adoptGraph with trustModelDone false requires scheduler verification for done tasks", () => {
    const trusted = Scheduler.fromGraph([graphTask("a", "done")], undefined, 10)
    expect(findTask(trusted, "a").status).toBe("done")
    expect(findTask(Scheduler.adoptGraph([graphTask("a", "done")], undefined, 10), "a").status).toBe("done")

    const untrusted = Scheduler.adoptGraph([graphTask("a", "done")], undefined, 10, { trustModelDone: false })
    expect(findTask(untrusted, "a")).toMatchObject({ status: "pending", attempts: 0 })
    expect(
      findTask(Scheduler.fromGraph([graphTask("a", "done")], undefined, 10, { trustModelDone: false }), "a").status,
    ).toBe("pending")

    const previous: TaskScheduler.State = {
      tasks: [
        {
          id: "verifiedDone",
          title: "Task verifiedDone",
          status: "done",
          dependsOn: [],
          attempts: 1,
          verification: { status: "passed", at: 5 },
          result: "ok",
          resultAt: 5,
        },
        {
          id: "active",
          title: "Task active",
          status: "active",
          dependsOn: [],
          attempts: 1,
          childSessionID: child,
          startedAt: 8,
          deadlineAt: 20,
        },
        {
          id: "failed",
          title: "Task failed",
          status: "pending",
          dependsOn: [],
          attempts: 1,
          verification: { status: "failed", at: 6, detail: "no" },
        },
        {
          id: "skipped",
          title: "Task skipped",
          status: "done",
          dependsOn: [],
          attempts: 1,
          verification: { status: "skipped", at: 7 },
        },
      ],
      updatedAt: 8,
    }
    const adopted = Scheduler.adoptGraph(
      [
        graphTask("verifiedDone", "pending"),
        graphTask("active", "done"),
        graphTask("failed", "done"),
        graphTask("skipped", "done"),
      ],
      previous,
      25,
      { trustModelDone: false },
    )
    expect(findTask(adopted, "verifiedDone")).toMatchObject({
      status: "done",
      verification: { status: "passed", at: 5 },
      result: "ok",
      resultAt: 5,
    })
    expect(findTask(adopted, "active")).toMatchObject({
      status: "active",
      childSessionID: child,
      startedAt: 8,
      deadlineAt: 20,
    })
    expect(findTask(adopted, "failed")).toMatchObject({
      status: "pending",
      verification: { status: "failed", at: 6, detail: "no" },
    })
    expect(findTask(adopted, "skipped").status).toBe("done")
  })

  test("adoptGraph keeps a done task done and non-runnable when re-declared pending", () => {
    const previous: TaskScheduler.State = {
      tasks: [
        {
          ...graphTask("done", "done"),
          attempts: 1,
          verification: { status: "passed", at: 5, detail: "ok" },
        },
      ],
      updatedAt: 5,
    }
    const adopted = Scheduler.adoptGraph(
      [graphTask("done", "pending"), graphTask("next", "pending", ["done"])],
      previous,
      10,
      { trustModelDone: false },
    )
    expect(findTask(adopted, "done")).toMatchObject({
      status: "done",
      attempts: 1,
      verification: { status: "passed", at: 5, detail: "ok" },
    })
    expect(Scheduler.ready(adopted, 10).map((task) => task.id)).toEqual(["next"])
    expect(Scheduler.start(adopted, "done", child, 20).ok).toBe(false)
  })

  test("adoptGraph keeps cancelled terminal and lets explicit cancellation win", () => {
    const previous: TaskScheduler.State = {
      tasks: [
        { ...graphTask("cancelled", "cancelled"), attempts: 2 },
        {
          ...graphTask("done", "done"),
          attempts: 1,
          verification: { status: "passed", at: 5, detail: "ok" },
        },
        {
          ...graphTask("active", "active"),
          attempts: 1,
          childSessionID: child,
          startedAt: 1,
        },
      ],
      updatedAt: 5,
    }
    const adopted = Scheduler.adoptGraph(
      [
        graphTask("cancelled", "pending"),
        graphTask("done", "cancelled"),
        graphTask("active", "cancelled"),
      ],
      previous,
      10,
      { trustModelDone: false },
    )
    expect(findTask(adopted, "cancelled")).toMatchObject({ status: "cancelled", attempts: 2 })
    expect(findTask(adopted, "done")).toMatchObject({
      status: "cancelled",
      attempts: 1,
      verification: { status: "passed", at: 5, detail: "ok" },
    })
    expect(findTask(adopted, "active")).toMatchObject({ status: "cancelled", attempts: 1 })
    expect(findTask(adopted, "active").childSessionID).toBeUndefined()

    const stillCancelled = Scheduler.adoptGraph([graphTask("cancelled", "done")], adopted, 20, {
      trustModelDone: false,
    })
    expect(findTask(stillCancelled, "cancelled")).toMatchObject({ status: "cancelled", attempts: 2 })
  })
})

describe("Scheduler readiness", () => {
  test("ready resolves dependencies, uses stable order, and respects maxConcurrent slots", () => {
    const state = Scheduler.fromGraph(
      [
        graphTask("a"),
        graphTask("b", "pending", ["a"]),
        graphTask("c"),
        graphTask("d", "done"),
        graphTask("e", "pending", ["d"]),
        graphTask("f", "blocked"),
        graphTask("g", "cancelled"),
        graphTask("h", "done"),
      ],
      undefined,
      1,
    )
    expect(Scheduler.ready(state, 10).map((task) => task.id)).toEqual(["a", "c", "e"])
    expect(Scheduler.ready(state, 1).map((task) => task.id)).toEqual(["a"])
    expect(Scheduler.ready(state, 2).map((task) => task.id)).toEqual(["a", "c"])
    expect(Scheduler.ready(state, 0)).toEqual([])
  })

  test("ready counts active tasks against the concurrency cap", () => {
    const state = Scheduler.fromGraph(
      [graphTask("a", "active"), graphTask("b"), graphTask("c")],
      undefined,
      1,
    )
    expect(Scheduler.ready(state, 1)).toEqual([])
    expect(Scheduler.ready(state, 2).map((task) => task.id)).toEqual(["b"])
    expect(Scheduler.ready(state, 3).map((task) => task.id)).toEqual(["b", "c"])
  })

  test("ready excludes missing, self, cyclic, and transitively invalid dependencies", () => {
    const state = Scheduler.fromGraph(
      [
        graphTask("missing", "pending", ["ghost"]),
        graphTask("self", "pending", ["self"]),
        graphTask("cycleA", "pending", ["cycleB"]),
        graphTask("cycleB", "pending", ["cycleA"]),
        graphTask("dependent", "pending", ["cycleA"]),
        graphTask("ok"),
      ],
      undefined,
      1,
    )
    expect(Scheduler.ready(state, 10).map((task) => task.id)).toEqual(["ok"])
  })

  test("violations reports missing dependencies and cycles", () => {
    const state = Scheduler.fromGraph(
      [
        graphTask("missing", "pending", ["ghost"]),
        graphTask("self", "pending", ["self"]),
        graphTask("cycleA", "pending", ["cycleB"]),
        graphTask("cycleB", "pending", ["cycleA"]),
        graphTask("dependent", "pending", ["cycleA"]),
      ],
      undefined,
      1,
    )
    const issues = Scheduler.violations(state)
    expect(issues).toContainEqual({ kind: "missing-dependency", taskID: "missing", dependency: "ghost" })
    expect(issues.filter((issue) => issue.kind === "cycle")).toEqual([
      { kind: "cycle", taskIDs: ["self"] },
      { kind: "cycle", taskIDs: ["cycleA", "cycleB"] },
    ])
  })

  test("violations reports active and done tasks with unsatisfied dependencies and over-concurrency", () => {
    const state = Scheduler.fromGraph(
      [graphTask("a"), graphTask("b", "active", ["a"]), graphTask("c", "done", ["a"])],
      undefined,
      1,
    )
    expect(Scheduler.violations(state)).toEqual([
      { kind: "unsatisfied-dependency", taskID: "b", dependency: "a", status: "pending" },
      { kind: "unsatisfied-dependency", taskID: "c", dependency: "a", status: "pending" },
    ])
    expect(Scheduler.violations(state, 1)).toEqual([
      { kind: "unsatisfied-dependency", taskID: "b", dependency: "a", status: "pending" },
      { kind: "unsatisfied-dependency", taskID: "c", dependency: "a", status: "pending" },
    ])
    expect(Scheduler.violations(state, 0)).toEqual([
      { kind: "unsatisfied-dependency", taskID: "b", dependency: "a", status: "pending" },
      { kind: "unsatisfied-dependency", taskID: "c", dependency: "a", status: "pending" },
      { kind: "over-concurrency", active: 1, maxConcurrent: 0 },
    ])
  })

  test("ready orders by priority and keeps input order for ties", () => {
    const state = Scheduler.fromGraph(
      [
        graphTask("normal1"),
        graphTask("low1", "pending", [], { priority: "low" }),
        graphTask("high1", "pending", [], { priority: "high" }),
        graphTask("normal2", "pending", [], { priority: "normal" }),
        graphTask("high2", "pending", [], { priority: "high" }),
      ],
      undefined,
      1,
    )
    expect(Scheduler.ready(state, 10).map((task) => task.id)).toEqual([
      "high1",
      "high2",
      "normal1",
      "normal2",
      "low1",
    ])
    expect(Scheduler.ready(state, 2).map((task) => task.id)).toEqual(["high1", "high2"])
    expect(Scheduler.ready(state, 3).map((task) => task.id)).toEqual(["high1", "high2", "normal1"])
  })

  test("ready blocks path conflicts with active tasks and within the same batch", () => {
    const active = Scheduler.fromGraph(
      [
        graphTask("active", "active", [], { paths: ["src/core"] }),
        graphTask("child", "pending", [], { paths: ["./src/core/task.ts"] }),
        graphTask("sibling", "pending", [], { paths: ["src/core2/x.ts"] }),
        graphTask("other", "pending", [], { paths: ["test"] }),
        graphTask("pathless"),
      ],
      undefined,
      1,
    )
    expect(Scheduler.ready(active, 10).map((task) => task.id)).toEqual(["sibling", "other", "pathless"])

    const sameBatch = Scheduler.fromGraph(
      [
        graphTask("a", "pending", [], { paths: ["src"] }),
        graphTask("b", "pending", [], { paths: ["src/a.ts"] }),
        graphTask("c", "pending", [], { paths: ["test"] }),
        graphTask("d", "pending", [], { paths: ["src/b.ts"] }),
      ],
      undefined,
      1,
    )
    expect(Scheduler.ready(sameBatch, 10).map((task) => task.id)).toEqual(["a", "c"])

    const prioritized = Scheduler.fromGraph(
      [
        graphTask("a", "pending", [], { paths: ["src"] }),
        graphTask("b", "pending", [], { paths: ["src/a.ts"], priority: "high" }),
        graphTask("c", "pending", [], { paths: ["test"] }),
      ],
      undefined,
      1,
    )
    expect(Scheduler.ready(prioritized, 10).map((task) => task.id)).toEqual(["b", "c"])
  })

  test("allowParallelWithoutPaths controls whether pathless tasks can overlap", () => {
    const state = Scheduler.fromGraph(
      [graphTask("less"), graphTask("scoped", "pending", [], { paths: ["src"] }), graphTask("scoped2", "pending", [], { paths: ["test"] })],
      undefined,
      1,
    )
    expect(Scheduler.ready(state, 10).map((task) => task.id)).toEqual(["less", "scoped", "scoped2"])
    expect(Scheduler.ready(state, 10, { allowParallelWithoutPaths: false }).map((task) => task.id)).toEqual(["less"])

    const active = Scheduler.fromGraph(
      [graphTask("active", "active"), graphTask("pending", "pending", [], { paths: ["src"] })],
      undefined,
      1,
    )
    expect(Scheduler.ready(active, 2).map((task) => task.id)).toEqual(["pending"])
    expect(Scheduler.ready(active, 2, { allowParallelWithoutPaths: false })).toEqual([])
  })

  test("ready allows overlapping paths for isolated tasks but serializes shared conflicts", () => {
    const isolated = (task: TaskScheduler.Task) => task.isolation === "worktree" || task.isolation === "jj"
    const sameBatch = Scheduler.fromGraph(
      [
        graphTask("a", "pending", [], { paths: ["src"], isolation: "worktree" }),
        graphTask("b", "pending", [], { paths: ["src/a.ts"], isolation: "jj" }),
        graphTask("c", "pending", [], { paths: ["test"] }),
      ],
      undefined,
      1,
    )
    expect(Scheduler.ready(sameBatch, 10, { isolated }).map((task) => task.id)).toEqual(["a", "b", "c"])
    expect(Scheduler.ready(sameBatch, 10).map((task) => task.id)).toEqual(["a", "c"])

    const active = Scheduler.fromGraph(
      [
        graphTask("active", "active", [], { paths: ["src"], isolation: "worktree" }),
        graphTask("isolated", "pending", [], { paths: ["src/a.ts"], isolation: "jj" }),
        graphTask("shared", "pending", [], { paths: ["src/b.ts"] }),
      ],
      undefined,
      1,
    )
    expect(Scheduler.ready(active, 10, { isolated }).map((task) => task.id)).toEqual(["isolated"])
    expect(Scheduler.ready(active, 10).map((task) => task.id)).toEqual([])

    const pathless = Scheduler.fromGraph(
      [
        graphTask("a", "pending", [], { isolation: "worktree" }),
        graphTask("b", "pending", [], { isolation: "jj" }),
      ],
      undefined,
      1,
    )
    expect(Scheduler.ready(pathless, 10, { isolated }).map((task) => task.id)).toEqual(["a", "b"])
    expect(Scheduler.ready(pathless, 10, { isolated, allowParallelWithoutPaths: false }).map((task) => task.id)).toEqual(
      ["a"],
    )
  })

  test("violations reports path conflicts among active tasks", () => {
    const state = Scheduler.fromGraph(
      [
        graphTask("a", "active", [], { paths: ["src/"] }),
        graphTask("b", "active", [], { paths: ["./src/file.ts"] }),
        graphTask("c", "active", [], { paths: ["test"] }),
        graphTask("p", "pending", [], { paths: ["src/other.ts"] }),
      ],
      undefined,
      1,
    )
    expect(Scheduler.violations(state).filter((issue) => issue.kind === "path-conflict")).toEqual([
      { kind: "path-conflict", taskIDs: ["a", "b"], paths: ["src", "src/file.ts"] },
    ])

    const pathless = Scheduler.fromGraph(
      [graphTask("x", "active"), graphTask("y", "active")],
      undefined,
      1,
    )
    expect(Scheduler.violations(pathless).filter((issue) => issue.kind === "path-conflict")).toEqual([])

    const isolated = Scheduler.fromGraph(
      [
        graphTask("a", "active", [], { paths: ["src"], isolation: "worktree" }),
        graphTask("b", "active", [], { paths: ["src/a.ts"], isolation: "jj" }),
      ],
      undefined,
      1,
    )
    expect(Scheduler.violations(isolated).filter((issue) => issue.kind === "path-conflict")).toEqual([
      { kind: "path-conflict", taskIDs: ["a", "b"], paths: ["src", "src/a.ts"] },
    ])
    expect(
      Scheduler.violations(isolated, undefined, {
        isolated: (task) => task.isolation === "worktree" || task.isolation === "jj",
      }).filter((issue) => issue.kind === "path-conflict"),
    ).toEqual([])
  })
})

describe("Scheduler handoff", () => {
  test("dependencies returns direct existing dependencies in order", () => {
    const state = Scheduler.fromGraph(
      [
        graphTask("a", "done"),
        graphTask("b", "done"),
        graphTask("c", "pending", ["a", "ghost", "b", "a"]),
      ],
      undefined,
      1,
    )
    expect(Scheduler.dependencies(state, "c").map((task) => task.id)).toEqual(["a", "b"])
    expect(Scheduler.dependencies(state, "nope")).toEqual([])
  })

  test("dependenciesBrief clips results to a shared character budget", () => {
    const state: TaskScheduler.State = {
      tasks: [
        {
          ...graphTask("a", "done"),
          attempts: 1,
          result: "abcdefghij",
          resultAt: 5,
          verification: { status: "passed", at: 5 },
        },
        { ...graphTask("b", "done"), attempts: 1, result: "0123456789" },
        { ...graphTask("c", "pending", ["a", "b"]), attempts: 0 },
      ],
      updatedAt: 5,
    }
    const brief = Scheduler.dependenciesBrief(state, "c", 10)
    expect(brief).toEqual([
      {
        id: "a",
        title: "Task a",
        status: "done",
        result: "abcd…",
        verificationStatus: "passed",
      },
      { id: "b", title: "Task b", status: "done", result: "0123…" },
    ])
    expect(brief.every((item) => (item.result?.length ?? 0) <= 5)).toBe(true)
    expect(Scheduler.dependenciesBrief(state, "c", 0)).toEqual([
      {
        id: "a",
        title: "Task a",
        status: "done",
        verificationStatus: "passed",
      },
      { id: "b", title: "Task b", status: "done" },
    ])

    const short: TaskScheduler.State = {
      tasks: [
        { ...graphTask("a", "done"), attempts: 1, result: "ok" },
        { ...graphTask("b", "pending", ["a"]), attempts: 0 },
      ],
      updatedAt: 5,
    }
    expect(Scheduler.dependenciesBrief(short, "b", 10)).toEqual([
      { id: "a", title: "Task a", status: "done", result: "ok" },
    ])
  })
})

describe("TaskGraph metadata", () => {
  test("parses optional metadata and rejects invalid paths and bounds", () => {
    const parsed = TaskGraph.parse([
      graphTask("a", "pending", [], {
        agent: "general",
        profile: "implementation",
        tier: "strong",
        model: "anthropic/claude#high",
        paths: ["./src/", "src\\core"],
        acceptance: "Tests pass",
        verify: "integration",
        priority: "high",
        isolation: "worktree",
        merge: "auto",
      }),
    ])
    expect(parsed).toHaveLength(1)
    expect(parsed[0]).toEqual({
      id: "a",
      title: "Task a",
      status: "pending",
      dependsOn: [],
      agent: "general",
      profile: "implementation",
      tier: "strong",
      model: "anthropic/claude#high",
      paths: ["./src/", "src\\core"],
      acceptance: "Tests pass",
      verify: "integration",
      priority: "high",
      isolation: "worktree",
      merge: "auto",
    })
    expect(TaskGraph.parse([graphTask("a", "pending", [], { isolation: "container" as never })])).toEqual([])
    expect(TaskGraph.parse([graphTask("a", "pending", [], { merge: "always" as never })])).toEqual([])
    const invalidPaths = ["/abs", "C:/abs", "../escape", "a/../b", "   ", ""]
    for (const path of invalidPaths) {
      expect(TaskGraph.parse([graphTask("a", "pending", [], { paths: [path] })])).toEqual([])
    }
    expect(TaskGraph.parse([graphTask("a", "pending", [], { paths: ["ok", ""] })])).toEqual([])
    expect(TaskGraph.parse([graphTask("a", "pending", [], { agent: "   " })])).toEqual([])
    expect(
      TaskGraph.parse([
        graphTask("a", "pending", [], { acceptance: "x".repeat(TaskGraph.MAX_ACCEPTANCE + 1) }),
      ]),
    ).toEqual([])
  })

  test("issues rejects invalid and duplicate normalized paths but allows shared task paths", () => {
    expect(
      TaskGraph.issues([{ ...graphTask("a"), paths: ["src/", "./src"] }]),
    ).toContain("duplicate path")
    expect(TaskGraph.issues([{ ...graphTask("a"), paths: ["../escape"] }])).toContain("invalid path")
    expect(
      TaskGraph.issues([
        { ...graphTask("a"), paths: ["src"] },
        { ...graphTask("b"), paths: ["src/a.ts"] },
      ]),
    ).toBeUndefined()
    expect(TaskGraph.normalizePath("./src//core/")).toBe("src/core")
    expect(TaskGraph.normalizePath(".")).toBe(".")
    expect(TaskGraph.pathsConflict("src", "src/a.ts")).toBe(true)
    expect(TaskGraph.pathsConflict("src", "src2/a.ts")).toBe(false)
    expect(TaskGraph.pathsConflict(".", "anything")).toBe(true)
  })
})

describe("Scheduler execution", () => {
  const base = Scheduler.fromGraph([graphTask("a"), graphTask("b", "pending", ["a"])], undefined, 1)

  test("start activates a ready task, increments attempts, and records its deadline", () => {
    const result = Scheduler.start(base, "a", child, 100, 500)
    const state = started(result)
    expect(findTask(state, "a")).toMatchObject({
      status: "active",
      attempts: 1,
      childSessionID: child,
      startedAt: 100,
      deadlineAt: 600,
    })
    expect(state.updatedAt).toBe(100)
    expect(findTask(base, "a")).toMatchObject({ status: "pending", attempts: 0 })
    expect(findTask(base, "a").childSessionID).toBeUndefined()
  })

  test("start omits deadlineAt without a positive timeout", () => {
    expect(findTask(started(Scheduler.start(base, "a", child, 100)), "a").deadlineAt).toBeUndefined()
    expect(findTask(started(Scheduler.start(base, "a", child, 100, 0)), "a")).toMatchObject({
      deadlineAt: 100,
    })
  })

  test("start persists execution metadata and graph sync preserves it", () => {
    const execution = {
      agent: "general",
      model: "openai/gpt-5",
      provider: "openai",
      selection: "ordered" as const,
      modelReason: "first available candidate",
      fallbackFrom: "anthropic/claude#high",
      profile: "implementation",
    }
    const active = started(Scheduler.start(base, "a", child, 100, 500, execution))
    expect(findTask(active, "a").execution).toEqual(execution)
    const synced = Scheduler.fromGraph([graphTask("a", "active")], active, 200)
    expect(findTask(synced, "a").execution).toEqual(execution)
  })

  test("start and settle preserve workspace metadata across retries and completion", () => {
    const workspace = {
      kind: "git-worktree" as const,
      state: "ready" as const,
      path: "../worktrees/task-a",
      createdAt: 10,
      updatedAt: 15,
    }
    const pending: TaskScheduler.State = {
      tasks: [{ ...graphTask("a"), attempts: 0, workspace }],
      updatedAt: 15,
    }
    const active = started(Scheduler.start(pending, "a", child, 100, 500))
    expect(findTask(active, "a").workspace).toEqual(workspace)
    const retry = settled(
      Scheduler.settle(active, "a", { type: "failure", reason: "boom" }, 200, { maxAttempts: 3 }),
    )
    expect(retry.decision).toBe("retry")
    expect(retry.task.workspace).toEqual(workspace)
    const restarted = started(Scheduler.start(retry.state, "a", otherChild, 300, 500))
    expect(findTask(restarted, "a").workspace).toEqual(workspace)
    const done = settled(
      Scheduler.settle(
        restarted,
        "a",
        { type: "success", verification: { status: "passed" } },
        400,
        { maxAttempts: 3 },
      ),
    )
    expect(done.decision).toBe("done")
    expect(done.task.workspace).toEqual(workspace)
  })

  test("fromGraph preserves integration verification state and reportIntegration updates it", () => {
    const previous: TaskScheduler.State = {
      tasks: [{ ...graphTask("a", "done"), attempts: 1, verification: { status: "passed", at: 5 } }],
      integration: { status: "failed", at: 6, detail: "broken", attempts: 1 },
      updatedAt: 6,
    }
    const synced = Scheduler.fromGraph([graphTask("a", "done")], previous, 10)
    expect(synced.integration).toEqual(previous.integration)
    const recorded = Scheduler.recordIntegration(synced, { status: "passed", at: 12, attempts: 2 }, 12)
    expect(recorded.integration).toEqual({ status: "passed", at: 12, attempts: 2 })
    expect(recorded.updatedAt).toBe(12)
  })

  test("start rejects missing, non-pending, and unready tasks without changing state", () => {
    const missing = Scheduler.start(base, "nope", child, 100, 500)
    expect(missing).toEqual({ ok: false, state: base, reason: "missing-task" })

    const dependency = Scheduler.start(base, "b", child, 100, 500)
    expect(dependency).toEqual({ ok: false, state: base, reason: "dependencies-not-done" })

    const active = started(Scheduler.start(base, "a", child, 100, 500))
    const alreadyActive = Scheduler.start(active, "a", otherChild, 120, 500)
    expect(alreadyActive).toEqual({ ok: false, state: active, reason: "not-pending" })
    expect(findTask(alreadyActive.state, "a")).toMatchObject({
      attempts: 1,
      childSessionID: child,
      startedAt: 100,
    })

    const invalid = Scheduler.fromGraph([graphTask("a", "pending", ["ghost"])], undefined, 1)
    expect(Scheduler.start(invalid, "a", child, 100, 500)).toEqual({
      ok: false,
      state: invalid,
      reason: "invalid-dependencies",
    })

    const done = Scheduler.fromGraph([graphTask("a", "done")], undefined, 1)
    expect(Scheduler.start(done, "a", child, 100, 500)).toEqual({
      ok: false,
      state: done,
      reason: "not-pending",
    })
  })

  test("settle records passed verification and marks the task done", () => {
    const active = started(Scheduler.start(base, "a", child, 100, 500))
    const result = settled(
      Scheduler.settle(
        active,
        "a",
        { type: "success", verification: { status: "passed", detail: "tests pass" } },
        200,
        { maxAttempts: 3 },
      ),
    )
    expect(result.decision).toBe("done")
    expect(result.task).toMatchObject({
      status: "done",
      attempts: 1,
      verification: { status: "passed", at: 200, detail: "tests pass" },
    })
    expect(result.task.reason).toBeUndefined()
    expect(result.task.childSessionID).toBeUndefined()
    expect(result.task.startedAt).toBeUndefined()
    expect(result.task.deadlineAt).toBeUndefined()
    expect(result.state.updatedAt).toBe(200)
  })

  test("verificationOutcome treats skipped verification as done", () => {
    const active = started(Scheduler.start(base, "a", child, 100, 500))
    const result = settled(
      Scheduler.verificationOutcome(active, "a", { status: "skipped", detail: "no tests" }, 201, {
        maxAttempts: 3,
      }),
    )
    expect(result.decision).toBe("done")
    expect(result.task).toMatchObject({
      status: "done",
      verification: { status: "skipped", at: 201, detail: "no tests" },
    })
  })

  test("failed verification retries until maxAttempts and then blocks", () => {
    const attempt1 = started(Scheduler.start(base, "a", child, 10, 100))
    const retry1 = settled(
      Scheduler.settle(
        attempt1,
        "a",
        { type: "success", verification: { status: "failed", detail: "lint" } },
        20,
        { maxAttempts: 3 },
      ),
    )
    expect(retry1.decision).toBe("retry")
    expect(retry1.task).toMatchObject({
      status: "pending",
      attempts: 1,
      reason: "Verification failed: lint",
      verification: { status: "failed", at: 20, detail: "lint" },
    })
    expect(retry1.task.childSessionID).toBeUndefined()
    expect(retry1.task.startedAt).toBeUndefined()
    expect(retry1.task.deadlineAt).toBeUndefined()

    const attempt2 = started(Scheduler.start(retry1.state, "a", child, 30, 100))
    expect(findTask(attempt2, "a")).toMatchObject({
      status: "active",
      attempts: 2,
      verification: { status: "failed", at: 20, detail: "lint" },
    })
    const retry2 = settled(
      Scheduler.settle(attempt2, "a", { type: "success", verification: { status: "failed" } }, 40, {
        maxAttempts: 3,
      }),
    )
    expect(retry2.decision).toBe("retry")
    expect(retry2.task).toMatchObject({
      status: "pending",
      attempts: 2,
      reason: "Verification failed",
      verification: { status: "failed", at: 40 },
    })

    const attempt3 = started(Scheduler.start(retry2.state, "a", child, 50, 100))
    expect(findTask(attempt3, "a").attempts).toBe(3)
    const blocked = settled(
      Scheduler.settle(
        attempt3,
        "a",
        { type: "success", verification: { status: "failed", detail: "still" } },
        60,
        { maxAttempts: 3 },
      ),
    )
    expect(blocked.decision).toBe("blocked")
    expect(blocked.task).toMatchObject({
      status: "blocked",
      attempts: 3,
      reason: "Verification failed: still",
      verification: { status: "failed", at: 60, detail: "still" },
    })
  })

  const outcomeCases: Array<[Scheduler.Outcome, string]> = [
    [{ type: "failure" }, "Child task failed"],
    [{ type: "failure", reason: "exit 1" }, "exit 1"],
    [{ type: "failure", reason: "   " }, "Child task failed"],
    [{ type: "interrupted" }, "Child task was interrupted"],
    [{ type: "interrupted", reason: "  stopped  " }, "stopped"],
    [{ type: "timeout" }, "Child task timed out"],
    [{ type: "timeout", reason: "deadline" }, "deadline"],
  ]

  test.each(outcomeCases)("settles %j by retrying then blocking with reason %s", (outcome, expectedReason) => {
    const active: TaskScheduler.State = {
      tasks: [
        {
          id: "a",
          title: "Task a",
          status: "active",
          dependsOn: [],
          attempts: 1,
          childSessionID: child,
          startedAt: 10,
          deadlineAt: 20,
          verification: { status: "failed", at: 5, detail: "old" },
        },
      ],
      updatedAt: 20,
    }
    const retry = settled(Scheduler.settle(active, "a", outcome, 30, { maxAttempts: 2 }))
    expect(retry.decision).toBe("retry")
    expect(retry.task).toMatchObject({
      status: "pending",
      attempts: 1,
      reason: expectedReason,
      verification: { status: "failed", at: 5, detail: "old" },
    })
    expect(retry.task.childSessionID).toBeUndefined()
    expect(retry.task.startedAt).toBeUndefined()
    expect(retry.task.deadlineAt).toBeUndefined()

    const maxed: TaskScheduler.State = {
      tasks: [{ ...active.tasks[0], attempts: 2 }],
      updatedAt: 20,
    }
    const blocked = settled(Scheduler.settle(maxed, "a", outcome, 30, { maxAttempts: 2 }))
    expect(blocked.decision).toBe("blocked")
    expect(blocked.task).toMatchObject({
      status: "blocked",
      attempts: 2,
      reason: expectedReason,
      verification: { status: "failed", at: 5, detail: "old" },
    })
    expect(blocked.task.childSessionID).toBeUndefined()
  })

  test("settle rejects missing and non-active tasks without changing state", () => {
    const pending = Scheduler.fromGraph([graphTask("a")], undefined, 1)
    expect(Scheduler.settle(pending, "nope", { type: "failure" }, 5, { maxAttempts: 3 })).toEqual({
      ok: false,
      state: pending,
      reason: "missing-task",
    })
    expect(Scheduler.settle(pending, "a", { type: "failure" }, 5, { maxAttempts: 3 })).toEqual({
      ok: false,
      state: pending,
      reason: "not-active",
    })
  })

  test("expired returns active tasks past their deadline and settleExpired times them out", () => {
    const initial = Scheduler.fromGraph([graphTask("a"), graphTask("b")], undefined, 1)
    const a = started(Scheduler.start(initial, "a", child, 100, 100))
    const both = started(Scheduler.start(a, "b", otherChild, 150, 100))
    expect(findTask(both, "a").deadlineAt).toBe(200)
    expect(findTask(both, "b").deadlineAt).toBe(250)
    expect(Scheduler.expired(both, 199)).toEqual([])
    expect(Scheduler.expired(both, 200).map((task) => task.id)).toEqual(["a"])
    expect(Scheduler.expired(both, 250).map((task) => task.id)).toEqual(["a", "b"])

    const swept = Scheduler.settleExpired(both, 200, { maxAttempts: 3 })
    expect(swept.results.length).toBe(1)
    expect(swept.results[0]?.ok).toBe(true)
    expect(findTask(swept.state, "a")).toMatchObject({
      status: "pending",
      attempts: 1,
      reason: "Child task timed out",
    })
    expect(findTask(swept.state, "a").childSessionID).toBeUndefined()
    expect(findTask(swept.state, "a").startedAt).toBeUndefined()
    expect(findTask(swept.state, "a").deadlineAt).toBeUndefined()
    expect(findTask(swept.state, "b").status).toBe("active")

    const noDeadline = started(Scheduler.start(initial, "a", child, 100))
    expect(Scheduler.expired(noDeadline, 10_000)).toEqual([])
  })

  test.each<
    [Scheduler.Outcome, Scheduler.SettleOptions, Scheduler.FailureKind]
  >([
    [{ type: "failure" }, { maxAttempts: 2 }, "execution"],
    [{ type: "failure", reason: "exit 1", failureKind: "spawn" }, { maxAttempts: 2 }, "spawn"],
    [{ type: "failure", reason: "exit 2" }, { maxAttempts: 2, failureKind: "transient" }, "transient"],
    [{ type: "timeout" }, { maxAttempts: 2 }, "timeout"],
    [{ type: "timeout", failureKind: "transient" }, { maxAttempts: 2 }, "transient"],
    [{ type: "interrupted" }, { maxAttempts: 2 }, "unknown"],
    [{ type: "success", verification: { status: "failed", detail: "lint" } }, { maxAttempts: 2 }, "verification"],
  ])("settle records failure kind %# for %j", (outcome, options, expectedKind) => {
    const active: TaskScheduler.State = {
      tasks: [
        {
          id: "a",
          title: "Task a",
          status: "active",
          dependsOn: [],
          attempts: 1,
          childSessionID: child,
          startedAt: 10,
          deadlineAt: 20,
        },
      ],
      updatedAt: 20,
    }
    const result = settled(Scheduler.settle(active, "a", outcome, 30, options))
    expect(result.task.lastFailure).toEqual({
      kind: expectedKind,
      reason: result.task.reason ?? "",
    })
    expect(result.task.lastFailure?.reason.length).toBeGreaterThan(0)
  })

  test("successful completion clears lastFailure metadata", () => {
    const active: TaskScheduler.State = {
      tasks: [
        {
          id: "a",
          title: "Task a",
          status: "active",
          dependsOn: [],
          attempts: 1,
          childSessionID: child,
          startedAt: 10,
          deadlineAt: 20,
          lastFailure: { kind: "execution", reason: "old" },
        },
      ],
      updatedAt: 20,
    }
    const done = settled(
      Scheduler.settle(active, "a", { type: "success", verification: { status: "passed" } }, 30, {
        maxAttempts: 2,
      }),
    )
    expect(done.task.lastFailure).toBeUndefined()
  })

  test("settle records a clipped result on success and start clears stale results", () => {
    const active = started(Scheduler.start(base, "a", child, 100, 500))
    const long = `  ${"x".repeat(Scheduler.MAX_RESULT + 10)}  `
    const done = settled(
      Scheduler.settle(
        active,
        "a",
        { type: "success", verification: { status: "passed" }, result: long },
        200,
        { maxAttempts: 3 },
      ),
    )
    expect(done.task.result?.length).toBe(Scheduler.MAX_RESULT)
    expect(done.task.result?.endsWith("…")).toBe(true)
    expect(done.task.resultAt).toBe(200)

    const noResult = settled(
      Scheduler.settle(active, "a", { type: "success", verification: { status: "passed" } }, 201, {
        maxAttempts: 3,
      }),
    )
    expect(noResult.task.result).toBeUndefined()
    expect(noResult.task.resultAt).toBeUndefined()

    const viaOptions = settled(
      Scheduler.settle(active, "a", { type: "success", verification: { status: "passed" } }, 202, {
        maxAttempts: 3,
        result: "  from options  ",
      }),
    )
    expect(viaOptions.task.result).toBe("from options")
    expect(viaOptions.task.resultAt).toBe(202)

    const recorded = Scheduler.recordResult(active, "a", "  handoff  ", 250)
    expect(findTask(recorded, "a")).toMatchObject({ result: "handoff", resultAt: 250 })
    expect(findTask(Scheduler.recordResult(recorded, "missing", "x", 300), "a").result).toBe("handoff")
    const clipped = Scheduler.recordResult(recorded, "a", "y".repeat(Scheduler.MAX_RESULT + 5), 260)
    expect(findTask(clipped, "a").result?.length).toBe(Scheduler.MAX_RESULT)
    const cleared = Scheduler.recordResult(recorded, "a", "   ", 270)
    expect(findTask(cleared, "a").result).toBeUndefined()
    expect(findTask(cleared, "a").resultAt).toBeUndefined()

    const pendingWithResult: TaskScheduler.State = {
      tasks: [{ ...graphTask("a"), attempts: 0, result: "old", resultAt: 5 }],
      updatedAt: 5,
    }
    const restarted = started(Scheduler.start(pendingWithResult, "a", child, 10))
    expect(findTask(restarted, "a").result).toBeUndefined()
    expect(findTask(restarted, "a").resultAt).toBeUndefined()
  })
})

describe("Scheduler persistence", () => {
  test("state round-trips through the KV JSON codec", () => {
    const state: TaskScheduler.State = {
      tasks: [
        {
          id: "a",
          title: "Task a",
          status: "active",
          dependsOn: [],
          bookmark: "task/a",
          change: "change-a",
          reason: "running",
          agent: "general",
          profile: "implementation",
          tier: "medium",
          model: "openai/gpt-5#fast",
          paths: ["src", "test"],
          acceptance: "Checks pass",
          verify: "typecheck",
          priority: "high",
          attempts: 2,
          execution: {
            agent: "general",
            model: "openai/gpt-5#fast",
            provider: "openai",
            selection: "primary",
            modelReason: "primary agent selected the fast candidate",
            fallbackFrom: "anthropic/claude#high",
            profile: "implementation",
          },
          childSessionID: child,
          startedAt: 100,
          deadlineAt: 600,
          verification: { status: "failed", at: 50, detail: "retry me" },
          lastFailure: { kind: "transient", reason: "retry" },
          workspace: {
            kind: "jj-workspace",
            state: "active",
            path: "../workspaces/task-a",
            name: "task-a",
            bookmark: "task/a",
            baseRevision: "abc123",
            resultRevision: "def456",
            reason: "running",
            createdAt: 90,
            updatedAt: 100,
          },
        },
        {
          id: "b",
          title: "Task b",
          status: "done",
          dependsOn: ["a"],
          attempts: 1,
          verification: { status: "skipped", at: 75 },
          result: "done result",
          resultAt: 80,
        },
      ],
      integration: { status: "passed", at: 90, detail: "integration ok", attempts: 1 },
      updatedAt: 110,
    }
    const encoded = Scheduler.encodeState(state)
    expect(JSON.parse(JSON.stringify(encoded))).toEqual(encoded)
    expect(Scheduler.decodeState(encoded)).toEqual(state)
  })

  test("decodeState accepts legacy states without workspace metadata", () => {
    const legacy: TaskScheduler.State = {
      tasks: [
        { id: "a", title: "Task a", status: "pending", dependsOn: [], attempts: 0 },
        { id: "b", title: "Task b", status: "done", dependsOn: ["a"], attempts: 1, verification: { status: "passed", at: 5 } },
      ],
      updatedAt: 5,
    }
    expect(Scheduler.decodeState(legacy)).toEqual(legacy)
  })

  test("decodeState accepts legacy execution metadata without selection fields", () => {
    const legacy: TaskScheduler.State = {
      tasks: [
        {
          id: "a",
          title: "Task a",
          status: "active",
          dependsOn: [],
          attempts: 1,
          execution: { agent: "general", model: "openai/gpt-5", provider: "openai" },
        },
      ],
      updatedAt: 5,
    }
    expect(Scheduler.decodeState(Scheduler.encodeState(legacy))).toEqual(legacy)
  })

  test("decodeState rejects malformed values", () => {
    const malformed = [
      undefined,
      null,
      "state",
      {},
      { tasks: "nope", updatedAt: 1 },
      { tasks: [], updatedAt: "now" },
      { tasks: [{}], updatedAt: 1 },
      { tasks: [{ id: "a", title: "Task a", status: "pending", dependsOn: [], attempts: -1 }], updatedAt: 1 },
      { tasks: [{ id: "a", title: "Task a", status: "unknown", dependsOn: [], attempts: 0 }], updatedAt: 1 },
      {
        tasks: [
          { id: "a", title: "Task a", status: "pending", dependsOn: [], attempts: 0, childSessionID: "child" },
        ],
        updatedAt: 1,
      },
      { tasks: [{ id: "a", title: "", status: "pending", dependsOn: [], attempts: 0 }], updatedAt: 1 },
      {
        tasks: [{ id: "a", title: "Task a", status: "pending", dependsOn: [], attempts: 0, priority: "urgent" }],
        updatedAt: 1,
      },
      {
        tasks: [{ id: "a", title: "Task a", status: "pending", dependsOn: [], attempts: 0, tier: "huge" }],
        updatedAt: 1,
      },
      {
        tasks: [{ id: "a", title: "Task a", status: "pending", dependsOn: [], attempts: 0, verify: "lint" }],
        updatedAt: 1,
      },
      {
        tasks: [{ id: "a", title: "Task a", status: "pending", dependsOn: [], attempts: 0, paths: ["/abs"] }],
        updatedAt: 1,
      },
      {
        tasks: [{ id: "a", title: "Task a", status: "pending", dependsOn: [], attempts: 0, paths: [""] }],
        updatedAt: 1,
      },
      {
        tasks: [
          {
            id: "a",
            title: "Task a",
            status: "pending",
            dependsOn: [],
            attempts: 0,
            lastFailure: { kind: "boom", reason: "x" },
          },
        ],
        updatedAt: 1,
      },
      {
        tasks: [
          {
            id: "a",
            title: "Task a",
            status: "pending",
            dependsOn: [],
            attempts: 0,
            result: "x".repeat(TaskScheduler.MAX_RESULT + 1),
          },
        ],
        updatedAt: 1,
      },
      {
        tasks: [{ id: "a", title: "Task a", status: "pending", dependsOn: [], attempts: 0, result: "   " }],
        updatedAt: 1,
      },
      {
        tasks: [{ id: "a", title: "Task a", status: "pending", dependsOn: [], attempts: 0, resultAt: "later" }],
        updatedAt: 1,
      },
      {
        tasks: [
          {
            id: "a",
            title: "Task a",
            status: "pending",
            dependsOn: [],
            attempts: 0,
            isolation: "container",
          },
        ],
        updatedAt: 1,
      },
      {
        tasks: [
          {
            id: "a",
            title: "Task a",
            status: "pending",
            dependsOn: [],
            attempts: 0,
            merge: "always",
          },
        ],
        updatedAt: 1,
      },
      {
        tasks: [
          {
            id: "a",
            title: "Task a",
            status: "pending",
            dependsOn: [],
            attempts: 0,
            workspace: { kind: "git-worktree", state: "ready", path: "   ", createdAt: 1, updatedAt: 2 },
          },
        ],
        updatedAt: 1,
      },
      {
        tasks: [
          {
            id: "a",
            title: "Task a",
            status: "pending",
            dependsOn: [],
            attempts: 0,
            workspace: { kind: "container", state: "ready", path: "x", createdAt: 1, updatedAt: 2 },
          },
        ],
        updatedAt: 1,
      },
      {
        tasks: [
          {
            id: "a",
            title: "Task a",
            status: "pending",
            dependsOn: [],
            attempts: 0,
            workspace: { kind: "git-worktree", state: "unknown", path: "x", createdAt: 1, updatedAt: 2 },
          },
        ],
        updatedAt: 1,
      },
      {
        tasks: [
          {
            id: "a",
            title: "Task a",
            status: "pending",
            dependsOn: [],
            attempts: 0,
            workspace: { kind: "git-worktree", state: "ready", path: "x", createdAt: 1 },
          },
        ],
        updatedAt: 1,
      },
      {
        tasks: [
          {
            id: "a",
            title: "Task a",
            status: "pending",
            dependsOn: [],
            attempts: 0,
            execution: { agent: "general", selection: "random" },
          },
        ],
        updatedAt: 1,
      },
      {
        tasks: [
          {
            id: "a",
            title: "Task a",
            status: "pending",
            dependsOn: [],
            attempts: 0,
            execution: { agent: "general", modelReason: "   " },
          },
        ],
        updatedAt: 1,
      },
      {
        tasks: [
          {
            id: "a",
            title: "Task a",
            status: "pending",
            dependsOn: [],
            attempts: 0,
            execution: { agent: "general", fallbackFrom: "openai" },
          },
        ],
        updatedAt: 1,
      },
      {
        tasks: [
          {
            id: "a",
            title: "Task a",
            status: "pending",
            dependsOn: [],
            attempts: 0,
            execution: { agent: "general", profile: "   " },
          },
        ],
        updatedAt: 1,
      },
    ]
    for (const value of malformed) expect(Scheduler.decodeState(value)).toBeUndefined()
  })

  test("encodeState omits undefined optional metadata", () => {
    const encoded = JSON.stringify(
      Scheduler.encodeState(Scheduler.fromGraph([graphTask("a"), graphTask("b", "pending", ["a"])], undefined, 1)),
    )
    for (const field of [
      "agent",
      "profile",
      "tier",
      "model",
      "paths",
      "acceptance",
      "verify",
      "priority",
      "isolation",
      "merge",
    ]) {
      expect(encoded).not.toContain(`"${field}"`)
    }
    for (const field of ["result", "resultAt", "lastFailure", "workspace"]) {
      expect(encoded).not.toContain(`"${field}"`)
    }
    const executionEncoded = JSON.stringify(
      Scheduler.encodeState({
        tasks: [
          {
            ...graphTask("a"),
            attempts: 1,
            execution: { agent: "general" },
          },
        ],
        updatedAt: 1,
      }),
    )
    for (const field of ["selection", "modelReason", "fallbackFrom", "profile"]) {
      expect(executionEncoded).not.toContain(`"${field}"`)
    }
  })

  test("key uses the scheduler prefix", () => {
    expect(Scheduler.PREFIX).toBe("scheduler:")
    expect(Scheduler.key(Session.ID.make("ses_abc"))).toBe("scheduler:ses_abc")
  })
})
