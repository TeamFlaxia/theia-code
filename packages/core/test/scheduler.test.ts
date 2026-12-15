import { describe, expect, test } from "bun:test"
import { Scheduler } from "@opencode/core/scheduler"
import { Session } from "@opencode/schema/session"
import { TaskGraph } from "@opencode/schema/task-graph"
import { TaskScheduler } from "@opencode/schema/task-scheduler"

const child = Session.ID.make("ses_child")
const otherChild = Session.ID.make("ses_child_b")

function graphTask(id: string, status: TaskGraph.Status = "pending", dependsOn: string[] = []): TaskGraph.Task {
  return { id, title: `Task ${id}`, status, dependsOn }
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
          attempts: 2,
          childSessionID: child,
          startedAt: 100,
          deadlineAt: 600,
          verification: { status: "failed", at: 50, detail: "retry me" },
        },
        {
          id: "b",
          title: "Task b",
          status: "done",
          dependsOn: ["a"],
          attempts: 1,
          verification: { status: "skipped", at: 75 },
        },
      ],
      updatedAt: 110,
    }
    const encoded = Scheduler.encodeState(state)
    expect(JSON.parse(JSON.stringify(encoded))).toEqual(encoded)
    expect(Scheduler.decodeState(encoded)).toEqual(state)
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
    ]
    for (const value of malformed) expect(Scheduler.decodeState(value)).toBeUndefined()
  })

  test("key uses the scheduler prefix", () => {
    expect(Scheduler.PREFIX).toBe("scheduler:")
    expect(Scheduler.key(Session.ID.make("ses_abc"))).toBe("scheduler:ses_abc")
  })
})
