#!/usr/bin/env bun

/**
 * Phase 0 gate measurement harness for docs/archive/implementation-plan.md.
 *
 * Developer-only tool. It opens the Theia Code SQLite database READ-ONLY and
 * prints the baselines the plan's 観測 section needs. It never writes to the
 * database; `--json` additionally writes a snapshot under docs/metrics/.
 *
 * Metric definitions (exact):
 *
 * Tool-call order. Within one session, tool calls are ordered by the owning
 * `session_message.seq`, then `session_part.ordinal`. Only `session_part`
 * rows with `type = 'tool'` count as tool calls.
 *
 * 1. grep/glob miss rate (roadmap #1 / plan P6).
 *    - A grep call is a miss when its decoded part has `name = 'grep'`,
 *      `state.status = 'completed'`, and either `state.metadata.matches === 0`
 *      or its first content text starts with "No matches found".
 *    - A glob call is a miss when `name = 'glob'`, `state.status = 'completed'`,
 *      and either `state.metadata.count === 0` or its first content text
 *      starts with "No files found".
 *    - Miss rate = misses / completed calls of that tool.
 *    - "Recovered" means at least one of the next 3 recorded tool calls in the
 *      SAME session is a successful follow-up: a `read` with `status =
 *      'completed'` and non-empty content, or a `glob` with `status =
 *      'completed'` and `metadata.count > 0`. This deliberately does not
 *      verify that the recovered path matches the failed query, so the
 *      recovery number is an UPPER BOUND on genuine recovery. Recovery rate =
 *      recovered misses / misses.
 *
 * 2. Test-run frequency and cost (roadmap #3 baseline).
 *    - A test run is a tool call named `shell` (or `bash` / `execute`) whose
 *      `state.input.command` string matches
 *      `/\bbun\s+test\b|--changed\b|--affected\b/`. One call counts once even
 *      if it matches several patterns. Counts are per session; tokens and cost come from
 *      `session_v2` so the plan's "テスト実行 token 削減 < 20%" baseline can be
 *      recomputed later.
 *
 * 3. Per-session summary.
 *    - id/title from `session_v2` (20 most recent), message count and
 *      assistant steps from `session_message`, tool-call count from
 *      `session_part`, tokens as the sum of the five token columns, and cost
 *      from `session_v2.cost`. Grand totals cover all sessions, not just the
 *      listed 20.
 *
 * Usage: bun run script/metrics.ts [--db <path>] [--lsp <path>] [--scheduler <path>] [--json] [--limit <n>]
 */

import { Database } from "bun:sqlite"
import fs from "fs/promises"
import os from "os"
import path from "path"
import { parseArgs } from "util"
import { read, render, summarize, type Summary } from "../src/metrics/lsp.js"

const scheduler = await import("../src/metrics/scheduler.js")

const root = path.resolve(import.meta.dirname, "../../..")
const args = parseArgs({
  args: process.argv.slice(2),
  options: {
    db: { type: "string" },
    lsp: { type: "string" },
    scheduler: { type: "string" },
    json: { type: "boolean" },
    limit: { type: "string" },
    help: { type: "boolean" },
  },
})

if (args.values.help) {
  console.log(`Phase 0 metrics for Theia Code (read-only).

Usage: bun run script/metrics.ts [options]

Options:
  --db <path>         Database file (default: $OPENCODE_DB or the XDG data dir)
  --lsp <path>        LSP events file (default: metrics/lsp.jsonl beside the database)
  --scheduler <path>  Scheduler events file (default: metrics/scheduler.jsonl beside the database)
  --json              Also write docs/metrics/metrics.json
  --limit <n>         Number of recent sessions to list (default: 20)
  --help              Show this message`)
  process.exit(0)
}

const filename = args.values.db ?? defaultDatabasePath()
const limit = parseLimit(args.values.limit)

if (!(await Bun.file(filename).exists())) {
  printNoData(`no data: database not found at ${filename}`)
  await printMetricsLogs(filename, args.values.lsp, args.values.scheduler)
  process.exit(0)
}

