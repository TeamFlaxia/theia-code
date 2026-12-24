export * as UsageLimits from "./usage-limits.js"

import { Schema } from "effect"
import { Model } from "./model.js"
import { Money } from "./money.js"
import { Provider } from "./provider.js"
import { optional } from "./schema.js"

const Percent = Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 100 }))
const Instant = Schema.Finite.annotate({ description: "Milliseconds since the Unix epoch" })

/** One window of the OpenCode Go allowance. */
export interface Meter extends Schema.Schema.Type<typeof Meter> {}
export const Meter = Schema.Struct({
  /** How much of the window's allowance is used. */
  percent: Percent,
  /** Go refuses requests until the window resets. */
  limited: Schema.Boolean,
  resetsAt: Instant,
}).annotate({ identifier: "UsageLimits.Meter" })

/** The OpenCode Go allowance of a workspace the member subscribes to Go in. */
export interface Go extends Schema.Schema.Type<typeof Go> {}
export const Go = Schema.Struct({
  rolling: Meter,
  weekly: Meter,
  monthly: Meter,
}).annotate({ identifier: "UsageLimits.Go" })

/** A model a budget covers, by the IDs OpenCode knows it by. */
export interface BudgetModel extends Schema.Schema.Type<typeof BudgetModel> {}
export const BudgetModel = Schema.Struct({
  providerID: Provider.ID,
  modelID: Model.ID,
  name: Schema.String,
  /** What a per-model budget's member has spent on this model this month. */
  spent: Money.USD.pipe(optional),
}).annotate({ identifier: "UsageLimits.BudgetModel" })

/** A monthly spend limit the OpenCode Console workspace sets on the member. */
export interface Budget extends Schema.Schema.Type<typeof Budget> {}
export const Budget = Schema.Struct({
  id: Schema.String,
  limit: Money.USD,
  /** The member's spend this month, or the pooled spend of a combined budget; per model, the most on one model. */
  spent: Money.USD,
  /** `each` limits every member separately; `combined` pools everyone's spend against one limit. */
  scope: Schema.Literals(["each", "combined"]),
  /** `set` counts spend across the budget's models; `model` limits each model separately. */
  per: Schema.Literals(["set", "model"]),
  /** `all` covers every model and billable service; `models` covers only `models`. */
  coverage: Schema.Literals(["all", "models"]),
  models: Schema.Array(BudgetModel),
  /** The vendors whose models the budget counts, by name; empty when it doesn't count by vendor. */
  vendors: Schema.Array(Schema.String),
  /** The input price per 1M tokens from which the budget counts a model, when it sets one. */
  inputPriceAtLeast: Money.USDPerMillionTokens.pipe(optional),
  /** The budget counts models picked one by one, rather than by vendor or price. */
  picked: Schema.Boolean,
  /** Everyone in the workspace pools spend against it, so reaching it pauses model use for all of them. */
  shared: Schema.Boolean,
  resetsAt: Instant,
}).annotate({ identifier: "UsageLimits.Budget" })

/** One usage window of a Command Code plan. */
export interface CommandCodeWindow extends Schema.Schema.Type<typeof CommandCodeWindow> {}
export const CommandCodeWindow = Schema.Struct({
  used: Money.USD,
  cap: Money.USD,
  percent: Percent,
  resetsAt: Instant.pipe(optional),
  exceeded: Schema.Boolean.pipe(optional),
}).annotate({ identifier: "UsageLimits.CommandCodeWindow" })

/** The credit balances of a Command Code plan. */
export interface CommandCodeCredits extends Schema.Schema.Type<typeof CommandCodeCredits> {}
export const CommandCodeCredits = Schema.Struct({
  monthly: Money.USD,
  purchased: Money.USD,
  free: Money.USD,
  remaining: Money.USD,
}).annotate({ identifier: "UsageLimits.CommandCodeCredits" })

/** The Command Code subscription plan. */
export interface CommandCodePlan extends Schema.Schema.Type<typeof CommandCodePlan> {}
export const CommandCodePlan = Schema.Struct({
  id: Schema.String,
  status: Schema.String.pipe(optional),
  renewsAt: Instant.pipe(optional),
  cancelAtPeriodEnd: Schema.Boolean.pipe(optional),
}).annotate({ identifier: "UsageLimits.CommandCodePlan" })

/** Command Code plan and usage. */
export interface CommandCode extends Schema.Schema.Type<typeof CommandCode> {}
export const CommandCode = Schema.Struct({
  plan: CommandCodePlan.pipe(optional),
  credits: CommandCodeCredits.pipe(optional),
  fiveHour: CommandCodeWindow.pipe(optional),
  weekly: CommandCodeWindow.pipe(optional),
  monthly: CommandCodeWindow.pipe(optional),
  limited: Schema.Boolean.pipe(optional),
}).annotate({ identifier: "UsageLimits.CommandCode" })

/** The usage limits of the OpenCode Console workspace a location is signed in to and its Command Code plan, when configured. */
export interface Info extends Schema.Schema.Type<typeof Info> {}
export const Info = Schema.Struct({
  /** The signed-in OpenCode Console workspace, when one is present. */
  workspace: Schema.Struct({
    id: Schema.String,
    name: Schema.String.pipe(optional),
    /** The member's usage page in OpenCode Console. */
    usageURL: Schema.String,
  }).pipe(optional),
  go: Go.pipe(optional),
  budgets: Schema.Array(Budget),
  commandcode: CommandCode.pipe(optional),
  commandcodeError: Schema.String.pipe(optional),
}).annotate({ identifier: "UsageLimits.Info" })
