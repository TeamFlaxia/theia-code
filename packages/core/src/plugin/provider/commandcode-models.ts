export * as CommandCodeModels from "./commandcode-models.js"

import { Option, Schema } from "effect"
import { Model } from "../../model.js"
import { Provider } from "../../provider.js"
import { Variant } from "../../variant.js"

/**
 * Pure merge/normalization for CommandCode's live `/provider/v1/models` list.
 *
 * The live list only carries `id`, `name`, `context_length` and
 * `supported_endpoints`; everything richer (`capabilities`, limits beyond the
 * context window, cost, variants, release date) comes from the models.dev
 * catalog. This module combines the two without any I/O, so the provider
 * plugin (T2) owns fetching/caching and this module owns the shaping rules
 * and is unit-testable in isolation.
 */

/** The base URL every commandcode catalog model carries (`api.base_url`). */
export const defaultBaseURL = "https://api.commandcode.ai/provider/v1"

/** A chat endpoint CommandCode models can be served through, named as models.dev names its APIs. */
export type Endpoint = "messages" | "chat-completions" | "responses"

/**
 * One usable entry decoded from the live list. `created` is deliberately not
 * kept: the live endpoint stamps one shared fetch time on every model, so it
 * says nothing about when a model was released.
 */
export interface LiveModel {
  readonly id: string
  readonly name?: string
  readonly contextLength?: number
  readonly endpoints: readonly Endpoint[]
}

const endpointPackages: Readonly<Record<Endpoint, string>> = {
  // Catalog conventions from the commandcode snapshot: Claude models serve on
  // Messages through the anthropic-compatible package; everything else serves
  // on OpenAI-compatible chat (the catalog's recommended API for GPT models
  // that also list `/responses`), and Responses-only models use the
  // openai-compatible responses package.
  messages: "@opencode/ai/providers/anthropic-compatible",
  "chat-completions": "@opencode/ai/providers/openai-compatible",
  responses: "@opencode/ai/providers/openai-compatible/responses",
}

const RawModel = Schema.Struct({
  id: Schema.String,
  name: Schema.optional(Schema.NullOr(Schema.String)),
  // Unknown on purpose: a bad context length must not sink an otherwise
  // usable entry, so it is coerced (or dropped) after decoding.
  context_length: Schema.optional(Schema.NullOr(Schema.Unknown)),
  supported_endpoints: Schema.optional(Schema.NullOr(Schema.Unknown)),
})
const decodeRawModel = Schema.decodeUnknownOption(RawModel)
const LiveList = Schema.Struct({ data: Schema.Array(Schema.Unknown) })
const decodeLiveList = Schema.decodeUnknownOption(LiveList)

/**
 * Tolerantly decode a live `/provider/v1/models` payload (`{ data: [...] }`,
 * or a bare array). Entries are skipped — never fatal — when the id is not a
 * non-empty string or when they offer none of `/messages`,
 * `/chat/completions`, `/responses`. Duplicate ids keep the first usable
 * entry. Endpoint spellings are matched by suffix, so `/v1/messages` and
 * `messages` decode the same as `/messages`.
 */
export function decodeLiveModels(payload: unknown): readonly LiveModel[] {
  const entries: readonly unknown[] = Array.isArray(payload)
    ? payload
    : (Option.getOrUndefined(decodeLiveList(payload))?.data ?? [])
  const seen = new Set<string>()
  const models: LiveModel[] = []
  for (const entry of entries) {
    const raw = Option.getOrUndefined(decodeRawModel(entry))
    if (!raw) continue
    const id = raw.id.trim()
    if (!id || seen.has(id)) continue
    const endpoints = endpointsOf(raw.supported_endpoints)
    if (endpoints.length === 0) continue
    seen.add(id)
    const name = raw.name?.trim()
    models.push({
      id,
      ...(name ? { name } : {}),
      ...optional("contextLength", positiveInt(raw.context_length)),
      endpoints,
    })
  }
  return models
}

function optional<K extends string>(key: K, value: number | undefined) {
  return value === undefined ? {} : ({ [key]: value } as Record<K, number>)
}

function positiveInt(value: unknown): number | undefined {
  const parsed = typeof value === "string" ? Number(value) : value
  return typeof parsed === "number" && Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : undefined
}

function endpointsOf(value: unknown): readonly Endpoint[] {
  if (!Array.isArray(value)) return []
  const found = new Set<Endpoint>()
  for (const item of value) {
    if (typeof item !== "string") continue
    const path = item.trim().replace(/\/+$/, "")
    if (path === "chat/completions" || path.endsWith("/chat/completions")) found.add("chat-completions")
    else if (path === "responses" || path.endsWith("/responses")) found.add("responses")
    else if (path === "messages" || path.endsWith("/messages")) found.add("messages")
  }
  return [...found]
}

