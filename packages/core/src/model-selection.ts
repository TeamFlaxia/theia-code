export * as ModelSelection from "./model-selection.js"

import type { TaskScheduler } from "@opencode/schema/task-scheduler"
import { Model } from "./model.js"
import { Provider } from "./provider.js"

export type Selection = "ordered" | "primary"
export type CandidateInput = Model.Ref | string
export type SelectionSource = TaskScheduler.SelectionSource

/** Availability and capability result for one candidate model. */
export type Usability =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason?: string }

/** Checks whether a model can currently serve the request; a boolean is shorthand for available/unavailable. */
export type UsabilityCheck = (model: Model.Ref) => Usability | boolean

/** Agent model settings shared by runtime agents, config agents, and task profiles. */
export interface Settings {
  readonly model?: Model.Ref | undefined
  readonly tier?: Model.Tier | undefined
  readonly models?: readonly CandidateInput[] | undefined
  readonly selection?: Selection | undefined
}

export interface Rejected {
  readonly model: Model.Ref
  readonly reason: string
}

export type FailureCode =
  | "invalid-request"
  | "not-candidate"
  | "excluded"
  | "unavailable"
  | "no-candidates"
  | "exhausted"
  | "defer"

export interface Success {
  readonly ok: true
  readonly model: Model.Ref
  readonly source: SelectionSource
  readonly candidates: readonly Model.Ref[]
  readonly rejected: readonly Rejected[]
  readonly fallbackFrom?: Model.Ref
  readonly requested?: Model.Ref
  readonly reason?: string
}

export interface Failure {
  readonly ok: false
  readonly code: FailureCode
  readonly reason: string
  readonly candidates: readonly Model.Ref[]
  readonly rejected: readonly Rejected[]
  readonly requested?: Model.Ref
  readonly fallbackFrom?: Model.Ref
  readonly tier?: Model.Tier
}

export type Decision = Success | Failure

export interface DecideInput {
  readonly agent: Settings
  /** An explicit model requested by a task, subagent, primary session, or per-call override. */
  readonly requested?: CandidateInput | undefined
  readonly usable?: UsabilityCheck | undefined
  readonly excluded?: readonly CandidateInput[] | undefined
}

export interface FallbackInput {
  readonly candidates: readonly CandidateInput[]
  readonly previous: CandidateInput
  readonly usable?: UsabilityCheck | undefined
  readonly excluded?: readonly CandidateInput[] | undefined
}

const variantOf = (variant: Model.VariantID | undefined): Model.VariantID | undefined =>
  variant === undefined || String(variant) === "default" ? undefined : variant

/** Normalizes a model reference by treating the `default` variant as no variant. */
export function normalizeRef(ref: Model.Ref): Model.Ref {
  const variant = variantOf(ref.variant)
  if (variant === ref.variant) return ref
  return Model.Ref.make({
    providerID: ref.providerID,
    id: ref.id,
    ...(variant === undefined ? {} : { variant }),
  })
}

/** Parses a candidate reference without throwing; invalid strings return undefined. */
export function parseRef(input: CandidateInput): Model.Ref | undefined {
  if (typeof input !== "string") return normalizeRef(input)
  const value = input.trim()
  const providerEnd = value.indexOf("/")
  if (providerEnd <= 0) return undefined
  const providerID = value.slice(0, providerEnd)
  const variantStart = value.indexOf("#", providerEnd + 1)
  const id = value.slice(providerEnd + 1, variantStart === -1 ? undefined : variantStart)
  const variant = variantStart === -1 ? undefined : value.slice(variantStart + 1)
  if (!id || providerID.includes("#") || (variant !== undefined && (!variant || variant.includes("#"))))
    return undefined
  return normalizeRef(
    Model.Ref.make({
      providerID: Provider.ID.make(providerID),
      id: Model.ID.make(id),
      ...(variant === undefined ? {} : { variant: Model.VariantID.make(variant) }),
    }),
  )
}

/** Stable comparison/display key for a model reference, normalized for the default variant. */
export function refKey(ref: Model.Ref): string {
  const variant = variantOf(ref.variant)
  return `${ref.providerID}/${ref.id}${variant === undefined ? "" : `#${variant}`}`
}

/** Exact provider, model and normalized variant comparison. */
export function sameRef(left: Model.Ref, right: Model.Ref): boolean {
  return refKey(left) === refKey(right)
}

