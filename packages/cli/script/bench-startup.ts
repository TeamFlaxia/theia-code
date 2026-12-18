#!/usr/bin/env bun

/**
 * Phase 0 CLI short-command startup benchmark for Theia Code.
 *
 * Spawns `bun packages/cli/src/index.ts --version` (or `--help`) repeatedly and
 * reports elapsed wall-clock time and peak resident set size (RSS). Warm runs
 * populate a private Bun transpiler cache directory before measuring; cold
 * runs disable the transpiler cache (`BUN_RUNTIME_TRANSPILER_CACHE_PATH=0`).
 * The OS page cache is not dropped, so "cold" here means a cold Bun
 * transpiler cache, not a cold machine.
 *
 * RSS is sampled from `/proc/<pid>/status` on Linux and reported as null on
 * platforms without procfs.
 *
 * Usage:
 *   bun run script/bench-startup.ts [--mode version|help] [--runs 5]
 *                                   [--entry ../src/index.ts] [--json] [--help]
 *
 * Options:
 *   --mode <mode>    Short command to run: "version" (--version, default) or "help" (--help)
 *   --runs <n>       Measured warm and cold runs each (default: 5)
 *   --entry <path>   CLI entry file (default: ../src/index.ts relative to this script)
 *   --json           Print a single JSON report instead of a table
 *   --help           Show this message
 *
 * Exits non-zero on invalid arguments, a missing entry file, a non-zero child
 * exit code, or a timeout.
 */

import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { parseArgs } from "node:util"

const args = parseArgs({
  args: process.argv.slice(2),
  options: {
    mode: { type: "string" },
    runs: { type: "string" },
    entry: { type: "string" },
    json: { type: "boolean" },
    help: { type: "boolean" },
  },
})

if (args.values.help) {
  console.log(`CLI short-command startup benchmark for Theia Code.

Usage: bun run script/bench-startup.ts [options]

Options:
  --mode <mode>    Short command to run: "version" (--version, default) or "help" (--help)
  --runs <n>       Measured warm and cold runs each (default: 5)
  --entry <path>   CLI entry file (default: ../src/index.ts relative to this script)
  --json           Print JSON instead of a table
  --help           Show this message

Warm runs use a private warmed Bun transpiler cache; cold runs set
BUN_RUNTIME_TRANSPILER_CACHE_PATH=0. Peak RSS is sampled from /proc on Linux.`)
  process.exit(0)
}

const mode = args.values.mode ?? "version"
if (mode !== "version" && mode !== "help") {
  console.error('--mode must be "version" or "help"')
  process.exit(1)
}
const runCount = args.values.runs === undefined ? 5 : Number(args.values.runs)
if (!Number.isInteger(runCount) || runCount < 1) {
  console.error("--runs must be a positive integer")
  process.exit(1)
}
const entry = path.resolve(import.meta.dirname, args.values.entry ?? "../src/index.ts")
if (!existsSync(entry)) {
  console.error(`CLI entry not found: ${entry}`)
  process.exit(1)
}
const cliArgs = mode === "help" ? ["--help"] : ["--version"]
const bun = process.execPath
const linux = process.platform === "linux"

type Sample = { durationMs: number; maxRssMb: number | null }

function readPeakRssKb(pid: number): number | null {
  if (!linux) return null
  try {
    const status = readFileSync(`/proc/${pid}/status`, "utf8")
    const highWater = status.match(/^VmHWM:\s+(\d+)\s+kB/m)?.[1]
    const current = status.match(/^VmRSS:\s+(\d+)\s+kB/m)?.[1]
    const value = Number(highWater ?? current)
    return highWater === undefined && current === undefined ? null : Number.isFinite(value) ? value : null
  } catch {
    // The child can exit between spawn and the read; procfs then has no entry.
    return null
  }
}