/** The route a live model is served through: package plus the catalog base URL. */
export interface Route {
  readonly endpoint: Endpoint
  readonly package: string
  readonly baseURL: string
}

/**
 * Pick the recommended endpoint for a model, following the commandcode
 * catalog: Messages for Claude models, otherwise chat-completions when
 * offered (even alongside `/responses`), then Messages, then Responses.
 */
export function recommendedEndpoint(id: string, endpoints: readonly Endpoint[]): Endpoint | undefined {
  if (endpoints.includes("messages") && id.toLowerCase().includes("claude")) return "messages"
  if (endpoints.includes("chat-completions")) return "chat-completions"
  if (endpoints.includes("messages")) return "messages"
  if (endpoints.includes("responses")) return "responses"
  return undefined
}

export function routeFor(
  id: string,
  endpoints: readonly Endpoint[],
  baseURL: string = defaultBaseURL,
): Route | undefined {
  const endpoint = recommendedEndpoint(id, endpoints)
  if (!endpoint) return undefined
  return { endpoint, package: endpointPackages[endpoint], baseURL: baseURL.replace(/\/+$/, "") }
}

export interface MergeInput {
  /** The existing commandcode catalog models (`Model.Info` definitions). */
  readonly existing: readonly Model.Info[]
  /** Decoded live models, usually from {@link decodeLiveModels}. */
  readonly live: readonly LiveModel[]
  /** All catalog models across providers, for same-id sibling lookup. */
  readonly siblings?: readonly Model.Info[]
  /** All catalog provider definitions; their models join the sibling lookup. */
  readonly providers?: readonly Provider.Definition[]
  /** Defaults to `commandcode`. */
  readonly providerID?: Provider.ID
  /** Overrides the catalog-derived base URL. */
  readonly baseURL?: string
}

/**
 * Merge the live list into the commandcode catalog definitions.
 *
 * - Models already in the catalog keep their definition verbatim (cost,
 *   capabilities, limits, variants, release date, ...) with `enabled` set:
 *   the live payload has nothing that would improve on the catalog, and
 *   overwriting rich fields with thinner live ones would regress them.
 * - New live models borrow non-cost metadata (capabilities, family,
 *   input/output limits, type, release time, reasoning variants) from a
 *   same-id model in another provider when one exists. Cost is never
 *   borrowed — pricing differs per provider — so new models start with no
 *   pricing. Without a sibling they get conservative defaults: text-only,
 *   tools on, no reasoning, no pricing.
 * - Catalog models missing from a successful (non-empty) live list stay in
 *   the result with `enabled: false`, so the picker hides them while saved
 *   sessions can still resolve them.
 * - An empty live list changes nothing: the caller failed to fetch (or the
 *   gateway answered garbage), so the catalog stands as fetched.
 *
 * Output order is deterministic: live models in live-list order, then
 * catalog-only models in their original catalog order. Inputs are never
 * mutated; returned models are fresh copies.
 */
export function merge(input: MergeInput): readonly Model.Info[] {
  const providerID = input.providerID ?? Provider.ID.make("commandcode")
  const live = usableLive(input.live)
  if (live.length === 0) return input.existing.map((model) => structuredClone(model))
  const baseURL = resolveBaseURL(input, providerID)
  const existing = new Map(input.existing.map((model) => [model.id, model]))
  const candidates = [
    ...(input.siblings ?? []),
    ...(input.providers ?? []).flatMap((provider) => Array.from(provider.models.values())),
  ]
  const liveIDs = new Set(live.map((model) => model.id))
  const merged = live.map((model) => {
    const current = existing.get(Model.ID.make(model.id))
    if (current) return { ...structuredClone(current), enabled: true }
    return build(model, siblingFor(model.id, candidates, providerID), providerID, baseURL)
  })
  const missing = input.existing
    .filter((model) => !liveIDs.has(model.modelID ?? model.id) && !liveIDs.has(model.id))
    .map((model) => ({ ...structuredClone(model), enabled: false }))
  return [...merged, ...missing]
}

/** Live entries that can actually be served, first occurrence per id, in list order. */
function usableLive(live: readonly LiveModel[]): readonly LiveModel[] {
  const seen = new Set<string>()
  return live.filter((model) => {
    const id = model.id.trim()
    if (!id || seen.has(id) || !recommendedEndpoint(id, model.endpoints)) return false
    seen.add(id)
    return true
  })
}

