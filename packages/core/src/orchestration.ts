export * as Orchestration from "./orchestration.js"

import { Agent } from "@opencode/schema/agent"
import { Patch } from "@opencode/schema/config"
import type { Entry } from "@opencode/schema/config"
import { ConfigOrchestration } from "@opencode/schema/config/orchestration"
import type { Tier } from "@opencode/schema/model"
import { Effect, Schema } from "effect"
import { Config } from "./config.js"
import { Model } from "./model.js"
import { ModelSelection } from "./model-selection.js"
import { CHEAP, CHEAP_ROLES, choose } from "./role-selection.js"
import { TaskProfiles } from "./task-profiles.js"
import { TierResolver } from "./tier.js"

export const SCHEMA_URL = "https://opencode.ai/config.json"
export const RESTART_FLAGS = ["agent_roster"] as const
export const TIERS = ["small", "medium", "strong"] as const
export type TierName = (typeof TIERS)[number]

/** Flags `/setup` writes to activate its starter configuration. */
export const STARTER_FLAGS = {
  agent_roster: true,
  council: true,
  completion_review: true,
  "task-graph": true,
  orchestration_agents: true,
} as const

/** Flags reported in the orchestration state snapshot. */
export const STATE_FLAGS = [
  "council",
  "agent_roster",
  "completion_review",
  "task-graph",
  "agent_workspaces",
  "orchestration_agents",
] as const

export interface Available {
  readonly providerID: string
  readonly id: string
  readonly name: string
  readonly cost?: number
  readonly type?: string
  readonly family?: string
  readonly status?: "alpha" | "beta" | "deprecated" | "active"
  readonly variants?: readonly string[]
  readonly capabilities?: {
    readonly tools: boolean
    readonly input: readonly string[]
    readonly output: readonly string[]
  }
}

/** Candidate-mode choice: concrete model ids with the selection behavior for that agent. */
export type CandidateChoice = {
  readonly models: readonly string[]
  readonly selection: "ordered" | "primary"
}

export type AgentChoice = CandidateChoice

export interface Plan {
  readonly small: Available | undefined
  readonly medium: Available | undefined
  readonly strong: Available | undefined
  readonly agents: Record<string, AgentChoice>
  readonly pinned: boolean
  readonly candidates: boolean
  readonly candidateModels: string[]
}

const STRONG_AGENTS = ["build", "plan", "reviewer", "designer"] as const
const PRIMARY_CANDIDATE = [...STRONG_AGENTS, "security"] as const

const ref = (model: Available) => `${model.providerID}/${model.id}`

const supportsText = (model: Available) => {
  const input = model.capabilities?.input ?? []
  const output = model.capabilities?.output ?? []
  return (
    (input.length === 0 || input.some((item) => item.startsWith("text"))) &&
    (output.length === 0 || output.some((item) => item.startsWith("text")))
  )
}

// Only chat models that can call tools and exchange text fit an agent session. Prefer active models, but keep
// alpha/beta models when they are all that remains; deprecated and non-chat models are never chosen.
export const usable = (models: readonly Available[]) => {
  const candidates = models.filter(
    (model) =>
      (model.type ?? "chat") === "chat" &&
      model.status !== "deprecated" &&
      model.capabilities?.tools !== false &&
      supportsText(model),
  )
  const active = candidates.filter((model) => (model.status ?? "active") === "active")
  return active.length > 0 ? active : candidates
}

const byCost = (models: readonly Available[], tier: TierName) => {
  const known = models
    .filter((model): model is Available & { readonly cost: number } => model.cost !== undefined)
    .sort((left, right) => left.cost - right.cost)
  const unknown = models.filter((model) => model.cost === undefined)
  if (tier === "small") return known[0] ?? unknown[0]
  if (tier === "strong") return known.at(-1) ?? unknown.at(-1)
  if (known.length > 0) return known[Math.floor((known.length - 1) / 2)]
  return unknown[Math.floor((unknown.length - 1) / 2)]
}

// Mirrors Model.pickTier: a preferred family wins, otherwise input cost breaks the tie. Missing costs never make a
// model look free; they are only considered after models with known costs.
function pickTier(models: readonly Available[], tier: TierName): Available | undefined {
  const preferred = Model.TIER_FAMILIES[tier].flatMap((family) => models.find((model) => model.family === family) ?? [])[0]
  if (preferred) return preferred
  return byCost(models, tier)
}

/** Maps runtime Model.Info values to the planning shape shared with `/setup`. */
export function toAvailable(model: Model.Info): Available {
  return {
    providerID: model.providerID,
    id: model.modelID,
    name: model.name,
    cost: model.cost.at(0)?.input,
    type: model.type,
    family: model.family,
    status: model.status,
    variants: model.variants.map((variant) => String(variant.id)),
    capabilities: {
      tools: model.capabilities.tools,
      input: model.capabilities.input,
      output: model.capabilities.output,
    },
  }
}

function makePlan(
  picks: { readonly small: Available | undefined; readonly medium: Available | undefined; readonly strong: Available | undefined },
  pinned: boolean,
  candidates: boolean,
): Plan {
  const candidateModels = [picks.small, picks.medium, picks.strong]
    .filter((model): model is Available => model !== undefined)
    .map(ref)
    .filter((entry, index, entries) => entries.indexOf(entry) === index)
  const agents: Record<string, AgentChoice> = {}
  if (candidates && candidateModels.length > 0) {
    // Candidate mode uses concrete model lists only; omitting tier and model keeps the patch conflict-free.
    for (const role of CHEAP_ROLES) agents[role] = { models: candidateModels, selection: "ordered" }
    for (const role of PRIMARY_CANDIDATE) agents[role] = { models: candidateModels, selection: "primary" }
  }
  return {
    small: picks.small,
    medium: picks.medium,
    strong: picks.strong,
    agents,
    pinned,
    candidates,
    candidateModels: candidates ? candidateModels : [],
  }
}

/**
 * Builds a minimal starter configuration from the models that are actually available: the small, medium, and strong
 * tiers are mapped to concrete model refs, so the configuration keeps working after a provider or model change.
 * `--candidates` also writes ordered candidate model lists with an explicit selection mode.
 */
export function plan(
  models: readonly Available[],
  providerID: string | undefined,
  pinned = false,
  candidates = false,
): Plan {
  const usableModels = usable(models)
  const sameProvider =
    providerID === undefined ? usableModels : usableModels.filter((model) => model.providerID === providerID)
  const pool = sameProvider.length > 0 ? sameProvider : usableModels
  const small = pickTier(pool, "small")
  const medium = pickTier(pool, "medium")
  // Keep small and strong distinct whenever there are at least two usable candidates.
  const strongPool = pool.length > 1 && small !== undefined ? pool.filter((model) => model !== small) : pool
  const strong = pickTier(strongPool, "strong")
  return makePlan({ small, medium, strong }, pinned, candidates)
}

export function starterConfig(
  value: Plan,
  schema: string | null = SCHEMA_URL,
  tierRefs?: Readonly<Partial<Record<TierName, string>>>,
) {
  const tiers = {
    ...(value.small === undefined ? {} : { small: tierRefs?.small ?? ref(value.small) }),
    ...(value.medium === undefined ? {} : { medium: tierRefs?.medium ?? ref(value.medium) }),
    ...(value.strong === undefined ? {} : { strong: tierRefs?.strong ?? ref(value.strong) }),
  }
  const distinctTiers = new Set(Object.values(tiers))
  const experimental = {
    agent_roster: true,
    ...(distinctTiers.size >= 2 ? { council: true } : {}),
    completion_review: true,
    "task-graph": true,
    orchestration_agents: true,
  }
  return Schema.decodeUnknownSync(Patch)({
    ...(schema === null ? {} : { $schema: schema }),
    ...(Object.keys(value.agents).length === 0 ? {} : { agents: value.agents }),
    ...(Object.keys(tiers).length === 0 ? {} : { orchestration: { tiers } }),
    experimental,
  })
}

