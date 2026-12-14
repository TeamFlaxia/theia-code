import { describe, expect, test } from "bun:test"
import path from "path"
import { append, metricsFile, read, render, summarize, type Event } from "@opencode/core/metrics/lsp"
import { tmpdir } from "./fixture/tmpdir"

const at = 1_000

describe("metrics/lsp summarize", () => {
  test("counts starts, failures and the cold-start median and p90", () => {
    const events: Event[] = [
      { type: "start", at, ok: true, ms: 300 },
      { type: "start", at, ok: true, ms: 100 },
      { type: "start", at, ok: true, ms: 200 },
      { type: "start", at, ok: false, ms: 50 },
      { type: "call", at, mode: "diagnostics", ok: true, ms: 10 },
      { type: "call", at, mode: "definition", ok: false, ms: 20 },
      { type: "edit", at, attached: true, count: 2 },
      { type: "edit", at, attached: false, count: 0 },
    ]
    expect(summarize(events)).toEqual({
      starts: 4,
      startFailures: 1,
      coldMedianMs: 200,
      coldP90Ms: 300,
      calls: 2,
      callFailures: 1,
      edits: 2,
      attached: 1,
    })
  })

  test("handles an empty log", () => {
    expect(summarize([])).toEqual({
      starts: 0,
      startFailures: 0,
      coldMedianMs: undefined,
      coldP90Ms: undefined,
      calls: 0,
      callFailures: 0,
      edits: 0,
      attached: 0,
    })
  })

  test("renders counts, the cold start and the attachment rate", () => {
    const text = render({
      starts: 4,
      startFailures: 1,
      coldMedianMs: 200,
      coldP90Ms: 300,
      calls: 2,
      callFailures: 1,
      edits: 4,
      attached: 1,
    })
    expect(text).toContain("starts: 4 (1 failed)")
    expect(text).toContain("cold start median 200ms, p90 300ms")
    expect(text).toContain("calls: 2 (1 failed)")
    expect(text).toContain("edit diagnostics: 1/4 attached (25%)")
  })

  test("says there is no data when nothing was recorded", () => {
    expect(render(summarize([]))).toContain("no data")
  })
})

describe("metrics/lsp storage", () => {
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
      expect(metricsFile()).toBe(path.join(tmp.path, "lsp.jsonl"))
    } finally {
      process.env.OPENCODE_TEST_HOME = previousTest
      if (previousDir === undefined) delete process.env.OPENCODE_METRICS_DIR
      else process.env.OPENCODE_METRICS_DIR = previousDir
    }
  })
  test("appends events and reads them back, ignoring malformed lines", async () => {
    await using tmp = await tmpdir()
    const file = path.join(tmp.path, "lsp.jsonl")
    await append(file, { type: "start", at, ok: true, ms: 120 })
    await append(file, { type: "edit", at, attached: true, count: 1 })
    await Bun.write(file, (await Bun.file(file).text()) + "not json\n")

    const events = await read(file)
    expect(events).toHaveLength(2)
    expect(summarize(events)).toMatchObject({ starts: 1, edits: 1, attached: 1, coldMedianMs: 120 })
  })

  test("returns an empty list for a missing file", async () => {
    await using tmp = await tmpdir()
    expect(await read(path.join(tmp.path, "missing.jsonl"))).toEqual([])
  })
})
