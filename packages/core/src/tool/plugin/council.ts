export * as CouncilTool from "./council.js"

import type { Context } from "@opencode/plugin/effect/plugin"
import { Tool } from "@opencode/schema/tool"
import { Model } from "@opencode/schema/model"
import { Effect, Schema } from "effect"
import { Config } from "../../config.js"
import { Flag } from "../../flag.js"
import { Generate } from "../../generate.js"
import { FlagGuidance } from "../../plugin/flag-guidance.js"

export const name = "council"

const description = [
  "Ask several models the same question in parallel and return each independent answer. This does not vote or decide; the caller compares the answers. Call this only when the user explicitly asks for multiple opinions or a second opinion; it costs one request per model.",
  "Set `synthesize: true` to add one reconciling call that names where the answers agree, where they conflict, and a single recommended answer.",
  "Pass `context` with relevant files, diffs, or history snippets to append to every model prompt; the tool does not load session history.",
  "Experimental: available only when the council flag is enabled.",
].join(" ")

export const MAX_CONTEXT = 20_000

export const Input = Schema.Struct({
  prompt: Schema.String.annotate({ description: "The question to ask every model" }),
  context: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(MAX_CONTEXT))).annotate({
    description: `Optional bounded context (relevant files, diffs, or history snippets, up to ${MAX_CONTEXT} characters) appended to every model prompt and the synthesis prompt. The tool does not load session history.`,
  }),
  models: Schema.Array(Schema.String).check(Schema.isMinLength(2), Schema.isMaxLength(5)).annotate({
    description: "2 to 5 model refs written as providerID/modelID or providerID/modelID#variant",
  }),
  synthesize: Schema.optionalKey(Schema.Boolean).annotate({
    description:
      "Add one reconciling call that turns the answers into a single recommended answer. Defaults to false so a plain council costs no extra request.",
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
  synthesis: Schema.optionalKey(Schema.String).annotate({
    description: "The reconciled answer, present only when synthesis was requested and at least two models answered",
  }),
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

const trimmedContext = (context?: string) => {
  const trimmed = context?.trim()
  return trimmed === undefined || trimmed === "" ? undefined : trimmed
}

const withContext = (prompt: string, context?: string) => {
  const trimmed = trimmedContext(context)
  return trimmed === undefined ? prompt : [prompt, "", "## Context", trimmed].join("\n")
}

const synthesisPrompt = (prompt: string, answers: readonly Answer[], context?: string) => {
  const trimmed = trimmedContext(context)
  return [
    "Several models answered the same question. Reconcile their answers for the reader:",
    "1. State where they agree.",
    "2. State where they conflict, naming the models involved.",
    "3. Give one recommended answer.",
    "",
    ...(trimmed === undefined ? [] : ["## Context", trimmed, ""]),
    "## Question",
    prompt,
    "",
    "## Answers",
    answers.map((answer) => [`### ${answer.model}`, answer.text].join("\n")).join("\n\n"),
  ].join("\n")
}

/**
 * Reconcile the answers with one extra request. A council without two successful answers has nothing to reconcile,
 * and a failed reconciling call returns the answers alone rather than failing the tool.
 */
export const synthesize = (
  generate: TextGenerator,
  prompt: string,
  answers: readonly Answer[],
  model: string,
  context?: string,
) => {
  const answered = answers.filter((answer) => answer.ok)
  if (answered.length < 2) return Effect.succeed("")
  return Effect.try({
    try: () => Model.Ref.parse(model),
    catch: () => ({ message: `invalid model ref: ${model}` }),
  }).pipe(
    Effect.flatMap((ref) => generate.text({ prompt: synthesisPrompt(prompt, answered, context), model: ref })),
    Effect.match({ onFailure: () => "", onSuccess: (text) => text }),
  )
}

/**
 * Fan one prompt out to every model and format the sectioned report both the tool and the
 * `/council` command show. Repeated refs collapse so one model never answers twice.
 * An optional synthesizer ref adds one reconciling call under a `## Synthesis` heading.
 */
export const ask = (
  generate: TextGenerator,
  prompt: string,
  models: readonly string[],
  synthesizer?: string,
  context?: string,
) =>
  Effect.gen(function* () {
    const modelPrompt = withContext(prompt, context)
    const answers = yield* Effect.forEach([...new Set(models)], (model) => askOne(generate, modelPrompt, model), {
      concurrency: "unbounded",
    })
    const synthesis =
      synthesizer === undefined ? "" : yield* synthesize(generate, prompt, answers, synthesizer, context)
    return {
      answers,
      synthesis,
      text: [
        answers
          .map((answer) => [`## ${answer.model}`, `${answer.ok ? "ok" : "error"}: ${answer.text}`].join("\n"))
          .join("\n\n"),
        ...(synthesis === "" ? [] : [`## Synthesis\n\n${synthesis}`]),
      ].join("\n\n"),
    }
  })

export const create = (
  generate: TextGenerator,
  options: {
    readonly synthesizer?: string
    readonly check?: () => Effect.Effect<boolean>
  } = {},
) => ({
  name,
  options: { codemode: false },
  description,
  input: Input,
  output: Output,
  execute: (input: Schema.Schema.Type<typeof Input>) => {
    const synthesizer = input.synthesize === true ? (options.synthesizer ?? input.models[0]) : undefined
    const run = ask(generate, input.prompt, input.models, synthesizer, input.context).pipe(
      Effect.map((result) => ({
        output: {
          answers: result.answers,
          ...(result.synthesis === "" ? {} : { synthesis: result.synthesis }),
        },
        content: [{ type: "text" as const, text: result.text }],
        metadata: { count: result.answers.length },
      })),
    )
    if (options.check === undefined) return run
    return options.check().pipe(
      Effect.flatMap((enabled) =>
        enabled
          ? run
          : Effect.fail(new Tool.Error({ message: FlagGuidance.disabled("council", "Council", "council") })),
      ),
    )
  },
})

type Editor = { readonly add: (tool: ReturnType<typeof create>) => void }

export const register = (
  editor: Editor,
  options: {
    readonly enabled: boolean
    readonly generate: TextGenerator
    readonly synthesizer?: string
    readonly check?: () => Effect.Effect<boolean>
  },
) => {
  if (!options.enabled) return
  editor.add(
    create(options.generate, {
      ...(options.synthesizer === undefined ? {} : { synthesizer: options.synthesizer }),
      ...(options.check === undefined ? {} : { check: options.check }),
    }),
  )
}

export const Plugin = {
  id: "opencode.tool.council",
  effect: Effect.fn("CouncilTool.Plugin")(function* (ctx: Context) {
    const generate = yield* Generate.Service
    const flag = yield* Flag.Service
    const config = yield* Config.Service
    const council = Config.latest(yield* config.entries(), "council")
    const synthesizer =
      council?.synthesizer === undefined
        ? undefined
        : `${council.synthesizer.providerID}/${council.synthesizer.model}${
            council.synthesizer.variant === undefined ? "" : `#${council.synthesizer.variant}`
          }`
    yield* ctx.tool
      .transform((editor) =>
        register(
          { add: (tool) => editor.add(tool) },
          {
            enabled: true,
            generate,
            check: () => flag.enabled("council"),
            ...(synthesizer === undefined ? {} : { synthesizer }),
          },
        ),
      )
      .pipe(Effect.orDie)
  }),
}
