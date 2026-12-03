export * as Checkpoint from "./checkpoint.js"

import { Schema } from "effect"
import { ascending } from "./identifier.js"
import { DateTimeUtcFromMillis, optional, RelativePath, statics } from "./schema.js"
import { SessionID } from "./session-id.js"
import { Snapshot } from "./snapshot.js"

export const ID = Schema.String.check(Schema.isStartingWith("chk_")).pipe(
  Schema.brand("Checkpoint.ID"),
  Schema.annotate({ identifier: "Checkpoint.ID" }),
  statics((schema) => ({
    create: () => schema.make("chk_" + ascending()),
  })),
)
export type ID = typeof ID.Type

export interface Info extends Schema.Schema.Type<typeof Info> {}
export const Info = Schema.Struct({
  id: ID,
  name: Schema.String,
  sessionID: SessionID.pipe(optional),
  startTree: Snapshot.ID.pipe(optional),
  endTree: Snapshot.ID.pipe(optional),
  createdAt: DateTimeUtcFromMillis,
}).annotate({ identifier: "Checkpoint.Info" })

export interface CreateInput extends Schema.Schema.Type<typeof CreateInput> {}
export const CreateInput = Schema.Struct({
  name: Schema.String,
  sessionID: SessionID.pipe(optional),
}).annotate({ identifier: "Checkpoint.CreateInput" })

export interface DiffInput extends Schema.Schema.Type<typeof DiffInput> {}
export const DiffInput = Schema.Struct({
  from: ID,
  to: ID,
  paths: Schema.Array(RelativePath).pipe(optional),
}).annotate({ identifier: "Checkpoint.DiffInput" })

export interface RestoreInput extends Schema.Schema.Type<typeof RestoreInput> {}
export const RestoreInput = Schema.Struct({
  id: ID,
  paths: Schema.Array(RelativePath),
}).annotate({ identifier: "Checkpoint.RestoreInput" })

export interface RestoreOutput extends Schema.Schema.Type<typeof RestoreOutput> {}
export const RestoreOutput = Schema.Struct({
  /** Checkpoint captured immediately before restoring, so the restore itself can be undone. */
  preRestore: Info,
  paths: Schema.Array(RelativePath),
}).annotate({ identifier: "Checkpoint.RestoreOutput" })
