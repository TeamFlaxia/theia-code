import { and, asc, desc, eq, gte, inArray, lt, or, sql } from "drizzle-orm"
import { Message } from "@opencode/ai/effect"
import { Effect, Option, Schema, SchemaGetter } from "effect"
import type { Credential } from "@opencode/schema/credential"
import type { Model } from "@opencode/schema/model"
import { SessionLegacy } from "@opencode/schema/session-legacy"
import { isRecord } from "@opencode/util/record"
import { Database } from "../database/database.js"
import { DatabaseBatch } from "../database/batch.js"
import { MessageDecodeError } from "./error.js"
import { SessionMessage } from "./message.js"
import type { SessionSchema } from "./schema.js"
import { Instructions } from "../instructions/index.js"
import { InstructionState } from "./instruction-state.js"
import { SessionBlob } from "./blob.js"
import { SessionRecentText } from "./recent-text.js"
import { SessionMessageTable, SessionPartTable } from "./sql.js"
import { SessionStored } from "./stored.js"

type DatabaseService = Database.Interface["db"]

const decode = Schema.decodeUnknownEffect(SessionMessage.Info)
const decodeSync = Schema.decodeUnknownSync(SessionMessage.Info)
const decodeMedia = Schema.decodeUnknownEffect(SessionMessage.MediaInfo)
const decodePartSync = Schema.decodeUnknownSync(SessionMessage.AssistantContent)
const decodeStoredUser = Schema.decodeUnknownEffect(SessionStored.User)
export const encodePart = Schema.encodeSync(SessionMessage.AssistantContent)

/**
 * Which completed compactions bound a history read. Local summaries always do. Native
 * windows do for model-neutral readers (`latest`), never for the original transcript
 * (`local`), and only when the target model and its credential can replay them.
 */
export type Boundary = "latest" | "local" | { readonly ref: Model.Ref; readonly credentialID?: Credential.ID }

/**
 * Provider state (item IDs, encrypted reasoning, signatures, native windows) belongs to the account that produced it,
 * so it is withheld only when both credentials are known and differ. A record from before credentials were recorded,
 * and a request served by an environment key or an identity token, replay as they always have.
 */
export const sameCredential = (recorded: Credential.ID | undefined, current: Credential.ID | undefined) =>
  recorded === undefined || current === undefined || recorded === current

/** A completed provider compaction, which replays `native.messages` instead of a summary. */
export const isNativeCompaction = (
  message: SessionMessage.Info,
): message is SessionMessage.CompactionCompleted & { readonly native: { readonly messages: unknown } } =>
  message.type === "compaction" && message.status === "completed" && message.native?.messages !== undefined

/**
 * A native compaction's window: canonical AI messages, stored as JSON. Windows stored before `@opencode/ai` named
 * provider metadata `native` keep it as `providerMetadata`, so it moves before decoding; stored rows stay as written.
 */
export const NativeWindow = Schema.Unknown.pipe(
  Schema.decodeTo(Schema.Unknown, {
    decode: SchemaGetter.transform((messages) => (Array.isArray(messages) ? messages.map(upgradeMessage) : messages)),
    encode: SchemaGetter.passthrough({ strict: false }),
  }),
  Schema.decodeTo(Schema.toCodecJson(Schema.Array(Message))),
)
const decodeNativeWindow = Schema.decodeUnknownOption(NativeWindow)
const decodesWindow = (messages: unknown) => Option.isSome(decodeNativeWindow(messages))

function upgradeMessage(message: unknown) {
  if (!isRecord(message) || !Array.isArray(message.content)) return message
  return { ...renameMetadata(message), content: message.content.map(upgradePart) }
}

function upgradePart(part: unknown) {
  if (!isRecord(part)) return part
  const renamed = renameMetadata(part)
  return part.type === "media" && isRecord(part.media) ? { ...renamed, media: renameMetadata(part.media) } : renamed
}

// The current name wins when a value carries both.
function renameMetadata(value: Record<string, unknown>) {
  if (!("providerMetadata" in value)) return value
  const { providerMetadata, ...rest } = value
  return "native" in rest ? rest : { ...rest, native: providerMetadata }
}

// Like other native data, a window only replays on the model that made it. One that no longer decodes, for example
// a malformed one from a compaction hook, is skipped the same way instead of failing the session.
const replayable = (message: SessionMessage.Info, boundary: Boundary) =>
  !isNativeCompaction(message) ||
  boundary === "latest" ||
  (boundary !== "local" &&
    message.model?.providerID === boundary.ref.providerID &&
    message.model.id === boundary.ref.id &&
    sameCredential(message.credentialID, boundary.credentialID) &&
    decodesWindow(message.native.messages))

