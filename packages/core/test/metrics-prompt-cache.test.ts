import { describe, expect, test } from "bun:test"
import path from "path"
import type { TokenUsage } from "@opencode/schema/token-usage"
import {
  append,
  createCollector,
  entries,
  metricsFile,
  read,
  record,
  render,
  summarize,
  type Event,
} from "@opencode/core/metrics/prompt-cache"
import { tmpdir } from "./fixture/tmpdir"

const at = 1_000

const usage = (input: number, readTokens: number, writeTokens: number, output = 0): TokenUsage.Info => ({
  input,
  output,
  reasoning: 0,
  cache: { read: readTokens, write: writeTokens },
})

const baseInput = {
  sessionID: "session-1",
  providerID: "anthropic",
  modelID: "claude-sonnet",
}

describe("metrics/prompt-cache collector", () => {
  test("records a step with cache math, estimate error and aggregate summary", () => {
    const collector = createCollector()
    const entry = collector.record({
      ...baseInput,
      kind: "step",
      usage: usage(250, 700, 50, 40),
      latencyMs: 120,
      estimate: { measured: 600, estimated: 300 },
      queries: 3,
      finish: "stop",
      at,
    })
    if (entry === undefined) throw new Error("expected a recorded entry")

    expect(entry).toEqual({
      at,
      sessionID: "session-1",
      kind: "step",
      providerID: "anthropic",
      modelID: "claude-sonnet",
      inputTokens: 1_000,
      uncachedInputTokens: 250,
      cacheReadTokens: 700,
      cacheWriteTokens: 50,
      cacheHitRatio: 0.7,
      outputTokens: 40,
      latencyMs: 120,
      estimate: { measured: 600, estimated: 300 },
      estimatedInputTokens: 900,
      estimateErrorTokens: 100,
      queries: 3,
      finish: "stop",
    })

    const snapshot = collector.snapshot("session-1")
    expect(snapshot.entries).toEqual([entry])
    expect(snapshot.summary).toMatchObject({
      count: 1,
      byKind: { step: 1, compaction: 0, background: 0 },
      inputTokens: 1_000,
      uncachedInputTokens: 250,
      cacheReadTokens: 700,
      cacheWriteTokens: 50,
      cacheHitRatio: 0.7,
      outputTokens: 40,
      medianLatencyMs: 120,
      p90LatencyMs: 120,
      estimateErrorTokens: 100,
      queries: 3,
    })
  })

  test("keeps kind labels distinct for step and background usage", () => {
    const collector = createCollector()
    collector.record({ ...baseInput, kind: "step", usage: usage(100, 300, 0), latencyMs: 10, at })
    collector.record({ ...baseInput, kind: "background", usage: usage(20, 80, 0), latencyMs: 30, at: at + 1 })
    const summary = collector.snapshot().summary
    expect(summary.byKind).toEqual({ step: 1, compaction: 0, background: 1 })
    expect(summary.count).toBe(2)
    expect(summary.cacheHitRatio).toBe(380 / 500)
  })

  test("groups cache efficiency by agent", () => {
    const collector = createCollector()
    collector.record({ ...baseInput, agent: "general", usage: usage(100, 900, 0), at })
    collector.record({ ...baseInput, agent: "reviewer", usage: usage(80, 20, 900), at: at + 1 })
    const summary = collector.snapshot().summary
    expect(summary.byAgent.general).toMatchObject({
      count: 1,
      inputTokens: 1_000,
      cacheReadTokens: 900,
      cacheWriteTokens: 0,
      cacheHitRatio: 0.9,
    })
    expect(summary.byAgent.reviewer).toMatchObject({
      count: 1,
      inputTokens: 1_000,
      cacheReadTokens: 20,
      cacheWriteTokens: 900,
      cacheHitRatio: 0.02,
    })
  })

  test("uses a zero cache hit ratio when the prompt had no input tokens", () => {
    const collector = createCollector()
    const entry = collector.record({ ...baseInput, usage: usage(0, 0, 0), latencyMs: 5, at })
    expect(entry?.inputTokens).toBe(0)
    expect(entry?.cacheHitRatio).toBe(0)
    expect(Number.isNaN(entry?.cacheHitRatio)).toBe(false)
    expect(collector.snapshot().summary.cacheHitRatio).toBe(0)
  })

  test("bounds entries per session and evicts least recently used sessions", () => {
    const collector = createCollector({ maxEntriesPerSession: 2, maxSessions: 2 })
    const add = (sessionID: string, finish: string, timestamp: number) =>
      collector.record({ ...baseInput, sessionID, usage: usage(10, 20, 0), finish, at: timestamp })

    add("s1", "a", 1)
    add("s1", "b", 2)
    add("s1", "c", 3)
    expect(collector.entries("s1").map((entry) => entry.finish)).toEqual(["b", "c"])

    add("s2", "d", 4)
    add("s1", "e", 5)
    add("s3", "f", 6)

    expect(collector.entries("s2")).toEqual([])
    expect(collector.entries("s1").map((entry) => entry.finish)).toEqual(["c", "e"])
    expect(collector.entries("s3").map((entry) => entry.finish)).toEqual(["f"])
    expect(collector.entries().map((entry) => entry.finish)).toEqual(["c", "e", "f"])
  })

  test("records nothing when usage is absent", () => {
    const collector = createCollector()
    expect(collector.record(baseInput)).toBeUndefined()
    expect(collector.entries()).toEqual([])
    expect(collector.snapshot().summary.count).toBe(0)

    expect(record({ ...baseInput, sessionID: "no-usage" })).toBeUndefined()
    expect(entries("no-usage")).toEqual([])
  })
})

