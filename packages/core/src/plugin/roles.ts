export * as RolesPlugin from "./roles.js"

import { define } from "@opencode/plugin/effect/plugin"
import type { SessionHooks } from "@opencode/plugin/effect/session"
import { ConfigModel } from "@opencode/schema/config/model"
import { ConfigPresets } from "@opencode/schema/config/presets"
import type { Tier } from "@opencode/schema/model"
import { SessionMessage } from "@opencode/schema/session-message"
import { Effect } from "effect"
import { Agent } from "../agent.js"
import { Config } from "../config.js"
import { Flag } from "../flag.js"
import { Model } from "../model.js"
import { ModelSelection } from "../model-selection.js"

/** Roles that default to the provider's smallest model when nothing configures them. */
export const CHEAP_ROLES = ["explore", "librarian", "observer"] as const
const CHEAP = new Set<string>(CHEAP_ROLES)

export type Decision =
  | { readonly model: ConfigModel.Selection }
  | { readonly tier: Tier }
  | { readonly rejected: ModelSelection.Failure }
  | undefined

const sameModel = (left: Model.Ref, right: Model.Ref) => ModelSelection.sameRef(left, right)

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

const refOf = (selection: ConfigModel.Selection) =>
  Model.Ref.make({
    providerID: selection.providerID,
    id: selection.model,
    ...(selection.variant === undefined ? {} : { variant: selection.variant }),
  })

const selectionOf = (ref: Model.Ref): ConfigModel.Selection => ({
  providerID: ref.providerID,
  model: ref.id,
  ...(ref.variant === undefined ? {} : { variant: ref.variant }),
})

const description =
  "list the configured model presets, or make one active for this process with `/preset <name>`; `/preset off` clears it."

export const Plugin = define({
  id: "opencode.roles",
  effect: Effect.fn("RolesPlugin")(function* (ctx) {
    const presetsEnabled = yield* Flag.enabled("presets")
    const rosterEnabled = yield* Flag.enabled("agent_roster")
    if (!presetsEnabled && !rosterEnabled) return
    // Commands run outside the plugin's service scope, so capture the services at construction.
    const config = yield* Config.Service
    const agents = yield* Agent.Service
    const models = yield* Model.Service
    const presets = Effect.fnUntraced(function* () {
      return Config.latest(yield* config.entries(), "presets") ?? {}
    })
    // The active preset is per process: it is never persisted and the agent registry is never edited.
    let active: string | undefined

    yield* ctx.session.hook("experimental.model.resolve", (event: SessionHooks["experimental.model.resolve"]) =>
      Effect.gen(function* () {
        // Auxiliary work (title, summary, compaction) keeps the selected model.
        if (event.kind !== "primary") return
        const agent = yield* agents.get(event.agent)
        const candidateList = agent?.models === undefined ? undefined : ModelSelection.candidates(agent)
        const requested =
          candidateList === undefined ? undefined : ModelSelection.findCandidate(candidateList, event.model)
        const decision = choose({
          // A model that differs from the agent's configured one is a per-call or session override; respect it.
          pinned: agent?.model !== undefined && !sameModel(agent.model, event.model),
          agentModel: agent?.model,
          agentTier: agent?.tier,
          ...(agent?.models === undefined ? {} : { agentModels: agent.models }),
          ...(agent?.selection === undefined ? {} : { agentSelection: agent.selection }),
          ...(requested === undefined ? {} : { requested }),
          preset: active === undefined ? undefined : (yield* presets())[active]?.[event.agent],
          cheap: rosterEnabled && CHEAP.has(event.agent),
        })
        if (decision === undefined) return
        // An invalid explicit candidate leaves the model unchanged; callers inspect `choose` for the allowed list.
        if ("rejected" in decision) return
        if ("model" in decision) {
          event.model = refOf(decision.model)
          return
        }
        const resolved = yield* models.tier(event.model.providerID, decision.tier)
        if (resolved !== undefined) event.model = Model.Ref.make({ providerID: resolved.providerID, id: resolved.id })
      }).pipe(Effect.catch(() => Effect.void)),
    )

    if (!presetsEnabled) return
    yield* ctx.command.transform((editor) => {
      editor.add({
        name: "preset",
        description,
        execute: (input) =>
          Effect.gen(function* () {
            const available = yield* presets()
            const names = Object.keys(available).sort()
            const post = (text: string) =>
              ctx.session.synthetic({
                sessionID: input.sessionID,
                id: SessionMessage.ID.make(`msg_preset_${input.sessionID}_${Date.now()}`),
                text,
                description: "Preset",
                resume: false,
              })
            const argument = input.prompt.text.trim()
            if (argument === "") return yield* post(summary(names, active))
            if (argument === "off") {
              active = undefined
              return yield* post(["## Preset", "", "Cleared. Agents use their configured models and tiers again."].join("\n"))
            }
            const preset = available[argument]
            if (preset === undefined) return yield* post(unknown(argument, names))
            active = argument
            return yield* post(applied(argument, preset))
          }).pipe(Effect.asVoid),
      })
    })
  }),
})

function summary(names: readonly string[], active: string | undefined) {
  if (names.length === 0)
    return [
      "## Preset",
      "",
      "No presets are configured. Add `presets` to your config:",
      "",
      "```json",
      JSON.stringify({ presets: { cheap: { explore: { tier: "small" } } } }, null, 2),
      "```",
    ].join("\n")
  return [
    "## Preset",
    "",
    `active: ${active ?? "none"}`,
    "",
    ...names.map((name) => `- \`${name}\`${name === active ? " (active)" : ""}`),
  ].join("\n")
}

function unknown(name: string, names: readonly string[]) {
  const available = names.length === 0 ? "none" : names.map((value) => `\`${value}\``).join(", ")
  return ["## Preset", "", `No preset named \`${name}\`.`, "", `Available: ${available}`].join("\n")
}

function applied(name: string, preset: ConfigPresets.Info[string]) {
  return [
    "## Preset",
    "",
    `active: ${name}`,
    "",
    ...Object.entries(preset)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([agent, choice]) => `- \`${agent}\` → \`${ConfigModel.describe(choice)}\``),
  ].join("\n")
}