const latestCompaction = Effect.fnUntraced(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
  boundary: Boundary,
  before?: number,
) {
  return yield* db
    .select({ seq: SessionMessageTable.seq })
    .from(SessionMessageTable)
    .where(
      and(
        eq(SessionMessageTable.session_id, sessionID),
        eq(SessionMessageTable.type, "compaction"),
        sql`json_extract(${SessionMessageTable.data}, '$.status') = 'completed'`,
        before === undefined ? undefined : lt(SessionMessageTable.seq, before),
        boundary === "latest"
          ? undefined
          : or(
              // Rows written before v2.1 hold the window in `providerContext`.
              sql`coalesce(json_extract(${SessionMessageTable.data}, '$.native.messages'), json_extract(${SessionMessageTable.data}, '$.providerContext')) is null`,
              boundary === "local"
                ? undefined
                : and(
                    sql`json_extract(${SessionMessageTable.data}, '$.model.providerID') = ${boundary.ref.providerID}`,
                    sql`json_extract(${SessionMessageTable.data}, '$.model.id') = ${boundary.ref.id}`,
                  ),
            ),
      ),
    )
    .orderBy(desc(SessionMessageTable.seq))
    .limit(1)
    .get()
    .pipe(Effect.orDie)
})

/**
 * Puts each assistant row's `session_part` rows into its `data.content`, in ordinal order. Rows without parts keep
 * their inline content, so legacy rows read unchanged. A row an older build wrote inline content to after its parts
 * were split reads as the parts followed by that content, the order the projector moves them in. Runs before blob
 * hydration so media in parts restores too.
 */
export const withParts = Effect.fnUntraced(function* (
  db: DatabaseService,
  rows: ReadonlyArray<typeof SessionMessageTable.$inferSelect>,
) {
  const assistantIDs = rows.flatMap((row) => (row.type === "assistant" ? [row.id] : []))
  if (assistantIDs.length === 0) return rows
  const partsByMessage = new Map<SessionMessage.ID, Array<(typeof SessionPartTable.$inferSelect)["data"]>>()
  // `batches` takes the parameter count per item, so each query binds at most MaxBoundParameters
  // message IDs: history reads issue one query per 100 assistants, never one query per assistant.
  for (const ids of DatabaseBatch.batches(assistantIDs, 1)) {
    const partRows = yield* db
      .select()
      .from(SessionPartTable)
      .where(inArray(SessionPartTable.message_id, ids))
      .orderBy(asc(SessionPartTable.message_id), asc(SessionPartTable.ordinal))
      .all()
      .pipe(Effect.orDie)
    for (const part of partRows) {
      const list = partsByMessage.get(part.message_id)
      if (list) list.push(part.data)
      else partsByMessage.set(part.message_id, [part.data])
    }
  }
  if (partsByMessage.size === 0) return rows
  return rows.map((row) => {
    const parts = partsByMessage.get(row.id)
    if (!parts) return row
    const inline = "content" in row.data ? row.data.content : undefined
    return { ...row, data: { ...row.data, content: Array.isArray(inline) ? [...parts, ...inline] : parts } }
  })
})

// Every stored message row decodes through here, so rows written in older shapes are upgraded in one place.
const rowInput = (row: typeof SessionMessageTable.$inferSelect) => ({
  ...SessionLegacy.message(row.type, row.data),
  id: row.id,
  type: row.type,
})

export const decodePartRowSync = (row: typeof SessionPartTable.$inferSelect) =>
  decodePartSync(SessionLegacy.part({ ...row.data, type: row.type }))

export const decodeMessageRowSync = (row: typeof SessionMessageTable.$inferSelect) => decodeSync(rowInput(row))

const decodeError = (row: typeof SessionMessageTable.$inferSelect) => () =>
  new MessageDecodeError({
    sessionID: row.session_id,
    messageID: row.id,
  })

export const decodeMessageRow = (row: typeof SessionMessageTable.$inferSelect) =>
  decode(rowInput(row)).pipe(Effect.mapError(decodeError(row)))

/** Decodes a row without its blobs, so user files may stay refs. Keeps ref mime metadata intact. */
const decodeStoredRow = (
  row: typeof SessionMessageTable.$inferSelect,
): Effect.Effect<SessionMessage.Info | SessionStored.User, MessageDecodeError> =>
  row.type === "user" ? decodeStoredUser(rowInput(row)).pipe(Effect.mapError(decodeError(row))) : decodeMessageRow(row)

