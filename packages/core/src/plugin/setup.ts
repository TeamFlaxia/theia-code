export * as SetupPlugin from "./setup.js"

import { define } from "@opencode/plugin/effect/plugin"
import { SessionMessage } from "@opencode/schema/session-message"
import { Patch } from "@opencode/schema/config"
import { Effect, Schema } from "effect"
import { Config } from "../config.js"
import { Flag } from "../flag.js"
import { Model } from "../model.js"

const description =
  "preview a starter agent and model configuration from the models this installation can use. `/setup apply` writes it; `/setup apply project` writes the project document"

const CHEAP = ["explore", "librarian", "observer"] as const
const STRONG = ["build", "plan", "reviewer", "architect", "designer"] as const

export interface Available {
  readonly providerID: string
  readonly id: string
  readonly name: string
  readonly cost?: number
}

export interface Plan {
  readonly small: Available | undefined
  readonly strong: Available | undefined
  readonly agents: Record<string, { model: { providerID: string; model: string } }>
  readonly presets: Record<string, Record<string, { providerID: string; model: string }>>
  readonly fallback: string[]
  readonly council: { models: string[] } | undefined
}

const ref = (model: Available) => `${model.providerID}/${model.id}`
const selection = (model: Available) => ({ providerID: model.providerID, model: model.id })
const byCost = (models: readonly Available[]) => [...models].sort((a, b) => (a.cost ?? 0) - (b.cost ?? 0))

/**
 * Builds a starter configuration from the models that are actually available. The cheapest model becomes the
 * read-heavy default and the priciest becomes the strong default, so the result needs no hand-edited model ids.
 */
export function plan(models: readonly Available[], providerID: string | undefined): Plan {
  const sameProvider = providerID === undefined ? models : models.filter((model) => model.providerID === providerID)
  const pool = sameProvider.length > 0 ? sameProvider : models
  const sorted = byCost(pool)
  const small = sorted[0]
  const strong = sorted.at(-1)
  const agents: Plan["agents"] = {}
  const presets: Plan["presets"] = { cheap: {}, strong: {} }
  if (small)
    for (const role of CHEAP) {
      agents[role] = { model: selection(small) }
      presets.cheap[role] = selection(small)
    }
  if (strong) {
    for (const role of STRONG) {
      agents[role] = { model: selection(strong) }
      presets.strong[role] = selection(strong)
    }
  }
  const chain = pool
    .filter((model) => model.providerID !== small?.providerID || model.id !== small?.id)
    .map(ref)
    .slice(0, 3)
  return {
    small,
    strong,
    agents,
    presets,
    fallback: chain,
    council: small && strong && small.id !== strong.id ? { models: [ref(strong), ref(small)] } : undefined,
  }
}

export function starterConfig(plan: Plan) {
  return Schema.decodeUnknownSync(Patch)({
    agents: plan.agents,
    presets: plan.presets,
    ...(plan.fallback.length > 0 ? { fallback: plan.fallback } : {}),
    ...(plan.council === undefined ? {} : { council: plan.council }),
    experimental: {
      agent_roster: true,
      presets: true,
      council: true,
      model_fallback: true,
      orchestration_keyword: true,
    },
  })
}

export function render(plan: Plan, available: readonly Available[], applied: string | undefined) {
  const lines = [
    "## Setup",
    "",
    plan.small && plan.strong
      ? `Using \`${ref(plan.small)}\` for read-heavy roles and \`${ref(plan.strong)}\` for the rest.`
      : "This installation reports no usable models, so the configuration below sets no models.",
    "",
    applied === undefined
      ? "Preview only. Run `/setup apply` to merge this into your global config, or `/setup apply project` for the project document."
      : `Merged into the ${applied} configuration document.`,
    "",
    "```json",
    JSON.stringify(starterConfig(plan), null, 2),
    "```",
    "",
    `${available.length} model${available.length === 1 ? "" : "s"} available.`,
  ]
  if (plan.small === undefined) lines.push("", "Connect a provider with `theiacode auth login`, then run `/setup` again.")
  return lines.join("\n")
}

export const Plugin = define({
  id: "opencode.setup",
  effect: Effect.fn("SetupPlugin")(function* (ctx) {
    if (!(yield* Flag.enabled("setup_command"))) return
    const models = yield* Model.Service
    const configService = yield* Config.Service
    yield* ctx.command.transform((editor) => {
      editor.add({
        name: "setup",
        description,
        execute: (input) =>
          Effect.gen(function* () {
            const word = input.prompt.text.trim().split(/\s+/u)[0]?.toLowerCase()
            const scope = word === "project" ? ("project" as const) : ("global" as const)
            const apply = input.prompt.text.trim().toLowerCase().startsWith("apply")
            const available = (yield* models.available()).map((model) => ({
              providerID: model.providerID,
              id: model.modelID,
              name: model.name,
              cost: model.cost.at(0)?.input ?? 0,
            }))
            const providerID = Config.latest(yield* configService.entries(), "model")?.providerID
            const starter = plan(available, providerID)
            if (apply && starter.small !== undefined && configService.update !== undefined)
              yield* configService.update(starterConfig(starter), { scope })
            yield* ctx.session.synthetic({
              sessionID: input.sessionID,
              id: SessionMessage.ID.make(`msg_setup_${input.sessionID}_${Date.now()}`),
              text: render(starter, available, apply && starter.small !== undefined ? scope : undefined),
              description: "Setup",
              resume: false,
            })
          }).pipe(Effect.asVoid),
      })
    })
  }),
})