/** Ordered, unique candidate references for an agent or task profile. */
export function candidates(agent: Pick<Settings, "models">): readonly Model.Ref[] {
  const seen = new Set<string>()
  return (agent.models ?? []).flatMap((input) => {
    const ref = parseRef(input)
    if (ref === undefined) return []
    const key = refKey(ref)
    if (seen.has(key)) return []
    seen.add(key)
    return [ref]
  })
}

/** Returns the normalized configured candidate matching a reference, if any. */
export function findCandidate(
  list: readonly CandidateInput[],
  ref: CandidateInput,
): Model.Ref | undefined {
  const target = parseRef(ref)
  if (target === undefined) return undefined
  return candidates({ models: list }).find((candidate) => sameRef(candidate, target))
}

export function isCandidate(list: readonly CandidateInput[], ref: CandidateInput): boolean {
  return findCandidate(list, ref) !== undefined
}

export function describeCandidates(list: readonly CandidateInput[]): string {
  const parsed = candidates({ models: list })
  return parsed.length === 0 ? "none" : parsed.map(refKey).join(", ")
}

/** Builds a usability check backed by an availability list, with optional text capability filtering. */
export function fromAvailable(
  models: readonly Model.Info[],
  options?: { readonly requiresText?: boolean },
): UsabilityCheck {
  const byKey = new Map(
    models.map((model) => [
      `${model.providerID}/${model.id}`,
      model,
    ]),
  )
  return (ref) => {
    const normalized = normalizeRef(ref)
    const model = byKey.get(`${normalized.providerID}/${normalized.id}`)
    if (model === undefined) return { ok: false, reason: "model is not available" }
    if (
      normalized.variant !== undefined &&
      !model.variants.some((variant) => variant.id === normalized.variant)
    )
      return { ok: false, reason: `variant ${normalized.variant} is not available for ${normalized.providerID}/${normalized.id}` }
    if (options?.requiresText && !Model.supportsText(model))
      return { ok: false, reason: "model does not support text" }
    return { ok: true }
  }
}

/**
 * Selects a concrete model for an agent from its settings.
 *
 * - An explicit agent `model` is a hard pin; candidate models are ignored.
 * - Agents with `models` validate an explicit request against the configured candidates; an invalid request fails
 *   with the allowed candidate list instead of silently choosing another model.
 * - Without an explicit request, candidates are tried in configured order, skipping excluded and unusable entries.
 *   `selection: "primary"` without a chosen candidate falls back to the same ordered behavior so callers never stall.
 * - Agents without a concrete model defer to role/tier resolution.
 */
export function decide(input: DecideInput): Decision {
  const list = candidates(input.agent)
  const requested = input.requested === undefined ? undefined : parseRef(input.requested)
  if (input.requested !== undefined && requested === undefined)
    return {
      ok: false,
      code: "invalid-request",
      reason: `invalid model reference: ${String(input.requested)}`,
      candidates: list,
      rejected: [],
    }
  const excluded = refKeySet(input.excluded)
  if (input.agent.model !== undefined)
    return decidePinned(input.agent.model, list, requested, excluded, input.usable)
  if (list.length > 0 || (input.agent.models !== undefined && input.agent.models.length > 0))
    return decideCandidates(input.agent, list, requested, excluded, input.usable)
  return {
    ok: false,
    code: "defer",
    reason:
      input.agent.tier === undefined
        ? "agent has no concrete model or candidate models"
        : `agent defers to tier ${input.agent.tier}`,
    candidates: list,
    rejected: [],
    ...(input.agent.tier === undefined ? {} : { tier: input.agent.tier }),
  }
}

function decidePinned(
  pin: Model.Ref,
  list: readonly Model.Ref[],
  requested: Model.Ref | undefined,
  excluded: ReadonlySet<string>,
  usable: UsabilityCheck | undefined,
): Decision {
  const selected = normalizeRef(requested ?? pin)
  if (requested !== undefined && excluded.has(refKey(selected)))
    return {
      ok: false,
      code: "excluded",
      reason: `requested model ${refKey(selected)} is excluded`,
      candidates: list,
      rejected: [{ model: selected, reason: "excluded" }],
      requested: selected,
    }
  const availability = usability(usable, selected)
  if (!availability.ok)
    return {
      ok: false,
      code: "unavailable",
      reason: `${refKey(selected)} is unavailable: ${availability.reason}`,
      candidates: list,
      rejected: [{ model: selected, reason: availability.reason }],
      requested: selected,
    }
  return {
    ok: true,
    model: selected,
    source: "explicit",
    candidates: list,
    rejected: [],
  }
}

