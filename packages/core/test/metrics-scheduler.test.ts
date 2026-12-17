import { describe, expect, test } from "bun:test"
import path from "path"
import { append, metricsFile, read, render, summarize, type Event } from "@opencode/core/metrics/scheduler"
import { tmpdir } from "./fixture/tmpdir"

const at = 1_000

const events: Event[] = [
  { type: "task", at, event: "started", taskId: "t1", ms: 300 },
  { type: "task", at, event: "started", taskId: "t2", ms: 100 },
  { type: "task", at, event: "completed", taskId: "t1", ms: 200, tokens: 1_100, cost: 0.75 },
  { type: "task", at, event: "failed", taskId: "t2" },
  { type: "task", at, event: "retried", taskId: "t2", attempts: 2 },
  { type: "task", at, event: "blocked", taskId: "t3" },
  { type: "task", at, event: "cancelled", taskId: "t4" },
  { type: "verify", at, mode: "typecheck", status: "passed", ms: 100, taskId: "t1" },
  { type: "verify", at, mode: "task", status: "passed", ms: 200 },
  { type: "verify", at, mode: "task", status: "failed", ms: 300 },
  { type: "verify", at, mode: "off", status: "skipped" },
  { type: "judge", at, kind: "called", ms: 20 },
  { type: "judge", at, kind: "skipped", reason: "no diff" },
  { type: "spawn", at, ok: true, ms: 50, agent: "medium" },
  { type: "spawn", at, ok: false, ms: 100, taskId: "t2" },
  { type: "spawn", at, ok: true, ms: 150, model: "deepseek-v4.1-flash" },
  { type: "workspace", at, action: "created", kind: "git-worktree", taskId: "t1", ok: true, ms: 100 },
  { type: "workspace", at, action: "integrated", kind: "git-worktree", taskId: "t1", ok: true, ms: 300 },
  { type: "workspace", at, action: "conflict", taskId: "t2", ok: false, ms: 200, reason: "dirty target" },
  { type: "workspace", at, action: "cleanup-failed", kind: "jj-workspace", taskId: "t2", ok: false },
]

