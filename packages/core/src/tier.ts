export * as TierResolver from "./tier.js"

import type { ConfigOrchestration } from "@opencode/schema/config/orchestration"
import type { Tier } from "@opencode/schema/model"
import { Effect } from "effect"
import { Model } from "./model.js"
import type { Provider } from "./provider.js"

export interface ResolveInput {
  readonly tier: Tier
  /** Configured `orchestration.tiers` selections; when absent the provider heuristic is used. */
  readonly tiers?: ConfigOrchestration.Tiers | undefined
  /** Provider used for the heuristic lookup when no configured tier resolves. */
  readonly providerID?: Provider.ID | undefined
  readonly models: Pick<Model.Interface, "available" | "tier">
}

export interface TierResolution {
  readonly ref: Model.Ref
  readonly source: "tiers" | "heuristic"
}

/**
 * Resolves a capability tier and reports whether the configured `orchestration.tiers` mapping or the provider's
 * heuristic supplied it. A configured selection wins only when it names an available active text model with a valid
 * variant; otherwise the provider-relative `Model.tier` heuristic is used.
 */
export const resolveWithSource = Effect.fn("TierResolver.resolveWithSource")(function* (input: ResolveInput) {
  const configured = input.tiers?.[input.tier]
  if (configured !== undefined) {
    const ref = Model.Ref.make({
      providerID: configured.providerID,
      id: configured.model,
      ...(configured.variant === undefined ? {} : { variant: configured.variant }),
    })
    const available = yield* input.models.available()
    const match = available.find(
      (model) =>
        model.providerID === ref.providerID &&
        model.id === ref.id &&
        model.status === "active" &&
        model.capabilities.input.some((item) => item.startsWith("text")) &&
        model.capabilities.output.some((item) => item.startsWith("text")),
    )
    if (
      match !== undefined &&
      (ref.variant === undefined || match.variants.some((variant) => variant.id === ref.variant))
    )
      return { ref, source: "tiers" } satisfies TierResolution
  }
  if (input.providerID === undefined) return undefined
  const resolved = yield* input.models.tier(input.providerID, input.tier)
  if (resolved === undefined) return undefined
  return {
    ref: Model.Ref.make({ providerID: resolved.providerID, id: resolved.id }),
    source: "heuristic",
  } satisfies TierResolution
})

/**
 * Resolves a capability tier. A configured `orchestration.tiers[tier]` selection wins when it names an available
 * active text model with a valid variant; otherwise the provider-relative `Model.tier` heuristic is used. Returns
 * `undefined` when nothing resolves, including when no configured tier exists and no provider is given.
 */
export const resolve = Effect.fn("TierResolver.resolve")(function* (input: ResolveInput) {
  const resolved = yield* resolveWithSource(input)
  return resolved?.ref
})
