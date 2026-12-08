import { and, desc, eq } from "drizzle-orm"
import { Context, DateTime, Effect, Layer, Schema } from "effect"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { Checkpoint } from "@opencode/schema/checkpoint"
import { FileDiff } from "@opencode/schema/file-diff"
import { Database } from "../database/database.js"
import { Location } from "../location.js"
import { Snapshot } from "../snapshot.js"
import { CheckpointTable } from "./sql.js"

export class Error extends Schema.TaggedError<Error>()("Checkpoint.Error", {
  operation: Schema.Literals(["create", "list", "get", "diff", "restore"]),
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

export interface Interface {
  readonly create: (input: Checkpoint.CreateInput) => Effect.Effect<Checkpoint.Info, Error>
  readonly list: () => Effect.Effect<readonly Checkpoint.Info[], Error>
  readonly get: (id: Checkpoint.ID) => Effect.Effect<Checkpoint.Info, Error>
  readonly diff: (input: Checkpoint.DiffInput) => Effect.Effect<readonly FileDiff.Info[], Error>
  readonly restore: (input: Checkpoint.RestoreInput) => Effect.Effect<Checkpoint.RestoreOutput, Error>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Checkpoint") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const snapshot = yield* Snapshot.Service
    const database = yield* Database.Service
    const db = database.db
    const location = yield* Location.Service

    const info = (row: typeof CheckpointTable.$inferSelect): Checkpoint.Info => ({
      id: row.id,
      name: row.name,
      sessionID: row.session_id ?? undefined,
      startTree: row.start_tree,
      endTree: row.end_tree ?? undefined,
      createdAt: DateTime.makeUnsafe(row.time_created),
    })

    const create = Effect.fn("Checkpoint.create")(function* (input: Checkpoint.CreateInput) {
      const startTree = yield* snapshot.capture()
      if (!startTree)
        return yield* new Error({
          operation: "create",
          message: "Snapshots are unavailable; checkpoints require a local Git location",
        })
      const row = yield* db
        .insert(CheckpointTable)
        .values({
          id: Checkpoint.ID.create(),
          project_id: location.project.id,
          directory: location.directory,
          name: input.name,
          session_id: input.sessionID,
          start_tree: startTree,
        })
        .returning()
        .get()
        .pipe(Effect.orDie)
      return info(row)
    })

    const list = Effect.fn("Checkpoint.list")(function* () {
      const rows = yield* db
        .select()
        .from(CheckpointTable)
        .where(
          and(
            eq(CheckpointTable.project_id, location.project.id),
            eq(CheckpointTable.directory, location.directory),
          ),
        )
        .orderBy(desc(CheckpointTable.time_created), desc(CheckpointTable.id))
        .all()
        .pipe(Effect.orDie)
      return rows.map(info)
    })

    const get = Effect.fn("Checkpoint.get")(function* (id: Checkpoint.ID) {
      const row = yield* db.select().from(CheckpointTable).where(eq(CheckpointTable.id, id)).get().pipe(Effect.orDie)
      if (!row) return yield* new Error({ operation: "get", message: `Checkpoint not found: ${id}` })
      return info(row)
    })

    const diff = Effect.fn("Checkpoint.diff")(function* (input: Checkpoint.DiffInput) {
      const from = yield* get(input.from)
      const to = yield* get(input.to)
      if (!from.startTree || !to.startTree)
        return yield* new Error({ operation: "diff", message: "Checkpoint has no captured tree" })
      return yield* snapshot
        .diff({ from: from.startTree, to: to.startTree, paths: input.paths })
        .pipe(
          Effect.mapError(
            (cause) => new Error({ operation: "diff", message: cause.message, cause }),
          ),
        )
    })

    const restore = Effect.fn("Checkpoint.restore")(function* (input: Checkpoint.RestoreInput) {
      // An empty selection would capture a redundant pre-restore checkpoint and change nothing, so reject it instead of treating it as a silent no-op.
      if (input.paths.length === 0)
        return yield* new Error({ operation: "restore", message: "Select at least one path to restore" })
      const target = yield* get(input.id)
      const tree = target.startTree
      if (!tree) return yield* new Error({ operation: "restore", message: "Checkpoint has no captured tree" })

      // Capture the current state before mutating anything so the restore can be undone by restoring the pre-restore checkpoint.
      const startTree = yield* snapshot.capture()
      if (!startTree)
        return yield* new Error({
          operation: "restore",
          message: "Snapshots are unavailable; cannot capture the pre-restore state",
        })
      const row = yield* db
        .insert(CheckpointTable)
        .values({
          id: Checkpoint.ID.create(),
          project_id: location.project.id,
          directory: location.directory,
          name: `pre-restore of ${target.name}`,
          session_id: target.sessionID,
          start_tree: startTree,
        })
        .returning()
        .get()
        .pipe(Effect.orDie)

      const restoreTree = (tree: Snapshot.ID) =>
        snapshot.restore({ files: new Map(input.paths.map((file) => [file, tree] as const)) }).pipe(
          Effect.mapError(
            (cause) => new Error({ operation: "restore", message: cause.message, cause }),
          ),
        )
      // The rollback is best-effort: the pre-restore checkpoint is the durable escape hatch, so a
      // failed rollback must not replace the diagnostic error the caller receives.
      const rollbackTree = (tree: Snapshot.ID) => restoreTree(tree).pipe(Effect.option)
      yield* restoreTree(tree)

      // Snapshot restore is best-effort, so verify that the selected paths now match the target tree.
      const actual = yield* snapshot.capture()
      if (!actual) {
        yield* rollbackTree(startTree)
        return yield* new Error({ operation: "restore", message: "Cannot verify the restore: snapshots are unavailable" })
      }
      const differences = yield* snapshot
        .diff({ from: tree, to: actual, paths: input.paths })
        .pipe(
          Effect.mapError(
            (cause) => new Error({ operation: "restore", message: cause.message, cause }),
          ),
        )
      if (differences.length > 0) {
        // Put the files back rather than leave a partial restore behind; the pre-restore checkpoint stays available.
        yield* rollbackTree(startTree)
        return yield* new Error({
          operation: "restore",
          message: `Restore did not apply: ${differences
            .slice(0, 5)
            .map((difference) => difference.file)
            .join(", ")}. The pre-restore checkpoint ${row.id} was kept and the files were put back.`,
        })
      }
      return { preRestore: info(row), paths: input.paths }
    })

    return Service.of({ create, list, get, diff, restore })
  }).pipe(Effect.withSpan("Checkpoint.boot")),
)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [Database.node, Location.node, Snapshot.node],
})
