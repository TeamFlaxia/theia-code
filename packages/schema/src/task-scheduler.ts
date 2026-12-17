export * as TaskScheduler from "./task-scheduler.js"

import { Schema } from "effect"
import { NonNegativeInt, optional } from "./schema.js"
import { Session } from "./session.js"
import { TaskGraph } from "./task-graph.js"

export const Status = TaskGraph.Status
export type Status = TaskGraph.Status

export const VerificationStatus = Schema.Literals(["pending", "passed", "failed", "skipped"])
export type VerificationStatus = typeof VerificationStatus.Type

export const FailureKind = Schema.Literals(["transient", "verification", "timeout", "execution", "spawn", "unknown"])
export type FailureKind = typeof FailureKind.Type

export const MAX_RESULT = 2_000
const ResultText = Schema.Trim.pipe(Schema.check(Schema.isNonEmpty()), Schema.check(Schema.isMaxLength(MAX_RESULT)))

export interface Verification extends Schema.Schema.Type<typeof Verification> {}
export const Verification = Schema.Struct({
  status: VerificationStatus.annotate({ description: "Outcome of the most recent verification" }),
  at: optional(Schema.Number).annotate({ description: "When verification was recorded, in epoch milliseconds" }),
  detail: optional(Schema.String).annotate({ description: "Why verification passed, failed, or was skipped" }),
}).annotate({ identifier: "TaskScheduler.Verification" })

export interface Execution extends Schema.Schema.Type<typeof Execution> {}
export const Execution = Schema.Struct({
  agent: Schema.String.annotate({ description: "Agent used to run the task execution" }),
  model: optional(Schema.String).annotate({ description: "Resolved model reference provider/model#variant" }),
  provider: optional(Schema.String).annotate({ description: "Provider of the resolved model, for concurrency accounting" }),
}).annotate({ identifier: "TaskScheduler.Execution" })

export interface Integration extends Schema.Schema.Type<typeof Integration> {}
export const Integration = Schema.Struct({
  status: VerificationStatus.annotate({ description: "Outcome of the goal-level integration verification" }),
  at: optional(Schema.Number).annotate({ description: "When integration verification was recorded, in epoch milliseconds" }),
  detail: optional(Schema.String).annotate({ description: "Why integration verification passed, failed, or was skipped" }),
  attempts: optional(NonNegativeInt).annotate({ description: "Number of times integration verification has run" }),
}).annotate({ identifier: "TaskScheduler.Integration" })

export interface Failure extends Schema.Schema.Type<typeof Failure> {}
export const Failure = Schema.Struct({
  kind: FailureKind.annotate({ description: "Failure classification" }),
  reason: Schema.String.annotate({ description: "Human-readable reason for the failure" }),
}).annotate({ identifier: "TaskScheduler.Failure" })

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
  execution: optional(Execution).annotate({
    description: "Resolved agent and model used for the current or most recent execution attempt",
  }),
  result: optional(ResultText).annotate({
    description: "Bounded handoff summary recorded when the task completed",
  }),
  resultAt: optional(Schema.Number).annotate({
    description: "When the result summary was recorded, in epoch milliseconds",
  }),
  lastFailure: optional(Failure).annotate({ description: "Most recent failure classification and reason" }),
}).annotate({ identifier: "TaskScheduler.Task" })

export interface State extends Schema.Schema.Type<typeof State> {}
export const State = Schema.Struct({
  tasks: Schema.Array(Task),
  integration: optional(Integration).annotate({
    description: "Goal-level integration verification record when any task defers verification to integration",
  }),
  updatedAt: Schema.Number,
}).annotate({ identifier: "TaskScheduler.State" })

/** JSON codec for persisting scheduler state in KV. Branded session IDs encode as strings. */
export const StateJson = Schema.toCodecJson(State)
export const decodeState = Schema.decodeUnknownOption(StateJson)
export const encodeState = Schema.encodeSync(StateJson)
