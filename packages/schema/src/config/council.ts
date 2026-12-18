export * as ConfigCouncil from "./council.js"

import { Schema } from "effect"
import { optional } from "../schema.js"
import { ConfigModel } from "./model.js"

/**
 * The model set `/council` and the `council` tool use, kept separate from `fallback` so a failure chain and a
 * deliberate multi-model comparison do not share one list.
 */
export class Info extends Schema.Class<Info>("Config.Council")({
  models: ConfigModel.Selection.pipe(Schema.Array, optional),
  /** The model that reconciles the answers. Omit to return them side by side. */
  synthesizer: ConfigModel.Selection.pipe(optional),
}) {}