describe("metrics/scheduler summarize", () => {
  test("counts task outcomes, rates, durations and totals", () => {
    expect(summarize(events)).toEqual({
      started: 2,
      completed: 1,
      failed: 1,
      retried: 1,
      blocked: 1,
      cancelled: 1,
      completionRate: 0.5,
      failureRate: 0.5,
      retryRate: 0.5,
      taskMedianMs: 200,
      taskP90Ms: 300,
      tokens: 1_100,
      cost: 0.75,
      selection: { primary: 0, ordered: 0, explicit: 0, fallback: 0, tier: 0, unknown: 0 },
      agentModels: [],
      verify: {
        total: 4,
        passed: 2,
        failed: 1,
        skipped: 1,
        medianMs: 200,
        p90Ms: 300,
        byMode: {
          off: { passed: 0, failed: 0, skipped: 1 },
          typecheck: { passed: 1, failed: 0, skipped: 0 },
          task: { passed: 1, failed: 1, skipped: 0 },
          integration: { passed: 0, failed: 0, skipped: 0 },
        },
      },
      judge: { called: 1, skipped: 1, medianMs: 20, p90Ms: 20 },
      spawn: { total: 3, ok: 2, failed: 1, successRate: 2 / 3, medianMs: 100, p90Ms: 150 },
      workspace: {
        total: 4,
        created: 1,
        finalized: 0,
        integrated: 1,
        conflict: 1,
        targetDirty: 0,
        removed: 0,
        cleanupFailed: 1,
        orphanRemoved: 0,
        setupFailed: 0,
        ok: 2,
        failed: 2,
        successRate: 0.5,
        medianMs: 200,
        p90Ms: 300,
      },
    })
  })

  test("handles an empty log", () => {
    expect(summarize([])).toEqual({
      started: 0,
      completed: 0,
      failed: 0,
      retried: 0,
      blocked: 0,
      cancelled: 0,
      completionRate: undefined,
      failureRate: undefined,
      retryRate: undefined,
      taskMedianMs: undefined,
      taskP90Ms: undefined,
      tokens: 0,
      cost: 0,
      selection: { primary: 0, ordered: 0, explicit: 0, fallback: 0, tier: 0, unknown: 0 },
      agentModels: [],
      verify: {
        total: 0,
        passed: 0,
        failed: 0,
        skipped: 0,
        medianMs: undefined,
        p90Ms: undefined,
        byMode: {
          off: { passed: 0, failed: 0, skipped: 0 },
          typecheck: { passed: 0, failed: 0, skipped: 0 },
          task: { passed: 0, failed: 0, skipped: 0 },
          integration: { passed: 0, failed: 0, skipped: 0 },
        },
      },
      judge: { called: 0, skipped: 0, medianMs: undefined, p90Ms: undefined },
      spawn: { total: 0, ok: 0, failed: 0, successRate: undefined, medianMs: undefined, p90Ms: undefined },
      workspace: {
        total: 0,
        created: 0,
        finalized: 0,
        integrated: 0,
        conflict: 0,
        targetDirty: 0,
        removed: 0,
        cleanupFailed: 0,
        orphanRemoved: 0,
        setupFailed: 0,
        ok: 0,
        failed: 0,
        successRate: undefined,
        medianMs: undefined,
        p90Ms: undefined,
      },
    })
  })

  test("ignores events with unknown modes or types", () => {
    const unknown = [
      { type: "verify", at, mode: "bogus", status: "passed", ms: 10 },
      { type: "future", at },
      { type: "workspace", at, action: "bogus" },
    ] as unknown as Event[]
    expect(summarize(unknown)).toMatchObject({
      started: 0,
      verify: { total: 1, passed: 1, byMode: { task: { passed: 0, failed: 0, skipped: 0 } } },
      workspace: { total: 1, created: 0, removed: 0, ok: 0, failed: 0 },
    })
  })

  test("summarizes every workspace action and ignores events without ok", () => {
    const workspaceEvents: Event[] = [
      { type: "workspace", at, action: "created", ok: true, ms: 10 },
      { type: "workspace", at, action: "finalized", ok: true },
      { type: "workspace", at, action: "integrated", ok: true, ms: 30 },
      { type: "workspace", at, action: "conflict", ok: false, ms: 20 },
      { type: "workspace", at, action: "target-dirty", ok: false },
      { type: "workspace", at, action: "removed", ok: true, ms: 40 },
      { type: "workspace", at, action: "cleanup-failed", ok: false, reason: "busy" },
      { type: "workspace", at, action: "orphan-removed", ok: true },
      { type: "workspace", at, action: "setup-failed", ok: false, ms: 50 },
    ]
    expect(summarize(workspaceEvents).workspace).toEqual({
      total: 9,
      created: 1,
      finalized: 1,
      integrated: 1,
      conflict: 1,
      targetDirty: 1,
      removed: 1,
      cleanupFailed: 1,
      orphanRemoved: 1,
      setupFailed: 1,
      ok: 5,
      failed: 4,
      successRate: 5 / 9,
      medianMs: 30,
      p90Ms: 50,
    })
  })

  test("counts selection sources and breaks down agent/model status, tokens, cost and durations", () => {
    const selectedEvents: Event[] = [
      {
        type: "task",
        at,
        event: "started",
        taskId: "a",
        agent: "medium",
        model: "model-a",
        profile: "fast",
        selection: "primary",
        ms: 100,
      },
      {
        type: "task",
        at,
        event: "completed",
        taskId: "a",
        agent: "medium",
        model: "model-a",
        selection: "primary",
        ms: 300,
        tokens: 500,
        cost: 0.1,
      },
      {
        type: "task",
        at,
        event: "started",
        taskId: "b",
        agent: "medium",
        model: "model-a",
        selection: "fallback",
        fallbackFrom: "model-b",
        modelReason: "rate limited",
        ms: 500,
      },
      {
        type: "task",
        at,
        event: "failed",
        taskId: "b",
        agent: "medium",
        model: "model-a",
        selection: "fallback",
        ms: 100,
      },
      {
        type: "task",
        at,
        event: "retried",
        taskId: "b",
        agent: "medium",
        model: "model-a",
        selection: "fallback",
      },
      { type: "task", at, event: "started", taskId: "c", model: "model-b", selection: "tier", ms: 200 },
      { type: "task", at, event: "blocked", taskId: "c", model: "model-b", selection: "ordered" },
      { type: "task", at, event: "cancelled", taskId: "d", agent: "fast", model: "model-c", selection: "explicit" },
    ]
    const summary = summarize(selectedEvents)
    expect(summary.selection).toEqual({
      primary: 2,
      ordered: 1,
      explicit: 1,
      fallback: 3,
      tier: 1,
      unknown: 0,
    })
    expect(summary.agentModels).toEqual([
      {
        agent: undefined,
        model: "model-b",
        started: 1,
        completed: 0,
        failed: 0,
        retried: 0,
        blocked: 1,
        cancelled: 0,
        tokens: 0,
        cost: 0,
        medianMs: 200,
        p90Ms: 200,
      },
      {
        agent: "fast",
        model: "model-c",
        started: 0,
        completed: 0,
        failed: 0,
        retried: 0,
        blocked: 0,
        cancelled: 1,
        tokens: 0,
        cost: 0,
        medianMs: undefined,
        p90Ms: undefined,
      },
      {
        agent: "medium",
        model: "model-a",
        started: 2,
        completed: 1,
        failed: 1,
        retried: 1,
        blocked: 0,
        cancelled: 0,
        tokens: 500,
        cost: 0.1,
        medianMs: 300,
        p90Ms: 500,
      },
    ])
    expect(summary.tokens).toBe(500)
    expect(summary.cost).toBeCloseTo(0.1)
    expect(summary.started).toBe(3)
    expect(summary.completed).toBe(1)
    expect(summary.failed).toBe(1)
    expect(summary.retried).toBe(1)
    expect(summary.blocked).toBe(1)
    expect(summary.cancelled).toBe(1)
  })

  test("summarizes events without selection or model groups as zero and empty", () => {
    const summary = summarize([
      { type: "task", at, event: "started", taskId: "t1", ms: 10 },
      { type: "task", at, event: "completed", taskId: "t1", tokens: 5, cost: 0.01 },
    ])
    expect(summary.selection).toEqual({ primary: 0, ordered: 0, explicit: 0, fallback: 0, tier: 0, unknown: 0 })
    expect(summary.agentModels).toEqual([])
    expect(summary.tokens).toBe(5)
    expect(summary.cost).toBeCloseTo(0.01)
  })

  test("classifies unknown selection strings and tolerates malformed selection metadata", () => {
    const tolerant = [
      {
        type: "task",
        at,
        event: "started",
        selection: "bogus",
        fallbackFrom: 42,
        modelReason: { why: "invalid" },
      },
      { type: "task", at, event: "started" },
      { type: "task", at, event: "started", selection: "tier", profile: "fast", modelReason: "tier match" },
    ] as unknown as Event[]
    const summary = summarize(tolerant)
    expect(summary.selection).toEqual({
      primary: 0,
      ordered: 0,
      explicit: 0,
      fallback: 0,
      tier: 1,
      unknown: 1,
    })
    expect(summary.agentModels).toEqual([])
  })

  test("renders task, verify, judge, spawn and workspace sections", () => {
    const text = render(summarize(events))
    expect(text).toContain("=== 5. Scheduler ===")
    expect(text).toContain(
      "tasks: started=2 completed=1 failed=1 retried=1 blocked=1 cancelled=1 " +
        "completion=50% failure=50% retries=50%",
    )
    expect(text).toContain("task durations: median 200ms, p90 300ms; tokens=1100 cost=0.7500")
    expect(text).not.toContain("selection:")
    expect(text).not.toContain("agent/models:")
    expect(text).toContain("verify: passed=2 failed=1 skipped=1; median 200ms, p90 300ms")
    expect(text).toContain("  typecheck: passed=1 failed=0 skipped=0")
    expect(text).toContain("  task: passed=1 failed=1 skipped=0")
    expect(text).toContain("judge: called=1 skipped=1; median 20ms, p90 20ms")
    expect(text).toContain("spawn: ok=2 failed=1 (67%); median 100ms, p90 150ms")
    expect(text).toContain(
      "workspaces: created=1 finalized=0 integrated=1 conflict=1 target-dirty=0 removed=0 " +
        "cleanup-failed=1 orphan-removed=0 setup-failed=0; median 200ms, p90 300ms",
    )
    expect(text).toContain("workspace results: ok=2 failed=2 (50%)")
  })

  test("renders selection counts and agent/model breakdown lines", () => {
    const summary = summarize([
      {
        type: "task",
        at,
        event: "started",
        agent: "medium",
        model: "model-a",
        selection: "primary",
        ms: 100,
      },
      {
        type: "task",
        at,
        event: "completed",
        agent: "medium",
        model: "model-a",
        selection: "fallback",
        fallbackFrom: "model-a",
        modelReason: "retry on fallback",
        ms: 300,
        tokens: 500,
        cost: 0.1,
      },
      { type: "task", at, event: "failed", agent: "fast", selection: "bogus", ms: 50 },
    ] as unknown as Event[])
    const text = render(summary)
    expect(text).toContain(
      "selection: primary=1 ordered=0 explicit=0 fallback=1 tier=0 unknown=1",
    )
    expect(text).toContain("agent/models: 2")
    expect(text).toContain(
      "  agent=fast model=unknown: started=0 completed=0 failed=1 retried=0 blocked=0 cancelled=0 " +
        "tokens=0 cost=0.0000; median 50ms, p90 50ms",
    )
    expect(text).toContain(
      "  agent=medium model=model-a: started=1 completed=1 failed=0 retried=0 blocked=0 cancelled=0 " +
        "tokens=500 cost=0.1000; median 300ms, p90 300ms",
    )
  })

  test("renders workspace-only logs without declaring no data", () => {
    const text = render(
      summarize([{ type: "workspace", at, action: "created", kind: "git-worktree", taskId: "t1", ok: true, ms: 25 }]),
    )
    expect(text).not.toContain("no data")
    expect(text).toContain("workspaces: created=1 finalized=0 integrated=0 conflict=0 target-dirty=0 removed=0 " +
      "cleanup-failed=0 orphan-removed=0 setup-failed=0; median 25ms, p90 25ms")
    expect(text).toContain("workspace results: ok=1 failed=0 (100%)")
  })

  test("says there is no data when nothing was recorded", () => {
    expect(render(summarize([]))).toContain("no data")
  })
})

