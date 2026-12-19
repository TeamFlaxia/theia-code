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
export const RESTART_FLAGS = ["task_scheduler", "agent_roster"] as const
export const TIERS = ["small", "medium", "strong"] as const
export type TierName = (typeof TIERS)[number]

/** Flags `/setup` writes to activate its starter configuration. */
export const STARTER_FLAGS = {
  agent_roster: true,
  presets: true,
  council: true,
  model_fallback: true,
  orchestration_keyword: true,
  verify_command: true,
  health_check: true,
  task_scheduler: true,
  completion_review: true,
  "task-graph": true,
} as const

/** Flags reported in the orchestration state snapshot. */
export const STATE_FLAGS = [
  "setup_command",
  "health_check",
  "verify_command",
  "council",
  "presets",
  "agent_roster",
  "model_fallback",
  "orchestration_keyword",
  "task_scheduler",
  "completion_review",
  "task-graph",
  "agent_workspaces",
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
  return Schema.decodeUnknownSync(Patch)({
    ...(schema === null ? {} : { $schema: schema }),
    ...(Object.keys(value.agents).length === 0 ? {} : { agents: value.agents }),
    ...(Object.keys(tiers).length === 0 ? {} : { orchestration: { tiers } }),
    experimental: { ...STARTER_FLAGS },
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
  const presetsEnabled = input.flags.presets === true
  const rosterEnabled = input.flags.agent_roster === true

  const sortedAgents = [...input.agents].sort((left, right) => String(left.id).localeCompare(String(right.id)))
  const agents = yield* Effect.forEach(sortedAgents, (agent) =>
    Effect.gen(function* () {
      const preset =
        presetsEnabled && activePreset !== undefined ? presetsConfig[activePreset]?.[String(agent.id)] : undefined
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

  const completionConfig = orchestration?.completion
  const completionAgents = [...new Set(completionConfig?.agents ?? [])]
  const completion: CompletionState | undefined =
    completionAgents.length === 0
      ? undefined
      : {
          agents: completionAgents,
          max_rounds: completionConfig?.max_rounds ?? ConfigOrchestration.CompletionDefaults.max_rounds,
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
    ...(completion === undefined ? {} : { completion }),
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

export interface PlanPatchResult {
  readonly patch: Patch
  readonly tiers: readonly PlanTier[]
  readonly summary: string
  readonly diagnostics: readonly PlanDiagnostic[]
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
}

interface ResolvedPlanTier {
  readonly pick?: Available
  readonly ref?: Model.Ref
  readonly source: PlanTier["source"]
}

/**
 * Builds a merge-safe starter setup patch from optional tier model choices. Omitted tiers use the same provider-relative
 * heuristic as `/setup`; invalid or unavailable choices produce diagnostics and fall back to the heuristic when usable
 * models exist. The patch always carries the nine starter experimental flags, includes `$schema` only when the
 * configuration has none, and adds candidate agent lists when `candidates` is true. The patch is not applied here.
 */
export function planPatch(input: PlanInput): PlanPatchResult {
  const available = input.models.map(toAvailable)
  const usableModels = usable(available)
  const base = plan(available, input.providerID, false, false)
  const diagnostics: PlanDiagnostic[] = []
  if (usableModels.length === 0)
    diagnostics.push({ code: "no-usable-model", message: "No usable chat model is available." })

  const baseTier = (tier: TierName): ResolvedPlanTier => {
    const pick = base[tier]
    if (pick === undefined) return { source: "unresolved" }
    return { pick, ref: selectionRef(ref(pick)), source: "heuristic" }
  }
  const resolveTier = (tier: TierName): ResolvedPlanTier => {
    const selection = input.selections?.[tier]
    if (selection === undefined) return baseTier(tier)
    const fields = selectionFields(selection)
    if (fields === undefined) {
      diagnostics.push({ tier, code: "invalid-selection", message: `${tier} model selection is invalid.` })
      return baseTier(tier)
    }
    const found = usableModels.find(
      (model) =>
        model.providerID === fields.providerID &&
        model.id === fields.model &&
        (fields.variant === undefined ||
          model.variants === undefined ||
          model.variants.includes(fields.variant)),
    )
    if (found === undefined) {
      diagnostics.push({
        tier,
        code: "unavailable-selection",
        message: `${tier} model "${fields.providerID}/${fields.model}${fields.variant === undefined ? "" : `#${fields.variant}`}" is not an available usable chat model.`,
      })
      return baseTier(tier)
    }
    const ref = selectionRef(
      `${found.providerID}/${found.id}${fields.variant === undefined ? "" : `#${fields.variant}`}`,
    )
    return { pick: found, ...(ref === undefined ? {} : { ref }), source: "configured" }
  }

  const resolved = {
    small: resolveTier("small"),
    medium: resolveTier("medium"),
    strong: resolveTier("strong"),
  }
  const planResult = makePlan(
    { small: resolved.small.pick, medium: resolved.medium.pick, strong: resolved.strong.pick },
    input.pinned ?? false,
    input.candidates ?? false,
  )
  const existingSchema = Config.latest(input.entries, "$schema")
  const schema = existingSchema === undefined ? SCHEMA_URL : null
  const patch = starterConfig(planResult, schema, {
    ...(resolved.small.ref === undefined ? {} : { small: ModelSelection.refKey(resolved.small.ref) }),
    ...(resolved.medium.ref === undefined ? {} : { medium: ModelSelection.refKey(resolved.medium.ref) }),
    ...(resolved.strong.ref === undefined ? {} : { strong: ModelSelection.refKey(resolved.strong.ref) }),
  })
  const tiers: PlanTier[] = TIERS.map((tier) => {
    const entry = resolved[tier]
    return {
      tier,
      source: entry.source,
      ...(entry.ref === undefined ? {} : { selection: ModelSelection.refKey(entry.ref), resolved: entry.ref }),
    }
  })
  const mapping = tiers.flatMap((entry) =>
    entry.selection === undefined ? [] : [`\`${entry.tier}\` → \`${entry.selection}\``],
  )
  const summary =
    mapping.length > 0
      ? `Tier mappings: ${mapping.join(", ")}.`
      : "This installation reports no usable models, so the configuration sets no model tiers."
  const candidateNote =
    planResult.candidates && planResult.candidateModels.length > 0
      ? ` Candidate model lists (${planResult.candidateModels.map((model) => `\`${model}\``).join(", ")}): cheap roles use \`ordered\` and main roles use \`primary\` selection.`
      : ""
  return { patch, tiers, summary: `${summary}${candidateNote}`, diagnostics }
}