function resolveBaseURL(input: MergeInput, providerID: Provider.ID): string {
  if (input.baseURL?.trim()) return input.baseURL.trim()
  const definition = (input.providers ?? []).find((provider) => provider.provider.id === providerID)
  const settings = definition?.provider.settings?.baseURL
  if (typeof settings === "string" && settings.trim()) return settings
  for (const model of input.existing) {
    const url = model.settings?.baseURL
    if (typeof url === "string" && url.trim()) return url
  }
  return defaultBaseURL
}

/**
 * The best same-id model from another provider to borrow metadata from.
 * Exact id matches win over upstream (`modelID`) matches such as speed
 * aliases, then non-deprecated models with variants, in input order.
 */
function siblingFor(
  id: string,
  candidates: readonly Model.Info[],
  providerID: Provider.ID,
): Model.Info | undefined {
  const matches = candidates.filter(
    (model) =>
      model.providerID !== providerID && (model.id === id || (model.modelID ?? model.id) === id),
  )
  const score = (model: Model.Info) => [
    model.id === id ? 0 : 1,
    model.status === "deprecated" ? 1 : 0,
    model.variants.length > 0 ? 0 : 1,
  ]
  return matches.sort((a, b) => {
    const [ax, ay, az] = score(a)
    const [bx, by, bz] = score(b)
    return ax - bx || ay - by || az - bz
  })[0]
}

function build(
  live: LiveModel,
  sibling: Model.Info | undefined,
  providerID: Provider.ID,
  baseURL: string,
): Model.Info {
  const id = Model.ID.make(live.id)
  const route = routeFor(live.id, live.endpoints, baseURL) as Route
  const context = live.contextLength ?? sibling?.limit.context
  const fallback = Model.Info.default(providerID, id)
  const info: Model.Info = {
    ...fallback,
    id,
    modelID: id,
    providerID,
    // The live `created` timestamp is one shared fetch time, never a release.
    name: live.name ?? live.id,
    ...(sibling?.type ? { type: sibling.type } : {}),
    ...(sibling?.family ? { family: sibling.family } : {}),
    package: route.package,
    settings: { baseURL: route.baseURL, provider: providerID },
    capabilities: sibling
      ? {
          tools: sibling.capabilities.tools,
          ...(sibling.capabilities.freeform ? { freeform: [...sibling.capabilities.freeform] } : {}),
          input: [...sibling.capabilities.input],
          output: [...sibling.capabilities.output],
          ...(sibling.capabilities.temperature === undefined
            ? {}
            : { temperature: sibling.capabilities.temperature }),
        }
      : { tools: true, input: ["text"], output: ["text"] },
    variants: [],
    time: { released: sibling?.time.released ?? 0 },
    // Pricing is per provider: a sibling's cost must never be borrowed.
    cost: [],
    status: "active",
    enabled: true,
    limit: {
      context: context ?? fallback.limit.context,
      ...(sibling?.limit.input === undefined ? {} : { input: sibling.limit.input }),
      output: sibling?.limit.output ?? fallback.limit.output,
    },
  }
  const variants = Variant.resolve(
    { ...info, package: route.package },
    sibling ? supportsOf(sibling) : [],
  )
  const defaultVariant = sibling?.experimental?.defaultVariant
  return {
    ...info,
    variants,
    ...(defaultVariant && variants.some((variant) => variant.id === defaultVariant)
      ? { experimental: { defaultVariant } }
      : {}),
  }
}

/**
 * The reasoning controls a sibling's variants describe, re-spelled for the
 * new model's package by {@link Variant.resolve}: thinking budgets stay
 * budgets, effort-named variants stay efforts, and a lone thinking switch
 * stays a toggle. Unknown shapes resolve to no variants.
 */
function supportsOf(sibling: Model.Info): readonly Variant.Support[] {
  const ids = sibling.variants.map((variant) => variant.id)
  const budgets = sibling.variants.flatMap((variant) => {
    const settings = variant.settings as { thinking?: { budgetTokens?: unknown } } | undefined
    const budget = settings?.thinking?.budgetTokens
    return typeof budget === "number" && Number.isFinite(budget) ? [budget] : []
  })
  const efforts = ids.filter((id) => id !== "none" && id !== "thinking" && id !== "default")
  if (budgets.length > 0 && efforts.every((id) => id === "high" || id === "max")) {
    return Variant.supports({
      supported: true,
      budget: { min: Math.min(...budgets), max: Math.max(...budgets) },
    })
  }
  const toggle = ids.some((id) => id === "thinking")
  if (efforts.length > 0) {
    return Variant.supports({
      supported: true,
      ...(toggle ? { toggle: true } : {}),
      effort: efforts,
    })
  }
  if (toggle) return Variant.supports({ supported: true, toggle: true })
  if (ids.length === 1) return Variant.supports({ supported: true, effort: ["none"] })
  return []
}
