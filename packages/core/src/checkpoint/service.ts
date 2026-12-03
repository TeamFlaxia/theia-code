import { and, desc, eq } from "drizzle-orm"
import { Context, DateTime, Effect, Layer, Schema } from "effect"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { Checkpoint } from "@opencode/schema/checkpoint"
import { FileDiff } from "@opencode/schema/file-diff"
import { Database } from "../database/database.js"
import { Flag } from "../flag.js"
import { Location } from "../location.js"
import { Snapshot } from "../snapshot.js"
import { CheckpointTable } from "./sql.js"

export class Error extends Schema.TaggedError<Error>()("Checkpoint.Error", {
  operation: Schema.Literals(["create", "list", "get", "diff"]),
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

export interface Interface {
  readonly create: (input: Checkpoint.CreateInput) => Effect.Effect<Checkpoint.Info, Error>
  readonly list: () => Effect.Effect<readonly Checkpoint.Info[], Error>
  readonly get: (id: Checkpoint.ID) => Effect.Effect<Checkpoint.Info, Error>
  readonly diff: (input: Checkpoint.DiffInput) => Effect.Effect<readonly FileDiff.Info[], Error>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Checkpoint") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const snapshot = yield* Snapshot.Service
    const database = yield* Database.Service
    const db = database.db
    const flag = yield* Flag.Service
    const location = yield* Location.Service

    const info = (row: typeof CheckpointTable.$inferSelect): Checkpoint.Info => ({
      id: row.id,
      name: row.name,
      sessionID: row.session_id ?? undefined,
      startTree: row.start_tree,
      endTree: row.end_tree ?? undefined,
      createdAt: DateTime.makeUnsafe(row.time_created),
    })

    const enabled = Effect.fnUntraced(function* (operation: Error["operation"]) {
      if (yield* flag.enabled("checkpoint")) return
      return yield* new Error({ operation, message: "Checkpoints are disabled" })
    })

    const create = Effect.fn("Checkpoint.create")(function* (input: Checkpoint.CreateInput) {
      yield* enabled("create")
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
      yield* enabled("list")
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
      yield* enabled("diff")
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

    return Service.of({ create, list, get, diff })
  }).pipe(Effect.withSpan("Checkpoint.boot")),
)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [Database.node, Flag.node, Location.node, Snapshot.node],
})