/** Decodes rows after restoring media stored in `blob`. Reads that return media must use this. */
export const decodeMessageRows = Effect.fnUntraced(function* (
  db: DatabaseService,
  rows: ReadonlyArray<typeof SessionMessageTable.$inferSelect>,
) {
  const stored = yield* withParts(db, rows)
  return yield* Effect.forEach(
    yield* SessionBlob.hydrate(db, stored),
    (row, index) =>
      decodeMessageRow(row).pipe(
        Effect.tap((message) => Effect.sync(() => SessionBlob.noteStored(stored[index]!.data, message))),
      ),
    { concurrency: "unbounded" },
  )
})

/** {@link decodeMessageRows} for one row. */
export const loadMessageRow = Effect.fnUntraced(function* (
  db: DatabaseService,
  row: typeof SessionMessageTable.$inferSelect,
) {
  const [stored = row] = yield* withParts(db, [row])
  const [hydrated = stored] = yield* SessionBlob.hydrate(db, [stored])
  const message = yield* decodeMessageRow(hydrated)
  SessionBlob.noteStored(stored.data, message)
  return message
})

/** Decodes rows for clients that fetch media themselves, so files stored in `blob` stay `media:` refs. */
export const decodeMessageRowsWithRefs = Effect.fnUntraced(function* (
  db: DatabaseService,
  rows: ReadonlyArray<typeof SessionMessageTable.$inferSelect>,
) {
  const kept = yield* SessionBlob.keepRefs(db, yield* withParts(db, rows))
  return yield* Effect.forEach(
    kept.rows,
    (row) =>
      decodeMedia(rowInput(row)).pipe(
        Effect.mapError(decodeError(row)),
        Effect.map((message) =>
          message.type === "user" && message.files
            ? { ...message, files: SessionBlob.describe(message.files, kept.meta) }
            : message,
        ),
      ),
    { concurrency: "unbounded" },
  )
})

type Entry = { readonly seq: number; readonly message: SessionMessage.Info }

const decodeEntries = Effect.fnUntraced(function* (
  db: DatabaseService,
  rows: ReadonlyArray<typeof SessionMessageTable.$inferSelect>,
) {
  const stored = yield* withParts(db, rows)
  return yield* Effect.forEach(
    yield* SessionBlob.hydrate(db, stored),
    (row, index) =>
      decodeMessageRow(row).pipe(
        Effect.map((message) => {
          SessionBlob.noteStored(stored[index]!.data, message)
          return { seq: row.seq, message }
        }),
      ),
    { concurrency: "unbounded" },
  )
})

const filterEntries = (entries: ReadonlyArray<Entry>, boundary: Boundary, epochStart: number | undefined) => {
  // Re-expansion may cross a native checkpoint whose completion already advanced the instruction
  // epoch: the baseline supersedes the chronological updates before it. Forks seed their baseline
  // at sequence 0 but retain parent sequences, so the copied checkpoint still retires them. Only a
  // checkpoint that actually replays bounds the transcript; a skipped one keeps its system rows.
  const native = entries.findLast(
    (entry) => isNativeCompaction(entry.message) && replayable(entry.message, boundary),
  )
  // The instruction baseline covers every update before its epoch. A committed revert that removes an
  // update clears the state, so the next baseline is rendered fresh and covers every surviving update.
  const epoch = epochStart ?? Number.POSITIVE_INFINITY
  // Skipped native checkpoints are not textual summaries. Their original transcript remains available.
  return entries.filter(
    (entry) =>
      !(entry.message.type === "system" && native && entry.seq < native.seq) &&
      !(entry.message.type === "system" && entry.message.metadata?.notice === "instructions" && entry.seq < epoch) &&
      replayable(entry.message, boundary),
  )
}

interface MessageFingerprint {
  readonly count: number
  readonly maxSeq: number | null
  readonly sumSeq: number
  readonly maxUpdated: number
  readonly sumUpdated: number
  readonly sumDataLength: number
  readonly sumDataSample: number
  readonly sumIDLength: number
  readonly maxID: string
}

interface PartFingerprint {
  readonly count: number
  readonly maxUpdated: number
  readonly sumUpdated: number
  readonly sumOrdinal: number
  readonly sumDataLength: number
  readonly maxDataLength: number
  readonly sumDataSample: number
}

