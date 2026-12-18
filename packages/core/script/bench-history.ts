#!/usr/bin/env bun

/**
 * Phase 0 synthetic session-history benchmark for Theia Code.
 *
 * Seeds an in-memory SQLite database with a realistic long session (alternating
 * user messages and assistant messages whose content lives in `session_part`,
 * just like the projector writes it), then measures `SessionHistory.load` and
 * counts the SQL statements it issues. The statement counter wraps a private
 * Bun SQLite client so it also captures the batched `session_part` queries
 * issued by `SessionHistory.withParts`.
 *
 * The database is in-memory and discarded when the process exits; no user
 * database or configuration is read.
 *
 * Usage:
 *   bun run script/bench-history.ts [--messages 1000] [--runs 5] [--warmup 1]
 *                                   [--boundary latest|local] [--json] [--help]
 *
 * Options:
 *   --messages <n>    Total synthetic messages (default: 1000; user/assistant pairs)
 *   --runs <n>        Measured `SessionHistory.load` calls (default: 5)
 *   --warmup <n>      Unmeasured warm-up loads before measuring (default: 1)
 *   --boundary <b>    History boundary: "latest" or "local" (default: latest)
 *   --json            Print a single JSON report instead of a table
 *   --help            Show this message
 *
 * Exits non-zero on invalid arguments, a failed load, or a decoded message count
 * that does not match the synthetic session.
 */

import Sqlite, { type SQLQueryBindings } from "bun:sqlite"
import { parseArgs } from "node:util"
import { Context, DateTime, Effect, Layer, Logger, Schema, Semaphore, Stream } from "effect"
import { Reactivity } from "effect/reactivity"
import { SqlClient, Statement } from "effect/sql"
import type { SqlConnection } from "effect/sql"
import { classifySqliteError, SqlError } from "effect/sql/SqlError"
import { DatabaseBatch } from "@opencode/core/database/batch"
import { Database } from "@opencode/core/database/database"
import { Project } from "@opencode/core/project"
import { ProjectTable } from "@opencode/core/project/sql"
import { AbsolutePath } from "@opencode/core/schema"
import { SessionHistory } from "@opencode/core/session/history"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionMessageTable, SessionPartTable, SessionTable } from "@opencode/core/session/sql"
import { Agent } from "@opencode/schema/agent"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import { Session } from "@opencode/schema/session"
import { Global } from "@opencode/util/global"

const args = parseArgs({
  args: process.argv.slice(2),
  options: {
    messages: { type: "string" },
    runs: { type: "string" },
    warmup: { type: "string" },
    boundary: { type: "string" },
    json: { type: "boolean" },
    help: { type: "boolean" },
  },
})

if (args.values.help) {
  console.log(`Synthetic session-history benchmark for Theia Code.

Usage: bun run script/bench-history.ts [options]

Options:
  --messages <n>    Total synthetic messages (default: 1000; user/assistant pairs)
  --runs <n>        Measured SessionHistory.load calls (default: 5)
  --warmup <n>      Unmeasured warm-up loads before measuring (default: 1)
  --boundary <b>    History boundary: "latest" or "local" (default: latest)
  --json            Print JSON instead of a table
  --help            Show this message`)
  process.exit(0)
}

function positiveInt(value: string | undefined, name: string, fallback: number) {
  if (value === undefined) return fallback
  const parsed = Number(value)
  if (!Number.isInteger(parsed) || parsed < 1) {
    console.error(`${name} must be a positive integer`)
    process.exit(1)
  }
  return parsed
}

function nonNegativeInt(value: string | undefined, name: string, fallback: number) {
  if (value === undefined) return fallback
  const parsed = Number(value)
  if (!Number.isInteger(parsed) || parsed < 0) {
    console.error(`${name} must be a non-negative integer`)
    process.exit(1)
  }
  return parsed
}

const messageCount = positiveInt(args.values.messages, "--messages", 1000)
const runCount = positiveInt(args.values.runs, "--runs", 5)
const warmupCount = nonNegativeInt(args.values.warmup, "--warmup", 1)
const boundary = args.values.boundary ?? "latest"
if (boundary !== "latest" && boundary !== "local") {
  console.error(`--boundary must be "latest" or "local"`)
  process.exit(1)
}
if (messageCount < 2) {
  console.error("--messages must be at least 2 (one user and one assistant message)")
  process.exit(1)
}

