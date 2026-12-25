export * as TaskRun from "./task-run.js"

import { Schema } from "effect"
import { Rpc } from "./rpc.js"
import { optional } from "./schema.js"

export const Status = Schema.Literals(["active", "paused", "complete"])
export type Status = typeof Status.Type

export const Source = Schema.Literals(["ulw", "divide"])
export type Source = typeof Source.Type

export interface State extends Schema.Schema.Type<typeof State> {}
export const State = Schema.Struct({
  id: Schema.String,
  objective: Schema.String,
  status: Status,
  source: Source,
  /** Why the run last changed. */
  reason: optional(Schema.String),
  /** The server process that armed the run. */
  boot: Schema.String,
  /** Whether the orchestration contract has been written into durable session history. */
  contractInjected: optional(Schema.Boolean),
  /** Agent selected before /ulw switched the session to the default Conductor agent. */
  previousAgent: optional(Schema.String),
  updatedAt: Schema.Number,
}).annotate({ identifier: "TaskRun.State" })

/**
 * The task-run RPC. `/ulw` runs have no Goal; clients read their state here and follow `changed`.
 * `/divide` runs have both a Goal and a task run.
 */
export const Definition = Rpc.define({
  id: "opencode.taskrun",
  methods: {
    get: {
      input: Schema.toStandardSchemaV1(Schema.Struct({ sessionID: Schema.String })),
      output: Schema.toStandardSchemaV1(Schema.NullOr(State)),
    },
  },
  events: {
    changed: {
      schema: Schema.toStandardSchemaV1(Schema.Struct({ sessionID: Schema.String, run: Schema.NullOr(State) })),
    },
  },
})