// Cheap SQLite-side validation: aggregate metadata only, never message JSON or part data. In-place
// updates touch `time_updated` (through Drizzle's `$onUpdate` or the projector's explicit writes), and
// rewinds delete or replace rows, so changes to the existing prefix break the fingerprint.
const messageFingerprint = Effect.fnUntraced(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
  through?: number,
) {
  const row = yield* db
    .select({
      count: sql<number>`count(*)`,
      maxSeq: sql<number | null>`max(${SessionMessageTable.seq})`,
      sumSeq: sql<number>`coalesce(sum(${SessionMessageTable.seq}), 0)`,
      maxUpdated: sql<number>`coalesce(max(${SessionMessageTable.time_updated}), 0)`,
      sumUpdated: sql<number>`coalesce(sum(${SessionMessageTable.time_updated} % 999983), 0)`,
      sumDataLength: sql<number>`coalesce(sum(length(${SessionMessageTable.data})), 0)`,
      sumDataSample: sql<number>`coalesce(sum(
        unicode(substr(${SessionMessageTable.data}, 1, 1)) +
        unicode(substr(${SessionMessageTable.data}, 1 + length(${SessionMessageTable.data}) / 4, 1)) +
        unicode(substr(${SessionMessageTable.data}, 1 + length(${SessionMessageTable.data}) / 2, 1)) +
        unicode(substr(${SessionMessageTable.data}, 1 + length(${SessionMessageTable.data}) * 3 / 4, 1)) +
        unicode(substr(${SessionMessageTable.data}, length(${SessionMessageTable.data}), 1))
      ), 0)`,
      sumIDLength: sql<number>`coalesce(sum(length(${SessionMessageTable.id})), 0)`,
      maxID: sql<string>`coalesce(max(${SessionMessageTable.id}), '')`,
    })
    .from(SessionMessageTable)
    .where(
      and(
        eq(SessionMessageTable.session_id, sessionID),
        through === undefined ? undefined : sql`${SessionMessageTable.seq} <= ${through}`,
      ),
    )
    .get()
    .pipe(Effect.orDie)
  const result: MessageFingerprint = {
    count: Number(row?.count ?? 0),
    maxSeq: row?.maxSeq === null || row?.maxSeq === undefined ? null : Number(row.maxSeq),
    sumSeq: Number(row?.sumSeq ?? 0),
    maxUpdated: Number(row?.maxUpdated ?? 0),
    sumUpdated: Number(row?.sumUpdated ?? 0),
    sumDataLength: Number(row?.sumDataLength ?? 0),
    sumDataSample: Number(row?.sumDataSample ?? 0),
    sumIDLength: Number(row?.sumIDLength ?? 0),
    maxID: row?.maxID ?? "",
  }
  return result
})

const partFingerprint = Effect.fnUntraced(function* (db: DatabaseService, sessionID: SessionSchema.ID, through?: number) {
  const row = yield* db
    .select({
      count: sql<number>`count(*)`,
      maxUpdated: sql<number>`coalesce(max(${SessionPartTable.time_updated}), 0)`,
      sumUpdated: sql<number>`coalesce(sum(${SessionPartTable.time_updated} % 999983), 0)`,
      sumOrdinal: sql<number>`coalesce(sum(${SessionPartTable.ordinal}), 0)`,
      sumDataLength: sql<number>`coalesce(sum(length(${SessionPartTable.data})), 0)`,
      maxDataLength: sql<number>`coalesce(max(length(${SessionPartTable.data})), 0)`,
      sumDataSample: sql<number>`coalesce(sum(
        unicode(substr(${SessionPartTable.data}, 1, 1)) +
        unicode(substr(${SessionPartTable.data}, 1 + length(${SessionPartTable.data}) / 2, 1)) +
        unicode(substr(${SessionPartTable.data}, length(${SessionPartTable.data}), 1))
      ), 0)`,
    })
    .from(SessionPartTable)
    .innerJoin(SessionMessageTable, eq(SessionPartTable.message_id, SessionMessageTable.id))
    .where(
      and(
        eq(SessionPartTable.session_id, sessionID),
        through === undefined ? undefined : sql`${SessionMessageTable.seq} <= ${through}`,
      ),
    )
    .get()
    .pipe(Effect.orDie)
  const result: PartFingerprint = {
    count: Number(row?.count ?? 0),
    maxUpdated: Number(row?.maxUpdated ?? 0),
    sumUpdated: Number(row?.sumUpdated ?? 0),
    sumOrdinal: Number(row?.sumOrdinal ?? 0),
    sumDataLength: Number(row?.sumDataLength ?? 0),
    maxDataLength: Number(row?.maxDataLength ?? 0),
    sumDataSample: Number(row?.sumDataSample ?? 0),
  }
  return result
})