export type SelectionInput =
  | string
  | {
      readonly providerID: string
      readonly model: string
      readonly variant?: string | undefined
    }

export function formatSelection(selection: SelectionInput): string {
  if (typeof selection === "string") return selection
  return `${selection.providerID}/${selection.model}${selection.variant === undefined ? "" : `#${selection.variant}`}`
}

function selectionRef(selection: SelectionInput): Model.Ref | undefined {
  if (typeof selection === "string") {
    return ModelSelection.parseRef(selection)
  }
  if (typeof selection.providerID !== "string" || typeof selection.model !== "string") return undefined
  return ModelSelection.parseRef(
    `${selection.providerID}/${selection.model}${selection.variant === undefined ? "" : `#${selection.variant}`}`,
  )
}

interface SelectionFields {
  readonly providerID: string
  readonly model: string
  readonly variant?: string
}

function selectionFields(selection: SelectionInput): SelectionFields | undefined {
  if (typeof selection === "string") {
    const parsed = ModelSelection.parseRef(selection)
    if (parsed === undefined) return undefined
    return {
      providerID: String(parsed.providerID),
      model: String(parsed.id),
      ...(parsed.variant === undefined ? {} : { variant: String(parsed.variant) }),
    }
  }
  if (typeof selection.providerID !== "string" || typeof selection.model !== "string") return undefined
  return {
    providerID: selection.providerID,
    model: selection.model,
    ...(selection.variant === undefined ? {} : { variant: String(selection.variant) }),
  }
}

export interface TierState {
  readonly configured?: string
  readonly resolved?: Model.Ref
  readonly source: "tiers" | "heuristic" | "unresolved"
}

export interface SessionModelState {
  readonly model?: Model.Ref
  readonly source: "config" | "default" | "available" | "unresolved"
}

export interface AgentState {
  readonly id: string
  readonly name: string
  readonly mode: "subagent" | "primary" | "all"
  readonly hardModel?: Model.Ref
  readonly tier?: Tier
  readonly models: readonly Model.Ref[]
  readonly selection?: "ordered" | "primary"
  readonly resolved?: Model.Ref
  readonly source:
    | "preset"
    | "agent-model"
    | "agent-candidates"
    | "agent-tier"
    | "cheap-small"
    | "session-model"
    | "unresolved"
  readonly preset?: string
  readonly explanation: string
}

export interface PresetChoiceState {
  readonly agent: string
  readonly model?: string
  readonly tier?: Tier
}

export interface PresetState {
  readonly name: string
  readonly choices: readonly PresetChoiceState[]
}

export interface TaskState {
  readonly name: string
  readonly agent?: string
  readonly tier?: Tier
  readonly rank?: number
  readonly model?: string
  readonly verify?: ConfigOrchestration.Verification
  readonly source: "builtin" | "overridden" | "custom"
}

export interface SchedulerState {
  readonly max_concurrent: number
  readonly max_per_provider: number
  readonly task_timeout_minutes: number
  readonly max_attempts: number
  readonly verification: ConfigOrchestration.Verification
  readonly max_parallel_verifications: number
  readonly allow_parallel_without_paths: boolean
  readonly isolation: ConfigOrchestration.Isolation
  readonly workspace_root?: string
  readonly workspace_ttl_minutes: number
  readonly workspace_setup?: readonly string[]
  readonly keep_failed_workspaces: boolean
  readonly max_cost_per_task?: number
  readonly max_tokens_per_task?: number
}

export interface CouncilState {
  readonly models: readonly string[]
  readonly synthesizer?: string
}

export interface CompletionState {
  readonly agents: readonly string[]
  readonly max_rounds: number
}

export interface Snapshot {
  readonly sessionModel: SessionModelState
  readonly tiers: Readonly<Record<TierName, TierState>>
  readonly agents: readonly AgentState[]
  readonly presets: readonly PresetState[]
  readonly activePreset?: string
  readonly tasks: readonly TaskState[]
  readonly scheduler: SchedulerState
  readonly fallback: readonly string[]
  readonly council?: CouncilState
  readonly completion?: CompletionState
  readonly orchestration: {
    readonly tiers: Readonly<Partial<Record<TierName, string>>>
  }
  readonly flags: Readonly<Record<string, boolean>>
  readonly configPaths: readonly string[]
}

export interface SnapshotInput {
  readonly entries: readonly Entry[]
  readonly models: readonly Model.Info[]
  readonly defaultModel?: Model.Info | undefined
  readonly agents: readonly Agent.Info[]
  readonly flags: Readonly<Record<string, boolean>>
}

const refOfInfo = (model: Model.Info) => Model.Ref.make({ providerID: model.providerID, id: model.id })

const definedTaskFields = (profile: ConfigOrchestration.TaskProfile) => ({
  ...(profile.agent === undefined ? {} : { agent: profile.agent }),
  ...(profile.tier === undefined ? {} : { tier: profile.tier }),
  ...(profile.rank === undefined ? {} : { rank: profile.rank }),
  ...(profile.model === undefined ? {} : { model: profile.model }),
  ...(profile.verify === undefined ? {} : { verify: profile.verify }),
})

const refOfState = (ref: Model.Ref | undefined, source: AgentState["source"], explanation: string, preset?: string) => ({
  ...(ref === undefined ? {} : { resolved: ref }),
  source: ref === undefined ? ("unresolved" as const) : source,
  ...(preset === undefined ? {} : { preset }),
  explanation,
})

/**
 * Builds the read-only orchestration state snapshot: representative session model, resolved tiers, per-agent resolved
 * models with their source, presets, effective task profiles and scheduler, fallback/council configuration, related
 * flags, and configuration document paths.
 */
