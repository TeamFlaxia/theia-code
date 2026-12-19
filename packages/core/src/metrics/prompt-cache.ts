export * as PromptCache from "./prompt-cache.js"

import { appendFile, mkdir } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import type { TokenUsage } from "@opencode/schema/token-usage"

/**
 * Structured prompt-cache and step measurements.
 *
 * Entries are kept in a bounded in-memory collector: a ring buffer per session, and a bounded
 * number of sessions with LRU eviction. This keeps long sessions and many concurrent sessions
 * from growing memory without bound. `createCollector` exists for tests and isolated diagnostics;
 * the module-level `record`, `entries`, `snapshot`, and `clear` use one shared collector.
 *
 * Records are also appended fire-and-forget to `$OPENCODE_METRICS_DIR/prompt-cache.jsonl`, or
 * `<data>/opencode/metrics/prompt-cache.jsonl`. Under `OPENCODE_TEST_HOME`, record() writes no
 * file unless `OPENCODE_METRICS_DIR` is set, so tests never pollute the real data directory.
 *
 * `kind` keeps primary step traffic separate from compaction and background precompute usage, so
 * consumers can inspect them without double counting.
 */
export type Kind = "step" | "compaction" | "background"

export interface Estimate {
  readonly measured: number
  readonly estimated: number
}

export interface RecordInput {
  readonly sessionID: string
  readonly providerID: string
  readonly modelID: string
  /** Agent handling the step, so cache efficiency can be compared by role/audit agent. */
  readonly agent?: string
  /** Defaults to "step". Compaction and background callers should label their entries explicitly. */
  readonly kind?: Kind
  /** Normalized token usage. A missing usage records nothing. */
  readonly usage?: TokenUsage.Info
  readonly latencyMs?: number
  /** Prompt size used to prepare the request, if the runner or compaction computed one. */
  readonly estimate?: Estimate
  readonly queries?: number
  readonly retryAttempt?: number
  readonly finish?: string
  readonly at?: number
}

export interface Entry {
  readonly at: number
  readonly sessionID: string
  readonly kind: Kind
  readonly providerID: string
  readonly modelID: string
  readonly agent?: string
  /** Total prompt input tokens: uncached input plus cache read and cache write. */
  readonly inputTokens: number
  readonly uncachedInputTokens: number
  readonly cacheReadTokens: number
  readonly cacheWriteTokens: number
  /** cacheReadTokens / inputTokens, or 0 when the prompt had no input tokens. */
  readonly cacheHitRatio: number
  readonly outputTokens: number
  readonly latencyMs?: number
  readonly estimate?: Estimate
  /** Prompt size predicted by the runner: estimate.measured plus estimate.estimated. */
  readonly estimatedInputTokens?: number
  /** Provider inputTokens minus estimatedInputTokens; positive means the estimate was low. */
  readonly estimateErrorTokens?: number
  readonly queries?: number
  readonly retryAttempt?: number
  readonly finish?: string
}

export type Event = Entry

export interface Summary {
  readonly count: number
  readonly byKind: Record<Kind, number>
  readonly inputTokens: number
  readonly uncachedInputTokens: number
  readonly cacheReadTokens: number
  readonly cacheWriteTokens: number
  /** Aggregate cacheReadTokens / inputTokens, or 0 when there were no input tokens. */
  readonly cacheHitRatio: number
  readonly outputTokens: number
  readonly medianLatencyMs: number | undefined
  readonly p90LatencyMs: number | undefined
  /** Mean absolute token error of estimates that were recorded. */
  readonly estimateErrorTokens: number | undefined
  readonly queries: number
  readonly byAgent: Record<
    string,
    {
      readonly count: number
      readonly inputTokens: number
      readonly uncachedInputTokens: number
      readonly cacheReadTokens: number
      readonly cacheWriteTokens: number
      readonly cacheHitRatio: number
    }
  >
}

export interface Options {
  readonly maxEntriesPerSession?: number
  readonly maxSessions?: number
}

export interface Snapshot {
  readonly entries: ReadonlyArray<Entry>
  readonly summary: Summary
}

export interface Collector {
  readonly record: (input: RecordInput) => Entry | undefined
  readonly entries: (sessionID?: string) => ReadonlyArray<Entry>
  readonly snapshot: (sessionID?: string) => Snapshot
  readonly clear: (sessionID?: string) => void
}

export const MAX_ENTRIES_PER_SESSION = 200
export const MAX_SESSIONS = 200

const finite = (value: number | undefined) => (Number.isFinite(value) ? (value ?? 0) : 0)
const safe = (value: number | undefined) => Math.max(0, finite(value ?? 0))

