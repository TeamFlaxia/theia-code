export * as CouncilCommandPlugin from "./council-command.js"

import { define } from "@opencode/plugin/effect/plugin"
import { ConfigModel } from "@opencode/schema/config/model"
import { SessionMessage } from "@opencode/schema/session-message"
import { Effect } from "effect"
import { Config } from "../config.js"
import { Flag } from "../flag.js"
import { Generate } from "../generate.js"
import { ask } from "../tool/plugin/council.js"

const description =
  "ask several models the same question and show every answer. Uses the configured fallback chain as the model set; set `fallback` in config, or pass models after the question."

const example = JSON.stringify({ fallback: ["provider/model", "provider/model#variant"] }, null, 2)

const ref = (selection: ConfigModel.Selection) =>
  `${selection.providerID}/${selection.model}${selection.variant === undefined ? "" : `#${selection.variant}`}`

export const Plugin = define({
  id: "opencode.council",
  effect: Effect.fn("CouncilCommandPlugin")(function* (ctx) {
    if (!(yield* Flag.enabled("council"))) return
    // Commands run outside the plugin's service scope, so capture what execute needs at construction.
    const config = yield* Config.Service
    const generate = yield* Generate.Service
    yield* ctx.command.transform((editor) => {
      editor.add({
        name: "council",
        description,
        execute: (input) =>
          Effect.gen(function* () {
            const question = input.prompt.text.trim()
            const post = (text: string) =>
              ctx.session.synthetic({
                sessionID: input.sessionID,
                id: SessionMessage.ID.make(`msg_council_${input.sessionID}_${Date.now()}`),
                text,
                description: "Council",
                resume: false,
              })
            if (question === "") return yield* post("## Council\n\nThis command needs a question to ask every model.")
            const chain = Config.latest(yield* config.entries(), "fallback") ?? []
            // The tool caps a call at five models; the command uses the same cap so a long chain cannot fan out further.
            const models = [...new Set(chain.map(ref))].slice(0, 5)
            if (models.length < 2)
              return yield* post(
                [
                  "## Council",
                  "",
                  "`fallback` needs at least two models before this command can ask several models the same question. Add a chain to your config:",
                  "",
                  "```json",
                  example,
                  "```",
                ].join("\n"),
              )
            const result = yield* ask(generate, question, models)
            return yield* post(["## Council", result.text].join("\n\n"))
          }).pipe(Effect.asVoid),
      })
    })
  }),
})
