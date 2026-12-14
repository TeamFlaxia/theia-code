export * as ConfigPresets from "./presets.js"

import { Schema } from "effect"
import { optional } from "../schema.js"
import { ConfigModel } from "./model.js"

/**
 * A named set of per-agent model choices, applied at request time by `/preset`.
 *
 * Each entry is either a concrete model or a provider-relative tier:
 * `{ "cheap": { "explore": { "tier": "small" }, "reviewer": { "model": "provider/model#high" } } }`
 */
export const Info = Schema.Record(
  Schema.String,
  Schema.Record(Schema.String, ConfigModel.Choice),
).annotate({ identifier: "Config.Presets" })
export type Info = typeof Info.Type

export const Presets = Info.pipe(optional)
