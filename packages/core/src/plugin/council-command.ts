export * as CouncilCommandPlugin from "./council-command.js"

import { define } from "@opencode/plugin/effect/plugin"
import { ConfigModel } from "@opencode/schema/config/model"
import { SessionMessage } from "@opencode/schema/session-message"
import { Effect } from "effect"
import { Config } from "../config.js"
import { Flag } from "../flag.js"
import { Generate } from "../generate.js"
import { ask } from "../tool/plugin/council.js"
import { FlagGuidance } from "./flag-guidance.js"

const description =
  "ask several models the same question and show every answer, reconciled into one recommendation when `council.synthesizer` is set. Uses `council.models` as the model set; pass models after the question to override it."

const example = JSON.stringify(
  { council: { models: ["provider/model", "provider/model#variant"], synthesizer: "provider/model" } },
  null,
  2,
)

const ref = (selection: ConfigModel.Selection) =>
  `${selection.providerID}/${selection.model}${selection.variant === undefined ? "" : `#${selection.variant}`}`

export const Plugin = define({
  id: "opencode.council",
  effect: Effect.fn("CouncilCommandPlugin")(function* (ctx) {
    // Commands run outside the plugin's service scope, so capture what execute needs at construction.
    const flags = yield* Flag.Service
    const config = yield* Config.Service
    const generate = yield* Generate.Service
    yield* ctx.command.transform((editor) => {
      editor.add({
        name: "council",
        description,
        execute: (input) =>
          Effect.gen(function* () {
            const post = (text: string) =>
              ctx.session.synthetic({
                sessionID: input.sessionID,
                id: SessionMessage.ID.make(`msg_council_${input.sessionID}_${Date.now()}`),
                text,
                description: "Council",
                metadata: { source: "command" },
                resume: false,
              })
            if (!(yield* flags.enabled("council"))) {
              yield* post(FlagGuidance.disabled("council", "Council", "council"))
              return
            }
            const question = input.prompt.text.trim()
            if (question === "") return yield* post("## Council\n\nThis command needs a question to ask every model.")
            const entries = yield* config.entries()
            const council = Config.latest(entries, "council")
            const configured = (council?.models ?? []).map(ref)
            // `council.models` is a deliberate comparison set; `fallback` is a failure chain and only stands in when
            // no comparison set is configured, so a provider outage does not silently change who is on the council.
            const fallback = (Config.latest(entries, "fallback") ?? []).map(ref)
            // The tool caps a call at five models; the command uses the same cap so a long list cannot fan out further.
            const models = [...new Set(configured.length > 0 ? configured : fallback)].slice(0, 5)
            if (models.length < 2)
              return yield* post(
                [
                  "## Council",
                  "",
                  "`council.models` needs at least two models before this command can ask several models the same question. Add a model set to your config:",
                  "",
                  "```json",
                  example,
                  "```",
                ].join("\n"),
              )
            const synthesizer = council?.synthesizer === undefined ? undefined : ref(council.synthesizer)
            const result = yield* ask(generate, question, models, synthesizer)
            return yield* post(["## Council", result.text].join("\n\n"))
          }).pipe(Effect.asVoid),
      })
    })
  }),
})