const encodeMessage = Schema.encodeSync(SessionMessage.Info)
const encodePart = SessionHistory.encodePart
const counter = { queries: 0 }

// The test helper's SQLite client is not exported, so mirror its single-connection
// shape here with one extra statement counter around each execution.
function makeClient(database: Sqlite, count: { queries: number }) {
  return Effect.gen(function* () {
    yield* Effect.addFinalizer(() => Effect.sync(() => database.close()))
    const prepare = (sql: string, safe: boolean) =>
      database.query<Record<string, unknown>, SQLQueryBindings[]>(sql).safeIntegers(safe)
    const run = <A>(operation: string, f: (safe: boolean) => A) =>
      Effect.withFiber((fiber) =>
        Effect.try({
          try: () => {
            count.queries += 1
            return f(Context.get(fiber.context, SqlClient.SafeIntegers))
          },
          catch: (cause) =>
            new SqlError({
              reason: classifySqliteError(cause, { message: "Failed to execute statement", operation }),
            }),
        }),
      )
    const all = (sql: string, params: ReadonlyArray<unknown>) =>
      run("execute", (safe) => prepare(sql, safe).all(...(params as SQLQueryBindings[])))
    const values = (sql: string, params: ReadonlyArray<unknown>) =>
      run("executeValues", (safe) => prepare(sql, safe).values(...(params as SQLQueryBindings[])))
    const connection: SqlConnection.Connection = {
      execute: (sql, params, transformRows) =>
        transformRows ? Effect.map(all(sql, params), transformRows) : all(sql, params),
      executeRaw: all,
      executeValues: values,
      executeValuesUnprepared: values,
      executeUnprepared: (sql, params, transformRows) => connection.execute(sql, params, transformRows),
      executeStream: () => Stream.die("executeStream not implemented"),
    }
    const acquirers = SqlClient.makeSqliteAcquirers({
      connection: Effect.succeed(connection),
      semaphore: yield* Semaphore.make(1),
      isTransaction: () => database.inTransaction,
    })
    return yield* SqlClient.make({
      ...acquirers,
      driver: "sqlite-bun",
      compiler: Statement.makeCompilerSqlite(),
      releaseSavepoint: (name) => `RELEASE SAVEPOINT ${name}`,
      beginTransaction: "BEGIN IMMEDIATE",
      spanAttributes: [["db.system.name", "sqlite"]],
    })
  })
}

const clientLayer = Layer.effect(SqlClient.SqlClient, makeClient(new Sqlite(":memory:"), counter)).pipe(
  Layer.provide(Reactivity.layer),
)
const databaseLayer = Database.layerFromClient.pipe(
  Layer.provide([clientLayer, Layer.succeed(Global.Service, Global.make())]),
)

const messageRow = (
  sessionID: Session.ID,
  seq: number,
  message: SessionMessage.Info,
): typeof SessionMessageTable.$inferInsert => {
  const encoded = encodeMessage(message)
  const { id, type, ...data } = encoded
  return {
    id: SessionMessage.ID.make(id),
    session_id: sessionID,
    type,
    seq,
    time_created: encoded.time.created,
    time_updated: encoded.time.created,
    data,
  }
}

