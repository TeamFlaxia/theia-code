import { appendFile, mkdir } from "node:fs/promises"
import os from "node:os"
import path from "node:path"

/**
 * Lightweight, append-only LSP measurements. Kept dependency-free and outside the Effect runtime so the
 * `script/metrics.ts` harness can read the same file the tools write.
 *
 * Records go to `$OPENCODE_METRICS_DIR/lsp.jsonl`, or `<data>/opencode/metrics/lsp.jsonl`. Tests set
 * `OPENCODE_TEST_HOME`, and record() then writes nothing so a test run never pollutes the real data dir.
 */
export type Event =
  | { readonly type: "start"; readonly at: number; readonly ok: boolean; readonly ms: number }
  | { readonly type: "call"; readonly at: number; readonly mode: string; readonly ok: boolean; readonly ms: number }
  | { readonly type: "edit"; readonly at: number; readonly attached: boolean; readonly count: number }

export interface Summary {
  readonly starts: number
  readonly startFailures: number
  readonly coldMedianMs: number | undefined
  readonly coldP90Ms: number | undefined
  readonly calls: number
  readonly callFailures: number
  readonly edits: number
  readonly attached: number
}

export function metricsFile(): string | undefined {
  const explicit = process.env.OPENCODE_METRICS_DIR
  if (explicit !== undefined && explicit !== "") return path.join(explicit, "lsp.jsonl")
  // A test run must not write into the developer's real data directory.
  if (process.env.OPENCODE_TEST_HOME !== undefined) return undefined
  const dataHome = process.env.XDG_DATA_HOME ?? path.join(os.homedir(), ".local", "share")
  return path.join(dataHome, "opencode", "metrics", "lsp.jsonl")
}

export async function append(file: string, event: Event) {
  await mkdir(path.dirname(file), { recursive: true })
  await appendFile(file, `${JSON.stringify(event)}\n`)
}

/** Fire-and-forget: measurement must never fail or slow down the tool that reports it. */
export function record(event: WithoutAt<Event>) {
  const file = metricsFile()
  if (file === undefined) return
  void append(file, { ...event, at: Date.now() } as Event).catch(() => {})
}

type WithoutAt<T> = T extends Event ? Omit<T, "at"> : never

export async function read(file: string): Promise<Event[]> {
  const text = await Bun.file(file)
    .text()
    .catch(() => "")
  return text
    .split("\n")
    .flatMap((line) => {
      if (line.trim() === "") return []
      try {
        const value: unknown = JSON.parse(line)
        if (typeof value !== "object" || value === null) return []
        if (!("type" in value) || !("at" in value)) return []
        return [value as Event]
      } catch {
        return []
      }
    })
}

const percentile = (values: readonly number[], fraction: number) => {
  if (values.length === 0) return undefined
  const sorted = [...values].sort((a, b) => a - b)
  // Nearest-rank: the p90 of three samples is the largest, not the middle one.
  return sorted[Math.min(sorted.length - 1, Math.ceil((sorted.length - 1) * fraction))]
}

export function summarize(events: readonly Event[]): Summary {
  const starts = events.filter((event): event is Extract<Event, { type: "start" }> => event.type === "start")
  const calls = events.filter((event): event is Extract<Event, { type: "call" }> => event.type === "call")
  const edits = events.filter((event): event is Extract<Event, { type: "edit" }> => event.type === "edit")
  const cold = starts.filter((event) => event.ok).map((event) => event.ms)
  return {
    starts: starts.length,
    startFailures: starts.filter((event) => !event.ok).length,
    coldMedianMs: percentile(cold, 0.5),
    coldP90Ms: percentile(cold, 0.9),
    calls: calls.length,
    callFailures: calls.filter((event) => !event.ok).length,
    edits: edits.length,
    attached: edits.filter((event) => event.attached).length,
  }
}

export function render(summary: Summary) {
  if (summary.starts === 0 && summary.calls === 0 && summary.edits === 0) {
    return ["=== 4. LSP ===", "no data"].join("\n")
  }
  const cold =
    summary.coldMedianMs === undefined
      ? "no successful start"
      : `cold start median ${summary.coldMedianMs}ms, p90 ${summary.coldP90Ms}ms`
  const rate = summary.edits === 0 ? "n/a" : `${Math.round((summary.attached / summary.edits) * 100)}%`
  return [
    "=== 4. LSP ===",
    `starts: ${summary.starts} (${summary.startFailures} failed); ${cold}`,
    `calls: ${summary.calls} (${summary.callFailures} failed)`,
    `edit diagnostics: ${summary.attached}/${summary.edits} attached (${rate})`,
  ].join("\n")
}
