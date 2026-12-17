export * as ConfigOrchestration from "./orchestration.js"

import { Schema } from "effect"
import { optional, PositiveInt } from "../schema.js"
import { ConfigModel } from "./model.js"

/** Task scheduler limits and per-task execution profiles for orchestrated goals. */
export const Verification = Schema.Literals(["off", "typecheck", "task", "integration"])
export type Verification = typeof Verification.Type

const NonNegativeNumber = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))

/** Defaults the scheduler applies when a field is omitted from `orchestration.scheduler`. */
export const SchedulerDefaults = {
  max_concurrent: 3,
  max_per_provider: 2,
  task_timeout_minutes: 10,
  max_attempts: 3,
  verification: "task",
  max_parallel_verifications: 1,
  allow_parallel_without_paths: true,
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
}) {}

/** Per-task execution overrides selected by the task profile name. */
export class TaskProfile extends Schema.Class<TaskProfile>("Config.Orchestration.TaskProfile")({
  agent: Schema.String.pipe(optional).annotate({
    description: "Agent used to run the task. Defaults to the scheduler's general agent.",
  }),
  tier: ConfigModel.Tier.pipe(optional).annotate({
    description: "Provider-relative model size class used when no concrete model is set.",
  }),
  model: Schema.String.pipe(optional).annotate({
    description: "Model reference in provider/model or provider/model#variant form.",
  }),
  verify: Verification.pipe(optional).annotate({
    description: "Override the scheduler's verification level for this task.",
  }),
}) {}

export class Info extends Schema.Class<Info>("Config.Orchestration")({
  scheduler: Scheduler.pipe(optional).annotate({
    description: "Concurrency, timeout, retry, and verification limits for orchestrated goal tasks",
  }),
  tasks: Schema.Record(Schema.String, TaskProfile).pipe(optional).annotate({
    description: "Named task execution profiles selected by task profile name",
  }),
}) {}