function decideCandidates(
  settings: Settings,
  list: readonly Model.Ref[],
  requested: Model.Ref | undefined,
  excluded: ReadonlySet<string>,
  usable: UsabilityCheck | undefined,
): Decision {
  if (list.length === 0)
    return {
      ok: false,
      code: "no-candidates",
      reason: "agent has no valid candidate models",
      candidates: list,
      rejected: [],
    }
  const selection = settings.selection ?? "ordered"
  if (requested !== undefined) {
    const matched = findCandidate(list, requested)
    if (matched === undefined) {
      const reason = `model ${refKey(requested)} is not a configured candidate; allowed: ${describeCandidates(list)}`
      return {
        ok: false,
        code: "not-candidate",
        reason,
        candidates: list,
        rejected: [{ model: requested, reason: "not a configured candidate" }],
        requested,
      }
    }
    if (excluded.has(refKey(matched)))
      return {
        ok: false,
        code: "excluded",
        reason: `model ${refKey(matched)} is excluded`,
        candidates: list,
        rejected: [{ model: matched, reason: "excluded" }],
        requested: matched,
      }
    const availability = usability(usable, matched)
    if (!availability.ok)
      return {
        ok: false,
        code: "unavailable",
        reason: `${refKey(matched)} is unavailable: ${availability.reason}`,
        candidates: list,
        rejected: [{ model: matched, reason: availability.reason }],
        requested: matched,
      }
    return {
      ok: true,
      model: matched,
      source: selection === "primary" ? "primary" : "explicit",
      candidates: list,
      rejected: [],
      requested: matched,
    }
  }
  const rejected: Rejected[] = []
  for (const candidate of list) {
    if (excluded.has(refKey(candidate))) {
      rejected.push({ model: candidate, reason: "excluded" })
      continue
    }
    const availability = usability(usable, candidate)
    if (!availability.ok) {
      rejected.push({ model: candidate, reason: availability.reason })
      continue
    }
    return {
      ok: true,
      model: candidate,
      source: "ordered",
      candidates: list,
      rejected,
      ...(selection === "primary"
        ? { reason: "primary candidate was not provided; selected the first usable candidate in configured order" }
        : {}),
    }
  }
  return {
    ok: false,
    code: "unavailable",
    reason: `no usable candidate model for this agent (${describeCandidates(list)})`,
    candidates: list,
    rejected,
  }
}

/**
 * Picks the next usable candidate after `previous` in configured order, wrapping once through the list. The
 * previous and excluded references are skipped, and each candidate is tested at most once.
 */
export function fallback(input: FallbackInput): Decision {
  const list = candidates({ models: input.candidates })
  const previous = parseRef(input.previous)
  if (previous === undefined)
    return {
      ok: false,
      code: "invalid-request",
      reason: `invalid model reference: ${String(input.previous)}`,
      candidates: list,
      rejected: [],
    }
  if (list.length === 0)
    return {
      ok: false,
      code: "no-candidates",
      reason: "no candidate models configured",
      candidates: list,
      rejected: [],
      fallbackFrom: previous,
    }
  const excluded = refKeySet(input.excluded)
  excluded.add(refKey(previous))
  const previousIndex = list.findIndex((candidate) => sameRef(candidate, previous))
  const start = previousIndex === -1 ? 0 : previousIndex + 1
  const rejected: Rejected[] = []
  for (let offset = 0; offset < list.length; offset++) {
    const candidate = list[(start + offset) % list.length]
    if (candidate === undefined || excluded.has(refKey(candidate))) continue
    const availability = usability(input.usable, candidate)
    if (!availability.ok) {
      rejected.push({ model: candidate, reason: availability.reason })
      continue
    }
    return {
      ok: true,
      model: candidate,
      source: "fallback",
      candidates: list,
      rejected,
      fallbackFrom: previous,
    }
  }
  return {
    ok: false,
    code: "exhausted",
    reason: `no usable fallback candidate after ${refKey(previous)} (${describeCandidates(list)})`,
    candidates: list,
    rejected,
    fallbackFrom: previous,
  }
}

function usability(
  check: UsabilityCheck | undefined,
  model: Model.Ref,
): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  if (check === undefined) return { ok: true }
  const result = check(model)
  if (typeof result === "boolean") return result ? { ok: true } : { ok: false, reason: "model is unavailable" }
  if (result.ok) return { ok: true }
  return { ok: false, reason: result.reason ?? "model is unavailable" }
}

function refKeySet(values: readonly CandidateInput[] | undefined): Set<string> {
  const keys = new Set<string>()
  values?.forEach((input) => {
    const ref = parseRef(input)
    if (ref !== undefined) keys.add(refKey(ref))
  })
  return keys
}