export const snapshot = Effect.fn("Orchestration.snapshot")(function* (input: SnapshotInput) {
  const entries = input.entries
  const available = input.models
  const sessionConfig = Config.latest(entries, "model")
  const sessionConfigRef = sessionConfig === undefined ? undefined : selectionRef(sessionConfig)
  const availableSession = available.find((model) => Model.supportsText(model))
  const session: SessionModelState =
    sessionConfigRef !== undefined
      ? { model: sessionConfigRef, source: "config" }
      : input.defaultModel !== undefined
        ? { model: refOfInfo(input.defaultModel), source: "default" }
        : availableSession !== undefined
          ? { model: refOfInfo(availableSession), source: "available" }
          : { source: "unresolved" }
  const sessionRef = session.model

  const orchestration = Config.latest(entries, "orchestration")
  const tiersConfig = orchestration?.tiers
  const modelsForTier: Pick<Model.Interface, "available" | "tier"> = {
    available: () => Effect.succeed(available),
    tier: (providerID, tier) => Effect.succeed(Model.tierFrom(available, providerID, tier)),
  }
  const resolveTier = (tier: TierName) =>
    TierResolver.resolveWithSource({
      tier,
      ...(tiersConfig === undefined ? {} : { tiers: tiersConfig }),
      ...(sessionRef === undefined ? {} : { providerID: sessionRef.providerID }),
      models: modelsForTier,
    })
  const [small, medium, strong] = yield* Effect.all([resolveTier("small"), resolveTier("medium"), resolveTier("strong")])
  const tierState = (tier: TierName, resolved: TierResolver.TierResolution | undefined): TierState => {
    const configured = tiersConfig?.[tier]
    return {
      ...(configured === undefined ? {} : { configured: formatSelection(configured) }),
      ...(resolved === undefined ? {} : { resolved: resolved.ref }),
      source: resolved?.source ?? "unresolved",
    }
  }

  const presetsConfig = Config.latest(entries, "presets") ?? {}
  const activePreset = Config.latest(entries, "preset")
  const rosterEnabled = input.flags.agent_roster === true

  const sortedAgents = [...input.agents].sort((left, right) => String(left.id).localeCompare(String(right.id)))
  const agents = yield* Effect.forEach(sortedAgents, (agent) =>
    Effect.gen(function* () {
      const preset = activePreset !== undefined ? presetsConfig[activePreset]?.[String(agent.id)] : undefined
      const decision = choose({
        pinned: false,
        agentModel: agent.model,
        agentTier: agent.tier,
        ...(agent.models === undefined ? {} : { agentModels: agent.models }),
        ...(agent.selection === undefined ? {} : { agentSelection: agent.selection }),
        preset,
        cheap: rosterEnabled && CHEAP.has(String(agent.id)),
      })
      const base = {
        id: String(agent.id),
        name: String(agent.name),
        mode: agent.mode,
        ...(agent.model === undefined ? {} : { hardModel: agent.model }),
        ...(agent.tier === undefined ? {} : { tier: agent.tier }),
        models: agent.models ?? [],
        ...(agent.selection === undefined ? {} : { selection: agent.selection }),
      }
      if (decision === undefined) {
        if (agent.model !== undefined)
          return { ...base, ...refOfState(agent.model, "agent-model", "agent has a hard model pin") }
        return {
          ...base,
          ...refOfState(sessionRef, "session-model", `using the representative session model (${session.source})`),
        }
      }
      if ("rejected" in decision) {
        return {
          ...base,
          ...refOfState(
            sessionRef,
            "session-model",
            `agent candidate models were rejected: ${decision.rejected.reason}`,
          ),
        }
      }
      if ("model" in decision) {
        if (preset?.model !== undefined) {
          const resolved = selectionRef(decision.model)
          return {
            ...base,
            ...refOfState(
              resolved,
              "preset",
              `preset "${activePreset ?? "unknown"}" selects this model`,
              activePreset,
            ),
          }
        }
        const resolved = selectionRef(decision.model)
        return {
          ...base,
          ...refOfState(
            resolved,
            "agent-candidates",
            `agent candidates (${agent.selection ?? "ordered"}) selected the first usable candidate`,
          ),
        }
      }
      const resolvedTier = yield* TierResolver.resolveWithSource({
        tier: decision.tier,
        ...(tiersConfig === undefined ? {} : { tiers: tiersConfig }),
        ...(sessionRef === undefined ? {} : { providerID: sessionRef.providerID }),
        models: modelsForTier,
      })
      if (resolvedTier === undefined) {
        return {
          ...base,
          ...refOfState(sessionRef, "session-model", `tier ${decision.tier} is unresolved; using the session model`),
        }
      }
      const source: AgentState["source"] =
        preset?.tier !== undefined ? "preset" : agent.tier !== undefined ? "agent-tier" : "cheap-small"
      const reason =
        source === "preset"
          ? `preset "${activePreset ?? "unknown"}" requests tier ${decision.tier}`
          : source === "agent-tier"
            ? `agent tier ${decision.tier}`
            : `cheap role defaults to tier ${decision.tier}`
      const via = resolvedTier.source === "tiers" ? "configured orchestration.tiers" : "the provider heuristic"
      return {
        ...base,
        ...refOfState(
          resolvedTier.ref,
          source,
          `${reason}, resolved via ${via}`,
          source === "preset" ? activePreset : undefined,
        ),
      }
    }),
  )

  const presets = Object.entries(presetsConfig)
    .toSorted(([left], [right]) => left.localeCompare(right))
    .map(([name, choices]) => ({
      name,
      choices: Object.entries(choices)
        .toSorted(([left], [right]) => left.localeCompare(right))
        .map(([agent, choice]) => ({
          agent,
          ...(choice.model === undefined ? {} : { model: formatSelection(choice.model) }),
          ...(choice.tier === undefined ? {} : { tier: choice.tier }),
        })),
    }))

  const configuredTasks = orchestration?.tasks
  const mergedTasks = TaskProfiles.merge(configuredTasks)
  const tasks = Object.keys(mergedTasks)
    .toSorted((left, right) => left.localeCompare(right))
    .map((name): TaskState => {
      const profile = mergedTasks[name]
      const configured = configuredTasks?.[name] !== undefined
      const builtin = TaskProfiles.BUILTIN_TASK_PROFILES[name] !== undefined
      return {
        name,
        ...(profile === undefined ? {} : definedTaskFields(profile)),
        source: configured ? (builtin ? "overridden" : "custom") : "builtin",
      }
    })

  const schedulerConfig = orchestration?.scheduler
  const scheduler: SchedulerState = {
    max_concurrent: schedulerConfig?.max_concurrent ?? ConfigOrchestration.SchedulerDefaults.max_concurrent,
    max_per_provider: schedulerConfig?.max_per_provider ?? ConfigOrchestration.SchedulerDefaults.max_per_provider,
    task_timeout_minutes:
      schedulerConfig?.task_timeout_minutes ?? ConfigOrchestration.SchedulerDefaults.task_timeout_minutes,
    max_attempts: schedulerConfig?.max_attempts ?? ConfigOrchestration.SchedulerDefaults.max_attempts,
    verification: schedulerConfig?.verification ?? ConfigOrchestration.SchedulerDefaults.verification,
    max_parallel_verifications:
      schedulerConfig?.max_parallel_verifications ??
      ConfigOrchestration.SchedulerDefaults.max_parallel_verifications,
    allow_parallel_without_paths:
      schedulerConfig?.allow_parallel_without_paths ??
      ConfigOrchestration.SchedulerDefaults.allow_parallel_without_paths,
    isolation: schedulerConfig?.isolation ?? ConfigOrchestration.SchedulerDefaults.isolation,
    workspace_ttl_minutes:
      schedulerConfig?.workspace_ttl_minutes ?? ConfigOrchestration.SchedulerDefaults.workspace_ttl_minutes,
    keep_failed_workspaces:
      schedulerConfig?.keep_failed_workspaces ?? ConfigOrchestration.SchedulerDefaults.keep_failed_workspaces,
    ...(schedulerConfig?.workspace_root === undefined ? {} : { workspace_root: schedulerConfig.workspace_root }),
    ...(schedulerConfig?.workspace_setup === undefined
      ? {}
      : { workspace_setup: schedulerConfig.workspace_setup }),
    ...(schedulerConfig?.max_cost_per_task === undefined
      ? {}
      : { max_cost_per_task: schedulerConfig.max_cost_per_task }),
    ...(schedulerConfig?.max_tokens_per_task === undefined
      ? {}
      : { max_tokens_per_task: schedulerConfig.max_tokens_per_task }),
  }

  const councilConfig = Config.latest(entries, "council")
  const council: CouncilState | undefined =
    councilConfig === undefined
      ? undefined
      : {
          models: (councilConfig.models ?? []).map(formatSelection),
          ...(councilConfig.synthesizer === undefined
            ? {}
            : { synthesizer: formatSelection(councilConfig.synthesizer) }),
        }

  const configuredTierSummary = {
    ...(tiersConfig?.small === undefined ? {} : { small: formatSelection(tiersConfig.small) }),
    ...(tiersConfig?.medium === undefined ? {} : { medium: formatSelection(tiersConfig.medium) }),
    ...(tiersConfig?.strong === undefined ? {} : { strong: formatSelection(tiersConfig.strong) }),
  }

  const flags = Object.fromEntries(STATE_FLAGS.map((key) => [key, input.flags[key] ?? false]))
  const configPaths = entries.flatMap((entry) => (entry.path === undefined ? [] : [String(entry.path)]))

  return {
    sessionModel: session,
    tiers: {
      small: tierState("small", small),
      medium: tierState("medium", medium),
      strong: tierState("strong", strong),
    },
    agents,
    presets,
    ...(activePreset === undefined ? {} : { activePreset }),
    tasks,
    scheduler,
    fallback: (Config.latest(entries, "fallback") ?? []).map(formatSelection),
    ...(council === undefined ? {} : { council }),
    orchestration: { tiers: configuredTierSummary },
    flags,
    configPaths,
  } satisfies Snapshot
})

