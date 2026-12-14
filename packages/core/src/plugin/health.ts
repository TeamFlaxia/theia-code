export * as HealthPlugin from "./health.js"

import { define } from "@opencode/plugin/effect/plugin"
import type { Document, Entry } from "@opencode/schema/config"
import { ConfigModel } from "@opencode/schema/config/model"
import { SessionMessage } from "@opencode/schema/session-message"
import { Effect } from "effect"
import { Config } from "../config.js"
import { Flag } from "../flag.js"
import { Model } from "../model.js"
import { Provider } from "../provider.js"

const description =
  "resolve every configured model reference — agents, presets, council and fallback — against the models this installation can use"

export interface Reference {
  readonly where: string
  readonly value: string
}

export interface Catalog {
  readonly available: ReadonlySet<string>
  readonly activation: ReadonlyMap<string, Provider.Info["activation"]>
}

export type Status = "ok" | "missing" | "provider disabled" | "selector"

/** A selection may still be the short string form while a document is only partly normalized. */
const ref = (selection: ConfigModel.Selection | string) =>
  typeof selection === "string"
    ? selection
    : `${selection.providerID}/${selection.model}${selection.variant === undefined ? "" : `#${selection.variant}`}`

/** Every model the config names, ordered the way a reader would check it. */
export function collect(entries: readonly Entry[]): Reference[] {
  const documents = entries.filter((entry): entry is Document => entry.type === "document")
  // `agents` merges per id across documents, so a lower document's agent keeps its model unless a higher one names it.
  const agents = new Map(documents.flatMap((document) => Object.entries(document.info.agents ?? {})))
  const council = Config.latest(entries, "council")
  const references: Reference[] = [
    ...[...agents].flatMap(([id, agent]) => {
      if (agent.model !== undefined) return [{ where: `agents.${id}.model`, value: ref(agent.model) }]
      if (agent.tier !== undefined) return [{ where: `agents.${id}.tier`, value: `@${agent.tier}` }]
      return []
    }),
    ...Object.entries(Config.latest(entries, "presets") ?? {}).flatMap(([preset, overrides]) =>
      Object.entries(overrides).map(([agent, choice]) => ({
        where: `presets.${preset}.${agent}`,
        value: ConfigModel.describe(choice),
      })),
    ),
    ...(council?.models ?? []).map((selection, index) => ({
      where: `council.models[${index}]`,
      value: ref(selection),
    })),
    ...(council?.synthesizer === undefined
      ? []
      : [{ where: "council.synthesizer", value: ref(council.synthesizer) }]),
    ...(Config.latest(entries, "fallback") ?? []).map((selection, index) => ({
      where: `fallback[${index}]`,
      value: ref(selection),
    })),
  ]
  return references
}

const status = (value: string, catalog: Catalog): Status => {
  // A tier selector resolves per request against the models that request can use, so it is deferred, not missing.
  if (value.startsWith("@")) return "selector"
  const model = Model.Ref.parse(value)
  if (catalog.activation.get(model.providerID) === "disabled") return "provider disabled"
  return catalog.available.has(`${model.providerID}/${model.id}`) ? "ok" : "missing"
}

/** Formats the report from plain data so the shape is testable without the config, model and provider services. */
export function report(references: readonly Reference[], catalog: Catalog) {
  const checked = references.map((reference) => [reference, status(reference.value, catalog)] as const)
  const problems = checked.filter(([, value]) => value === "missing" || value === "provider disabled").length
  return [
    "## Check",
    "",
    ...(checked.length === 0
      ? ["No configured model references."]
      : checked.map(([reference, value]) => `- ${reference.where} = ${reference.value}: ${value}`)),
    "",
    `${references.length} references, ${problems} problems`,
  ].join("\n")
}

export const Plugin = define({
  id: "opencode.health",
  effect: Effect.fn("HealthPlugin")(function* (ctx) {
    if (!(yield* Flag.enabled("health_check"))) return
    // Commands run outside the plugin's service scope, so capture what execute needs at construction.
    const config = yield* Config.Service
    const models = yield* Model.Service
    const providers = yield* Provider.Service
    yield* ctx.command.transform((editor) => {
      editor.add({
        name: "check",
        description,
        execute: (input) =>
          Effect.gen(function* () {
            const entries = yield* config.entries()
            const available = yield* models.available()
            const all = yield* providers.all()
            const activation = new Map<string, Provider.Info["activation"]>(
              all.map((provider) => [provider.id, provider.activation]),
            )
            yield* ctx.session.synthetic({
              sessionID: input.sessionID,
              id: SessionMessage.ID.make(`msg_check_${input.sessionID}_${Date.now()}`),
              text: report(collect(entries), {
                available: new Set(available.map((model) => `${model.providerID}/${model.id}`)),
                activation,
              }),
              description: "Check",
              resume: false,
            })
          }).pipe(Effect.asVoid),
      })
    })
  }),
})
