import { describe, expect, test } from "bun:test"
import {
  buildBaseline,
  DEFAULT_TOLERANCES,
  evaluateBudget,
  type Baseline,
  type Metrics,
} from "../src/perf-budget"

const BASE_METRICS: Metrics = {
  cliWarmStartupMs: 100,
  cliColdStartupMs: 200,
  cliBaselineRssMb: 50,
  historyMedianMs: 10,
  historyMessages: 500,
  historyMsPerMessage: 0.02,
  historyQueries: 5,
}

function makeBaseline(overrides: Partial<Metrics> = {}, tolerances = DEFAULT_TOLERANCES): Baseline {
  return buildBaseline({
    metrics: { ...BASE_METRICS, ...overrides },
    config: { historyMessages: 500, historyRuns: 3, startupRuns: 3 },
    tolerances,
    machine: {
      platform: "linux",
      arch: "x64",
      bunVersion: "test",
      cpuModel: "test-cpu",
      cpuCount: 1,
    },
    generatedAt: "2026-01-01T00:00:00.000Z",
  })
}

function current(overrides: Partial<Metrics> = {}): Metrics {
  return { ...BASE_METRICS, ...overrides }
}

describe("evaluateBudget", () => {
  test("passes unchanged metrics", () => {
    const result = evaluateBudget(makeBaseline(), current())
    expect(result.ok).toBe(true)
    expect(result.checks.every((check) => check.status === "pass")).toBe(true)
  })

  test("time metrics allow exactly the configured percentage", () => {
    const baseline = makeBaseline({ cliWarmStartupMs: 100, historyMedianMs: 100, historyMsPerMessage: 100 })
    const within = evaluateBudget(
      baseline,
      current({ cliWarmStartupMs: 125, historyMedianMs: 125, historyMsPerMessage: 125 }),
    )
    expect(within.ok).toBe(true)

    const over = evaluateBudget(baseline, current({ cliWarmStartupMs: 126, historyMedianMs: 126 }))
    expect(over.ok).toBe(false)
    const failures = over.checks.filter((check) => check.status === "fail").map((check) => check.metric)
    expect(failures).toEqual(["cliWarmStartupMs", "historyMedianMs"])
  })

  test("RSS allows 15% by default and fails beyond it", () => {
    const baseline = makeBaseline({ cliBaselineRssMb: 100 })
    expect(evaluateBudget(baseline, current({ cliBaselineRssMb: 115 })).ok).toBe(true)
    const result = evaluateBudget(baseline, current({ cliBaselineRssMb: 115.1 }))
    expect(result.ok).toBe(false)
    const check = result.checks.find((entry) => entry.metric === "cliBaselineRssMb")
    expect(check?.status).toBe("fail")
    expect(check?.allowed).toBeCloseTo(115)
  })

  test("SQL statement count must not exceed baseline even when timing improves", () => {
    const baseline = makeBaseline({ historyQueries: 5 })
    expect(evaluateBudget(baseline, current({ historyQueries: 5 })).ok).toBe(true)
    expect(evaluateBudget(baseline, current({ historyQueries: 4 })).ok).toBe(true)
    const result = evaluateBudget(baseline, current({ historyQueries: 6, historyMedianMs: 1 }))
    expect(result.ok).toBe(false)
    const check = result.checks.find((entry) => entry.metric === "historyQueries")
    expect(check?.status).toBe("fail")
    expect(check?.allowed).toBe(5)
  })

  test("history message count must match the baseline exactly", () => {
    const baseline = makeBaseline({ historyMessages: 500 })
    const lower = evaluateBudget(baseline, current({ historyMessages: 400 }))
    expect(lower.ok).toBe(false)
    expect(lower.checks.find((check) => check.metric === "historyMessages")?.status).toBe("fail")
    const higher = evaluateBudget(baseline, current({ historyMessages: 600 }))
    expect(higher.ok).toBe(false)
  })

  test("custom tolerances override baseline tolerances", () => {
    const baseline = makeBaseline({ cliWarmStartupMs: 100 }, { timePct: 5, rssPct: 5 })
    expect(evaluateBudget(baseline, current({ cliWarmStartupMs: 104 })).ok).toBe(true)
    const strict = evaluateBudget(baseline, current({ cliWarmStartupMs: 104 }), { timePct: 2, rssPct: 5 })
    expect(strict.ok).toBe(false)
    const relaxed = evaluateBudget(baseline, current({ cliWarmStartupMs: 110 }), { timePct: 20, rssPct: 5 })
    expect(relaxed.ok).toBe(true)
  })

  test("missing current metrics are skipped instead of failing", () => {
    const baseline = makeBaseline()
    const result = evaluateBudget(
      baseline,
      current({
        cliWarmStartupMs: null,
        cliColdStartupMs: null,
        cliBaselineRssMb: null,
        historyMedianMs: null,
        historyMsPerMessage: null,
        historyMessages: null,
        historyQueries: null,
      }),
    )
    expect(result.ok).toBe(true)
    expect(result.checks.every((check) => check.status === "skipped")).toBe(true)
  })

  test("baseline without a recorded metric is skipped", () => {
    const baseline = makeBaseline({ cliWarmStartupMs: null })
    const result = evaluateBudget(baseline, current({ cliWarmStartupMs: 999 }))
    expect(result.ok).toBe(true)
    const check = result.checks.find((entry) => entry.metric === "cliWarmStartupMs")
    expect(check?.status).toBe("skipped")
    expect(check?.reason).toBe("no baseline value recorded")
  })
})

describe("buildBaseline", () => {
  test("rounds metrics and copies config, tolerances, and machine", () => {
    const baseline = buildBaseline({
      metrics: {
        ...BASE_METRICS,
        cliWarmStartupMs: 123.4567,
        cliColdStartupMs: 234.5678,
        cliBaselineRssMb: 54.321,
        historyMedianMs: 12.34567,
        historyMsPerMessage: 0.0246913,
      },
      config: { historyMessages: 400, historyRuns: 2, startupRuns: 1 },
      tolerances: { timePct: 30, rssPct: 20 },
      machine: { platform: "linux", arch: "x64", bunVersion: "1", cpuModel: null, cpuCount: 2 },
      generatedAt: "2026-02-02T00:00:00.000Z",
    })
    expect(baseline.version).toBe(1)
    expect(baseline.generatedAt).toBe("2026-02-02T00:00:00.000Z")
    expect(baseline.config).toEqual({ historyMessages: 400, historyRuns: 2, startupRuns: 1 })
    expect(baseline.tolerances).toEqual({ timePct: 30, rssPct: 20 })
    expect(baseline.metrics.cliWarmStartupMs).toBe(123.46)
    expect(baseline.metrics.cliColdStartupMs).toBe(234.57)
    expect(baseline.metrics.cliBaselineRssMb).toBe(54.32)
    expect(baseline.metrics.historyMedianMs).toBe(12.346)
    expect(baseline.metrics.historyMsPerMessage).toBe(0.0247)
  })
})
