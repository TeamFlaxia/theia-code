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
    })
  })

  test("ignores events with unknown modes or types", () => {
    const unknown = [
      { type: "verify", at, mode: "bogus", status: "passed", ms: 10 },
      { type: "future", at },
    ] as unknown as Event[]
    expect(summarize(unknown)).toMatchObject({
      started: 0,
      verify: { total: 1, passed: 1, byMode: { task: { passed: 0, failed: 0, skipped: 0 } } },
    })
  })

  test("renders task, verify, judge and spawn sections", () => {
    const text = render(summarize(events))
    expect(text).toContain("=== 5. Scheduler ===")
    expect(text).toContain(
      "tasks: started=2 completed=1 failed=1 retried=1 blocked=1 cancelled=1 " +
        "completion=50% failure=50% retries=50%",
    )
    expect(text).toContain("task durations: median 200ms, p90 300ms; tokens=1100 cost=0.7500")
    expect(text).toContain("verify: passed=2 failed=1 skipped=1; median 200ms, p90 300ms")
    expect(text).toContain("  typecheck: passed=1 failed=0 skipped=0")
    expect(text).toContain("  task: passed=1 failed=1 skipped=0")
    expect(text).toContain("judge: called=1 skipped=1; median 20ms, p90 20ms")
    expect(text).toContain("spawn: ok=2 failed=1 (67%); median 100ms, p90 150ms")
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
    await Bun.write(file, (await Bun.file(file).text()) + "not json\n42\n{\"type\":\"task\"}\n")

    const events = await read(file)
    expect(events).toHaveLength(2)
    expect(summarize(events)).toMatchObject({ started: 1, spawn: { total: 1, ok: 1, medianMs: 40 } })
  })

  test("returns an empty list for a missing file", async () => {
    await using tmp = await tmpdir()
    expect(await read(path.join(tmp.path, "missing.jsonl"))).toEqual([])
  })
})
