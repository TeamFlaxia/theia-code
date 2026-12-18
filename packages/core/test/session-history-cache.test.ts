import { describe, expect } from "bun:test"
import { and, eq, sql } from "drizzle-orm"
import { DateTime, Effect, Schema } from "effect"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { ProjectTable } from "@opencode/core/project/sql"
import { SessionHistory } from "@opencode/core/session/history"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionMessageTable, SessionPartTable, SessionTable } from "@opencode/core/session/sql"
import { Agent } from "@opencode/schema/agent"
import { Credential } from "@opencode/schema/credential"
import { Model } from "@opencode/schema/model"
import { Project } from "@opencode/schema/project"
import { Provider } from "@opencode/schema/provider"
import { AbsolutePath } from "@opencode/schema/schema"
import { Session } from "@opencode/schema/session"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { testEffect } from "./lib/effect"
import { TestDatabase } from "./lib/database"

const it = testEffect(AppNodeBuilder.build(LayerNode.group([Database.node])))

type Db = Database.Interface["db"]

const insertSession = (db: Db, id: Session.ID) =>
  Effect.gen(function* () {
    yield* db
      .insert(ProjectTable)
      .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
      .onConflictDoNothing()
      .run()
      .pipe(Effect.orDie)
    yield* db
      .insert(SessionTable)
      .values({
        id,
        project_id: Project.ID.global,
        slug: id,
        directory: "/project",
        title: id,
        version: "test",
      })
      .run()
      .pipe(Effect.orDie)
  })

const user = (text: string) =>
  SessionMessage.User.make({
    id: SessionMessage.ID.create(),
    type: "user",
    text,
    time: { created: DateTime.makeUnsafe(0) },
  })

const summary = (text: string) =>
  SessionMessage.CompactionCompleted.make({
    id: SessionMessage.ID.create(),
    type: "compaction",
    status: "completed",
    reason: "auto",
    summary: text,
    time: { created: DateTime.makeUnsafe(0) },
  })

const assistant = (id: SessionMessage.ID, text: string) =>
  Schema.decodeUnknownSync(SessionMessage.Assistant)({
    id,
    type: "assistant",
    agent: Agent.ID.make("build"),
    model: { id: Model.ID.make("test-model"), providerID: Provider.ID.make("test-provider") },
    content: [{ type: "text", text }],
    time: { created: 0, completed: 0 },
  })

const encode = (message: SessionMessage.Info) => {
  const { id, type, ...data } = Schema.encodeSync(SessionMessage.Info)(message)
  return { id: SessionMessage.ID.make(id), type, data }
}

const storeMessages = (db: Db, sessionID: Session.ID, messages: readonly SessionMessage.Info[]) =>
  Effect.gen(function* () {
    for (const [index, message] of messages.entries()) {
      const value = encode(message)
      yield* db
        .insert(SessionMessageTable)
        .values({
          id: value.id,
          session_id: sessionID,
          type: value.type,
          seq: index + 1,
          time_created: 0,
          data: value.data,
        })
        .run()
        .pipe(Effect.orDie)
      if (message.type !== "assistant") continue
      for (const [ordinal, part] of message.content.entries())
        yield* db
          .insert(SessionPartTable)
          .values({
            message_id: value.id,
            session_id: sessionID,
            ordinal,
            type: part.type,
            call_id: part.type === "tool" ? part.id : null,
            time_created: 0,
            time_updated: 0,
            data: SessionHistory.encodePart(part),
          })
          .run()
          .pipe(Effect.orDie)
    }
  })

const appendMessage = (db: Db, sessionID: Session.ID, seq: number, message: SessionMessage.Info) =>
  Effect.gen(function* () {
    const value = encode(message)
    yield* db
      .insert(SessionMessageTable)
      .values({
        id: value.id,
        session_id: sessionID,
        type: value.type,
        seq,
        time_created: 0,
        data: value.data,
      })
      .run()
      .pipe(Effect.orDie)
  })

/** Counts full-row message and part selects (the queries that decode old history). */
const trackFullSelects = (db: Db) => {
  const counts = { messages: 0, parts: 0 }
  const tracked = new Proxy(db, {
    get(target, property) {
      const value = target[property as keyof Db] as unknown
      if (property !== "select" || typeof value !== "function")
        return typeof value === "function" ? value.bind(target) : value
      return (...args: unknown[]) => {
        const selectArgs = args.length
        const builder = value.apply(target, args) as object
        return new Proxy(builder, {
          get(query, queryProperty) {
            const queryValue = query[queryProperty as keyof object] as unknown
            if (queryProperty === "from" && typeof queryValue === "function")
              return (table: unknown, ...rest: unknown[]) => {
                if (selectArgs === 0 && table === SessionMessageTable) counts.messages++
                if (selectArgs === 0 && table === SessionPartTable) counts.parts++
                return queryValue.apply(query, [table, ...rest])
              }
            return typeof queryValue === "function" ? queryValue.bind(query) : queryValue
          },
        })
      }
    },
  }) as Db
  return { db: tracked, counts }
}