const makeEntry = (input: RecordInput, at: number): Entry => {
  const usage = input.usage!
  const uncachedInputTokens = safe(usage.input)
  const cacheReadTokens = safe(usage.cache.read)
  const cacheWriteTokens = safe(usage.cache.write)
  const inputTokens = uncachedInputTokens + cacheReadTokens + cacheWriteTokens
  const estimate = input.estimate
  const estimatedInputTokens =
    estimate === undefined ? undefined : safe(estimate.measured) + safe(estimate.estimated)
  return {
    at,
    sessionID: input.sessionID,
    kind: input.kind ?? "step",
    providerID: input.providerID,
    modelID: input.modelID,
    ...(input.agent === undefined ? {} : { agent: input.agent }),
    inputTokens,
    uncachedInputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    cacheHitRatio: inputTokens === 0 ? 0 : cacheReadTokens / inputTokens,
    outputTokens: safe(usage.output),
    ...(input.latencyMs === undefined ? {} : { latencyMs: safe(input.latencyMs) }),
    ...(estimate === undefined
      ? {}
      : {
          estimate: { measured: safe(estimate.measured), estimated: safe(estimate.estimated) },
          estimatedInputTokens: estimatedInputTokens!,
          estimateErrorTokens: inputTokens - estimatedInputTokens!,
        }),
    ...(input.queries === undefined ? {} : { queries: safe(input.queries) }),
    ...(input.retryAttempt === undefined ? {} : { retryAttempt: input.retryAttempt }),
    ...(input.finish === undefined ? {} : { finish: input.finish }),
  }
}

interface Ring {
  readonly items: Array<Entry | undefined>
  start: number
  count: number
}

const pushRing = (ring: Ring, entry: Entry) => {
  if (ring.count < ring.items.length) {
    ring.items[(ring.start + ring.count) % ring.items.length] = entry
    ring.count++
    return
  }
  ring.items[ring.start] = entry
  ring.start = (ring.start + 1) % ring.items.length
}

const readRing = (ring: Ring) =>
  Array.from({ length: ring.count }, (_, index) => ring.items[(ring.start + index) % ring.items.length]).filter(
    (entry): entry is Entry => entry !== undefined,
  )

export function createCollector(options: Options = {}): Collector {
  const maxEntriesPerSession = Math.max(1, Math.floor(options.maxEntriesPerSession ?? MAX_ENTRIES_PER_SESSION))
  const maxSessions = Math.max(1, Math.floor(options.maxSessions ?? MAX_SESSIONS))
  const sessions = new Map<string, Ring>()

  const touch = (sessionID: string, ring: Ring) => {
    sessions.delete(sessionID)
    sessions.set(sessionID, ring)
  }

  const record = (input: RecordInput): Entry | undefined => {
    if (input.usage === undefined) return undefined
    const entry = makeEntry(input, input.at ?? Date.now())
    const existing = sessions.get(input.sessionID)
    if (existing) {
      pushRing(existing, entry)
      touch(input.sessionID, existing)
      return entry
    }
    const ring: Ring = { items: new Array(maxEntriesPerSession), start: 0, count: 0 }
    pushRing(ring, entry)
    sessions.set(input.sessionID, ring)
    while (sessions.size > maxSessions) {
      const oldest = sessions.keys().next().value
      if (oldest === undefined) break
      sessions.delete(oldest)
    }
    return entry
  }

  const entries = (sessionID?: string): ReadonlyArray<Entry> => {
    if (sessionID !== undefined) {
      const ring = sessions.get(sessionID)
      return ring === undefined ? [] : readRing(ring)
    }
    return [...sessions.values()].flatMap(readRing)
  }

  const snapshot = (sessionID?: string): Snapshot => {
    const collected = entries(sessionID)
    return { entries: collected, summary: summarize(collected) }
  }

  const clear = (sessionID?: string) => {
    if (sessionID === undefined) sessions.clear()
    else sessions.delete(sessionID)
  }

  return { record, entries, snapshot, clear }
}

const defaultCollector = createCollector()

export function metricsFile(): string | undefined {
  const explicit = process.env.OPENCODE_METRICS_DIR
  if (explicit !== undefined && explicit !== "") return path.join(explicit, "prompt-cache.jsonl")
  // A test run must not write into the developer's real data directory.
  if (process.env.OPENCODE_TEST_HOME !== undefined) return undefined
  const dataHome = process.env.XDG_DATA_HOME ?? path.join(os.homedir(), ".local", "share")
  return path.join(dataHome, "opencode", "metrics", "prompt-cache.jsonl")
}

export async function append(file: string, event: Event) {
  await mkdir(path.dirname(file), { recursive: true })
  await appendFile(file, `${JSON.stringify(event)}\n`)
}

