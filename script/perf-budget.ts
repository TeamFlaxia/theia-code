#!/usr/bin/env bun

/**
 * Performance regression budget checker for Theia Code (plan T20).
 *
 * Runs the Phase 0 benchmarks (`packages/core/script/bench-history.ts` and
 * `packages/cli/script/bench-startup.ts`) with reduced runs/messages, parses
 * their JSON reports, and compares the collected metrics against a stored
 * baseline:
 *   - time metrics (CLI warm/cold startup, history load median and per-message
 *     load): fail when slower than baseline by more than the time tolerance
 *     (default +25%)
 *   - RSS metric (baseline peak CLI RSS): fail when higher than baseline by
 *     more than the RSS tolerance (default +15%)
 *   - SQL statement count: must not exceed the baseline
 *   - history message count: must match the baseline, otherwise timings are
 *     not comparable
 *
 * Baselines are machine-sensitive; regenerate one on the machine where the
 * check is enforced. Tolerances are intentionally generous to absorb run-to-run
 * noise.
 *
 * Usage:
 *   bun script/perf-budget.ts                        check against stored baseline
 *   bun script/perf-budget.ts --update-baseline      measure and write baseline
 *   bun script/perf-budget.ts --json                 print JSON output
 *   bun script/perf-budget.ts --skip-startup         skip CLI startup benchmark
 *   bun script/perf-budget.ts --skip-history         skip history benchmark
 *   bun script/perf-budget.ts --baseline <path>      alternate baseline file
 *   bun script/perf-budget.ts --help                 show this message
 *
 * Options:
 *   --baseline <path>        Baseline JSON file (default: script/perf-budget.baseline.json)
 *   --update-baseline        Measure current metrics and overwrite the baseline
 *   --skip-startup           Do not run the CLI startup benchmark
 *   --skip-history           Do not run the session-history benchmark
 *   --messages <n>           Synthetic history messages (default: baseline config or 500)
 *   --history-runs <n>       Measured history loads (default: baseline config or 3)
 *   --startup-runs <n>       Measured warm and cold startup runs each (default: baseline config or 3)
 *   --time-tolerance <pct>   Override time regression tolerance percentage
 *   --rss-tolerance <pct>    Override RSS regression tolerance percentage
 *   --json                   Print a single JSON report instead of a table
 *   --help                   Show this message
 *
 * Exit codes: 0 when all checked metrics pass (or the baseline was updated),
 * 1 on a regression, invalid arguments, a failed benchmark, or a missing/invalid
 * baseline in check mode.
 */

import { existsSync, mkdirSync, readFileSync } from "node:fs"
import { cpus } from "node:os"
import path from "node:path"
import { parseArgs } from "node:util"
import {
  buildBaseline,
  DEFAULT_CONFIG,
  DEFAULT_TOLERANCES,
  evaluateBudget,
  type Baseline,
  type BudgetConfig,
  type Check,
  type Machine,
  type Metrics,
  type Tolerances,
} from "../packages/script/src/perf-budget"

const args = parseArgs({
  args: process.argv.slice(2),
  options: {
    baseline: { type: "string" },
    "update-baseline": { type: "boolean" },
    "skip-startup": { type: "boolean" },
    "skip-history": { type: "boolean" },
    messages: { type: "string" },
    "history-runs": { type: "string" },
    "startup-runs": { type: "string" },
    "time-tolerance": { type: "string" },
    "rss-tolerance": { type: "string" },
    json: { type: "boolean" },
    help: { type: "boolean" },
  },
})