const sameMessageFingerprint = (left: MessageFingerprint, right: MessageFingerprint) =>
  left.count === right.count &&
  left.maxSeq === right.maxSeq &&
  left.sumSeq === right.sumSeq &&
  left.maxUpdated === right.maxUpdated &&
  left.sumUpdated === right.sumUpdated &&
  left.sumDataLength === right.sumDataLength &&
  left.sumDataSample === right.sumDataSample &&
  left.sumIDLength === right.sumIDLength &&
  left.maxID === right.maxID

const samePartFingerprint = (left: PartFingerprint, right: PartFingerprint) =>
  left.count === right.count &&
  left.maxUpdated === right.maxUpdated &&
  left.sumUpdated === right.sumUpdated &&
  left.sumOrdinal === right.sumOrdinal &&
  left.sumDataLength === right.sumDataLength &&
  left.maxDataLength === right.maxDataLength &&
  left.sumDataSample === right.sumDataSample

// Keep decoded history bounded and per database instance. The WeakMap key is the layer's database
// object, so separate test layers and fresh databases never share entries and GC releases the cache
// with the layer. LRU eviction bounds sessions; media-bearing and oversized histories are not cached.
const MAX_CACHED_SESSIONS = 16
const MAX_CACHED_ENTRIES = 500
const MAX_CACHED_CHARS = 1_000_000
const MAX_CACHED_ENTRY_CHARS = 262_144

interface CachedHistory {
  readonly baselineSeq: number | undefined
  readonly epoch: number | undefined
  readonly lastSeq: number
  readonly messages: MessageFingerprint
  readonly parts: PartFingerprint
  readonly entries: ReadonlyArray<Entry>
  readonly chars: number
}

interface DatabaseCache {
  readonly sessions: Map<string, CachedHistory>
}

const caches = new WeakMap<object, DatabaseCache>()

const cacheFor = (db: DatabaseService): DatabaseCache => {
  const existing = caches.get(db)
  if (existing) return existing
  const created: DatabaseCache = { sessions: new Map() }
  caches.set(db, created)
  return created
}

const boundaryKey = (boundary: Boundary) =>
  typeof boundary === "string"
    ? boundary
    : `${boundary.ref.providerID}\0${boundary.ref.id}\0${boundary.credentialID ?? ""}`

const readCache = (cache: DatabaseCache, key: string) => {
  const found = cache.sessions.get(key)
  if (!found) return undefined
  cache.sessions.delete(key)
  cache.sessions.set(key, found)
  return found
}

const deleteCache = (cache: DatabaseCache, key: string) => {
  cache.sessions.delete(key)
}

const writeCache = (cache: DatabaseCache, key: string, value: CachedHistory) => {
  cache.sessions.delete(key)
  cache.sessions.set(key, value)
  while (cache.sessions.size > MAX_CACHED_SESSIONS) {
    const oldest = cache.sessions.keys().next().value
    if (oldest === undefined) break
    cache.sessions.delete(oldest)
  }
}

const cacheableMessage = (message: SessionMessage.Info) => {
  // Hydration inlines blob bytes into file attachments and tool content. Never retain those in the
  // long-lived cache; sessions carrying media simply reload.
  if (message.type === "user" && message.files?.length) return false
  if (message.type === "assistant") {
    for (const part of message.content) {
      if (part.type !== "tool") continue
      if (part.state.status !== "completed" && part.state.status !== "error") continue
      if (part.state.content?.some((item) => item.type === "file")) return false
    }
  }
  // Native compaction windows can be large JSON transcripts; keep them out of the cache too.
  if (isNativeCompaction(message)) return false
  return true
}

const entryChars = (entry: Entry) => JSON.stringify(entry.message)?.length ?? Number.POSITIVE_INFINITY

const measureCacheable = (entries: ReadonlyArray<Entry>) => {
  if (entries.length > MAX_CACHED_ENTRIES) return undefined
  let chars = 0
  for (const entry of entries) {
    if (!cacheableMessage(entry.message)) return undefined
    const size = entryChars(entry)
    if (size > MAX_CACHED_ENTRY_CHARS) return undefined
    chars += size
    if (chars > MAX_CACHED_CHARS) return undefined
  }
  return chars
}