export interface PlanDiagnostic {
  readonly tier?: TierName
  readonly code: "invalid-selection" | "unavailable-selection" | "no-usable-model"
  readonly message: string
}

export interface PlanTier {
  readonly tier: TierName
  readonly selection?: string
  readonly resolved?: Model.Ref
  readonly source: "configured" | "heuristic" | "unresolved"
}

export interface PlanEffectAgent {
  readonly model?: string
  readonly tier?: TierName
  readonly models?: readonly string[]
  readonly selection?: "ordered" | "primary"
}

export interface PlanEffectTask {
  readonly agent?: string
  readonly tier?: TierName
  readonly rank?: number
  readonly model?: string
  readonly verify?: ConfigOrchestration.Verification
}

export interface PlanEffectiveCouncil {
  readonly models: readonly string[]
  readonly synthesizer?: string
}

export interface PlanEffective {
  readonly tiers: Readonly<Record<TierName, string | undefined>>
  readonly agents: Readonly<Record<string, PlanEffectAgent>>
  readonly tasks: Readonly<Record<string, PlanEffectTask>>
  readonly council?: PlanEffectiveCouncil
  readonly fallback: readonly string[]
}

export interface PlanKeyDiff {
  readonly added: readonly string[]
  readonly changed: readonly string[]
  readonly preserved: readonly string[]
}

export interface PlanValidation {
  readonly ok: boolean
  readonly messages: readonly string[]
}

export interface PlanPatchResult {
  readonly patch: Patch
  readonly tiers: readonly PlanTier[]
  readonly summary: string
  readonly diagnostics: readonly PlanDiagnostic[]
  readonly warnings: readonly string[]
  readonly keys: PlanKeyDiff
  readonly effective: PlanEffective
  readonly validation: PlanValidation
}

export interface PlanRoleInput {
  readonly model?: SelectionInput | undefined
  readonly tier?: TierName | undefined
}

export interface PlanTaskInput {
  readonly agent?: string | undefined
  readonly tier?: TierName | undefined
  readonly model?: SelectionInput | undefined
  readonly verify?: ConfigOrchestration.Verification | undefined
}

export interface PlanInput {
  readonly entries: readonly Entry[]
  readonly models: readonly Model.Info[]
  readonly providerID?: string | undefined
  readonly selections?: {
    readonly small?: SelectionInput | undefined
    readonly medium?: SelectionInput | undefined
    readonly strong?: SelectionInput | undefined
  }
  readonly candidates?: boolean | undefined
  readonly pinned?: boolean | undefined
  readonly overwrite?: boolean | undefined
  readonly fallbackHeuristic?: boolean | undefined
  readonly roles?: Readonly<Record<string, PlanRoleInput | string>> | undefined
  readonly tasks?: Readonly<Record<string, PlanTaskInput | string>> | undefined
  readonly council?: readonly SelectionInput[] | undefined
  readonly councilSynthesizer?: SelectionInput | undefined
  readonly fallback?: readonly SelectionInput[] | undefined
}

interface ResolvedPlanTier {
  readonly pick?: Available
  readonly ref?: Model.Ref
  readonly source: PlanTier["source"]
}

const VERIFICATIONS = ["off", "typecheck", "task", "integration"] as const

const selectionKeyOf = (selection: SelectionInput): string | undefined => {
  const ref = selectionRef(selection)
  return ref === undefined ? undefined : ModelSelection.refKey(ref)
}

const canonical = (value: unknown): string => {
  if (value === null) return "null"
  if (typeof value === "string") return value
  if (typeof value === "number" || typeof value === "boolean") return String(value)
  return JSON.stringify(canonicalInner(value))
}

const canonicalInner = (value: unknown): unknown => {
  if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") return value
  if (Array.isArray(value)) return value.map(canonicalInner)
  if (typeof value === "object")
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([, child]) => child !== undefined)
        .toSorted(([left], [right]) => left.localeCompare(right))
        .map(([key, child]) => [key, canonicalInner(child)]),
    )
  return value
}

const existingFlat = (entries: readonly Entry[]): Record<string, string> => {
  const flat: Record<string, string> = {}
  const schema = Config.latest(entries, "$schema")
  if (schema !== undefined) flat.$schema = schema
  const experimental = Config.latest(entries, "experimental")
  if (experimental !== undefined)
    for (const [key, value] of Object.entries(experimental))
      if (value !== undefined) flat[`experimental.${key}`] = canonical(value)
  const orchestration = Config.latest(entries, "orchestration")
  if (orchestration?.tiers !== undefined)
    for (const tier of TIERS) {
      const selection = orchestration.tiers[tier]
      if (selection !== undefined)
        flat[`orchestration.tiers.${tier}`] = selectionKeyOf(selection) ?? formatSelection(selection)
    }
  if (orchestration?.tasks !== undefined)
    for (const [name, profile] of Object.entries(orchestration.tasks))
      for (const [field, value] of Object.entries(profile as unknown as Record<string, unknown>))
        if (value !== undefined) flat[`orchestration.tasks.${name}.${field}`] = canonical(value)
  if (orchestration?.scheduler !== undefined) flat["orchestration.scheduler"] = canonical(orchestration.scheduler)
  if (orchestration?.completion !== undefined) flat["orchestration.completion"] = canonical(orchestration.completion)
  const agents = Config.latest(entries, "agents")
  if (agents !== undefined)
    for (const [id, agent] of Object.entries(agents)) {
      if (agent.model !== undefined) flat[`agents.${id}.model`] = selectionKeyOf(agent.model) ?? formatSelection(agent.model)
      if (agent.tier !== undefined) flat[`agents.${id}.tier`] = agent.tier
      if (agent.models !== undefined)
        flat[`agents.${id}.models`] = JSON.stringify(agent.models.map((model) => String(model)))
      if (agent.selection !== undefined) flat[`agents.${id}.selection`] = agent.selection
    }
  const presets = Config.latest(entries, "presets")
  if (presets !== undefined)
    for (const [preset, choices] of Object.entries(presets))
      for (const [agent, choice] of Object.entries(choices)) {
        if (choice.model !== undefined)
          flat[`presets.${preset}.${agent}.model`] =
            selectionKeyOf(choice.model) ?? formatSelection(choice.model)
        if (choice.tier !== undefined) flat[`presets.${preset}.${agent}.tier`] = choice.tier
      }
  const council = Config.latest(entries, "council")
  if (council?.models !== undefined)
    flat["council.models"] = JSON.stringify(
      council.models.map((selection) => selectionKeyOf(selection) ?? formatSelection(selection)),
    )
  if (council?.synthesizer !== undefined)
    flat["council.synthesizer"] = selectionKeyOf(council.synthesizer) ?? formatSelection(council.synthesizer)
  const fallback = Config.latest(entries, "fallback")
  if (fallback !== undefined)
    flat["fallback"] = JSON.stringify(
      fallback.map((selection) => selectionKeyOf(selection) ?? formatSelection(selection)),
    )
  return flat
}

