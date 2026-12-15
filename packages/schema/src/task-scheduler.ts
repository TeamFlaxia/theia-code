export * as TaskScheduler from "./task-scheduler.js"

import { Schema } from "effect"
import { NonNegativeInt, optional } from "./schema.js"
import { Session } from "./session.js"
import { TaskGraph } from "./task-graph.js"

export const Status = TaskGraph.Status
export type Status = TaskGraph.Status

export const VerificationStatus = Schema.Literals(["pending", "passed", "failed", "skipped"])
export type VerificationStatus = typeof VerificationStatus.Type

export interface Verification extends Schema.Schema.Type<typeof Verification> {}
export const Verification = Schema.Struct({
  status: VerificationStatus.annotate({ description: "Outcome of the most recent verification" }),
  at: optional(Schema.Number).annotate({ description: "When verification was recorded, in epoch milliseconds" }),
  detail: optional(Schema.String).annotate({ description: "Why verification passed, failed, or was skipped" }),
}).annotate({ identifier: "TaskScheduler.Verification" })

export interface Task extends Schema.Schema.Type<typeof Task> {}
export const Task = Schema.Struct({
  ...TaskGraph.Task.fields,
  attempts: NonNegativeInt.annotate({ description: "Number of times execution has been started" }),
  childSessionID: optional(Session.ID).annotate({
    description: "Session of the child currently executing this task",
  }),
  startedAt: optional(Schema.Number).annotate({ description: "When the current execution started, in epoch milliseconds" }),
  deadlineAt: optional(Schema.Number).annotate({ description: "When the current execution times out, in epoch milliseconds" }),
  verification: optional(Verification).annotate({ description: "Most recent verification record for this task" }),
}).annotate({ identifier: "TaskScheduler.Task" })

export interface State extends Schema.Schema.Type<typeof State> {}
export const State = Schema.Struct({
  tasks: Schema.Array(Task),
  updatedAt: Schema.Number,
}).annotate({ identifier: "TaskScheduler.State" })

/** JSON codec for persisting scheduler state in KV. Branded session IDs encode as strings. */
export const StateJson = Schema.toCodecJson(State)
export const decodeState = Schema.decodeUnknownOption(StateJson)
export const encodeState = Schema.encodeSync(StateJson)
