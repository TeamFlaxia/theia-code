export * as CouncilTool from "./council.js"

import type { Context } from "@opencode/plugin/effect/plugin"
import { Model } from "@opencode/schema/model"
import { Effect, Schema } from "effect"
import { Flag } from "../../flag.js"
import { Generate } from "../../generate.js"

export const name = "council"

const description = [
  "Ask several models the same question in parallel and return each answer. Call this only when the user explicitly asks for multiple opinions, a second opinion, or a vote; it costs one request per model.",
  "Experimental: available only when the council flag is enabled.",
].join(" ")

export const Input = Schema.Struct({
  prompt: Schema.String.annotate({ description: "The question to ask every model" }),
  models: Schema.Array(Schema.String)
    .check(Schema.isMinLength(2), Schema.isMaxLength(5))
    .annotate({
      description: "2 to 5 model refs written as providerID/modelID or providerID/modelID#variant",
    }),
})

export const Output = Schema.Struct({
  answers: Schema.Array(
    Schema.Struct({
      model: Schema.String.annotate({ description: "The model ref as requested" }),
      ok: Schema.Boolean.annotate({ description: "Whether the model answered" }),
      text: Schema.String.annotate({ description: "The answer, or the error message when the call failed" }),
    }),
  ).annotate({ description: "One answer per unique requested model, in request order" }),
})

type Answer = Schema.Schema.Type<typeof Output>["answers"][number]

/** The one-shot text call the tool fans out; `Generate.Interface` satisfies it. */
export type TextGenerator = {
  readonly text: (input: {
    readonly prompt: string
    readonly model: Model.Ref
  }) => Effect.Effect<string, { readonly message: string }>
}

// One model never fails the call: an unparseable ref or a failed request becomes an answer that reports the problem.
const askOne = Effect.fnUntraced(function* (generate: TextGenerator, prompt: string, model: string) {
  return yield* Effect.try({
    try: () => Model.Ref.parse(model),
    catch: () => `invalid model ref: ${model}`,
  }).pipe(
    Effect.matchEffect({
      onFailure: (text) => Effect.succeed({ model, ok: false, text } satisfies Answer),
      onSuccess: (ref) =>
        generate.text({ prompt, model: ref }).pipe(
          Effect.match({
            onFailure: (error) => ({ model, ok: false, text: error.message }) satisfies Answer,
            onSuccess: (text) => ({ model, ok: true, text }) satisfies Answer,
          }),
        ),
    }),
  )
})

/**
 * Fan one prompt out to every model and format the sectioned report both the tool and the
 * `/council` command show. Repeated refs collapse so one model never answers twice.
 */
export const ask = (generate: TextGenerator, prompt: string, models: readonly string[]) =>
  Effect.gen(function* () {
    const answers = yield* Effect.forEach([...new Set(models)], (model) => askOne(generate, prompt, model), {
      concurrency: "unbounded",
    })
    return {
      answers,
      text: answers
        .map((answer) => [`## ${answer.model}`, `${answer.ok ? "ok" : "error"}: ${answer.text}`].join("\n"))
        .join("\n\n"),
    }
  })

export const create = (generate: TextGenerator) => ({
  name,
  options: { codemode: false },
  description,
  input: Input,
  output: Output,
  execute: (input: Schema.Schema.Type<typeof Input>) =>
    ask(generate, input.prompt, input.models).pipe(
      Effect.map((result) => ({
        output: { answers: result.answers },
        content: [{ type: "text" as const, text: result.text }],
        metadata: { count: result.answers.length },
      })),
    ),
})

type Editor = { readonly add: (tool: ReturnType<typeof create>) => void }

export const register = (editor: Editor, options: { readonly enabled: boolean; readonly generate: TextGenerator }) => {
  if (!options.enabled) return
  editor.add(create(options.generate))
}

export const Plugin = {
  id: "opencode.tool.council",
  effect: Effect.fn("CouncilTool.Plugin")(function* (ctx: Context) {
    const generate = yield* Generate.Service
    const flag = yield* Flag.Service
    yield* ctx.tool
      .transform((editor) =>
        register({ add: (tool) => editor.add(tool) }, { enabled: flag.current().council.enabled, generate }),
      )
      .pipe(Effect.orDie)
  }),
}