const patchFlat = (patch: Patch): Record<string, string> => {
  const flat: Record<string, string> = {}
  const visit = (prefix: string, value: unknown) => {
    if (value === undefined) return
    if (value === null) {
      flat[prefix] = "null"
      return
    }
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      flat[prefix] = String(value)
      return
    }
    if (Array.isArray(value)) {
      flat[prefix] = JSON.stringify(
        value.map((item) => {
          if (item === null || typeof item !== "object") return item
          const selection = item as { providerID?: string; model?: string; variant?: string }
          if (typeof selection.providerID === "string" && typeof selection.model === "string")
            return formatSelection({
              providerID: selection.providerID,
              model: selection.model,
              ...(selection.variant === undefined ? {} : { variant: selection.variant }),
            })
          return canonical(item)
        }),
      )
      return
    }
    if (typeof value === "object") {
      const children = Object.entries(value as Record<string, unknown>).filter(([, child]) => child !== undefined)
      if (children.length === 0) {
        flat[prefix] = canonical(value)
        return
      }
      for (const [key, child] of children) visit(prefix === "" ? key : `${prefix}.${key}`, child)
    }
  }
  visit("", patch)
  return flat
}

/**
 * Builds a merge-safe setup patch from tier, role, task, council, and fallback choices. Existing configuration
 * keys are preserved unless `overwrite` is set; invalid or unavailable selections produce diagnostics and fall
 * back to the heuristic only when `fallbackHeuristic` is true. The patch is not applied here.
 */
