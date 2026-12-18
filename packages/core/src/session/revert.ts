export * as SessionRevert from "./revert.js"

import { and, asc, eq, gt } from "drizzle-orm"
import { Effect } from "effect"
import { Database } from "../database/database.js"
import { Bus } from "../bus.js"
import { Instance } from "../instance/service.js"
import { RelativePath } from "../schema.js"
import { SessionRewind } from "@opencode/schema/session-rewind"
import { Snapshot } from "../snapshot.js"
import { SessionEvent } from "./event.js"
import { MessageNotFoundError } from "./error.js"
import { SessionMessage } from "./message.js"
import { SessionSchema } from "./schema.js"
import { SessionHistory } from "./history.js"
import { SessionMessageTable } from "./sql.js"

interface BoundaryInput {
  readonly sessionID: SessionSchema.ID
  readonly messageID: SessionMessage.ID
  readonly files?: boolean
}

export const stage = Effect.fn("SessionRevert.stage")(function* (input: {
  session: SessionSchema.Info
  messageID: SessionMessage.ID
  files?: boolean
  /** Runs after validating `messageID` and before capturing or restoring files. */
  beforeRestore?: Effect.Effect<void>
}) {
  const instances = yield* Instance.Service
  const database = yield* Database.Service
  const bus = yield* Bus.Service

  return yield* Effect.gen(function* () {
    const revertFiles = input.files !== false
    const next = yield* plan(database.db, {
      sessionID: input.session.id,
      messageID: input.messageID,
      files: revertFiles,
    })
    if (input.beforeRestore !== undefined) yield* input.beforeRestore
    const snapshot = yield* Snapshot.Service
    const original = revertFiles
      ? (input.session.revert?.snapshot ?? (yield* snapshot.capture()))
      : input.session.revert?.snapshot
    const restore = new Map<RelativePath, Snapshot.ID>()
    if (original) {
      for (const file of input.session.revert?.files ?? []) restore.set(RelativePath.make(file.file), original)
    }
    if (revertFiles) for (const [file, tree] of next) restore.set(file, tree)
    if (restore.size) yield* snapshot.restore({ files: restore })
    const files =
      revertFiles && original
        ? yield* snapshot.diff({
            from: original,
            to: (yield* snapshot.capture()) ?? original,
            paths: Array.from(next.keys()),
          })
        : []
    const revert = {
      messageID: input.messageID,
      snapshot: revertFiles ? original : undefined,
      files,
    } satisfies SessionSchema.Info["revert"]
    yield* bus.publish(SessionEvent.RevertEvent.Staged, {
      sessionID: input.session.id,
      revert,
    })
    return revert
  }).pipe(instances.provide(input.session))
})

export const clear = Effect.fn("SessionRevert.clear")(function* (session: SessionSchema.Info) {
  const instances = yield* Instance.Service
  const bus = yield* Bus.Service
  yield* Effect.gen(function* () {
    const snapshot = yield* Snapshot.Service
    if (!session.revert) return
    const original = session.revert.snapshot
    if (original)
      yield* snapshot.restore({
        files: new Map((session.revert.files ?? []).map((file) => [RelativePath.make(file.file), original])),
      })
    yield* bus.publish(SessionEvent.RevertEvent.Cleared, {
      sessionID: session.id,
    })
  }).pipe(instances.provide(session))
})

export const commit = Effect.fn("SessionRevert.commit")(function* (bus: Bus.Interface, session: SessionSchema.Info) {
  if (!session.revert) return
  yield* bus.publish(SessionEvent.RevertEvent.Committed, {
    sessionID: session.id,
    to: session.revert.messageID,
  })
})