const db = openReadOnly(filename)
db.exec("PRAGMA query_only = ON")

try {
  if (!hasTable("session_v2") || !hasTable("session_message") || !hasTable("session_part")) {
    printNoData(`no data: ${filename} does not contain the session_v2/session_message/session_part tables`)
    await printMetricsLogs(filename, args.values.lsp, args.values.scheduler)
    process.exit(0)
  }

  const sessions = loadSessions()
  const messages = loadMessages()
  const tools = loadToolCalls()
  const lspFile = args.values.lsp ?? path.join(path.dirname(filename), "metrics", "lsp.jsonl")
  const schedulerFile = args.values.scheduler ?? path.join(path.dirname(filename), "metrics", "scheduler.jsonl")
  const report: Report = {
    ...buildReport(sessions, messages, tools),
    lsp: summarize(await read(lspFile)),
    scheduler: scheduler.summarize(await scheduler.read(schedulerFile)),
  }

  printReport(report)

  if (args.values.json) {
    const target = path.join(root, "docs/metrics/metrics.json")
    await fs.mkdir(path.dirname(target), { recursive: true })
    await Bun.write(target, JSON.stringify(report, null, 2) + "\n")
    console.log(`\nJSON written to ${target} (dev-only; docs/metrics/ is gitignored)`)
  }
} finally {
  db.close()
}

function defaultDatabasePath() {
  const explicit = process.env.OPENCODE_DB
  if (explicit && explicit !== ":memory:") return path.resolve(explicit)
  const dataHome = process.env.XDG_DATA_HOME ?? path.join(os.homedir(), ".local", "share")
  const candidates = [
    path.join(dataHome, "opencode", "opencode.db"),
    path.join(dataHome, "opencode", "opencode-next.db"),
  ]
  const existing = candidates.find((candidate) => Bun.file(candidate).exists())
  return existing ?? candidates[0] ?? ""
}

function parseLimit(value: string | boolean | undefined) {
  if (typeof value !== "string") return 20
  const parsed = Number.parseInt(value, 10)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 20
}

function openReadOnly(file: string) {
  return new Database(file, { readonly: true, strict: true })
}

function hasTable(name: string) {
  return (
    db
      .query<{ name: string }, [string]>("select name from sqlite_master where type = 'table' and name = ?")
      .get(name) !== null
  )
}

interface SessionRow {
  id: string
  title: string | null
  cost: number
  tokens_input: number
  tokens_output: number
  tokens_reasoning: number
  tokens_cache_read: number
  tokens_cache_write: number
  time_created: number
}

interface MessageRow {
  session_id: string
  messages: number
  assistant: number
}

interface ToolRow {
  session_id: string
  message_id: string
  ordinal: number
  seq: number
  data: string
}

interface ToolCall {
  sessionID: string
  messageID: string
  ordinal: number
  seq: number
  name: string
  status: string
  input: Record<string, unknown>
  text: string
  metadata: Record<string, unknown>
}

interface SessionSummary {
  id: string
  title: string
  messages: number
  steps: number
  toolCalls: number
  tokens: number
  cost: number
  timeCreated: number
}

interface ToolMetrics {
  calls: number
  misses: number
  recovered: number
}

interface Report {
  generatedAt: string
  database: string
  sessions: { total: number; messages: number; assistantSteps: number; toolCalls: number; tokens: number; cost: number }
  search: { grep: ToolMetrics; glob: ToolMetrics; combined: ToolMetrics }
  testRuns: { total: number; bySession: Array<{ id: string; title: string; calls: number; tokens: number; cost: number }> }
  sessionSummary: SessionSummary[]
  lsp?: Summary
  scheduler?: ReturnType<typeof scheduler.summarize>
}

function loadSessions() {
  return db
    .query<SessionRow, []>(
      `select id, title, cost, tokens_input, tokens_output, tokens_reasoning,
              tokens_cache_read, tokens_cache_write, time_created
       from session_v2 order by time_created desc`,
    )
    .all()
}