export function planPatch(input: PlanInput): PlanPatchResult {
  const available = input.models.map(toAvailable)
  const usableModels = usable(available)
  const diagnostics: PlanDiagnostic[] = []
  const warnings: string[] = []
  const overwrite = input.overwrite === true
  const fallbackHeuristic = input.fallbackHeuristic === true
  if (usableModels.length === 0)
    diagnostics.push({ code: "no-usable-model", message: "No usable chat model is available." })

  const base = plan(available, input.providerID, false, false)
  const baseTier = (tier: TierName): ResolvedPlanTier => {
    const pick = base[tier]
    if (pick === undefined) return { source: "unresolved" }
    const parsed = selectionRef(ref(pick))
    return { pick, ...(parsed === undefined ? {} : { ref: parsed }), source: "heuristic" }
  }

  const resolveSelection = (
    selection: SelectionInput,
    where: string,
    tier?: TierName,
  ): { readonly ref: Model.Ref; readonly key: string } | undefined => {
    const fields = selectionFields(selection)
    if (fields === undefined) {
      diagnostics.push({
        ...(tier === undefined ? {} : { tier }),
        code: "invalid-selection",
        message: `${where} model selection is invalid.`,
      })
      return undefined
    }
    const found = usableModels.find(
      (model) =>
        model.providerID === fields.providerID &&
        model.id === fields.model &&
        (fields.variant === undefined ||
          model.variants === undefined ||
          model.variants.length === 0 ||
          model.variants.includes(fields.variant)),
    )
    if (found === undefined) {
      const display = `${fields.providerID}/${fields.model}${fields.variant === undefined ? "" : `#${fields.variant}`}`
      diagnostics.push({
        ...(tier === undefined ? {} : { tier }),
        code: "unavailable-selection",
        message: `${where} model "${display}" is not an available usable chat model.`,
      })
      return undefined
    }
    const parsed = selectionRef(
      `${found.providerID}/${found.id}${fields.variant === undefined ? "" : `#${fields.variant}`}`,
    )
    if (parsed === undefined) return undefined
    return { ref: parsed, key: ModelSelection.refKey(parsed) }
  }

  const usableKey = (key: string): boolean => {
    const parsed = ModelSelection.parseRef(key)
    if (parsed === undefined) return false
    const variant = parsed.variant === undefined ? undefined : String(parsed.variant)
    return usableModels.some(
      (model) =>
        model.providerID === String(parsed.providerID) &&
        model.id === String(parsed.id) &&
        (variant === undefined ||
          model.variants === undefined ||
          model.variants.length === 0 ||
          model.variants.includes(variant)),
    )
  }

  const existing = Config.latest(input.entries, "orchestration")
  const existingTierKeys: Partial<Record<TierName, string>> = {}
  for (const tier of TIERS) {
    const selection = existing?.tiers?.[tier]
    if (selection !== undefined)
      existingTierKeys[tier] = selectionKeyOf(selection) ?? formatSelection(selection)
  }
  const existingAgents = Config.latest(input.entries, "agents") ?? {}
  const existingTasks = existing?.tasks ?? {}
  const existingCouncil = Config.latest(input.entries, "council")
  const existingFallback = Config.latest(input.entries, "fallback")
  const existingFallbackKeys = existingFallback?.map(
    (selection) => selectionKeyOf(selection) ?? formatSelection(selection),
  )

  // Tiers
  const explicitSelections = input.selections ?? {}
  const tierEntries: Partial<
    Record<
      TierName,
      {
        readonly include: boolean
        readonly selection?: string
        readonly resolved?: Model.Ref
        readonly source: PlanTier["source"]
      }
    >
  > = {}
  const tierPatch: Partial<Record<TierName, string>> = {}
  for (const tier of TIERS) {
    const existingKey = existingTierKeys[tier]
    const explicit = explicitSelections[tier]
    let chosen:
      | { readonly selection: string; readonly resolved?: Model.Ref; readonly source: PlanTier["source"] }
      | undefined
    if (explicit !== undefined) {
      const resolved = resolveSelection(explicit, tier, tier)
      if (resolved !== undefined)
        chosen = { selection: resolved.key, resolved: resolved.ref, source: "configured" }
      else if (fallbackHeuristic) {
        const fallback = baseTier(tier)
        if (fallback.ref !== undefined) {
          const key = ModelSelection.refKey(fallback.ref)
          chosen = { selection: key, resolved: fallback.ref, source: "heuristic" }
        }
      }
    } else {
      const heuristic = baseTier(tier)
      if (heuristic.ref !== undefined)
        chosen = {
          selection: ModelSelection.refKey(heuristic.ref),
          resolved: heuristic.ref,
          source: "heuristic",
        }
    }
    if (existingKey !== undefined && !overwrite) {
      const parsed = ModelSelection.parseRef(existingKey)
      tierEntries[tier] = {
        include: false,
        selection: existingKey,
        ...(parsed === undefined ? {} : { resolved: parsed }),
        source: "configured",
      }
    } else if (chosen !== undefined) {
      tierPatch[tier] = chosen.selection
      tierEntries[tier] = {
        include: true,
        selection: chosen.selection,
        ...(chosen.resolved === undefined ? {} : { resolved: chosen.resolved }),
        source: chosen.source,
      }
    } else {
      const parsed = existingKey === undefined ? undefined : ModelSelection.parseRef(existingKey)
      tierEntries[tier] = {
        include: false,
        ...(existingKey === undefined ? {} : { selection: existingKey }),
        ...(parsed === undefined ? {} : { resolved: parsed }),
        source: "unresolved",
      }
    }
  }

  // Agents: candidates are generated first, then explicit roles take precedence.
  const agentsPatch: Record<string, Record<string, string | readonly string[] | null>> = {}
  const explicitRoles = new Map<string, { readonly model?: string; readonly tier?: TierName }>()
  const roleEntries = Object.entries(input.roles ?? {})
  for (const [role, raw] of roleEntries) {
    const value: PlanRoleInput =
      typeof raw === "string"
        ? raw.startsWith("@") && (TIERS as readonly string[]).includes(raw.slice(1))
          ? { tier: raw.slice(1) as TierName }
          : (TIERS as readonly string[]).includes(raw)
            ? { tier: raw as TierName }
            : { model: raw }
        : raw
    if (value.tier !== undefined) {
      if (!(TIERS as readonly string[]).includes(value.tier)) {
        diagnostics.push({
          code: "invalid-selection",
          message: `role ${role} tier "${String(value.tier)}" is invalid.`,
        })
        continue
      }
      explicitRoles.set(role, { tier: value.tier })
      continue
    }
    if (value.model === undefined) continue
    const resolved = resolveSelection(value.model, `role ${role}`)
    if (resolved !== undefined) {
      explicitRoles.set(role, { model: resolved.key })
      continue
    }
    if (!fallbackHeuristic) continue
    const fallbackTier: TierName = CHEAP.has(role) ? "small" : "strong"
    const fallback = baseTier(fallbackTier)
    if (fallback.ref !== undefined)
      explicitRoles.set(role, { model: ModelSelection.refKey(fallback.ref) })
  }

  const agentHasSelection = (id: string): boolean => {
    const agent = existingAgents[id]
    return (
      agent !== undefined &&
      (agent.model !== undefined ||
        agent.tier !== undefined ||
        agent.models !== undefined ||
        agent.selection !== undefined)
    )
  }
  const assignAgent = (
    role: string,
    assignment: { readonly model?: string; readonly tier?: TierName },
  ) => {
    if (agentHasSelection(role) && !overwrite) return
    const current = agentsPatch[role] ?? {}
    const next: Record<string, string | readonly string[] | null> = { ...current }
    const existingAgent = existingAgents[role]
    if (assignment.model !== undefined) {
      next.model = assignment.model
      if (overwrite) {
        if (existingAgent?.tier !== undefined) next.tier = null
        if (existingAgent?.models !== undefined) next.models = null
        if (existingAgent?.selection !== undefined) next.selection = null
      }
      next.model = assignment.model
    }
    if (assignment.tier !== undefined) {
      next.tier = assignment.tier
      if (overwrite) {
        if (existingAgent?.model !== undefined) next.model = null
        if (existingAgent?.models !== undefined) next.models = null
        if (existingAgent?.selection !== undefined) next.selection = null
      }
    }
    agentsPatch[role] = next
  }

  const candidateModels = [
    ...new Set(
      TIERS.flatMap((tier) => {
        const key =
          tierPatch[tier] ??
          existingTierKeys[tier]
        return key === undefined ? [] : [key]
      }).filter(usableKey),
    ),
  ]
  if (input.candidates === true && candidateModels.length > 0) {
    for (const role of CHEAP_ROLES) {
      if (explicitRoles.has(role)) continue
      if (agentHasSelection(role) && !overwrite) continue
      const existingAgent = existingAgents[role]
      const fields: Record<string, string | readonly string[] | null> = {
        models: [...candidateModels],
        selection: "ordered",
      }
      if (overwrite) {
        if (existingAgent?.model !== undefined) fields.model = null
        if (existingAgent?.tier !== undefined) fields.tier = null
      }
      agentsPatch[role] = fields
    }
    for (const role of PRIMARY_CANDIDATE) {
      if (explicitRoles.has(role)) continue
      if (agentHasSelection(role) && !overwrite) continue
      const existingAgent = existingAgents[role]
      const fields: Record<string, string | readonly string[] | null> = {
        models: [...candidateModels],
        selection: "primary",
      }
      if (overwrite) {
        if (existingAgent?.model !== undefined) fields.model = null
        if (existingAgent?.tier !== undefined) fields.tier = null
      }
      agentsPatch[role] = fields
    }
  }
  for (const [role, assignment] of explicitRoles) assignAgent(role, assignment)

  // Tasks
  const tasksPatch: Record<string, Record<string, string | number | null>> = {}
  for (const [name, raw] of Object.entries(input.tasks ?? {})) {
    const value: PlanTaskInput = typeof raw === "string" ? { agent: raw } : raw
    const fields: Record<string, string | number | null> = {}
    if (value.agent !== undefined) fields.agent = value.agent
    if (value.tier !== undefined) {
      if (!(TIERS as readonly string[]).includes(value.tier))
        diagnostics.push({ code: "invalid-selection", message: `task ${name} tier "${String(value.tier)}" is invalid.` })
      else fields.tier = value.tier
    }
    if (value.verify !== undefined) {
      if (!(VERIFICATIONS as readonly string[]).includes(value.verify))
        diagnostics.push({
          code: "invalid-selection",
          message: `task ${name} verification "${String(value.verify)}" is invalid.`,
        })
      else fields.verify = value.verify
    }
    if (value.model !== undefined) {
      const resolved = resolveSelection(value.model, `task ${name}`)
      if (resolved !== undefined) fields.model = resolved.key
      else if (fallbackHeuristic) {
        const fallback = baseTier(value.tier ?? "medium")
        if (fallback.ref !== undefined) fields.model = ModelSelection.refKey(fallback.ref)
      }
    }
    if (Object.keys(fields).length === 0) continue
    const existingTask = existingTasks[name]
    if (existingTask !== undefined && !overwrite) continue
    if (existingTask !== undefined && overwrite) {
      for (const field of ["agent", "tier", "model", "verify"] as const) {
        if ((existingTask as unknown as Record<string, unknown>)[field] !== undefined && fields[field] === undefined)
          fields[field] = null
      }
    }
    tasksPatch[name] = fields
  }

  // Council and fallback auto-generation helpers
  const distinctBaseRefs = [
    ...new Set(usableModels.map((model) => ref(model))),
  ]
  const distinctByBase = (keys: readonly string[]): string[] => {
    const seen = new Set<string>()
    return keys.filter((key) => {
      const parsed = ModelSelection.parseRef(key)
      if (parsed === undefined) return false
      const base = `${String(parsed.providerID)}/${String(parsed.id)}`
      if (seen.has(base) || !usableKey(key)) return false
      seen.add(base)
      return true
    })
  }
  const autoCouncilPool = distinctByBase([
    ...TIERS.flatMap((tier) => {
      const key = tierPatch[tier] ?? existingTierKeys[tier]
      return key === undefined ? [] : [key]
    }),
    ...TIERS.flatMap((tier) => {
      const fallback = baseTier(tier).ref
      return fallback === undefined ? [] : [ModelSelection.refKey(fallback)]
    }),
    ...distinctBaseRefs,
  ])
  const autoCouncilModels = autoCouncilPool.slice(0, Math.max(2, Math.min(3, autoCouncilPool.length)))
  const autoCouncilPossible = autoCouncilPool.length >= 2

  // Council
  const councilPatch: { models?: readonly string[] | null; synthesizer?: string | null } = {}
  let targetCouncilModels: string[] | undefined
  if (input.council !== undefined) {
    const valid: string[] = []
    let hadInvalid = false
    for (const [index, selection] of input.council.entries()) {
      const resolved = resolveSelection(selection, `council.models[${index}]`)
      if (resolved === undefined) {
        hadInvalid = true
        continue
      }
      if (!valid.includes(resolved.key)) valid.push(resolved.key)
    }
    if (hadInvalid && fallbackHeuristic && distinctByBase(valid).length < 2 && autoCouncilPossible) {
      targetCouncilModels = autoCouncilModels
    } else {
      targetCouncilModels = valid
    }
  }
  if (
    input.council === undefined &&
    autoCouncilPool.length < 2 &&
    (existingCouncil?.models === undefined || overwrite)
  ) {
    warnings.push("Skipped council configuration: fewer than 2 distinct available models are available.")
  }
  let effectiveCouncilModels: string[] | undefined
  if (existingCouncil?.models !== undefined && !overwrite) {
    effectiveCouncilModels = existingCouncil.models.map(
      (selection) => selectionKeyOf(selection) ?? formatSelection(selection),
    )
  } else if (targetCouncilModels !== undefined && targetCouncilModels.length > 0) {
    effectiveCouncilModels = targetCouncilModels
    councilPatch.models = [...targetCouncilModels]
  } else if (input.council === undefined && autoCouncilPossible) {
    effectiveCouncilModels = autoCouncilModels
    councilPatch.models = [...autoCouncilModels]
  } else if (existingCouncil?.models !== undefined && overwrite) {
    effectiveCouncilModels = undefined
    councilPatch.models = null
  } else if (input.council === undefined && existingCouncil?.models === undefined) {
    effectiveCouncilModels = undefined
  }
  if (input.council !== undefined && (targetCouncilModels === undefined || targetCouncilModels.length === 0) && fallbackHeuristic) {
    if (autoCouncilPossible) {
      councilPatch.models = [...autoCouncilModels]
      effectiveCouncilModels = autoCouncilModels
    } else if (existingCouncil?.models !== undefined && !overwrite) {
      effectiveCouncilModels = existingCouncil.models.map(
        (selection) => selectionKeyOf(selection) ?? formatSelection(selection),
      )
    } else {
      warnings.push("Skipped council configuration: fewer than 2 usable council models are available.")
      effectiveCouncilModels = undefined
      if (overwrite && existingCouncil?.models !== undefined && councilPatch.models !== null) {
        councilPatch.models = null
      }
    }
  } else if (input.council !== undefined && targetCouncilModels !== undefined && targetCouncilModels.length === 0 && !fallbackHeuristic) {
    // Diagnostics already report the invalid selections; keep the current council untouched when preserving.
    if (existingCouncil?.models !== undefined && !overwrite)
      effectiveCouncilModels = existingCouncil.models.map(
        (selection) => selectionKeyOf(selection) ?? formatSelection(selection),
      )
    else if (!overwrite) effectiveCouncilModels = undefined
  }

  let effectiveCouncilSynthesizer: string | undefined
  if (existingCouncil?.synthesizer !== undefined && !overwrite) {
    effectiveCouncilSynthesizer = selectionKeyOf(existingCouncil.synthesizer) ?? formatSelection(existingCouncil.synthesizer)
  } else if (input.councilSynthesizer !== undefined) {
    const resolved = resolveSelection(input.councilSynthesizer, "council.synthesizer")
    if (resolved !== undefined) {
      effectiveCouncilSynthesizer = resolved.key
      councilPatch.synthesizer = resolved.key
    } else if (fallbackHeuristic) {
      const fallback = baseTier("strong")
      if (fallback.ref !== undefined) {
        effectiveCouncilSynthesizer = ModelSelection.refKey(fallback.ref)
        councilPatch.synthesizer = effectiveCouncilSynthesizer
      } else {
        warnings.push("Skipped council synthesizer: no heuristic model is available.")
        if (overwrite && existingCouncil?.synthesizer !== undefined) councilPatch.synthesizer = null
      }
    } else if (existingCouncil?.synthesizer !== undefined && overwrite) {
      councilPatch.synthesizer = null
      effectiveCouncilSynthesizer = undefined
    }
  } else if (existingCouncil?.synthesizer !== undefined && overwrite) {
    councilPatch.synthesizer = null
    effectiveCouncilSynthesizer = undefined
  }
  const councilEnabled =
    (effectiveCouncilModels?.length ?? 0) > 0 || effectiveCouncilSynthesizer !== undefined

  // Fallback
  const fallbackPatch: readonly string[] | null | undefined = (() => {
    if (input.fallback === undefined) return undefined
    const valid: string[] = []
    for (const [index, selection] of input.fallback.entries()) {
      const resolved = resolveSelection(selection, `fallback[${index}]`)
      if (resolved !== undefined && !valid.includes(resolved.key)) valid.push(resolved.key)
    }
    let chosen: string[] | undefined =
      valid.length > 0
        ? valid
        : fallbackHeuristic
          ? [...distinctByBase([...TIERS.flatMap((tier) => {
              const fallback = baseTier(tier).ref
              return fallback === undefined ? [] : [ModelSelection.refKey(fallback)]
            }), ...distinctBaseRefs])]
          : undefined
    if (chosen !== undefined && chosen.length === 0) chosen = undefined
    if (chosen === undefined) {
      if (fallbackHeuristic) warnings.push("Skipped fallback configuration: no usable fallback models are available.")
      if (overwrite && existingFallbackKeys !== undefined) return null
      return undefined
    }
    if (existingFallbackKeys !== undefined && !overwrite) return undefined
    return chosen
  })()
  let effectiveFallback: string[]
  if (fallbackPatch === null) effectiveFallback = []
  else if (fallbackPatch !== undefined) effectiveFallback = [...fallbackPatch]
  else effectiveFallback = existingFallbackKeys ?? []

  // Build the patch document.
  const existingSchema = Config.latest(input.entries, "$schema")
  const schema = existingSchema === undefined ? SCHEMA_URL : null
  const experimental: Record<string, boolean> = {
    agent_roster: true,
    ...(councilEnabled ? { council: true } : {}),
    completion_review: true,
    "task-graph": true,
    orchestration_agents: true,
  }
  const cleanAgents = Object.fromEntries(
    Object.entries(agentsPatch).filter(([, fields]) => Object.keys(fields).length > 0),
  )
  const cleanTasks = Object.fromEntries(
    Object.entries(tasksPatch).filter(([, fields]) => Object.keys(fields).length > 0),
  )
  const cleanCouncil = Object.fromEntries(
    Object.entries(councilPatch).filter(([, value]) => value !== undefined),
  )
  const cleanTiers = Object.fromEntries(Object.entries(tierPatch).filter(([, value]) => value !== undefined))
  const orchestrationPatch = {
    ...(Object.keys(cleanTiers).length > 0 ? { tiers: cleanTiers } : {}),
    ...(Object.keys(cleanTasks).length > 0 ? { tasks: cleanTasks } : {}),
  }
  const rawPatch = {
    ...(schema === null ? {} : { $schema: schema }),
    ...(Object.keys(cleanAgents).length > 0 ? { agents: cleanAgents } : {}),
    ...(Object.keys(cleanCouncil).length > 0 ? { council: cleanCouncil } : {}),
    ...(fallbackPatch !== undefined ? { fallback: fallbackPatch } : {}),
    ...(Object.keys(orchestrationPatch).length > 0 ? { orchestration: orchestrationPatch } : {}),
    experimental,
  }
  const patch = Schema.decodeUnknownSync(Patch)(rawPatch)

  const tiers: PlanTier[] = TIERS.map((tier) => {
    const entry = tierEntries[tier] ?? { include: false, source: "unresolved" as const }
    return {
      tier,
      source: entry.source,
      ...(entry.selection === undefined ? {} : { selection: entry.selection }),
      ...(entry.resolved === undefined ? {} : { resolved: entry.resolved }),
    }
  })

  // Effective configuration maps after the patch.
  const effectiveTiers = Object.fromEntries(
    TIERS.map((tier) => [
      tier,
      tierPatch[tier] ?? existingTierKeys[tier],
    ]),
  ) as Record<TierName, string | undefined>

  const effectiveAgents: Record<string, PlanEffectAgent> = {}
  for (const [id, agent] of Object.entries(existingAgents)) {
    const entry: {
      model?: string
      tier?: TierName
      models?: readonly string[]
      selection?: "ordered" | "primary"
    } = {}
    if (agent.model !== undefined)
      entry.model = selectionKeyOf(agent.model) ?? formatSelection(agent.model)
    if (agent.tier !== undefined) entry.tier = agent.tier
    if (agent.models !== undefined) entry.models = agent.models.map((model) => String(model))
    if (agent.selection !== undefined) entry.selection = agent.selection
    if (Object.keys(entry).length > 0) effectiveAgents[id] = entry
  }
  for (const [id, fields] of Object.entries(agentsPatch)) {
    const entry: {
      model?: string
      tier?: TierName
      models?: readonly string[]
      selection?: "ordered" | "primary"
    } = { ...effectiveAgents[id] }
    for (const [field, value] of Object.entries(fields)) {
      if (value === null) {
        delete (entry as Record<string, unknown>)[field]
        continue
      }
      if (field === "model" && typeof value === "string") entry.model = value
      if (field === "tier" && typeof value === "string") entry.tier = value as TierName
      if (field === "models" && Array.isArray(value)) entry.models = value.map(String)
      if (field === "selection" && typeof value === "string")
        entry.selection = value as "ordered" | "primary"
    }
    if (Object.keys(entry).length > 0) effectiveAgents[id] = entry
    else delete effectiveAgents[id]
  }

  const effectiveConfiguredTasks: Record<string, ConfigOrchestration.TaskProfile> = {}
  for (const [name, profile] of Object.entries(existingTasks)) {
    const fields = definedTaskFields(profile)
    if (Object.keys(fields).length > 0) effectiveConfiguredTasks[name] = new ConfigOrchestration.TaskProfile(fields)
  }
  for (const [name, fields] of Object.entries(tasksPatch)) {
    const current = effectiveConfiguredTasks[name]
    const next: Record<string, unknown> = current === undefined ? {} : definedTaskFields(current)
    for (const [field, value] of Object.entries(fields)) {
      if (value === null) delete next[field]
      else next[field] = value
    }
    if (Object.keys(next).length > 0) effectiveConfiguredTasks[name] = new ConfigOrchestration.TaskProfile(next)
    else delete effectiveConfiguredTasks[name]
  }
  const mergedTasks = TaskProfiles.merge(effectiveConfiguredTasks)
  const effectiveTasks: Record<string, PlanEffectTask> = {}
  for (const [name, profile] of Object.entries(mergedTasks)) {
    const entry = definedTaskFields(profile)
    if (Object.keys(entry).length > 0) effectiveTasks[name] = entry
  }

  const effectiveCouncil =
    effectiveCouncilModels !== undefined && effectiveCouncilModels.length > 0
      ? {
          models: effectiveCouncilModels,
          ...(effectiveCouncilSynthesizer === undefined ? {} : { synthesizer: effectiveCouncilSynthesizer }),
        }
      : effectiveCouncilSynthesizer === undefined
        ? undefined
        : { models: [], synthesizer: effectiveCouncilSynthesizer }

  const effective: PlanEffective = {
    tiers: effectiveTiers,
    agents: effectiveAgents,
    tasks: effectiveTasks,
    ...(effectiveCouncil === undefined ? {} : { council: effectiveCouncil }),
    fallback: effectiveFallback,
  }

  const before = existingFlat(input.entries)
  const after = patchFlat(patch)
  const added: string[] = []
  const changed: string[] = []
  const preserved: string[] = []
  for (const [path, value] of Object.entries(after)) {
    if (Object.hasOwn(before, path)) {
      if (before[path] === value) preserved.push(path)
      else changed.push(path)
    } else {
      added.push(path)
    }
  }
  for (const path of Object.keys(before)) {
    if (!Object.hasOwn(after, path)) preserved.push(path)
  }
  const keys: PlanKeyDiff = {
    added: added.toSorted(),
    changed: changed.toSorted(),
    preserved: preserved.toSorted(),
  }

  const validationMessages: string[] = []
  let ok = true
  if (diagnostics.length > 0 && !fallbackHeuristic) {
    ok = false
    validationMessages.push(...diagnostics.map((diagnostic) => diagnostic.message))
  }
  if (usableModels.length === 0) {
    ok = false
    if (!validationMessages.includes("No usable chat model is available."))
      validationMessages.push("No usable chat model is available.")
  }
  const checkSelectable = (value: unknown, where: string) => {
    if (value === null || value === undefined) return
    if (typeof value === "string") {
      if (!usableKey(value)) {
        ok = false
        validationMessages.push(`${where} "${value}" is not an available usable chat model.`)
      }
      return
    }
    if (typeof value === "object") {
      const selection = value as { providerID?: string; model?: string; variant?: string }
      if (typeof selection.providerID === "string" && typeof selection.model === "string") {
        const key = `${selection.providerID}/${selection.model}${selection.variant === undefined ? "" : `#${selection.variant}`}`
        if (!usableKey(key)) {
          ok = false
          validationMessages.push(`${where} "${key}" is not an available usable chat model.`)
        }
      }
    }
  }
  for (const tier of TIERS) {
    const value = patch.orchestration?.tiers?.[tier]
    if (value !== undefined && value !== null) checkSelectable(value, `tier ${tier}`)
  }
  for (const [id, agent] of Object.entries(patch.agents ?? {})) {
    if (agent === null) continue
    if (agent.model !== undefined && agent.model !== null)
      checkSelectable(agent.model, `agent ${id} model`)
    if (agent.models !== undefined && agent.models !== null)
      for (const [index, model] of agent.models.entries())
        checkSelectable(model, `agent ${id} models[${index}]`)
  }
  for (const [name, task] of Object.entries(patch.orchestration?.tasks ?? {})) {
    if (task === null) continue
    if (task.model !== undefined && task.model !== null)
      checkSelectable(task.model, `task ${name} model`)
  }
  if (patch.council !== undefined && patch.council !== null) {
    if (patch.council.models !== undefined && patch.council.models !== null)
      for (const [index, model] of patch.council.models.entries())
        checkSelectable(model, `council.models[${index}]`)
    if (patch.council.synthesizer !== undefined && patch.council.synthesizer !== null)
      checkSelectable(patch.council.synthesizer, "council.synthesizer")
    if (
      patch.council.models !== undefined &&
      patch.council.models !== null &&
      patch.council.models.length > 0 &&
      patch.council.models.length < 2 &&
      input.council === undefined
    ) {
      ok = false
      validationMessages.push("Council requires at least 2 distinct models.")
    }
  }
  if (patch.fallback !== undefined && patch.fallback !== null)
    for (const [index, model] of patch.fallback.entries())
      checkSelectable(model, `fallback[${index}]`)
  if (ok && diagnostics.length > 0 && fallbackHeuristic)
    validationMessages.push(
      `Resolved ${diagnostics.length} selection diagnostic${diagnostics.length === 1 ? "" : "s"} with the heuristic.`,
    )
  else if (ok) validationMessages.push("All configured selections are valid and available.")
  const validation: PlanValidation = {
    ok,
    messages: [...new Set(validationMessages)],
  }

  const mapping = tiers.flatMap((entry) =>
    entry.selection === undefined ? [] : [`\`${entry.tier}\` → \`${entry.selection}\``],
  )
  const baseSummary =
    mapping.length > 0
      ? `Tier mappings: ${mapping.join(", ")}.`
      : "This installation reports no usable models, so the configuration sets no model tiers."
  const candidateNote =
    input.candidates === true && candidateModels.length > 0
      ? ` Candidate model lists (${candidateModels.map((model) => `\`${model}\``).join(", ")}): cheap roles use \`ordered\` and main roles use \`primary\` selection.`
      : ""
  const councilNote =
    effectiveCouncil !== undefined && effectiveCouncil.models.length > 0
      ? ` Council: ${effectiveCouncil.models.map((model) => `\`${model}\``).join(", ")}${effectiveCouncil.synthesizer === undefined ? "" : ` (synthesizer \`${effectiveCouncil.synthesizer}\`)`}.`
      : ""
  const summary = `${baseSummary}${candidateNote}${councilNote}`

  return { patch, tiers, summary, diagnostics, warnings, keys, effective, validation }
}
