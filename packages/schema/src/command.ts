export * as Command from "./command.js"

import { Schema } from "effect"
import { ephemeral, inventory } from "./event.js"
import { optional } from "./schema.js"

const Updated = ephemeral({ type: "command.updated", schema: {} })

export interface ArgumentOption extends Schema.Schema.Type<typeof ArgumentOption> {}
export const ArgumentOption = Schema.Struct({
  value: Schema.String,
  description: optional(Schema.String),
}).annotate({ identifier: "Command.ArgumentOption" })

export interface Arguments extends Schema.Schema.Type<typeof Arguments> {}
export const Arguments = Schema.Struct({
  usage: optional(Schema.String),
  options: optional(Schema.Array(ArgumentOption)),
}).annotate({ identifier: "Command.Arguments" })

export interface Info extends Schema.Schema.Type<typeof Info> {}
export const Info = Schema.Struct({
  name: Schema.String,
  description: Schema.String.pipe(optional),
  arguments: Arguments.pipe(optional),
}).annotate({ identifier: "Command.Info" })

export const Event = {
  Updated,
  Definitions: inventory(Updated),
}