function loadMessages() {
  return db
    .query<MessageRow, []>(
      `select session_id, count(*) as messages,
              sum(case when type = 'assistant' then 1 else 0 end) as assistant
       from session_message group by session_id`,
    )
    .all()
}

function loadToolCalls() {
  return db
    .query<ToolRow, []>(
      `select p.session_id, p.message_id, p.ordinal, p.data, m.seq
       from session_part p
       join session_message m on m.id = p.message_id
       where p.type = 'tool'
       order by p.session_id, m.seq, p.ordinal`,
    )
    .all()
}

function buildReport(sessions: SessionRow[], messages: MessageRow[], rows: ToolRow[]): Report {
  const calls = rows.map(toToolCall).filter((call): call is ToolCall => call !== undefined)
  const sessionsByID = new Map(sessions.map((session) => [session.id, session]))
  const messagesByID = new Map(messages.map((message) => [message.session_id, message]))
  const toolCounts = countBy(calls, (call) => call.sessionID)
  const search = searchMetrics(calls)
  const testSessions = testRunCounts(calls)

  const sessionSummary = sessions.slice(0, limit).map((session) => {
    const message = messagesByID.get(session.id)
    return {
      id: session.id,
      title: session.title ?? "(untitled)",
      messages: message?.messages ?? 0,
      steps: message?.assistant ?? 0,
      toolCalls: toolCounts.get(session.id) ?? 0,
      tokens: totalTokens(session),
      cost: session.cost,
      timeCreated: session.time_created,
    }
  })

  return {
    generatedAt: new Date().toISOString(),
    database: filename,
    sessions: {
      total: sessions.length,
      messages: sessions.reduce((total, session) => total + (messagesByID.get(session.id)?.messages ?? 0), 0),
      assistantSteps: sessions.reduce((total, session) => total + (messagesByID.get(session.id)?.assistant ?? 0), 0),
      toolCalls: calls.length,
      tokens: sessions.reduce((total, session) => total + totalTokens(session), 0),
      cost: sessions.reduce((total, session) => total + session.cost, 0),
    },
    search,
    testRuns: {
      total: testSessions.reduce((total, entry) => total + entry.calls, 0),
      bySession: testSessions
        .flatMap(({ id, calls: count }) => {
          const session = sessionsByID.get(id)
          if (!session) return []
          return [
            {
              id,
              title: session.title ?? "(untitled)",
              calls: count,
              tokens: totalTokens(session),
              cost: session.cost,
            },
          ]
        })
        .sort((left, right) => right.calls - left.calls)
        .slice(0, limit),
    },
    sessionSummary,
  }
}

function toToolCall(row: ToolRow): ToolCall | undefined {
  const decoded = parseJSON(row.data)
  if (!isRecord(decoded)) return undefined
  const name = typeof decoded.name === "string" ? decoded.name : undefined
  if (!name) return undefined
  const state = isRecord(decoded.state) ? decoded.state : {}
  return {
    sessionID: row.session_id,
    messageID: row.message_id,
    ordinal: row.ordinal,
    seq: row.seq,
    name,
    status: typeof state.status === "string" ? state.status : "unknown",
    input: isRecord(state.input) ? state.input : {},
    text: contentText(state.content),
    metadata: isRecord(state.metadata) ? state.metadata : {},
  }
}