const loadMessageEntries = Effect.fnUntraced(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
  boundary: Boundary,
  compaction: { readonly seq: number } | undefined,
  epochStart: number | undefined,
): Effect.fn.Return<{ readonly entries: ReadonlyArray<Entry>; readonly maxSeq: number | undefined }, MessageDecodeError> {
  const rows = yield* db
    .select()
    .from(SessionMessageTable)
    .where(
      and(
        eq(SessionMessageTable.session_id, sessionID),
        compaction ? gte(SessionMessageTable.seq, compaction.seq) : undefined,
      ),
    )
    .orderBy(asc(SessionMessageTable.seq))
    .all()
    .pipe(Effect.orDie)
  const maxSeq = rows.at(-1)?.seq
  const decoded = yield* decodeEntries(db, rows)
  // A window that cannot replay leaves nothing to start from, so read from the compaction before it.
  const start = decoded[0]
  if (compaction && start && !replayable(start.message, boundary)) {
    const previous = yield* latestCompaction(db, sessionID, boundary, compaction.seq)
    return yield* loadMessageEntries(db, sessionID, boundary, previous, epochStart)
  }
  const entries = filterEntries(compaction ? yield* withRecentText(db, sessionID, decoded) : decoded, boundary, epochStart)
  return { entries, maxSeq }
})

const cachedMessageEntries = Effect.fnUntraced(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
  boundary: Boundary,
  compaction: { readonly seq: number } | undefined,
  epochStart: number | undefined,
): Effect.fn.Return<ReadonlyArray<Entry>, MessageDecodeError> {
  const key = `${sessionID}\0${boundaryKey(boundary)}`
  const cache = cacheFor(db)
  const cached = readCache(cache, key)
  const baselineSeq = compaction?.seq
  const messages = yield* messageFingerprint(db, sessionID)
  const parts = yield* partFingerprint(db, sessionID)
  if (
    cached &&
    cached.baselineSeq === baselineSeq &&
    cached.epoch === epochStart &&
    sameMessageFingerprint(cached.messages, messages) &&
    samePartFingerprint(cached.parts, parts)
  )
    return cached.entries
  if (
    cached &&
    cached.baselineSeq === baselineSeq &&
    cached.epoch === epochStart &&
    messages.maxSeq !== null &&
    messages.maxSeq > cached.lastSeq &&
    messages.count > cached.messages.count
  ) {
    const prefixMessages = yield* messageFingerprint(db, sessionID, cached.lastSeq)
    const prefixParts = yield* partFingerprint(db, sessionID, cached.lastSeq)
    if (sameMessageFingerprint(prefixMessages, cached.messages) && samePartFingerprint(prefixParts, cached.parts)) {
      const rows = yield* db
        .select()
        .from(SessionMessageTable)
        .where(
          and(
            eq(SessionMessageTable.session_id, sessionID),
            sql`${SessionMessageTable.seq} > ${cached.lastSeq}`,
          ),
        )
        .orderBy(asc(SessionMessageTable.seq))
        .all()
        .pipe(Effect.orDie)
      if (rows.length > 0) {
        const decoded = yield* decodeEntries(db, rows)
        // A new native checkpoint changes how older system rows are filtered, so fall back to a full reload.
        if (!decoded.some((entry) => isNativeCompaction(entry.message))) {
          const added = filterEntries(decoded, boundary, epochStart)
          const entries = [...cached.entries, ...added]
          const lastSeq = rows[rows.length - 1]!.seq
          const measured = measureCacheable(added)
          const chars = measured === undefined ? undefined : cached.chars + measured
          if (chars !== undefined && entries.length <= MAX_CACHED_ENTRIES && chars <= MAX_CACHED_CHARS) {
            writeCache(cache, key, {
              baselineSeq,
              epoch: epochStart,
              lastSeq,
              messages,
              parts,
              entries,
              chars,
            })
          } else deleteCache(cache, key)
          return entries
        }
      }
    }
  }
  const loaded = yield* loadMessageEntries(db, sessionID, boundary, compaction, epochStart)
  // Only cache when the snapshot used for validation still matches the rows we decoded. A concurrent
  // writer in between makes this a cache miss next time instead of returning mixed state.
  if (loaded.maxSeq !== undefined && loaded.maxSeq === messages.maxSeq && loaded.entries.length > 0) {
    const chars = measureCacheable(loaded.entries)
    if (chars !== undefined) {
      writeCache(cache, key, {
        baselineSeq,
        epoch: epochStart,
        lastSeq: loaded.maxSeq,
        messages,
        parts,
        entries: loaded.entries,
        chars,
      })
    } else deleteCache(cache, key)
  } else deleteCache(cache, key)
  return loaded.entries
})