describe("metrics/scheduler storage", () => {
  test("does not write into the real data dir during tests", () => {
    const previousTest = process.env.OPENCODE_TEST_HOME
    const previousDir = process.env.OPENCODE_METRICS_DIR
    process.env.OPENCODE_TEST_HOME = "/tmp/opencode-test-home"
    delete process.env.OPENCODE_METRICS_DIR
    try {
      expect(metricsFile()).toBeUndefined()
    } finally {
      process.env.OPENCODE_TEST_HOME = previousTest
      if (previousDir === undefined) delete process.env.OPENCODE_METRICS_DIR
      else process.env.OPENCODE_METRICS_DIR = previousDir
    }
  })

  test("an explicit metrics dir wins over the test guard", async () => {
    await using tmp = await tmpdir()
    const previousTest = process.env.OPENCODE_TEST_HOME
    const previousDir = process.env.OPENCODE_METRICS_DIR
    process.env.OPENCODE_TEST_HOME = "/tmp/opencode-test-home"
    process.env.OPENCODE_METRICS_DIR = tmp.path
    try {
      expect(metricsFile()).toBe(path.join(tmp.path, "scheduler.jsonl"))
    } finally {
      process.env.OPENCODE_TEST_HOME = previousTest
      if (previousDir === undefined) delete process.env.OPENCODE_METRICS_DIR
      else process.env.OPENCODE_METRICS_DIR = previousDir
    }
  })

  test("appends events and reads them back, ignoring malformed lines", async () => {
    await using tmp = await tmpdir()
    const file = path.join(tmp.path, "scheduler.jsonl")
    await append(file, { type: "task", at, event: "started", taskId: "t1" })
    await append(file, { type: "spawn", at, ok: true, ms: 40 })
    await append(file, { type: "workspace", at, action: "created", kind: "jj-workspace", taskId: "t1", ok: true, ms: 60 })
    await append(file, {
      type: "workspace",
      at,
      action: "conflict",
      kind: "git-worktree",
      taskId: "t1",
      ok: false,
      ms: 80,
      reason: "target dirty",
    })
    await Bun.write(
      file,
      (await Bun.file(file).text()) + "not json\n42\n{\"type\":\"task\"}\n",
    )

    const events = await read(file)
    expect(events).toHaveLength(4)
    expect(events[2]).toEqual({
      type: "workspace",
      at,
      action: "created",
      kind: "jj-workspace",
      taskId: "t1",
      ok: true,
      ms: 60,
    })
    expect(summarize(events)).toMatchObject({
      started: 1,
      spawn: { total: 1, ok: 1, medianMs: 40 },
      workspace: {
        total: 2,
        created: 1,
        conflict: 1,
        ok: 1,
        failed: 1,
        successRate: 0.5,
        medianMs: 80,
        p90Ms: 80,
      },
    })
  })

  test("reads back task selection metadata and tolerates unknown selection values", async () => {
    await using tmp = await tmpdir()
    const file = path.join(tmp.path, "scheduler.jsonl")
    await append(file, {
      type: "task",
      at,
      event: "started",
      taskId: "t1",
      agent: "medium",
      model: "model-a",
      profile: "fast",
      selection: "fallback",
      fallbackFrom: "model-b",
      modelReason: "rate limited",
    })
    await append(file, {
      type: "task",
      at,
      event: "started",
      taskId: "t2",
      selection: "future-source" as never,
    })

    const events = await read(file)
    expect(events).toHaveLength(2)
    expect(events[0]).toMatchObject({
      profile: "fast",
      selection: "fallback",
      fallbackFrom: "model-b",
      modelReason: "rate limited",
    })
    const summary = summarize(events)
    expect(summary.selection.fallback).toBe(1)
    expect(summary.selection.unknown).toBe(1)
    expect(summary.agentModels).toHaveLength(1)
  })

  test("returns an empty list for a missing file", async () => {
    await using tmp = await tmpdir()
    expect(await read(path.join(tmp.path, "missing.jsonl"))).toEqual([])
  })
})
