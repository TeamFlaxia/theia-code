/**
 * Pure budget-evaluation logic for the T20 performance regression checker.
 *
 * The CLI runner lives in `script/perf-budget.ts`; keeping comparison and
 * baseline construction here makes them unit-testable without spawning
 * benchmarks.
 */

export type Tolerances = {
  /** Maximum allowed regression percentage for time metrics. */
  timePct: number
  /** Maximum allowed regression percentage for RSS metrics. */
  rssPct: number
}

export type Machine = {
  platform: string
  arch: string
  bunVersion: string
  cpuModel: string | null
  cpuCount: number
}

export type BudgetConfig = {
  historyMessages: number
  historyRuns: number
  startupRuns: number
}

export type Metrics = {
  cliWarmStartupMs: number | null
  cliColdStartupMs: number | null
  cliBaselineRssMb: number | null
  historyMedianMs: number | null
  historyMessages: number | null
  historyMsPerMessage: number | null
  historyQueries: number | null
}

export type Baseline = {
  version: 1
  generatedAt: string
  machine: Machine
  config: BudgetConfig
  tolerances: Tolerances
  metrics: Metrics
}

export type CheckStatus = "pass" | "fail" | "skipped"

export type Check = {
  metric: keyof Metrics
  label: string
  unit: string
  status: CheckStatus
  baseline: number | null
  current: number | null
  allowed: number | null
  deltaPct: number | null
  reason?: string
}

export type Evaluation = {
  ok: boolean
  checks: Check[]
}

export const DEFAULT_TOLERANCES: Tolerances = {
  timePct: 25,
  rssPct: 15,
}

// 4000 messages keeps the history-load median large enough (~50 ms) that
// scheduling noise is small relative to the 25% time budget; 500 messages
// measured ~2 ms and frequently exceeded the budget from noise alone.
export const DEFAULT_CONFIG: BudgetConfig = {
  historyMessages: 4000,
  historyRuns: 5,
  startupRuns: 3,
}

type ToleranceKind = "time" | "rss" | "exact" | "max"

type MetricDefinition = {
  key: keyof Metrics
  label: string
  unit: string
  tolerance: ToleranceKind
}

const METRIC_DEFINITIONS: MetricDefinition[] = [
  { key: "cliWarmStartupMs", label: "CLI warm startup", unit: "ms", tolerance: "time" },
  { key: "cliColdStartupMs", label: "CLI cold startup", unit: "ms", tolerance: "time" },
  { key: "cliBaselineRssMb", label: "CLI baseline peak RSS", unit: "MB", tolerance: "rss" },
  { key: "historyMedianMs", label: "History load median", unit: "ms", tolerance: "time" },
  { key: "historyMsPerMessage", label: "History load per message", unit: "ms/message", tolerance: "time" },
  { key: "historyMessages", label: "History message count", unit: "messages", tolerance: "exact" },
  { key: "historyQueries", label: "History SQL statements", unit: "statements", tolerance: "max" },
]

/** Compare current metrics against a stored baseline using explicit tolerances. */
export function evaluateBudget(
  baseline: Baseline,
  current: Metrics,
  tolerances: Tolerances = baseline.tolerances,
): Evaluation {
  const checks = METRIC_DEFINITIONS.map((definition): Check => {
    const expected = baseline.metrics[definition.key]
    const actual = current[definition.key]
    const base = {
      metric: definition.key,
      label: definition.label,
      unit: definition.unit,
      baseline: expected,
      current: actual,
    }
    if (expected === null || expected === undefined) {
      return { ...base, status: "skipped", allowed: null, deltaPct: null, reason: "no baseline value recorded" }
    }
    if (actual === null || actual === undefined) {
      return { ...base, status: "skipped", allowed: null, deltaPct: null, reason: "not measured" }
    }

    const deltaPct = expected === 0 ? (actual === 0 ? 0 : null) : ((actual - expected) / expected) * 100
    if (definition.tolerance === "exact") {
      return {
        ...base,
        status: actual === expected ? "pass" : "fail",
        allowed: expected,
        deltaPct,
        reason:
          actual === expected
            ? undefined
            : `${definition.label} must match the baseline (${expected}); current run used ${actual}`,
      }
    }

    const allowedPercent =
      definition.tolerance === "time" ? tolerances.timePct : definition.tolerance === "rss" ? tolerances.rssPct : 0
    const allowed = definition.tolerance === "max" ? expected : expected * (1 + allowedPercent / 100)
    const regressed = definition.tolerance === "max" ? actual > expected : actual > allowed + 1e-9
    return {
      ...base,
      status: regressed ? "fail" : "pass",
      allowed,
      deltaPct,
      reason: regressed
        ? definition.tolerance === "max"
          ? `${definition.label} must not exceed baseline (${expected}); current run used ${actual}`
          : `${definition.label} regressed beyond the +${allowedPercent}% budget`
        : undefined,
    }
  })
  return { ok: checks.every((check) => check.status !== "fail"), checks }
}

function round(value: number | null, digits: number) {
  if (value === null) return null
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}

/** Build a baseline document, rounding machine-sensitive timing values for stable diffs. */
export function buildBaseline(input: {
  metrics: Metrics
  config: BudgetConfig
  tolerances: Tolerances
  machine: Machine
  generatedAt?: string
}): Baseline {
  return {
    version: 1,
    generatedAt: input.generatedAt ?? new Date().toISOString(),
    machine: input.machine,
    config: {
      historyMessages: input.config.historyMessages,
      historyRuns: input.config.historyRuns,
      startupRuns: input.config.startupRuns,
    },
    tolerances: {
      timePct: input.tolerances.timePct,
      rssPct: input.tolerances.rssPct,
    },
    metrics: {
      cliWarmStartupMs: round(input.metrics.cliWarmStartupMs, 2),
      cliColdStartupMs: round(input.metrics.cliColdStartupMs, 2),
      cliBaselineRssMb: round(input.metrics.cliBaselineRssMb, 2),
      historyMedianMs: round(input.metrics.historyMedianMs, 3),
      historyMessages: input.metrics.historyMessages,
      historyMsPerMessage: round(input.metrics.historyMsPerMessage, 4),
      historyQueries: input.metrics.historyQueries,
    },
  }
}
