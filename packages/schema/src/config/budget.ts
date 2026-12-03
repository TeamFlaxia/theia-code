export * as ConfigBudget from "./budget.js"

import { Schema } from "effect"
import { NonNegativeInt, optional } from "../schema.js"

export class Session extends Schema.Class<Session>("Config.Budget.Session")({
  tokens: NonNegativeInt.pipe(optional).annotate({
    description: "Total token budget for one session (input + output + reasoning + cache). (default: unlimited)",
  }),
  cost_microcents: NonNegativeInt.pipe(optional).annotate({
    description: "Total cost budget for one session in microcents (USD). (default: unlimited)",
  }),
  on_exceed: Schema.Literals(["ask", "deny"]).pipe(optional).annotate({
    description: 'What happens when a budget is exceeded. (default: "ask")',
  }),
}) {}

export class Fanout extends Schema.Class<Fanout>("Config.Budget.Fanout")({
  max_children: NonNegativeInt.pipe(optional).annotate({
    description: "Maximum number of workspace child sessions one session may spawn. (default: 3)",
  }),
  max_tree_tokens: NonNegativeInt.pipe(optional).annotate({
    description: "Total token budget shared by one session's workspace children. (default: unlimited)",
  }),
}) {}

export class Info extends Schema.Class<Info>("Config.Budget")({
  session: Session.pipe(optional),
  fanout: Fanout.pipe(optional),
}) {}
