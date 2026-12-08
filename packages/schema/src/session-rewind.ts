export * as SessionRewind from "./session-rewind.js"

import { Schema } from "effect"
import { RelativePath } from "./schema.js"
import { SessionID } from "./session-id.js"
import { SessionMessage } from "./session-message.js"

export const Scope = Schema.Literals(["files", "conversation", "both"]).annotate({
  identifier: "SessionRewind.Scope",
})
export type Scope = typeof Scope.Type

export interface Input extends Schema.Schema.Type<typeof Input> {}
export const Input = Schema.Struct({
  sessionID: SessionID,
  messageID: SessionMessage.ID,
  scope: Scope,
}).annotate({ identifier: "SessionRewind.Input" })

export interface Output extends Schema.Schema.Type<typeof Output> {}
export const Output = Schema.Struct({
  scope: Scope,
  paths: Schema.Array(RelativePath),
}).annotate({ identifier: "SessionRewind.Output" })
