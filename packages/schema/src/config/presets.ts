export * as ConfigPresets from "./presets.js"

import { Schema } from "effect"
import { optional } from "../schema.js"
import { ConfigModel } from "./model.js"

/**
 * A named set of per-agent model overrides, applied at request time by `/preset`.
 *
 * Example: `{ "cheap": { "explore": "provider/small", "librarian": "provider/small" } }`
 */
export const Info = Schema.Record(Schema.String, Schema.Record(Schema.String, ConfigModel.Selection)).annotate({
  identifier: "Config.Presets",
})
export type Info = typeof Info.Type

export const Presets = Info.pipe(optional)
