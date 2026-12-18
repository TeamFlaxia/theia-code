export * as ConfigModel from "./model.js"

import { Schema, SchemaGetter } from "effect"
import { Model } from "../model.js"
import { Provider } from "../provider.js"
import { optional } from "../schema.js"

const ProviderID = Provider.ID.check(Schema.isPattern(/^[^/#]+$/u))
/** Re-exported so config modules can reference the tier without importing the runtime model schema. */
export const Tier = Model.Tier
export type Tier = typeof Tier.Type
const ModelID = Model.ID.check(Schema.isPattern(/^[^#]+$/u))
const VariantID = Model.VariantID.check(Schema.isPattern(/^[^#]+$/u))

const Explicit = Schema.Struct({
  providerID: ProviderID,
  model: ModelID,
  variant: VariantID.pipe(optional),
})

export const Short = Schema.String.check(Schema.isPattern(/^[^/#]+\/[^#]+(?:#[^#]+)?$/u)).annotate({
  identifier: "Config.ModelShort",
})

export interface Selection extends Schema.Schema.Type<typeof Explicit> {}
export const Selection = Schema.Union([Short, Explicit])
  .pipe(
    Schema.decodeTo(Explicit, {
      decode: SchemaGetter.transform((input) => (typeof input === "string" ? parse(input) : input)),
      encode: SchemaGetter.passthrough({ strict: false }),
    }),
  )
  .annotate({ identifier: "Config.ModelSelection" })

function parse(input: string): Selection {
  const ref = Model.Ref.parse(input)
  return {
    providerID: ref.providerID,
    model: ref.id,
    ...(ref.variant ? { variant: ref.variant } : {}),
  }
}

/**
 * A model choice: a concrete selection, a provider-relative tier, or both (the concrete selection wins, and
 * `/check` reports the conflict).
 */
export class Choice extends Schema.Class<Choice>("Config.ModelChoice")({
  model: Selection.pipe(optional),
  tier: Model.Tier.pipe(optional),
}) {}

/** Formats a choice for a human, e.g. `provider/model#variant` or `@small`. */
export function describe(choice: Choice): string {
  if (choice.model !== undefined)
    return `${choice.model.providerID}/${choice.model.model}${choice.model.variant === undefined ? "" : `#${choice.model.variant}`}`
  if (choice.tier !== undefined) return `@${choice.tier}`
  return "inherit"
}
