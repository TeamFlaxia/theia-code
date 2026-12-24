export * as RolesPlugin from "./roles.js"

import { define } from "@opencode/plugin/effect/plugin"
import type { SessionHooks } from "@opencode/plugin/effect/session"
import type { Patch } from "@opencode/schema/config"
import { ConfigModel } from "@opencode/schema/config/model"
import { ConfigPresets } from "@opencode/schema/config/presets"
import { SessionMessage } from "@opencode/schema/session-message"
import { Effect } from "effect"
import { Agent } from "../agent.js"
import { Config } from "../config.js"
import { Flag } from "../flag.js"
import { Model } from "../model.js"
import { ModelSelection } from "../model-selection.js"
import { CHEAP, choose } from "../role-selection.js"
import { TierResolver } from "../tier.js"
import { FlagGuidance } from "./flag-guidance.js"

export { CHEAP_ROLES, choose } from "../role-selection.js"
export type { Decision } from "../role-selection.js"

const sameModel = (left: Model.Ref, right: Model.Ref) => ModelSelection.sameRef(left, right)

const refOf = (selection: ConfigModel.Selection) =>
  Model.Ref.make({
    providerID: selection.providerID,
    id: selection.model,
    ...(selection.variant === undefined ? {} : { variant: selection.variant }),
  })

const description =
  "list the configured model presets, or set the active preset in your global config with `/preset <name>`; `/preset off` clears it."

export const Plugin = define({
  id: "opencode.roles",
  effect: Effect.fn("RolesPlugin")(function* (ctx) {
    // Commands run outside the plugin's service scope, so capture the services at construction.
    const flags = yield* Flag.Service
    const config = yield* Config.Service
    const agents = yield* Agent.Service
    const models = yield* Model.Service
    const presets = Effect.fnUntraced(function* () {
      return Config.latest(yield* config.entries(), "presets") ?? {}
    })
    const setPreset = Effect.fnUntraced(function* (patch: Patch) {
      const update = config.update
      if (update === undefined) return false
      return yield* update(patch, { scope: "global" }).pipe(
        Effect.as(true),
        Effect.catch((error) => Effect.logWarning("failed to update active preset", { error }).pipe(Effect.as(false))),
      )
    })

    yield* ctx.session.hook("experimental.model.resolve", (event: SessionHooks["experimental.model.resolve"]) =>
      Effect.gen(function* () {
        // Auxiliary work (title, summary, compaction) keeps the selected model.
        if (event.kind !== "primary") return
        const presetsEnabled = yield* flags.enabled("presets")
        const rosterEnabled = yield* flags.enabled("agent_roster")
        // Configured agent model/tier settings apply even when orchestration flags are off; only preset
        // selection (presets) and the cheap-role small default (agent_roster) stay flag-gated below.
        const agent = yield* agents.get(event.agent)
        const candidateList = agent?.models === undefined ? undefined : ModelSelection.candidates(agent)
        const requested =
          candidateList === undefined ? undefined : ModelSelection.findCandidate(candidateList, event.model)
        const entries = yield* config.entries()
        const active = Config.latest(entries, "preset")
        const decision = choose({
          // A model that differs from the agent's configured one is a per-call or session override; respect it.
          pinned: agent?.model !== undefined && !sameModel(agent.model, event.model),
          agentModel: agent?.model,
          agentTier: agent?.tier,
          ...(agent?.models === undefined ? {} : { agentModels: agent.models }),
          ...(agent?.selection === undefined ? {} : { agentSelection: agent.selection }),
          ...(requested === undefined ? {} : { requested }),
          preset:
            !presetsEnabled || active === undefined
              ? undefined
              : Config.latest(entries, "presets")?.[active]?.[event.agent],
          cheap: rosterEnabled && CHEAP.has(event.agent),
        })
        if (decision === undefined) return
        // An invalid explicit candidate leaves the model unchanged; callers inspect `choose` for the allowed list.
        if ("rejected" in decision) return
        if ("model" in decision) {
          event.model = refOf(decision.model)
          return
        }
        const resolved = yield* TierResolver.resolve({
          tier: decision.tier,
          tiers: Config.latest(entries, "orchestration")?.tiers,
          providerID: event.model.providerID,
          models,
        })
        if (resolved !== undefined) event.model = resolved
      }).pipe(Effect.catch(() => Effect.void)),
    )

    yield* ctx.command.transform((editor) => {
      editor.add({
        name: "preset",
        description,
        execute: (input) =>
          Effect.gen(function* () {
            const post = (text: string) =>
              ctx.session.synthetic({
                sessionID: input.sessionID,
                id: SessionMessage.ID.make(`msg_preset_${input.sessionID}_${Date.now()}`),
                text,
                description: "Preset",
                metadata: { source: "command" },
                resume: false,
              })
            if (!(yield* flags.enabled("presets"))) {
              yield* post(FlagGuidance.disabled("presets", "Preset", "preset"))
              return
            }
            const available = yield* presets()
            const names = Object.keys(available).sort()
            const argument = input.prompt.text.trim()
            const active = Config.latest(yield* config.entries(), "preset")
            if (argument === "") return yield* post(summary(names, active))
            if (argument === "off") {
              if (!(yield* setPreset({ preset: null }))) return yield* post(failed())
              return yield* post(
                ["## Preset", "", "Cleared from your global config. Agents use their configured models and tiers again."].join(
                  "\n",
                ),
              )
            }
            const preset = available[argument]
            if (preset === undefined) return yield* post(unknown(argument, names))
            if (!(yield* setPreset({ preset: argument }))) return yield* post(failed())
            return yield* post(applied(argument, preset))
          }).pipe(Effect.asVoid),
      })
    })
  }),
})

function failed() {
  return ["## Preset", "", "Could not update your configuration, so the active preset was not changed."].join("\n")
}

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
  const activeLabel =
    active === undefined ? "none" : names.includes(active) ? active : `${active} (not configured)`
  return [
    "## Preset",
    "",
    `active: ${activeLabel}`,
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
    `Saved \`${name}\` as the active preset in your global config.`,
    "",
    ...Object.entries(preset)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([agent, choice]) => `- \`${agent}\` → \`${ConfigModel.describe(choice)}\``),
  ].join("\n")
}