const messageEntries = Effect.fnUntraced(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
  boundary: Boundary,
  before?: number,
): Effect.fn.Return<ReadonlyArray<Entry>, MessageDecodeError> {
  const compaction = yield* latestCompaction(db, sessionID, boundary, before)
  const epochStart = yield* InstructionState.epochStart(db, sessionID)
  if (before !== undefined) {
    return (yield* loadMessageEntries(db, sessionID, boundary, compaction, epochStart)).entries
  }
  return yield* cachedMessageEntries(db, sessionID, boundary, compaction, epochStart)
})

/**
 * A summary compaction references its kept messages by `metadata.keepID` instead of storing them, so
 * history rebuilds their text from the messages between that one and the compaction, in memory only (see
 * `SessionRecentText.kept`). Compactions written before the reference have none and keep the text they stored.
 */
const withRecentText = Effect.fnUntraced(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
  entries: ReadonlyArray<{ readonly seq: number; readonly message: SessionMessage.Info }>,
) {
  const first = entries[0]
  const compaction = first?.message
  if (compaction?.type !== "compaction" || compaction.status !== "completed") return entries
  const keepID = compaction.metadata?.keepID
  if (!Schema.is(SessionMessage.ID)(keepID)) return entries
  const start = yield* db
    .select({ seq: SessionMessageTable.seq })
    .from(SessionMessageTable)
    .where(and(eq(SessionMessageTable.session_id, sessionID), eq(SessionMessageTable.id, keepID)))
    .get()
    .pipe(Effect.orDie)
  if (!start) return entries
  const rows = yield* db
    .select()
    .from(SessionMessageTable)
    .where(
      and(
        eq(SessionMessageTable.session_id, sessionID),
        gte(SessionMessageTable.seq, start.seq),
        lt(SessionMessageTable.seq, first.seq),
      ),
    )
    .orderBy(asc(SessionMessageTable.seq))
    .all()
    .pipe(Effect.orDie)
  // Inline attachment text in the kept tail survives replay; blob refs keep their original mime and
  // stay described by name only, without reading the blob.
  const kept = yield* Effect.forEach(yield* withParts(db, rows), decodeStoredRow, { concurrency: "unbounded" })
  const recent = kept.map(recentMessageText).filter(Boolean).join("\n\n")
  return [{ ...first, message: { ...compaction, metadata: { ...compaction.metadata, recent } } }, ...entries.slice(1)]
})

const recentMessageText = (message: SessionMessage.Info | SessionStored.User) =>
  [SessionRecentText.messageToText(message), ...attachmentText(message)].filter(Boolean).join("\n")

const attachmentText = (message: SessionMessage.Info | SessionStored.User) => {
  if (message.type === "user")
    return (message.files ?? []).flatMap((file) => {
      if (!("data" in file) || file.source.type !== "inline") return []
      const content = decodeText(file.mime, file.data)
      return content ? [`[Attached file content: ${file.name ?? "inline attachment"}]\n${content}`] : []
    })
  if (message.type !== "assistant") return []
  return message.content.flatMap((part) => {
    if (part.type !== "tool" || (part.state.status !== "completed" && part.state.status !== "error")) return []
    return (part.state.content ?? []).flatMap((item) => {
      if (item.type !== "file") return []
      const content = decodeText(item.mime, dataPayload(item.uri))
      return content ? [`[Attached file content: ${item.name ?? item.mime}]\n${content}`] : []
    })
  })
}

const decodeText = (mime: string, data: string | undefined) => {
  if (data === undefined || (mime !== "text/plain" && mime !== "application/x-directory")) return undefined
  const text = Buffer.from(data, "base64").toString("utf8")
  return text.length > 0 ? text : undefined
}

const dataPayload = (uri: string) => {
  if (!uri.startsWith("data:")) return undefined
  const comma = uri.indexOf(",")
  if (comma < 0) return undefined
  const meta = uri.slice(5, comma).toLowerCase()
  const payload = uri.slice(comma + 1)
  return meta.split(";").includes("base64") ? payload : Buffer.from(payload, "utf8").toString("base64")
}

export const load = Effect.fn("SessionHistory.load")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
  boundary: Boundary,
) {
  return (yield* messageEntries(db, sessionID, boundary)).map((entry) => entry.message)
})

/** Message-only replay skips loading and rendering the instruction baseline. */
export const entriesForRunner = Effect.fn("SessionHistory.entriesForRunner")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
  instructions: Instructions.List | undefined,
  boundary: Boundary,
) {
  if (instructions === undefined)
    return { initial: [], entries: yield* messageEntries(db, sessionID, boundary).pipe(Effect.orDie) }
  return yield* db
    .transaction(() =>
      Effect.gen(function* () {
        const messages = yield* messageEntries(db, sessionID, boundary)
        return { initial: yield* InstructionState.initial(db, sessionID, instructions), entries: messages }
      }),
    )
    .pipe(Effect.orDie)
})

