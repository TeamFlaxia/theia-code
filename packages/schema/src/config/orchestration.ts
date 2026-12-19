export * as ConfigOrchestration from "./orchestration.js"

import { Schema } from "effect"
import { NonNegativeInt, optional, PositiveInt } from "../schema.js"
import { ConfigModel } from "./model.js"

/** Task scheduler limits and per-task execution profiles for orchestrated goals. */
export const Verification = Schema.Literals(["off", "typecheck", "task", "integration"])
export type Verification = typeof Verification.Type

export const Isolation = Schema.Literals(["none", "auto", "worktree", "jj"])
export type Isolation = typeof Isolation.Type

export const MAX_WORKSPACE_SETUP = 8
export const MAX_WORKSPACE_SETUP_COMMAND = 500

const NonNegativeNumber = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))
const WorkspaceRoot = Schema.Trim.pipe(Schema.check(Schema.isNonEmpty()))
const WorkspaceSetupCommand = Schema.Trim.pipe(
  Schema.check(Schema.isNonEmpty()),
  Schema.check(Schema.isMaxLength(MAX_WORKSPACE_SETUP_COMMAND)),
)

/** Defaults the scheduler applies when a field is omitted from `orchestration.scheduler`. */
export const SchedulerDefaults = {
  max_concurrent: 3,
  max_per_provider: 2,
  task_timeout_minutes: 10,
  max_attempts: 3,
  verification: "task",
  max_parallel_verifications: 1,
  allow_parallel_without_paths: true,
  isolation: "none",
  workspace_ttl_minutes: 60,
  keep_failed_workspaces: true,
} as const satisfies Partial<Record<keyof Scheduler, unknown>>

export class Scheduler extends Schema.Class<Scheduler>("Config.Orchestration.Scheduler")({
  max_concurrent: PositiveInt.pipe(optional).annotate({
    description: "Maximum number of tasks that may run concurrently. (default: 3)",
  }),
  max_per_provider: PositiveInt.pipe(optional).annotate({
    description: "Maximum number of concurrent tasks using the same provider. (default: 2)",
  }),
  task_timeout_minutes: PositiveInt.pipe(optional).annotate({
    description: "Minutes a task may run before its child session is interrupted. (default: 10)",
  }),
  max_attempts: PositiveInt.pipe(optional).annotate({
    description: "Maximum number of execution attempts before a task is blocked. (default: 3)",
  }),
  verification: Verification.pipe(optional).annotate({
    description: 'Verification level run after a task succeeds. (default: "task")',
  }),
  max_parallel_verifications: PositiveInt.pipe(optional).annotate({
    description: "Maximum number of verification runs that may execute concurrently. (default: 1)",
  }),
  allow_parallel_without_paths: Schema.Boolean.pipe(optional).annotate({
    description: "Allow tasks without declared file paths to run in parallel. (default: true)",
  }),
  max_cost_per_task: NonNegativeNumber.pipe(optional).annotate({
    description: "Maximum cost for one task in USD. (default: unlimited)",
  }),
  max_tokens_per_task: PositiveInt.pipe(optional).annotate({
    description: "Maximum total tokens for one task (input + output + reasoning + cache). (default: unlimited)",
  }),
  isolation: Isolation.pipe(optional).annotate({
    description:
      'Default workspace isolation mode for tasks that do not declare one: none, auto, worktree, or jj. "none" runs in the shared tree. (default: "none")',
  }),
  workspace_root: WorkspaceRoot.pipe(optional).annotate({
    description: "Directory under which isolated task workspaces are created",
  }),
  workspace_ttl_minutes: PositiveInt.pipe(optional).annotate({
    description: "Minutes an unused isolated task workspace is retained before cleanup. (default: 60)",
  }),
  workspace_setup: Schema.Array(WorkspaceSetupCommand)
    .check(Schema.isMaxLength(MAX_WORKSPACE_SETUP))
    .pipe(optional)
    .annotate({
      description: "Commands run to prepare each isolated task workspace (up to 8 commands of 500 characters each)",
    }),
  keep_failed_workspaces: Schema.Boolean.pipe(optional).annotate({
    description: "Keep isolated task workspaces after a task failure for inspection. (default: true)",
  }),
}) {}

/** Per-task execution overrides selected by the task profile name. */
export class TaskProfile extends Schema.Class<TaskProfile>("Config.Orchestration.TaskProfile")({
  agent: Schema.String.pipe(optional).annotate({
    description: "Agent used to run the task. Defaults to the scheduler's general agent.",
  }),
  tier: ConfigModel.Tier.pipe(optional).annotate({
    description: "Provider-relative model size class used when no concrete model is set.",
  }),
  rank: NonNegativeInt.pipe(optional).annotate({
    description:
      "User-configured strength rank for this task profile as a non-negative integer. Higher values are stronger; a subagent may not spawn a task with a higher rank than its own.",
  }),
  model: Schema.String.pipe(optional).annotate({
    description: "Model reference in provider/model or provider/model#variant form.",
  }),
  verify: Verification.pipe(optional).annotate({
    description: "Override the scheduler's verification level for this task.",
  }),
}) {}

/** Concrete model selections for the capability tiers used by roles, scheduler task profiles, and health checks. */
export class Tiers extends Schema.Class<Tiers>("Config.Orchestration.Tiers")({
  small: ConfigModel.Selection.pipe(optional).annotate({
    description: "Model selection for the small tier; defaults to the provider's heuristic small model",
  }),
  medium: ConfigModel.Selection.pipe(optional).annotate({
    description: "Model selection for the medium tier; defaults to the provider's heuristic medium model",
  }),
  strong: ConfigModel.Selection.pipe(optional).annotate({
    description: "Model selection for the strong tier; defaults to the provider's heuristic strong model",
  }),
}) {}

/** Reviewer/security audits run after an orchestrated goal's work is otherwise complete. */
export const CompletionAgent = Schema.Literals(["reviewer", "security"])
export type CompletionAgent = typeof CompletionAgent.Type

export const CompletionDefaults = {
  max_rounds: 2,
} as const

export class Completion extends Schema.Class<Completion>("Config.Orchestration.Completion")({
  agents: Schema.Array(CompletionAgent).pipe(optional).annotate({
    description: 'Read-only agents run after the goal is otherwise complete: "reviewer", "security", or both. Empty or omitted disables the completion audit.',
  }),
  max_rounds: PositiveInt.pipe(optional).annotate({
    description: "Maximum number of blocked completion-audit rounds before the goal pauses. (default: 2)",
  }),
}) {}

export class Info extends Schema.Class<Info>("Config.Orchestration")({
  scheduler: Scheduler.pipe(optional).annotate({
    description: "Concurrency, timeout, retry, and verification limits for orchestrated goal tasks",
  }),
  tasks: Schema.Record(Schema.String, TaskProfile).pipe(optional).annotate({
    description: "Named task execution profiles selected by task profile name",
  }),
  tiers: Tiers.pipe(optional).annotate({
    description: "Concrete model selections for the small, medium, and strong capability tiers",
  }),
  completion: Completion.pipe(optional).annotate({
    description: "Optional reviewer/security audits run before an orchestrated goal is marked complete",
  }),
}) {}