function searchMetrics(calls: ToolCall[]) {
  const bySession = groupBy(calls, (call) => call.sessionID)
  const grep: ToolMetrics = { calls: 0, misses: 0, recovered: 0 }
  const glob: ToolMetrics = { calls: 0, misses: 0, recovered: 0 }

  for (const sessionCalls of bySession.values()) {
    for (let index = 0; index < sessionCalls.length; index++) {
      const call = sessionCalls[index]
      if (call.name === "grep") {
        grep.calls++
        if (isGrepMiss(call)) {
          grep.misses++
          if (recoveredWithin(sessionCalls, index)) grep.recovered++
        }
        continue
      }
      if (call.name === "glob") {
        glob.calls++
        if (isGlobMiss(call)) {
          glob.misses++
          if (recoveredWithin(sessionCalls, index)) glob.recovered++
        }
      }
    }
  }

  return {
    grep,
    glob,
    combined: {
      calls: grep.calls + glob.calls,
      misses: grep.misses + glob.misses,
      recovered: grep.recovered + glob.recovered,
    },
  }
}

function isGrepMiss(call: ToolCall) {
  if (call.name !== "grep" || call.status !== "completed") return false
  return call.metadata.matches === 0 || call.text.startsWith("No matches found")
}

function isGlobMiss(call: ToolCall) {
  if (call.name !== "glob" || call.status !== "completed") return false
  return call.metadata.count === 0 || call.text.startsWith("No files found")
}

function recoveredWithin(calls: ToolCall[], index: number) {
  return calls.slice(index + 1, index + 4).some(isRecoveryCall)
}

function isRecoveryCall(call: ToolCall) {
  if (call.status !== "completed") return false
  if (call.name === "read") return call.text.trim().length > 0
  if (call.name === "glob") return typeof call.metadata.count === "number" && call.metadata.count > 0
  return false
}

function isTestRun(call: ToolCall) {
  if (call.name !== "shell" && call.name !== "bash" && call.name !== "execute") return false
  const command = typeof call.input.command === "string" ? call.input.command : JSON.stringify(call.input)
  return /\bbun\s+test\b|--changed\b|--affected\b/.test(command)
}

function testRunCounts(calls: ToolCall[]) {
  const counts = new Map<string, number>()
  for (const call of calls) {
    if (!isTestRun(call)) continue
    counts.set(call.sessionID, (counts.get(call.sessionID) ?? 0) + 1)
  }
  return [...counts].map(([id, calls]) => ({ id, calls }))
}

function printReport(report: Report) {
  printSearch(report.search)
  printTestRuns(report.testRuns)
  printSessionSummary(report)
  if (report.lsp) {
    console.log("")
    console.log(render(report.lsp))
  }
  if (report.scheduler) {
    console.log("")
    console.log(scheduler.render(report.scheduler))
  }
}

async function printMetricsLogs(
  filename: string,
  lspOverride: string | undefined,
  schedulerOverride: string | undefined,
) {
  const lspFile = lspOverride ?? path.join(path.dirname(filename), "metrics", "lsp.jsonl")
  const schedulerFile = schedulerOverride ?? path.join(path.dirname(filename), "metrics", "scheduler.jsonl")
  console.log("")
  console.log(render(summarize(await read(lspFile))))
  console.log("")
  console.log(scheduler.render(scheduler.summarize(await scheduler.read(schedulerFile))))
}

function printSearch(search: Report["search"]) {
  console.log("=== 1. grep/glob 空振り率 (search miss rate) ===")
  if (search.combined.calls === 0) {
    console.log("no data: no completed grep/glob tool calls found")
    console.log("")
    return
  }
  printToolRow("grep", search.grep)
  printToolRow("glob", search.glob)
  printToolRow("combined", search.combined)
  console.log("")
}

function printToolRow(label: string, metrics: ToolMetrics) {
  const rate = metrics.calls === 0 ? 0 : (metrics.misses / metrics.calls) * 100
  const recovery = metrics.misses === 0 ? 0 : (metrics.recovered / metrics.misses) * 100
  console.log(
    `${label.padEnd(10)} calls=${pad(metrics.calls)} misses=${pad(metrics.misses)} ` +
      `miss_rate=${rate.toFixed(1)}% recovered_within_3=${pad(metrics.recovered)} ` +
      `recovery_rate=${recovery.toFixed(1)}%`,
  )
  if (label === "combined") {
    console.log("  recovery is an upper bound: any successful read/glob within 3 calls counts, path match is not verified")
  }
}