export const preview = Effect.fn("SessionHistory.preview")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
  instructions: Instructions.List,
  boundary: Boundary,
) {
  const observed = yield* Instructions.read(instructions)
  return yield* db
    .transaction(() =>
      Effect.gen(function* () {
        const messages = yield* messageEntries(db, sessionID, boundary)
        // An active assistant may contain an unresolved tool call, so only preview the settled prefix.
        const unsettled = messages.findIndex(
          (entry) => entry.message.type === "assistant" && entry.message.time.completed === undefined,
        )
        const settled = unsettled === -1 ? messages : messages.slice(0, unsettled)
        const assembled = yield* InstructionState.preview(db, sessionID, instructions, observed)
        return {
          initial: assembled.initial,
          messages: settled.map((entry) => entry.message),
          instructionUpdate: assembled.update,
        }
      }),
    )
    .pipe(Effect.catch((error) => (error instanceof Instructions.InitializationBlocked ? error : Effect.die(error))))
})

/**
 * The synthetic messages `load(db, sessionID, "latest")` would return, read without the rest of the transcript. Under
 * that boundary every row from the latest completed compaction on is kept, and synthetic rows carry no media.
 */
export const synthetics = Effect.fn("SessionHistory.synthetics")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
) {
  const compaction = yield* latestCompaction(db, sessionID, "latest")
  const rows = yield* db
    .select()
    .from(SessionMessageTable)
    .where(
      and(
        eq(SessionMessageTable.session_id, sessionID),
        eq(SessionMessageTable.type, "synthetic"),
        compaction ? gte(SessionMessageTable.seq, compaction.seq) : undefined,
      ),
    )
    .orderBy(asc(SessionMessageTable.seq))
    .all()
    .pipe(Effect.orDie)
  return yield* Effect.forEach(rows, decodeMessageRow, { concurrency: "unbounded" })
})

/**
 * The unfinished assistant messages `load(db, sessionID, "latest")` would return, read without the rest of the
 * transcript. Only these can hold a tool call that is still streaming or running.
 */
export const incompleteAssistants = Effect.fn("SessionHistory.incompleteAssistants")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
) {
  const compaction = yield* latestCompaction(db, sessionID, "latest")
  const rows = yield* db
    .select()
    .from(SessionMessageTable)
    .where(
      and(
        eq(SessionMessageTable.session_id, sessionID),
        eq(SessionMessageTable.type, "assistant"),
        sql`json_extract(${SessionMessageTable.data}, '$.time.completed') is null`,
        compaction ? gte(SessionMessageTable.seq, compaction.seq) : undefined,
      ),
    )
    .orderBy(asc(SessionMessageTable.seq))
    .all()
    .pipe(Effect.orDie)
  return yield* decodeMessageRows(db, rows)
})

/** The latest completed compaction, only if no assistant message has followed it. */
export const compactionBeforeStep = Effect.fn("SessionHistory.compactionBeforeStep")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
) {
  const row = yield* db
    .select({ id: SessionMessageTable.id, type: SessionMessageTable.type })
    .from(SessionMessageTable)
    .where(
      and(
        eq(SessionMessageTable.session_id, sessionID),
        or(
          eq(SessionMessageTable.type, "assistant"),
          and(
            eq(SessionMessageTable.type, "compaction"),
            sql`json_extract(${SessionMessageTable.data}, '$.status') = 'completed'`,
          ),
        ),
      ),
    )
    .orderBy(desc(SessionMessageTable.seq))
    .limit(1)
    .get()
    .pipe(Effect.orDie)
  return row?.type === "compaction" ? row.id : undefined
})

/** The id and text of the session's first user message. */
export const firstUserMessage = Effect.fn("SessionHistory.firstUserMessage")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
) {
  const row = yield* db
    .select({
      id: SessionMessageTable.id,
      text: sql<unknown>`json_extract(${SessionMessageTable.data}, '$.text')`,
    })
    .from(SessionMessageTable)
    .where(and(eq(SessionMessageTable.session_id, sessionID), eq(SessionMessageTable.type, "user")))
    .orderBy(asc(SessionMessageTable.seq))
    .limit(1)
    .get()
    .pipe(Effect.orDie)
  return row && Schema.is(Schema.String)(row.text) ? { id: row.id, text: row.text } : undefined
})

export * as SessionHistory from "./history.js"
