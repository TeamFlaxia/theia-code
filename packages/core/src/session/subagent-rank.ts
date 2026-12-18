export * as SubagentRank from "./subagent-rank.js"

import type { Agent } from "@opencode/schema/agent"
import type { ConfigOrchestration } from "@opencode/schema/config/orchestration"
import type { Model } from "@opencode/schema/model"
import type { Schema } from "effect"
import { ModelSelection } from "../model-selection.js"
import type { SessionSchema } from "./schema.js"

export const RANK_KEY = "$opencode_subagent_rank"

export type Rank = number

export type DecisionCode = "escalation" | "unknown-rank" | "unknown-caller-rank" | "unapproved-model"

export interface Decision {
  readonly ok: boolean
  readonly rank: Rank | undefined
  readonly message?: string
  readonly code?: DecisionCode
}

const tierRanks: Record<Model.Tier, Rank> = {
  small: 0,
  medium: 1,
  strong: 2,
}

/** The default rank implied by a provider-relative model size class. */
export const tierRank = (tier: Model.Tier | undefined): Rank | undefined =>
  tier === undefined ? undefined : tierRanks[tier]

/** The configured rank for an agent, falling back to its tier-derived rank. */
export const agentRank = (agent: Pick<Agent.Info, "rank" | "tier"> | undefined): Rank | undefined =>
  agent === undefined ? undefined : (agent.rank ?? tierRank(agent.tier))

/** Whether two model references name the same provider model, ignoring variants; both absent count as inherited. */
export const sameModel = (left: Model.Ref | undefined, right: Model.Ref | undefined): boolean =>
  left === right ||
  (left !== undefined && right !== undefined && left.providerID === right.providerID && left.id === right.id)

/** Whether a model matches an agent's configured model pin or one of its candidate models. */
export const hasConfiguredModel = (agent: Pick<Agent.Info, "model" | "models">, model: Model.Ref): boolean =>
  (agent.model !== undefined && sameModel(agent.model, model)) ||
  ModelSelection.isCandidate(agent.models ?? [], model)

export interface TargetRankInput {
  readonly profile?: Pick<ConfigOrchestration.TaskProfile, "rank" | "tier"> | undefined
  readonly taskTier?: Model.Tier | undefined
  readonly agent?: Pick<Agent.Info, "rank" | "tier"> | undefined
  readonly targetModel?: Model.Ref | undefined
  readonly parentModel?: Model.Ref | undefined
  readonly callerRank?: Rank | undefined
}

/**
 * Resolves a subagent target's effective rank: explicit profile rank, effective tier, agent rank and tier, then the
 * caller's rank when the target keeps the caller's model.
 */
export function targetRank(input: TargetRankInput): Rank | undefined {
  const configured =
    input.profile?.rank ??
    tierRank(input.taskTier ?? input.profile?.tier) ??
    input.agent?.rank ??
    tierRank(input.agent?.tier)
  if (configured !== undefined) return configured
  return sameModel(input.targetModel, input.parentModel) ? input.callerRank : undefined
}

/** Reads the stored rank from session metadata, rejecting invalid values. */
export const read = (session: Pick<SessionSchema.Info, "metadata">): Rank | undefined => {
  const value = session.metadata?.[RANK_KEY]
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined
}

/** Returns session metadata with the rank key replaced, or removed when the rank is unknown, without mutating input. */
export const withMetadata = (metadata: SessionSchema.Metadata | undefined, rank: Rank | undefined) => {
  const next: Record<string, Schema.Json> = { ...metadata }
  delete next[RANK_KEY]
  if (rank !== undefined) next[RANK_KEY] = rank
  return next
}

/** The caller session's rank from metadata, falling back to its resolved agent's configured rank or tier. */
export const callerRank = (
  caller: Pick<SessionSchema.Info, "metadata">,
  agent?: Pick<Agent.Info, "rank" | "tier"> | undefined,
): Rank | undefined => read(caller) ?? agentRank(agent)

type Caller = Pick<SessionSchema.Info, "metadata" | "parentID" | "model">

export interface EvaluateInput {
  readonly caller: Caller
  readonly callerAgent?: Pick<Agent.Info, "rank" | "tier"> | undefined
  readonly callerRank?: Rank | undefined
  readonly targetRank?: Rank | undefined
  readonly targetModel?: Model.Ref | undefined
  readonly targetLabel?: string | undefined
}

/** Decides whether a caller may spawn a target at the computed rank and model. */
export function evaluate(input: EvaluateInput): Decision {
  const callerValue = input.callerRank ?? callerRank(input.caller, input.callerAgent)
  const same = sameModel(input.targetModel, input.caller.model)
  if (input.caller.parentID === undefined)
    return { ok: true, rank: input.targetRank ?? (same ? callerValue : undefined) }
  if (input.targetRank === undefined) {
    if (same) return { ok: true, rank: callerValue }
    return {
      ok: false,
      rank: undefined,
      code: "unknown-rank",
      message: `Cannot determine the rank of ${input.targetLabel ?? "the target agent"}: configure "rank" on the agent or task profile, or use the parent model.`,
    }
  }
  if (callerValue === undefined) {
    if (same) return { ok: true, rank: input.targetRank }
    return {
      ok: false,
      rank: input.targetRank,
      code: "unknown-caller-rank",
      message:
        "Cannot determine this session's rank: configure \"rank\" on the caller's agent, or use the parent model.",
    }
  }
  if (input.targetRank > callerValue)
    return {
      ok: false,
      rank: input.targetRank,
      code: "escalation",
      message: `Cannot spawn ${input.targetLabel ?? "the target agent"}: rank ${input.targetRank} exceeds the caller's rank ${callerValue}. Use a lower-ranked agent or task profile, or use the parent model.`,
    }
  return { ok: true, rank: input.targetRank }
}

export interface OverrideInput {
  readonly caller: Pick<SessionSchema.Info, "parentID" | "model">
  readonly override?: Model.Ref | undefined
  readonly agent: Pick<Agent.Info, "id" | "model" | "models">
  readonly configured?: ReadonlyArray<Model.Ref | undefined> | undefined
}

/** Rejects an explicit model override from a child caller unless it is the parent model or configured for the target. */
export function evaluateOverride(input: OverrideInput): Decision {
  if (input.caller.parentID === undefined || input.override === undefined) return { ok: true, rank: undefined }
  if (
    sameModel(input.override, input.caller.model) ||
    hasConfiguredModel(input.agent, input.override) ||
    input.configured?.some((model) => sameModel(model, input.override))
  )
    return { ok: true, rank: undefined }
  return {
    ok: false,
    rank: undefined,
    code: "unapproved-model",
    message: `Model ${ModelSelection.refKey(input.override)} is not approved for this subagent: a child session may only override with its parent model or a configured model for agent ${input.agent.id}.`,
  }
}
