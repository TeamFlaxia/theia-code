export * as PresetsPlugin from "./presets.js"

import { define } from "@opencode/plugin/effect/plugin"
import type { SessionHooks } from "@opencode/plugin/effect/session"
import { ConfigModel } from "@opencode/schema/config/model"
import { ConfigPresets } from "@opencode/schema/config/presets"
import { Model } from "@opencode/schema/model"
import { SessionMessage } from "@opencode/schema/session-message"
import { Effect } from "effect"
import { Agent } from "../agent.js"
import { Config } from "../config.js"
import { Flag } from "../flag.js"

/**
 * The model a preset selects for an agent, or `undefined` when the preset does not name that agent.
 *
 * A request already using the preset's model is left alone, so the runner keeps its own model identity.
 * Pure on purpose: `/preset` changes only which preset this returns for, never the agent registry.
 */
export function apply(
  preset: ConfigPresets.Info[string] | undefined,
  agentID: Agent.ID,
  model: Model.Ref,
): Model.Ref | undefined {
  const selection = preset?.[agentID]
  if (selection === undefined) return undefined
  if (selection.providerID === model.providerID && selection.model === model.id && selection.variant === model.variant)
    return undefined
  return Model.Ref.make({
    providerID: selection.providerID,
    id: selection.model,
    ...(selection.variant === undefined ? {} : { variant: selection.variant }),
  })
}

const description =
  "list the configured model presets, or make one active for this process with `/preset <name>`; `/preset off` clears it."

export const Plugin = define({
  id: "opencode.presets",
  effect: Effect.fn("PresetsPlugin")(function* (ctx) {
    if (!(yield* Flag.enabled("presets"))) return
    // Commands run outside the plugin's service scope, so capture the service at construction.
    const config = yield* Config.Service
    const presets = Effect.fnUntraced(function* () {
      return Config.latest(yield* config.entries(), "presets") ?? {}
    })
    // The active preset is per process: it is never persisted and the agent registry is never edited.
    let active: string | undefined

    yield* ctx.session.hook("experimental.model.resolve", (event: SessionHooks["experimental.model.resolve"]) =>
      Effect.gen(function* () {
        // Auxiliary work (title, summary, compaction) keeps the selected model.
        if (event.kind !== "primary") return
        if (active === undefined) return
        const override = apply((yield* presets())[active], event.agent, event.model)
        if (override === undefined) return
        event.model = override
      }).pipe(Effect.catch(() => Effect.void)),
    )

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
              return yield* post(["## Preset", "", "Cleared. Agents use their configured models again."].join("\n"))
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

function ref(selection: ConfigModel.Selection) {
  return `${selection.providerID}/${selection.model}${selection.variant === undefined ? "" : `#${selection.variant}`}`
}

function summary(names: readonly string[], active: string | undefined) {
  if (names.length === 0)
    return [
      "## Preset",
      "",
      "No presets are configured. Add `presets` to your config:",
      "",
      "```json",
      JSON.stringify({ presets: { cheap: { explore: "provider/model" } } }, null, 2),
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
      .map(([agent, selection]) => `- \`${agent}\` → \`${ref(selection)}\``),
  ].join("\n")
}