const main = Effect.gen(function* () {
  const db = (yield* Database.Service).db
  const sessionID = Session.ID.make("ses_bench_history")
  const baseTime = Date.UTC(2026, 0, 1)
  const partsPerAssistant = 2
  const assistantCount = Math.floor(messageCount / 2)

  yield* db
    .insert(ProjectTable)
    .values({ id: Project.ID.global, worktree: AbsolutePath.make("/bench-history"), sandboxes: [] })
    .run()
    .pipe(Effect.orDie)
  yield* db
    .insert(SessionTable)
    .values({
      id: sessionID,
      project_id: Project.ID.global,
      slug: "bench-history",
      directory: AbsolutePath.make("/bench-history"),
      title: "synthetic history benchmark",
      version: "bench",
    })
    .run()
    .pipe(Effect.orDie)

  const messageRows: Array<typeof SessionMessageTable.$inferInsert> = []
  const partRows: Array<typeof SessionPartTable.$inferInsert> = []
  const model = { providerID: Provider.ID.make("anthropic"), id: Model.ID.make("claude-sonnet-4-5") }

  for (let index = 0; index < messageCount; index += 1) {
    const seq = index + 1
    const created = baseTime + seq * 1000
    const pair = Math.floor(index / 2)
    if (index % 2 === 0) {
      const message = SessionMessage.User.make({
        id: SessionMessage.ID.make(`msg_bench_${seq}`),
        type: "user",
        text: `Synthetic user prompt ${pair}: inspect the repository state and explain the next step.`,
        time: { created: DateTime.makeUnsafe(created) },
      })
      messageRows.push(messageRow(sessionID, seq, message))
      continue
    }
    const assistantID = SessionMessage.ID.make(`msg_bench_${seq}`)
    const message = SessionMessage.Assistant.make({
      id: assistantID,
      type: "assistant",
      agent: Agent.ID.make("build"),
      model,
      content: [],
      time: { created: DateTime.makeUnsafe(created), completed: DateTime.makeUnsafe(created + 500) },
    })
    messageRows.push(messageRow(sessionID, seq, message))
    const content: SessionMessage.AssistantContent[] = [
      SessionMessage.AssistantReasoning.make({
        type: "reasoning",
        text: `Reasoning for step ${pair}: ${"consider the cached prefix and pending tool result. ".repeat(2)}`,
      }),
      SessionMessage.AssistantText.make({
        type: "text",
        text: `Assistant response ${pair}: ${"summarize the change and mention the verification result. ".repeat(3)}`,
      }),
    ]
    content.slice(0, partsPerAssistant).forEach((part, ordinal) => {
      partRows.push({
        message_id: assistantID,
        session_id: sessionID,
        ordinal,
        type: part.type,
        call_id: part.type === "tool" ? part.id : null,
        time_created: created,
        time_updated: created,
        data: encodePart(part),
      })
    })
  }

  for (const batch of DatabaseBatch.insertBatches(SessionMessageTable, messageRows)) {
    yield* db.insert(SessionMessageTable).values(batch).run().pipe(Effect.orDie)
  }
  for (const batch of DatabaseBatch.insertBatches(SessionPartTable, partRows)) {
    yield* db.insert(SessionPartTable).values(batch).run().pipe(Effect.orDie)
  }

  for (let index = 0; index < warmupCount; index += 1) {
    yield* SessionHistory.load(db, sessionID, boundary)
  }

  const runs: Array<{ durationMs: number; queries: number; messages: number }> = []
  for (let index = 0; index < runCount; index += 1) {
    counter.queries = 0
    const started = Bun.nanoseconds()
    const loaded = yield* SessionHistory.load(db, sessionID, boundary)
    const durationMs = (Bun.nanoseconds() - started) / 1_000_000
    if (loaded.length !== messageRows.length) {
      return yield* Effect.die(
        new Error(
          `SessionHistory.load decoded ${loaded.length} messages, expected ${messageRows.length}`,
        ),
      )
    }
    runs.push({ durationMs, queries: counter.queries, messages: loaded.length })
  }

  const durations = runs.map((run) => run.durationMs).sort((a, b) => a - b)
  const median =
    durations.length % 2 === 0
      ? (durations[durations.length / 2 - 1]! + durations[durations.length / 2]!) / 2
      : durations[Math.floor(durations.length / 2)]!
  return {
    messages: messageCount,
    assistantMessages: assistantCount,
    parts: partRows.length,
    boundary,
    warmupRuns: warmupCount,
    runs,
    summary: {
      minMs: durations[0] ?? 0,
      medianMs: median,
      meanMs: durations.reduce((sum, duration) => sum + duration, 0) / durations.length,
      maxMs: durations[durations.length - 1] ?? 0,
      queries: runs[0]?.queries ?? 0,
    },
  }
})

try {
  const report = await Effect.runPromise(
    main.pipe(Effect.scoped, Effect.provide(databaseLayer), Effect.provide(Logger.layer([]))),
  )
  if (args.values.json) {
    console.log(JSON.stringify(report, null, 2))
  } else {
    console.log(
      `History benchmark: ${report.messages} messages (${report.assistantMessages} assistants, ${report.parts} parts), boundary=${report.boundary}, warmup=${report.warmupRuns}`,
    )
    report.runs.forEach((run, index) => {
      console.log(`  run ${index + 1}: ${run.durationMs.toFixed(2)} ms, ${run.queries} SQL statements`)
    })
    console.log(
      `  median ${report.summary.medianMs.toFixed(2)} ms, mean ${report.summary.meanMs.toFixed(2)} ms, min ${report.summary.minMs.toFixed(2)} ms, max ${report.summary.maxMs.toFixed(2)} ms; ${report.summary.queries} SQL statements/load`,
    )
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exit(1)
}
