export * as ConfigAgent from "./agent.js"

import { Effect, Schema } from "effect"
import { Permission } from "../permission.js"
import { NonNegativeInt, optional, PositiveInt } from "../schema.js"
import { ConfigModel } from "./model.js"
import { ConfigProvider } from "./provider.js"

export const Color = Schema.String.check(Schema.isPattern(/^#[0-9a-fA-F]{6}$/u))
export const Mode = Schema.Literals(["subagent", "primary", "all"])

/** Maximum number of candidate model references an agent may list. */
export const MAX_CANDIDATE_MODELS = 16
/** Maximum encoded length of a candidate model reference. */
export const MAX_CANDIDATE_MODEL_LENGTH = 256

const ModelRef = Schema.Trim.pipe(
  Schema.check(Schema.isNonEmpty()),
  Schema.check(Schema.isMaxLength(MAX_CANDIDATE_MODEL_LENGTH)),
  Schema.check(Schema.isPattern(/^[^/#]+\/[^#]+(?:#[^#]+)?$/u)),
)

/**
 * How an agent chooses among its candidate `models`:
 * - `ordered`: use the first available candidate, in list order (default when omitted)
 * - `primary`: let the primary session agent choose from the candidates
 */
export const Selection = Schema.Literals(["ordered", "primary"])
export type Selection = typeof Selection.Type

export class Info extends Schema.Class<Info>("Config.Agent")({
  model: ConfigModel.Selection.pipe(optional),
  /**
   * Ordered candidate model references (`provider/model#variant`) for this agent. The `ordered` selection uses the
   * first available candidate; `primary` lets the primary session agent choose from the candidates.
   */
  models: Schema.Array(ModelRef)
    .pipe(Schema.check(Schema.isMaxLength(MAX_CANDIDATE_MODELS)), optional)
    .annotate({
      description:
        "Ordered candidate model references (provider/model#variant) for this agent. The ordered selection uses the first available candidate; primary lets the primary session agent choose from the candidates.",
    }),
  /**
   * Candidate model selection behavior for this agent: `ordered` uses the first available candidate, `primary` lets
   * the primary session agent choose from the candidates. Defaults to `ordered` when omitted.
   */
  selection: Selection.pipe(optional).annotate({
    description:
      "How this agent selects a model: ordered uses the first available candidate model, primary lets the primary session agent choose from candidates. Defaults to ordered when omitted.",
  }),
  request: ConfigProvider.Request.pipe(optional),
  system: Schema.String.pipe(optional),
  description: Schema.String.pipe(optional),
  mode: Mode.pipe(optional),
  hidden: Schema.Boolean.pipe(optional),
  // An unsupported color, such as a V1 theme name, should not drop the whole agent.
  color: Color.pipe(
    Schema.catchDecoding(() => Effect.succeedNone),
    optional,
  ),
  steps: PositiveInt.pipe(optional),
  disabled: Schema.Boolean.pipe(optional),
  permissions: Permission.Ruleset.pipe(optional),
  /** A provider-relative size class. Resolved per request from the session model's provider. */
  tier: ConfigModel.Tier.pipe(optional),
  /** User-configured strength rank; higher values may spawn only subagents with an equal or lower rank. */
  rank: NonNegativeInt.pipe(optional).annotate({
    description:
      "User-configured strength rank for this agent as a non-negative integer. Higher values are stronger; a subagent may not spawn an agent with a higher rank than its own.",
  }),
  /** Skill ids this agent may use. Omit for all skills; an empty array enables none. */
  skills: Schema.Array(Schema.String).pipe(optional),
  /** MCP server names this agent may use. Omit for all servers; a `!name` entry excludes one. */
  mcps: Schema.Array(Schema.String).pipe(optional),
}) {}