describe("SessionHistory cache", () => {
  it.effect("reuses decoded entries and incrementally decodes only appended rows", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const db = database.db
      const sessionID = Session.ID.make("ses_history_cache_append")
      yield* insertSession(db, sessionID)
      const firstUser = user("first")
      const assistantID = SessionMessage.ID.create()
      const firstAssistant = assistant(assistantID, "answer")
      yield* storeMessages(db, sessionID, [firstUser, firstAssistant])

      const tracked = trackFullSelects(db)
      const initial = yield* SessionHistory.load(tracked.db, sessionID, "latest")
      expect(initial.map((message) => message.type)).toEqual(["user", "assistant"])
      expect(tracked.counts.messages).toBeGreaterThan(0)
      expect(tracked.counts.parts).toBeGreaterThan(0)

      tracked.counts.messages = 0
      tracked.counts.parts = 0
      const repeated = yield* SessionHistory.load(tracked.db, sessionID, "latest")
      expect(repeated).toEqual(initial)
      expect(repeated[0]).toBe(initial[0])
      expect(repeated[1]).toBe(initial[1])
      expect(tracked.counts).toEqual({ messages: 0, parts: 0 })

      const next = user("second")
      yield* appendMessage(db, sessionID, 3, next)
      tracked.counts.messages = 0
      tracked.counts.parts = 0
      const appended = yield* SessionHistory.load(tracked.db, sessionID, "latest")
      expect(appended.map((message) => message.type)).toEqual(["user", "assistant", "user"])
      expect(appended[0]).toBe(initial[0])
      expect(appended[1]).toBe(initial[1])
      expect(appended[2]).toMatchObject({ type: "user", text: "second" })
      expect(tracked.counts).toEqual({ messages: 1, parts: 0 })
    }),
  )

  it.effect("invalidates on in-place updates, compaction, and revert", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const db = database.db
      const sessionID = Session.ID.make("ses_history_cache_invalidation")
      yield* insertSession(db, sessionID)
      const first = user("one")
      const second = user("two")
      yield* storeMessages(db, sessionID, [first, second])
      expect((yield* SessionHistory.load(db, sessionID, "latest")).length).toBe(2)

      // In-place mutation of an existing row must not return the cached decode.
      yield* db
        .update(SessionMessageTable)
        .set({ data: sql`json_set(${SessionMessageTable.data}, '$.text', 'two changed longer')` })
        .where(and(eq(SessionMessageTable.session_id, sessionID), eq(SessionMessageTable.id, second.id)))
        .run()
        .pipe(Effect.orDie)
      const updated = yield* SessionHistory.load(db, sessionID, "latest")
      expect(updated[1]).toMatchObject({ type: "user", text: "two changed longer" })

      // A completed compaction changes the history baseline.
      const checkpoint = summary("summary")
      yield* appendMessage(db, sessionID, 3, checkpoint)
      const compacted = yield* SessionHistory.load(db, sessionID, "latest")
      expect(compacted.map((message) => message.type)).toEqual(["compaction"])
      const after = user("after compaction")
      yield* appendMessage(db, sessionID, 4, after)
      const appended = yield* SessionHistory.load(db, sessionID, "latest")
      expect(appended.map((message) => message.type)).toEqual(["compaction", "user"])

      // A committed revert deletes the suffix; a rewritten row at the same sequence shape invalidates too.
      yield* db
        .delete(SessionMessageTable)
        .where(and(eq(SessionMessageTable.session_id, sessionID), eq(SessionMessageTable.seq, 4)))
        .run()
        .pipe(Effect.orDie)
      expect((yield* SessionHistory.load(db, sessionID, "latest")).map((message) => message.type)).toEqual([
        "compaction",
      ])
      const replacement = user("replacement")
      yield* appendMessage(db, sessionID, 4, replacement)
      const replaced = yield* SessionHistory.load(db, sessionID, "latest")
      expect(replaced[1]).toMatchObject({ type: "user", text: "replacement" })
    }),
  )

  it.effect("does not share decoded history across credentials for the same provider and model", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const db = database.db
      const sessionID = Session.ID.make("ses_history_cache_credentials")
      yield* insertSession(db, sessionID)
      yield* storeMessages(db, sessionID, [user("shared transcript")])
      const ref = { providerID: Provider.ID.make("test-provider"), id: Model.ID.make("test-model") }
      const boundary = (credentialID: Credential.ID) => ({ ref, credentialID })
      const tracked = trackFullSelects(db)
      yield* SessionHistory.load(tracked.db, sessionID, boundary(Credential.ID.make("cred_a")))
      tracked.counts.messages = 0
      tracked.counts.parts = 0
      yield* SessionHistory.load(tracked.db, sessionID, boundary(Credential.ID.make("cred_a")))
      expect(tracked.counts).toEqual({ messages: 0, parts: 0 })

      yield* SessionHistory.load(tracked.db, sessionID, boundary(Credential.ID.make("cred_b")))
      expect(tracked.counts.messages).toBeGreaterThan(0)
    }),
  )

  it.effect("keeps system rows before a native checkpoint that cannot replay", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const db = database.db
      const sessionID = Session.ID.make("ses_history_native_system")
      yield* insertSession(db, sessionID)
      const system = SessionMessage.System.make({
        id: SessionMessage.ID.create(),
        type: "system",
        text: "System update before checkpoint",
        time: { created: DateTime.makeUnsafe(0) },
      })
      const ref = { providerID: Provider.ID.make("test-provider"), id: Model.ID.make("test-model") }
      const checkpoint = SessionMessage.CompactionCompleted.make({
        id: SessionMessage.ID.create(),
        type: "compaction",
        status: "completed",
        reason: "auto",
        model: ref,
        credentialID: Credential.ID.make("cred_a"),
        native: { messages: [] },
        summary: "",
        time: { created: DateTime.makeUnsafe(0) },
      })
      yield* storeMessages(db, sessionID, [system, checkpoint, user("after")])

      const sameCredential = yield* SessionHistory.load(db, sessionID, {
        ref,
        credentialID: Credential.ID.make("cred_a"),
      })
      expect(sameCredential.map((message) => message.type)).toEqual(["compaction", "user"])

      // A different credential cannot replay the checkpoint, so the earlier system row is not retired.
      const otherCredential = yield* SessionHistory.load(db, sessionID, {
        ref,
        credentialID: Credential.ID.make("cred_b"),
      })
      expect(otherCredential.map((message) => message.type)).toEqual(["system", "user"])
    }),
  )

  it.effect("keeps textual user and tool attachments in the recent text rebuilt from keepID", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const db = database.db
      const sessionID = Session.ID.make("ses_history_kept_attachments")
      yield* insertSession(db, sessionID)
      const userData = Buffer.from("user attachment payload").toString("base64")
      const toolData = Buffer.from("tool attachment payload").toString("base64")
      const refModel = { providerID: Provider.ID.make("test-provider"), id: Model.ID.make("test-model") }
      const keptUser = SessionMessage.User.make({
        id: SessionMessage.ID.create(),
        type: "user",
        text: "Read the attached notes",
        files: [{ data: userData, mime: "text/plain", source: { type: "inline" }, name: "notes.txt" }],
        time: { created: DateTime.makeUnsafe(0) },
      })
      const keptAssistant = Schema.decodeUnknownSync(SessionMessage.Assistant)({
        id: SessionMessage.ID.create(),
        type: "assistant",
        agent: Agent.ID.make("build"),
        model: refModel,
        content: [
          {
            type: "tool",
            id: "call_read",
            name: "read",
            state: {
              status: "completed",
              input: {},
              content: [
                {
                  type: "file",
                  uri: `data:text/plain;base64,${toolData}`,
                  mime: "text/plain",
                  name: "output.txt",
                },
              ],
            },
            time: { created: 0 },
          },
        ],
        time: { created: 0, completed: 0 },
      })
      const compaction = SessionMessage.CompactionCompleted.make({
        id: SessionMessage.ID.create(),
        type: "compaction",
        status: "completed",
        reason: "manual",
        summary: "## Objective\n- summary",
        metadata: { keepID: keptUser.id },
        time: { created: DateTime.makeUnsafe(0) },
      })
      yield* storeMessages(db, sessionID, [keptUser, keptAssistant, compaction])
      const history = yield* SessionHistory.load(db, sessionID, "latest")
      const checkpoint = history[0]
      expect(checkpoint).toMatchObject({ type: "compaction", status: "completed" })
      const recent = checkpoint?.type === "compaction" ? String(checkpoint.metadata?.recent ?? "") : ""
      expect(recent).toContain("user attachment payload")
      expect(recent).toContain("tool attachment payload")
    }),
  )

  it.effect("does not share decoded history across independent database layers", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const sessionID = Session.ID.make("ses_history_cache_layers")
      yield* insertSession(database.db, sessionID)
      yield* storeMessages(database.db, sessionID, [user("first database")])
      const first = yield* SessionHistory.load(database.db, sessionID, "latest")
      expect(first[0]).toMatchObject({ type: "user", text: "first database" })

      const second = yield* Effect.scoped(
        Effect.gen(function* () {
          const other = yield* Database.Service
          yield* insertSession(other.db, sessionID)
          yield* storeMessages(other.db, sessionID, [user("second database")])
          return yield* SessionHistory.load(other.db, sessionID, "latest")
        }).pipe(Effect.provide(TestDatabase.layer)),
      )
      expect(second[0]).toMatchObject({ type: "user", text: "second database" })
      const again = yield* SessionHistory.load(database.db, sessionID, "latest")
      expect(again[0]).toBe(first[0])
      expect(again[0]).toMatchObject({ type: "user", text: "first database" })
    }),
  )
})