function printTestRuns(testRuns: Report["testRuns"]) {
  console.log("=== 2. テスト実行の頻度とコスト (test run frequency & cost) ===")
  if (testRuns.total === 0) {
    console.log("no data: no shell tool call mentioned `bun test`, `--changed`, or `--affected`")
    console.log("")
    return
  }
  console.log(`total test runs: ${testRuns.total}`)
  console.log(`${"session".padEnd(28)} ${"calls".padStart(6)} ${"tokens".padStart(10)} ${"cost".padStart(10)}  title`)
  for (const entry of testRuns.bySession) {
    console.log(
      `${entry.id.slice(0, 28).padEnd(28)} ${String(entry.calls).padStart(6)} ` +
        `${formatNumber(entry.tokens).padStart(10)} ${entry.cost.toFixed(4).padStart(10)}  ${truncate(entry.title, 48)}`,
    )
  }
  console.log("")
}

function printSessionSummary(report: Report) {
  console.log("=== 3. セッション別サマリ (per-session summary) ===")
  const totals = report.sessions
  console.log(
    `totals: sessions=${totals.total} messages=${totals.messages} assistant_steps=${totals.assistantSteps} ` +
      `tool_calls=${totals.toolCalls} tokens=${formatNumber(totals.tokens)} cost=${totals.cost.toFixed(4)}`,
  )
  if (report.sessionSummary.length === 0) {
    console.log("no data: no sessions found in session_v2")
    return
  }
  console.log(
    `${"session".padEnd(28)} ${"msgs".padStart(6)} ${"steps".padStart(6)} ${"tools".padStart(6)} ` +
      `${"tokens".padStart(10)} ${"cost".padStart(10)}  title`,
  )
  for (const session of report.sessionSummary) {
    console.log(
      `${session.id.slice(0, 28).padEnd(28)} ${String(session.messages).padStart(6)} ` +
        `${String(session.steps).padStart(6)} ${String(session.toolCalls).padStart(6)} ` +
        `${formatNumber(session.tokens).padStart(10)} ${session.cost.toFixed(4).padStart(10)}  ` +
        truncate(session.title, 48),
    )
  }
}

function printNoData(message: string) {
  console.log(message)
  console.log("")
  console.log("=== 1. grep/glob 空振り率 (search miss rate) ===")
  console.log("no data")
  console.log("")
  console.log("=== 2. テスト実行の頻度とコスト (test run frequency & cost) ===")
  console.log("no data")
  console.log("")
  console.log("=== 3. セッション別サマリ (per-session summary) ===")
  console.log("no data")
}

function totalTokens(session: SessionRow) {
  return (
    session.tokens_input +
    session.tokens_output +
    session.tokens_reasoning +
    session.tokens_cache_read +
    session.tokens_cache_write
  )
}

function contentText(content: unknown) {
  if (!Array.isArray(content)) return ""
  return content
    .flatMap((part) => (isRecord(part) && typeof part.text === "string" ? [part.text] : []))
    .join("\n")
}

function parseJSON(value: string): unknown {
  try {
    return JSON.parse(value)
  } catch {
    return undefined
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function countBy<T>(items: T[], key: (item: T) => string) {
  const counts = new Map<string, number>()
  for (const item of items) {
    const id = key(item)
    counts.set(id, (counts.get(id) ?? 0) + 1)
  }
  return counts
}

function groupBy<T>(items: T[], key: (item: T) => string) {
  const groups = new Map<string, T[]>()
  for (const item of items) {
    const id = key(item)
    const group = groups.get(id)
    if (group) group.push(item)
    else groups.set(id, [item])
  }
  return groups
}

function formatNumber(value: number) {
  return value.toLocaleString("en-US")
}

function pad(value: number) {
  return String(value).padStart(5)
}

function truncate(value: string, width: number) {
  return value.length <= width ? value : `${value.slice(0, width - 1)}…`
}
