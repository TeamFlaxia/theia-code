export * as RoleSelection from "./role-selection.js"

import { ConfigModel } from "@opencode/schema/config/model"
import type { Tier } from "@opencode/schema/model"
import { Model } from "./model.js"
import { ModelSelection } from "./model-selection.js"

/** Roles that default to the provider's smallest model when nothing configures them. */
export const CHEAP_ROLES = ["explore", "librarian", "observer"] as const
export const CHEAP = new Set<string>(CHEAP_ROLES)

export type Decision =
  | { readonly model: ConfigModel.Selection }
  | { readonly tier: Tier }
  | { readonly rejected: ModelSelection.Failure }
  | undefined

/**
 * Decides which model a primary request should use. Precedence, first match wins:
 *
 * 1. a per-call or session override (`pinned`) is left alone
 * 2. the active preset's `model` for the agent
 * 3. the active preset's `tier`
 * 4. the agent's own hard `model` pin (the runner already resolved it; returning `undefined` keeps it)
 * 5. the agent's candidate `models` resolved through `ModelSelection` (ordered first usable, or an explicit
 *    candidate; invalid explicit candidates return a rejection carrying the allowed candidate list)
 * 6. the agent's own `tier`
 * 7. the role default (`small` for read-heavy roles)
 * 8. otherwise the session model, unchanged
 *
 * Pure on purpose: `/preset` only changes which preset this sees.
 */
export function choose(input: {
  readonly pinned: boolean
  readonly agentModel: Model.Ref | undefined
  readonly agentTier: Tier | undefined
  readonly agentModels?: readonly Model.Ref[] | undefined
  readonly agentSelection?: ModelSelection.Selection | undefined
  readonly requested?: Model.Ref | undefined
  readonly preset: ConfigModel.Choice | undefined
  readonly cheap: boolean
}): Decision {
  if (input.pinned) return undefined
  if (input.preset?.model !== undefined) return { model: input.preset.model }
  if (input.preset?.tier !== undefined) return { tier: input.preset.tier }
  if (input.agentModel !== undefined) return undefined
  if (input.agentModels !== undefined && input.agentModels.length > 0) {
    const selected = ModelSelection.decide({
      agent: {
        models: input.agentModels,
        ...(input.agentSelection === undefined ? {} : { selection: input.agentSelection }),
      },
      ...(input.requested === undefined ? {} : { requested: input.requested }),
    })
    if (!selected.ok) return { rejected: selected }
    return { model: selectionOf(selected.model) }
  }
  if (input.agentTier !== undefined) return { tier: input.agentTier }
  if (input.cheap) return { tier: "small" }
  return undefined
}

const selectionOf = (ref: Model.Ref): ConfigModel.Selection => ({
  providerID: ref.providerID,
  model: ref.id,
  ...(ref.variant === undefined ? {} : { variant: ref.variant }),
})
