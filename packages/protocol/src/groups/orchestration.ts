import { Config } from "@opencode/schema/config"
import { Model } from "@opencode/schema/model"
import { Schema } from "effect"
import { HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/http-api"
import { LocationQuery, locationQueryOpenApi } from "./location.js"

const TierState = Schema.Struct({
  configured: Schema.optional(Schema.String),
  resolved: Schema.optional(Model.Ref),
  source: Schema.Literals(["tiers", "heuristic", "unresolved"]),
}).annotate({ identifier: "Orchestration.TierState" })

const SessionModelState = Schema.Struct({
  model: Schema.optional(Model.Ref),
  source: Schema.Literals(["config", "default", "available", "unresolved"]),
}).annotate({ identifier: "Orchestration.SessionModelState" })

const AgentState = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  mode: Schema.Literals(["subagent", "primary", "all"]),
  hardModel: Schema.optional(Model.Ref),
  tier: Schema.optional(Model.Tier),
  models: Schema.Array(Model.Ref),
  selection: Schema.optional(Schema.Literals(["ordered", "primary"])),
  resolved: Schema.optional(Model.Ref),
  source: Schema.Literals([
    "preset",
    "agent-model",
    "agent-candidates",
    "agent-tier",
    "cheap-small",
    "session-model",
    "unresolved",
  ]),
  preset: Schema.optional(Schema.String),
  explanation: Schema.String,
}).annotate({ identifier: "Orchestration.AgentState" })

const PresetChoiceState = Schema.Struct({
  agent: Schema.String,
  model: Schema.optional(Schema.String),
  tier: Schema.optional(Model.Tier),
}).annotate({ identifier: "Orchestration.PresetChoiceState" })

const PresetState = Schema.Struct({
  name: Schema.String,
  choices: Schema.Array(PresetChoiceState),
}).annotate({ identifier: "Orchestration.PresetState" })

const TaskState = Schema.Struct({
  name: Schema.String,
  agent: Schema.optional(Schema.String),
  tier: Schema.optional(Model.Tier),
  rank: Schema.optional(Schema.Int),
  model: Schema.optional(Schema.String),
  verify: Schema.optional(Schema.Literals(["off", "typecheck", "task", "integration"])),
  source: Schema.Literals(["builtin", "overridden", "custom"]),
}).annotate({ identifier: "Orchestration.TaskState" })

const SchedulerState = Schema.Struct({
  max_concurrent: Schema.Int,
  max_per_provider: Schema.Int,
  task_timeout_minutes: Schema.Int,
  max_attempts: Schema.Int,
  verification: Schema.Literals(["off", "typecheck", "task", "integration"]),
  max_parallel_verifications: Schema.Int,
  allow_parallel_without_paths: Schema.Boolean,
  isolation: Schema.Literals(["none", "auto", "worktree", "jj"]),
  workspace_root: Schema.optional(Schema.String),
  workspace_ttl_minutes: Schema.Int,
  workspace_setup: Schema.optional(Schema.Array(Schema.String)),
  keep_failed_workspaces: Schema.Boolean,
  max_cost_per_task: Schema.optional(Schema.Finite),
  max_tokens_per_task: Schema.optional(Schema.Int),
}).annotate({ identifier: "Orchestration.SchedulerState" })

const CouncilState = Schema.Struct({
  models: Schema.Array(Schema.String),
  synthesizer: Schema.optional(Schema.String),
}).annotate({ identifier: "Orchestration.CouncilState" })

const CompletionState = Schema.Struct({
  agents: Schema.Array(Schema.String),
  max_rounds: Schema.Int,
}).annotate({ identifier: "Orchestration.CompletionState" })

const TierSummary = Schema.Struct({
  small: Schema.optional(Schema.String),
  medium: Schema.optional(Schema.String),
  strong: Schema.optional(Schema.String),
}).annotate({ identifier: "Orchestration.TierSummary" })

export const OrchestrationState = Schema.Struct({
  sessionModel: SessionModelState,
  tiers: Schema.Struct({
    small: TierState,
    medium: TierState,
    strong: TierState,
  }),
  agents: Schema.Array(AgentState),
  presets: Schema.Array(PresetState),
  activePreset: Schema.optional(Schema.String),
  tasks: Schema.Array(TaskState),
  scheduler: SchedulerState,
  fallback: Schema.Array(Schema.String),
  council: Schema.optional(CouncilState),
  completion: Schema.optional(CompletionState),
  orchestration: Schema.Struct({ tiers: TierSummary }),
  flags: Schema.Record(Schema.String, Schema.Boolean),
  configPaths: Schema.Array(Schema.String),
}).annotate({ identifier: "Orchestration.State" })

const PlanSelection = Schema.Union([
  Schema.String,
  Schema.Struct({
    providerID: Schema.String,
    model: Schema.String,
    variant: Schema.optional(Schema.String),
  }),
]).annotate({ identifier: "Orchestration.PlanSelection" })

const PlanRequest = Schema.Struct({
  small: Schema.optional(PlanSelection),
  medium: Schema.optional(PlanSelection),
  strong: Schema.optional(PlanSelection),
  candidates: Schema.optional(Schema.Boolean),
  pinned: Schema.optional(Schema.Boolean),
}).annotate({ identifier: "Orchestration.PlanRequest" })

const PlanDiagnostic = Schema.Struct({
  tier: Schema.optional(Model.Tier),
  code: Schema.Literals(["invalid-selection", "unavailable-selection", "no-usable-model"]),
  message: Schema.String,
}).annotate({ identifier: "Orchestration.PlanDiagnostic" })

const PlanTier = Schema.Struct({
  tier: Model.Tier,
  selection: Schema.optional(Schema.String),
  resolved: Schema.optional(Model.Ref),
  source: Schema.Literals(["configured", "heuristic", "unresolved"]),
}).annotate({ identifier: "Orchestration.PlanTier" })

export const OrchestrationPlan = Schema.Struct({
  patch: Config.Patch,
  tiers: Schema.Array(PlanTier),
  summary: Schema.String,
  diagnostics: Schema.Array(PlanDiagnostic),
}).annotate({ identifier: "Orchestration.Plan" })

export const OrchestrationGroup = HttpApiGroup.make("server.orchestration")
  .add(
    HttpApiEndpoint.get("experimental.orchestration.get", "/api/experimental/orchestration", {
      query: LocationQuery,
      success: OrchestrationState,
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "experimental.orchestration.get",
          summary: "Get orchestration state",
          description:
            "Experimental: may change without compatibility guarantees. Return the orchestration state snapshot for the location: resolved tiers, per-agent resolved models and their source, presets, effective task profiles and scheduler settings, fallback and council configuration, related flags, and configuration document paths.",
        }),
      ),
  )
  .add(
    HttpApiEndpoint.post("experimental.orchestration.plan", "/api/experimental/orchestration/plan", {
      query: LocationQuery,
      payload: PlanRequest,
      success: OrchestrationPlan,
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "experimental.orchestration.plan",
          summary: "Preview orchestration setup plan",
          description:
            "Experimental: may change without compatibility guarantees. Build a merge-safe setup patch from chosen or heuristic small, medium, and strong model tiers, with the starter experimental flags, optional candidate agent lists, and diagnostics. The patch is not applied by this route; apply it through experimental.config.update.",
        }),
      ),
  )
  .annotateMerge(
    OpenApi.annotations({
      title: "orchestration",
      description: "Experimental orchestration state and setup planning routes.",
    }),
  )
