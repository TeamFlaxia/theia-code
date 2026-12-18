export * as TaskScheduler from "./task-scheduler.js"

import { Schema } from "effect"
import { Rpc } from "./rpc.js"
import { NonNegativeInt, optional } from "./schema.js"
import { Session } from "./session.js"
import { TaskGraph } from "./task-graph.js"

export const Status = TaskGraph.Status
export type Status = TaskGraph.Status

export const VerificationStatus = Schema.Literals(["pending", "passed", "failed", "skipped"])
export type VerificationStatus = typeof VerificationStatus.Type

export const FailureKind = Schema.Literals(["transient", "verification", "timeout", "execution", "spawn", "unknown"])
export type FailureKind = typeof FailureKind.Type

export const WorkspaceKind = Schema.Literals(["git-worktree", "jj-workspace"])
export type WorkspaceKind = typeof WorkspaceKind.Type

export const WorkspaceState = Schema.Literals([
  "creating",
  "ready",
  "active",
  "verified",
  "integrated",
  "conflict",
  "failed",
  "removed",
])
export type WorkspaceState = typeof WorkspaceState.Type

/**
 * How the scheduler resolved the model for a task execution:
 * - `primary`: chosen from the primary session agent's candidate models
 * - `ordered`: first available candidate in the agent's ordered model list
 * - `explicit`: the agent's explicit `model` pin
 * - `fallback`: fell back after a previous model failed
 * - `tier`: resolved from a model tier
 */
export const SelectionSource = Schema.Literals(["primary", "ordered", "explicit", "fallback", "tier"])
export type SelectionSource = typeof SelectionSource.Type

export const MAX_MODEL_REASON = 500
export const MAX_MODEL_REF = 256
export const MAX_PROFILE = 200

const ModelReason = Schema.Trim.pipe(
  Schema.check(Schema.isNonEmpty()),
  Schema.check(Schema.isMaxLength(MAX_MODEL_REASON)),
)
const ModelRef = Schema.Trim.pipe(
  Schema.check(Schema.isNonEmpty()),
  Schema.check(Schema.isMaxLength(MAX_MODEL_REF)),
  Schema.check(Schema.isPattern(/^[^/#]+\/[^#]+(?:#[^#]+)?$/u)),
)
const Profile = Schema.Trim.pipe(
  Schema.check(Schema.isNonEmpty()),
  Schema.check(Schema.isMaxLength(MAX_PROFILE)),
)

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
  selection: optional(SelectionSource).annotate({
    description:
      "How the execution's model was chosen: primary (from the primary session agent's candidates), ordered (first available candidate), explicit (agent model pin), fallback (after a prior failure), or tier",
  }),
  modelReason: optional(ModelReason).annotate({
    description: "Short reason explaining why this execution's model was selected",
  }),
  fallbackFrom: optional(ModelRef).annotate({
    description: "Model reference this execution fell back from after a previous model failed",
  }),
  profile: optional(Profile).annotate({
    description: "Resolved task profile used to select the execution agent and model",
  }),
}).annotate({ identifier: "TaskScheduler.Execution" })

export interface Integration extends Schema.Schema.Type<typeof Integration> {}
export const Integration = Schema.Struct({
  status: VerificationStatus.annotate({ description: "Outcome of the goal-level integration verification" }),
  at: optional(Schema.Number).annotate({ description: "When integration verification was recorded, in epoch milliseconds" }),
  detail: optional(Schema.String).annotate({ description: "Why integration verification passed, failed, or was skipped" }),
  attempts: optional(NonNegativeInt).annotate({ description: "Number of times integration verification has run" }),
}).annotate({ identifier: "TaskScheduler.Integration" })

export interface Workspace extends Schema.Schema.Type<typeof Workspace> {}
export const Workspace = Schema.Struct({
  kind: WorkspaceKind.annotate({ description: "Workspace isolation mechanism: git-worktree or jj-workspace" }),
  state: WorkspaceState.annotate({ description: "Lifecycle state of the task workspace" }),
  path: Schema.Trim.pipe(Schema.check(Schema.isNonEmpty())).annotate({
    description: "Filesystem path of the task workspace",
  }),
  name: optional(Schema.String).annotate({ description: "Workspace name when one was assigned" }),
  root: optional(Schema.String).annotate({
    description: "Managed workspace root directory, retained for recovery",
  }),
  repository: optional(Schema.String).annotate({
    description: "Repository root the workspace belongs to, retained for recovery",
  }),
  taskID: optional(Schema.String).annotate({
    description: "Task ID the workspace was created for, retained for recovery",
  }),
  branch: optional(Schema.String).annotate({ description: "Git branch created for the task workspace" }),
  bookmark: optional(Schema.String).annotate({ description: "Jujutsu bookmark associated with the task workspace" }),
  change: optional(Schema.String).annotate({ description: "Jujutsu change ID produced by the task workspace" }),
  baseRevision: optional(Schema.String).annotate({ description: "Revision the workspace started from" }),
  resultRevision: optional(Schema.String).annotate({ description: "Revision produced by the task workspace" }),
  integratedAt: optional(Schema.Number).annotate({
    description: "When the workspace was integrated, in epoch milliseconds",
  }),
  removedAt: optional(Schema.Number).annotate({
    description: "When the workspace directory was removed, in epoch milliseconds",
  }),
  manualNotifiedAt: optional(Schema.Number).annotate({
    description: "When manual integration was last reported to the parent session, in epoch milliseconds",
  }),
  conflictFiles: optional(Schema.Array(Schema.String)).annotate({
    description: "Files reported conflicted when the most recent automatic integration failed",
  }),
  reason: optional(Schema.String).annotate({ description: "Why the workspace is in its current state" }),
  createdAt: Schema.Number.annotate({ description: "When the workspace was created, in epoch milliseconds" }),
  updatedAt: Schema.Number.annotate({ description: "When the workspace was last updated, in epoch milliseconds" }),
}).annotate({ identifier: "TaskScheduler.Workspace" })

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
  workspace: optional(Workspace).annotate({ description: "Workspace isolation metadata for this task" }),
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

/**
 * The task scheduler plugin's read-only RPC. Clients read a Session's runtime scheduler state with `get` and follow
 * `changed`, which the plugin publishes whenever it persists a state update. It is available only when the scheduler
 * plugin is active.
 */
export const Definition = Rpc.define({
  id: "opencode.scheduler",
  methods: {
    get: {
      input: Schema.toStandardSchemaV1(Schema.Struct({ sessionID: Schema.String })),
      output: Schema.toStandardSchemaV1(Schema.NullOr(State)),
    },
  },
  events: {
    changed: {
      schema: Schema.toStandardSchemaV1(Schema.Struct({ sessionID: Schema.String, state: Schema.NullOr(State) })),
    },
  },
})