if (args.values.help) {
  console.log(`Performance regression budget checker for Theia Code.

Usage: bun script/perf-budget.ts [options]

Options:
  --baseline <path>        Baseline JSON file (default: script/perf-budget.baseline.json)
  --update-baseline        Measure current metrics and overwrite the baseline
  --skip-startup           Do not run the CLI startup benchmark
  --skip-history           Do not run the session-history benchmark
  --messages <n>           Synthetic history messages (default: baseline config or ${DEFAULT_CONFIG.historyMessages})
  --history-runs <n>       Measured history loads (default: baseline config or ${DEFAULT_CONFIG.historyRuns})
  --startup-runs <n>       Measured warm and cold startup runs each (default: baseline config or ${DEFAULT_CONFIG.startupRuns})
  --time-tolerance <pct>   Override time regression tolerance percentage (default ${DEFAULT_TOLERANCES.timePct})
  --rss-tolerance <pct>    Override RSS regression tolerance percentage (default ${DEFAULT_TOLERANCES.rssPct})
  --json                   Print a single JSON report instead of a table
  --help                   Show this message

Runs packages/core/script/bench-history.ts and packages/cli/script/bench-startup.ts
and compares their JSON metrics with the baseline. SQL statement and history
message counts must not exceed/match the baseline; time and RSS allow the
configured regression percentages.`)
  process.exit(0)
}

const repoRoot = path.resolve(import.meta.dirname, "..")
const baselinePath = args.values.baseline
  ? path.resolve(process.cwd(), args.values.baseline)
  : path.join(import.meta.dirname, "perf-budget.baseline.json")

function positiveInt(value: string | undefined, flag: string): number | undefined {
  if (value === undefined) return undefined
  const parsed = Number(value)
  if (!Number.isInteger(parsed) || parsed < 1) throw new Error(`${flag} must be a positive integer`)
  return parsed
}

function nonNegativeNumber(value: string | undefined, flag: string): number | undefined {
  if (value === undefined) return undefined
  const parsed = Number(value)
  if (!Number.isFinite(parsed) || parsed < 0) throw new Error(`${flag} must be a non-negative number`)
  return parsed
}

const flagMessages = positiveInt(args.values.messages, "--messages")
const flagHistoryRuns = positiveInt(args.values["history-runs"], "--history-runs")
const flagStartupRuns = positiveInt(args.values["startup-runs"], "--startup-runs")
const flagTimeTolerance = nonNegativeNumber(args.values["time-tolerance"], "--time-tolerance")
const flagRssTolerance = nonNegativeNumber(args.values["rss-tolerance"], "--rss-tolerance")
const updateBaseline = args.values["update-baseline"] === true
const skipStartup = args.values["skip-startup"] === true
const skipHistory = args.values["skip-history"] === true
const jsonOutput = args.values.json === true

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function parseBaseline(value: unknown): Baseline {
  if (!isRecord(value)) throw new Error(`baseline must be a JSON object: ${baselinePath}`)
  if (value.version !== 1) throw new Error(`unsupported baseline version in ${baselinePath}: ${String(value.version)}`)
  if (!isRecord(value.metrics)) throw new Error(`baseline is missing metrics: ${baselinePath}`)
  if (!isRecord(value.config)) throw new Error(`baseline is missing config: ${baselinePath}`)
  if (!isRecord(value.tolerances)) throw new Error(`baseline is missing tolerances: ${baselinePath}`)
  return value as unknown as Baseline
}

function loadBaselineIfPresent(): Baseline | null {
  if (!existsSync(baselinePath)) return null
  try {
    return parseBaseline(JSON.parse(readFileSync(baselinePath, "utf8")))
  } catch (error) {
    throw new Error(
      `failed to read baseline ${baselinePath}: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
}

function readMachine(): Machine {
  const cores = cpus()
  return {
    platform: process.platform,
    arch: process.arch,
    bunVersion: Bun.version,
    cpuModel: cores[0]?.model ?? null,
    cpuCount: cores.length,
  }
}

async function runBenchmark(script: string, flags: string[]): Promise<unknown> {
  const proc = Bun.spawn([process.execPath, path.join(repoRoot, script), ...flags], {
    cwd: repoRoot,
    stdout: "pipe",
    stderr: "pipe",
    signal: AbortSignal.timeout(180_000),
  })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  if (exitCode !== 0) {
    throw new Error(`${script} exited with code ${exitCode}: ${stderr.trim() || stdout.trim() || "(no output)"}`)
  }
  try {
    return JSON.parse(stdout) as unknown
  } catch (error) {
    throw new Error(
      `${script} produced invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
}

function readField(report: unknown, keys: string[]): unknown {
  let current = report
  for (const key of keys) {
    if (!isRecord(current) || !(key in current)) {
      throw new Error(`benchmark output is missing ${keys.join(".")}`)
    }
    current = current[key]
  }
  return current
}

function numberAt(report: unknown, keys: string[]): number {
  const value = readField(report, keys)
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`benchmark output field ${keys.join(".")} is not a finite number`)
  }
  return value
}