async function runOnce(env: Record<string, string>, timeoutMs = 30_000): Promise<Sample> {
  const started = Bun.nanoseconds()
  const proc = Bun.spawn([bun, entry, ...cliArgs], {
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, ...env },
    signal: AbortSignal.timeout(timeoutMs),
  })
  let done = false
  let peakKb = 0
  const watcher = (async () => {
    while (!done) {
      const sample = readPeakRssKb(proc.pid)
      if (sample !== null && sample > peakKb) peakKb = sample
      await Bun.sleep(1)
    }
    const finalSample = readPeakRssKb(proc.pid)
    if (finalSample !== null && finalSample > peakKb) peakKb = finalSample
    return peakKb > 0 ? peakKb / 1024 : null
  })()

  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  const durationMs = (Bun.nanoseconds() - started) / 1_000_000
  done = true
  const maxRssMb = await watcher
  if (exitCode !== 0) {
    throw new Error(
      `CLI exited with code ${exitCode}: ${stderr.trim() || stdout.trim() || "(no output)"}`,
    )
  }
  if (stdout.trim().length === 0) throw new Error("CLI produced no output")
  return { durationMs, maxRssMb }
}

function summarize(samples: Sample[]) {
  const durations = samples.map((sample) => sample.durationMs).sort((a, b) => a - b)
  const rss = samples
    .flatMap((sample) => (sample.maxRssMb === null ? [] : [sample.maxRssMb]))
    .sort((a, b) => a - b)
  const median = (values: number[]) =>
    values.length === 0
      ? null
      : values.length % 2 === 1
        ? values[Math.floor(values.length / 2)]!
        : (values[values.length / 2 - 1]! + values[values.length / 2]!) / 2
  return {
    minMs: durations[0] ?? 0,
    medianMs: median(durations) ?? 0,
    meanMs: durations.reduce((sum, duration) => sum + duration, 0) / durations.length,
    maxMs: durations[durations.length - 1] ?? 0,
    rssMedianMb: median(rss),
    rssMaxMb: rss[rss.length - 1] ?? null,
  }
}

async function measure(label: "warm" | "cold", env: Record<string, string>) {
  if (label === "warm") {
    // One unmeasured run populates the private transpiler cache for the measured runs.
    await runOnce(env)
  }
  const samples: Sample[] = []
  for (let index = 0; index < runCount; index += 1) {
    samples.push(await runOnce(env))
  }
  return { runs: samples, summary: summarize(samples) }
}

const warmCache = mkdtempSync(path.join(tmpdir(), "opencode-bench-warm-"))
try {
  const warm = await measure("warm", { BUN_RUNTIME_TRANSPILER_CACHE_PATH: warmCache })
  const cold = await measure("cold", { BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" })
  const report = {
    command: ["bun", entry, ...cliArgs],
    bunVersion: Bun.version,
    platform: process.platform,
    warm,
    cold,
    baselineRssMb: warm.summary.rssMedianMb ?? cold.summary.rssMedianMb,
  }
  if (args.values.json) {
    console.log(JSON.stringify(report, null, 2))
  } else {
    const formatRss = (value: number | null) => (value === null ? "n/a" : `${value.toFixed(1)} MB`)
    console.log(`Startup benchmark: bun ${entry} ${cliArgs.join(" ")} (bun ${report.bunVersion})`)
    for (const [label, result] of [
      ["warm", warm],
      ["cold", cold],
    ] as const) {
      console.log(
        `  ${label}: ${result.summary.medianMs.toFixed(2)} ms median (min ${result.summary.minMs.toFixed(2)}, mean ${result.summary.meanMs.toFixed(2)}, max ${result.summary.maxMs.toFixed(2)}), peak RSS median ${formatRss(result.summary.rssMedianMb)} / max ${formatRss(result.summary.rssMaxMb)}`,
      )
    }
    console.log(
      `  baseline peak RSS: ${formatRss(report.baselineRssMb)}${linux ? "" : " (procfs unavailable)"}`,
    )
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exit(1)
} finally {
  rmSync(warmCache, { recursive: true, force: true })
}