describe("metrics/prompt-cache storage", () => {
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
      expect(metricsFile()).toBe(path.join(tmp.path, "prompt-cache.jsonl"))
    } finally {
      process.env.OPENCODE_TEST_HOME = previousTest
      if (previousDir === undefined) delete process.env.OPENCODE_METRICS_DIR
      else process.env.OPENCODE_METRICS_DIR = previousDir
    }
  })

  test("appends entries and reads them back, ignoring malformed lines", async () => {
    await using tmp = await tmpdir()
    const file = path.join(tmp.path, "prompt-cache.jsonl")
    const events: Event[] = [
      {
        at,
        sessionID: "s1",
        kind: "step",
        providerID: "openai",
        modelID: "gpt",
        inputTokens: 100,
        uncachedInputTokens: 40,
        cacheReadTokens: 50,
        cacheWriteTokens: 10,
        cacheHitRatio: 0.5,
        outputTokens: 5,
        latencyMs: 100,
      },
      {
        at: at + 1,
        sessionID: "s1",
        kind: "background",
        providerID: "openai",
        modelID: "gpt",
        inputTokens: 100,
        uncachedInputTokens: 40,
        cacheReadTokens: 50,
        cacheWriteTokens: 10,
        cacheHitRatio: 0.5,
        outputTokens: 5,
        latencyMs: 300,
      },
    ]
    for (const event of events) await append(file, event)
    await Bun.write(file, (await Bun.file(file).text()) + "not json\n")

    const readEvents = await read(file)
    expect(readEvents).toEqual(events)
    expect(summarize(readEvents)).toMatchObject({
      count: 2,
      byKind: { step: 1, compaction: 0, background: 1 },
      inputTokens: 200,
      cacheHitRatio: 0.5,
      medianLatencyMs: 300,
      p90LatencyMs: 300,
    })
    expect(render(summarize(readEvents))).toContain("cache hit 50%")
    expect(render(summarize([]))).toContain("no data")
  })

  test("returns an empty list for a missing file", async () => {
    await using tmp = await tmpdir()
    expect(await read(path.join(tmp.path, "missing.jsonl"))).toEqual([])
  })
})