function optionalNumberAt(report: unknown, keys: string[]): number | null {
  const value = readField(report, keys)
  if (value === null || value === undefined) return null
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`benchmark output field ${keys.join(".")} is not a finite number`)
  }
  return value
}

async function measureHistory(messages: number, runs: number): Promise<Partial<Metrics>> {
  const report = await runBenchmark("packages/core/script/bench-history.ts", [
    "--messages",
    String(messages),
    "--runs",
    String(runs),
    "--warmup",
    "1",
    "--json",
  ])
  const medianMs = numberAt(report, ["summary", "medianMs"])
  const measuredMessages = numberAt(report, ["messages"])
  const queries = numberAt(report, ["summary", "queries"])
  return {
    historyMedianMs: medianMs,
    historyMessages: measuredMessages,
    historyMsPerMessage: medianMs / measuredMessages,
    historyQueries: queries,
  }
}

async function measureStartup(runs: number): Promise<Partial<Metrics>> {
  const report = await runBenchmark("packages/cli/script/bench-startup.ts", [
    "--mode",
    "version",
    "--runs",
    String(runs),
    "--json",
  ])
  return {
    cliWarmStartupMs: numberAt(report, ["warm", "summary", "medianMs"]),
    cliColdStartupMs: numberAt(report, ["cold", "summary", "medianMs"]),
    cliBaselineRssMb: optionalNumberAt(report, ["baselineRssMb"]),
  }
}

function formatValue(value: number | null, unit: string): string {
  if (value === null) return "n/a"
  if (unit === "ms") return `${value.toFixed(2)} ms`
  if (unit === "ms/message") return `${value.toFixed(4)} ms/message`
  if (unit === "MB") return `${value.toFixed(1)} MB`
  return `${value} ${unit}`
}

function formatDeltaPct(value: number | null): string {
  if (value === null) return ""
  return `, ${value >= 0 ? "+" : ""}${value.toFixed(1)}%`
}

function printChecks(checks: Check[], baseline: Baseline, tolerances: Tolerances) {
  console.log(
    `Performance budget check against ${baselinePath} (tolerances: time +${tolerances.timePct}%, RSS +${tolerances.rssPct}%, SQL statements exact max, messages exact)`,
  )
  for (const check of checks) {
    const status = (check.status === "skipped" ? "SKIP" : check.status.toUpperCase()).padEnd(4)
    if (check.status === "skipped") {
      console.log(`  ${status} ${check.label.padEnd(27)} skipped (${check.reason})`)
      continue
    }
    const limit =
      check.metric === "historyQueries"
        ? `, must not exceed ${formatValue(check.baseline, check.unit)}`
        : check.metric === "historyMessages"
          ? `, must match ${formatValue(check.baseline, check.unit)}`
          : `, limit ${formatValue(check.allowed, check.unit)}`
    console.log(
      `  ${status} ${check.label.padEnd(27)} ${formatValue(check.current, check.unit)} (baseline ${formatValue(check.baseline, check.unit)}${formatDeltaPct(check.deltaPct)}${limit})`,
    )
    if (check.status === "fail" && check.reason) console.log(`       ${check.reason}`)
  }
}