/** Fire-and-forget: measurement must never fail or slow down the step that reports it. */
export function record(input: RecordInput): Entry | undefined {
  const entry = defaultCollector.record(input)
  if (entry === undefined) return undefined
  const file = metricsFile()
  if (file !== undefined) void append(file, entry).catch(() => {})
  return entry
}

export const entries = (sessionID?: string): ReadonlyArray<Entry> => defaultCollector.entries(sessionID)

export const snapshot = (sessionID?: string): Snapshot => defaultCollector.snapshot(sessionID)

export const clear = (sessionID?: string) => defaultCollector.clear(sessionID)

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
        if (!("at" in value) || !("sessionID" in value) || !("kind" in value)) return []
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

const numbers = (values: readonly (number | undefined)[]) =>
  values.filter((value): value is number => typeof value === "number" && Number.isFinite(value))

export function summarize(events: readonly Event[]): Summary {
  const byKind: Record<Kind, number> = { step: 0, compaction: 0, background: 0 }
  let inputTokens = 0
  let uncachedInputTokens = 0
  let cacheReadTokens = 0
  let cacheWriteTokens = 0
  let outputTokens = 0
  let queries = 0
  const latencies: Array<number | undefined> = []
  const estimateErrors: number[] = []
  const agents = new Map<
    string,
    { count: number; input: number; uncached: number; read: number; write: number }
  >()
  for (const event of events) {
    byKind[event.kind] = (byKind[event.kind] ?? 0) + 1
    inputTokens += safe(event.inputTokens)
    uncachedInputTokens += safe(event.uncachedInputTokens)
    cacheReadTokens += safe(event.cacheReadTokens)
    cacheWriteTokens += safe(event.cacheWriteTokens)
    outputTokens += safe(event.outputTokens)
    queries += safe(event.queries)
    latencies.push(event.latencyMs)
    if (event.estimateErrorTokens !== undefined) estimateErrors.push(Math.abs(event.estimateErrorTokens))
    if (event.agent !== undefined) {
      const current = agents.get(event.agent) ?? { count: 0, input: 0, uncached: 0, read: 0, write: 0 }
      current.count++
      current.input += safe(event.inputTokens)
      current.uncached += safe(event.uncachedInputTokens)
      current.read += safe(event.cacheReadTokens)
      current.write += safe(event.cacheWriteTokens)
      agents.set(event.agent, current)
    }
  }
  const byAgent = Object.fromEntries(
    [...agents].map(([agent, values]) => [
      agent,
      {
        count: values.count,
        inputTokens: values.input,
        uncachedInputTokens: values.uncached,
        cacheReadTokens: values.read,
        cacheWriteTokens: values.write,
        cacheHitRatio: values.input === 0 ? 0 : values.read / values.input,
      },
    ]),
  )
  const latencyValues = numbers(latencies)
  return {
    count: events.length,
    byKind,
    inputTokens,
    uncachedInputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    cacheHitRatio: inputTokens === 0 ? 0 : cacheReadTokens / inputTokens,
    outputTokens,
    medianLatencyMs: percentile(latencyValues, 0.5),
    p90LatencyMs: percentile(latencyValues, 0.9),
    estimateErrorTokens:
      estimateErrors.length === 0
        ? undefined
        : estimateErrors.reduce((sum, error) => sum + error, 0) / estimateErrors.length,
    queries,
    byAgent,
  }
}

export function render(summary: Summary): string {
  if (summary.count === 0) return ["=== Prompt cache ===", "no data"].join("\n")
  const latency =
    summary.medianLatencyMs === undefined
      ? "no latency"
      : `step median ${Math.round(summary.medianLatencyMs)}ms, p90 ${Math.round(summary.p90LatencyMs ?? summary.medianLatencyMs)}ms`
  const estimate =
    summary.estimateErrorTokens === undefined
      ? "no estimate"
      : `mean |estimate error| ${Math.round(summary.estimateErrorTokens)} tokens`
  const hit = `${Math.round(summary.cacheHitRatio * 100)}%`
  const agents = Object.entries(summary.byAgent)
    .sort(([, a], [, b]) => b.inputTokens - a.inputTokens)
    .map(
      ([agent, values]) =>
        `${agent}: ${Math.round(values.cacheHitRatio * 100)}% hit (${values.cacheReadTokens} read, ${values.cacheWriteTokens} write, ${values.uncachedInputTokens} uncached / ${values.inputTokens} input)`,
    )
  return [
    "=== Prompt cache ===",
    `steps: ${summary.count} (${summary.byKind.step} step, ${summary.byKind.compaction} compaction, ${summary.byKind.background} background)`,
    `cache hit ${hit} (${summary.cacheReadTokens} read, ${summary.cacheWriteTokens} write, ${summary.uncachedInputTokens} uncached / ${summary.inputTokens} input)`,
    `${latency}; ${estimate}`,
    ...agents,
  ].join("\n")
}