/** Restore the files changed after a message without touching the conversation or its revert state. */
export const restoreFiles = Effect.fn("SessionRevert.restoreFiles")(function* (input: {
  session: SessionSchema.Info
  messageID: SessionMessage.ID
}) {
  const instances = yield* Instance.Service
  const database = yield* Database.Service

  return yield* Effect.gen(function* () {
    const snapshot = yield* Snapshot.Service
    const files = yield* plan(database.db, { sessionID: input.session.id, messageID: input.messageID })
    if (!files.size) return []

    // Capture the current state before mutating anything so an incomplete restore can be undone,
    // mirroring Checkpoint.restore instead of trusting the best-effort snapshot restore.
    const startTree = yield* snapshot.capture()
    if (!startTree)
      return yield* new Snapshot.Error({
        operation: "capture",
        message: "Snapshots are unavailable; cannot capture the pre-restore state",
      })
    const rollback = (tree: Snapshot.ID) =>
      snapshot.restore({ files: new Map(Array.from(files.keys(), (file) => [file, tree] as const)) })
    yield* snapshot.restore({ files })

    const actual = yield* snapshot.capture()
    if (!actual) {
      yield* rollback(startTree)
      return yield* new Snapshot.Error({
        operation: "capture",
        message: "Cannot verify the restore: snapshots are unavailable",
      })
    }

    // Each file was restored from the tree of the assistant message that changed it, so compare per
    // tree and merge the differences. A plan can mix trees when several messages changed the files.
    const trees = new Map<Snapshot.ID, RelativePath[]>()
    for (const [file, tree] of files) {
      const paths = trees.get(tree)
      if (paths) paths.push(file)
      else trees.set(tree, [file])
    }
    const differences = yield* Effect.forEach(Array.from(trees.entries()), ([tree, paths]) =>
      snapshot.diff({ from: tree, to: actual, paths }),
    ).pipe(Effect.map((results) => results.flat()))
    if (differences.length > 0) {
      yield* rollback(startTree)
      return yield* new Snapshot.Error({
        operation: "restore",
        message: `Files were not restored: ${differences
          .slice(0, 5)
          .map((difference) => difference.file)
          .join(", ")}`,
      })
    }
    return Array.from(files.keys())
  }).pipe(instances.provide(input.session))
})

export const rewind = Effect.fn("SessionRevert.rewind")(function* (input: {
  session: SessionSchema.Info
  messageID: SessionMessage.ID
  scope: SessionRewind.Scope
}) {
  if (input.scope === "files") return { scope: input.scope, paths: yield* restoreFiles(input) }

  const bus = yield* Bus.Service
  if (input.scope === "conversation") {
    // Deleting the messages is the whole operation, so commit the boundary directly. Staging would
    // first restore any previously staged revert files and overwrite edits made since that stage.
    yield* bus.publish(SessionEvent.RevertEvent.Committed, { sessionID: input.session.id, to: input.messageID })
    return { scope: input.scope, paths: [] }
  }

  // Files are restored before the durable commit that deletes messages, so a failed restore leaves the conversation intact.
  const staged = yield* stage({ session: input.session, messageID: input.messageID, files: true })
  yield* commit(bus, { ...input.session, revert: staged })
  return {
    scope: input.scope,
    paths: staged.files?.map((file) => RelativePath.make(file.file)) ?? [],
  }
})

const plan = Effect.fn("SessionRevert.plan")(function* (db: Database.Interface["db"], input: BoundaryInput) {
  const boundary = yield* db
    .select({ seq: SessionMessageTable.seq })
    .from(SessionMessageTable)
    .where(and(eq(SessionMessageTable.session_id, input.sessionID), eq(SessionMessageTable.id, input.messageID)))
    .get()
    .pipe(Effect.orDie)
  if (!boundary) return yield* new MessageNotFoundError(input)
  if (input.files === false) return new Map<RelativePath, Snapshot.ID>()
  const rows = yield* db
    .select()
    .from(SessionMessageTable)
    .where(
      and(
        eq(SessionMessageTable.session_id, input.sessionID),
        eq(SessionMessageTable.type, "assistant"),
        gt(SessionMessageTable.seq, boundary.seq),
      ),
    )
    .orderBy(asc(SessionMessageTable.seq))
    .all()
    .pipe(Effect.orDie)
  const files = new Map<RelativePath, Snapshot.ID>()
  for (const row of rows) {
    const message = SessionHistory.decodeMessageRowSync(row)
    if (message.type !== "assistant" || !message.snapshot?.start) continue
    for (const file of message.snapshot.files ?? []) if (!files.has(file)) files.set(file, message.snapshot.start)
  }
  return files
})