async function main() {
  if (skipStartup && skipHistory) throw new Error("cannot skip both --skip-startup and --skip-history")

  const existing = loadBaselineIfPresent()
  if (!updateBaseline && existing === null) {
    throw new Error(`baseline not found: ${baselinePath}; run with --update-baseline to create it`)
  }

  const config: BudgetConfig = {
    historyMessages: flagMessages ?? existing?.config.historyMessages ?? DEFAULT_CONFIG.historyMessages,
    historyRuns: flagHistoryRuns ?? existing?.config.historyRuns ?? DEFAULT_CONFIG.historyRuns,
    startupRuns: flagStartupRuns ?? existing?.config.startupRuns ?? DEFAULT_CONFIG.startupRuns,
  }
  const tolerances: Tolerances = {
    timePct: flagTimeTolerance ?? existing?.tolerances.timePct ?? DEFAULT_TOLERANCES.timePct,
    rssPct: flagRssTolerance ?? existing?.tolerances.rssPct ?? DEFAULT_TOLERANCES.rssPct,
  }

  const metrics: Metrics = {
    cliWarmStartupMs: null,
    cliColdStartupMs: null,
    cliBaselineRssMb: null,
    historyMedianMs: null,
    historyMessages: null,
    historyMsPerMessage: null,
    historyQueries: null,
  }

  if (!skipHistory) Object.assign(metrics, await measureHistory(config.historyMessages, config.historyRuns))
  if (!skipStartup) Object.assign(metrics, await measureStartup(config.startupRuns))

  if (updateBaseline) {
    const baseline = buildBaseline({
      metrics,
      config,
      tolerances,
      machine: readMachine(),
    })
    mkdirSync(path.dirname(baselinePath), { recursive: true })
    await Bun.write(baselinePath, `${JSON.stringify(baseline, null, 2)}\n`)
    if (jsonOutput) {
      console.log(JSON.stringify(baseline, null, 2))
      return
    }
    console.log(`Updated baseline at ${baselinePath}`)
    console.log(
      `  config: history messages=${config.historyMessages}, history runs=${config.historyRuns}, startup runs=${config.startupRuns}`,
    )
    console.log(`  tolerances: time +${tolerances.timePct}%, RSS +${tolerances.rssPct}%`)
    console.log(
      `  machine: ${baseline.machine.platform} ${baseline.machine.arch}, bun ${baseline.machine.bunVersion}, ${baseline.machine.cpuCount} cpus${baseline.machine.cpuModel ? ` (${baseline.machine.cpuModel})` : ""}`,
    )
    console.log(`  CLI warm startup: ${formatValue(baseline.metrics.cliWarmStartupMs, "ms")}`)
    console.log(`  CLI cold startup: ${formatValue(baseline.metrics.cliColdStartupMs, "ms")}`)
    console.log(`  CLI baseline peak RSS: ${formatValue(baseline.metrics.cliBaselineRssMb, "MB")}`)
    console.log(
      `  History ${baseline.metrics.historyMessages ?? "n/a"} messages: median ${formatValue(baseline.metrics.historyMedianMs, "ms")} (${formatValue(baseline.metrics.historyMsPerMessage, "ms/message")}), ${formatValue(baseline.metrics.historyQueries, "statements")}`,
    )
    return
  }

  // existing is guaranteed non-null in check mode by the guard above.
  const baseline = existing as Baseline
  const evaluation = evaluateBudget(baseline, metrics, tolerances)
  if (jsonOutput) {
    console.log(
      JSON.stringify(
        {
          ok: evaluation.ok,
          baselinePath,
          baseline: { path: baselinePath, generatedAt: baseline.generatedAt, machine: baseline.machine },
          config,
          tolerances,
          metrics,
          checks: evaluation.checks,
        },
        null,
        2,
      ),
    )
  } else {
    printChecks(evaluation.checks, baseline, tolerances)
    if (evaluation.ok) {
      console.log("PASS: all performance budgets met")
    } else {
      const failures = evaluation.checks.filter((check) => check.status === "fail").length
      console.log(`FAIL: ${failures} metric(s) regressed beyond budget`)
    }
  }
  if (!evaluation.ok) process.exit(1)
}

try {
  await main()
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exit(1)
}
