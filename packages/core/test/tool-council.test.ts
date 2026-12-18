import { describe, expect, test } from "bun:test"
import { Config } from "@opencode/core/config"
import { Flag } from "@opencode/core/flag"
import { Generate } from "@opencode/core/generate"
import { Model } from "@opencode/schema/model"
import { Effect, Option, Schema } from "effect"
import { CouncilTool } from "../src/tool/plugin/council.js"
import { it } from "./lib/effect"
import { host } from "./plugin/host"
import { withLiveFlags } from "./plugin/live-flags"

// `Model.Ref` may stay a string or parse into a struct, so the stub compares its serialized form instead of its shape.
const refText = (model: unknown) => (typeof model === "string" ? model : JSON.stringify(model))

const failing = (model: unknown) => {
  const text = refText(model)
  return text.includes("test/b") || (text.includes('"test"') && text.includes('"b"'))
}

const stub = () => {
  const calls: Array<{ readonly prompt: string; readonly model?: unknown }> = []
  const generate: CouncilTool.TextGenerator = {
    text: (input) => {
      calls.push(input)
      return failing(input.model)
        ? Effect.fail({ message: "provider rejected the request" })
        : Effect.succeed(`answer from ${refText(input.model)}`)
    },
  }
  return { generate, calls }
}

const editor = () => {
  const added: Array<ReturnType<typeof CouncilTool.create>> = []
  return { added, editor: { add: (tool: ReturnType<typeof CouncilTool.create>) => added.push(tool) } }
}

const execute = (
  generate: CouncilTool.TextGenerator,
  input: Schema.Schema.Type<typeof CouncilTool.Input>,
  options?: { readonly synthesizer?: string },
) => Effect.runPromise(CouncilTool.create(generate, options).execute(input))

describe("council tool", () => {
  test("registers as council and its input accepts a prompt with two model refs", () => {
    const { added, editor: target } = editor()
    const { generate } = stub()
    CouncilTool.register(target, { enabled: true, generate })

    expect(added.map((tool) => tool.name)).toEqual(["council"])
    expect(
      Option.isSome(Schema.decodeUnknownOption(CouncilTool.Input)({ prompt: "Why?", models: ["test/a", "test/b"] })),
    ).toBe(true)
    expect(added[0].description).toContain("costs one request per model")
    expect(added[0].description).not.toContain("or a vote")
    expect(added[0].description).toContain("does not vote")
    expect(added[0].description).toContain("context")
  })

  test("the input schema bounds optional context length", () => {
    const accepts = (context: string) =>
      Option.isSome(
        Schema.decodeUnknownOption(CouncilTool.Input)({
          prompt: "Why?",
          context,
          models: ["test/a", "test/b"],
        }),
      )

    expect(accepts("x")).toBe(true)
    expect(accepts("x".repeat(CouncilTool.MAX_CONTEXT))).toBe(true)
    expect(accepts("x".repeat(CouncilTool.MAX_CONTEXT + 1))).toBe(false)
  })

  test("the input schema accepts 2 to 5 models and rejects fewer or more", () => {
    const decodes = (count: number) =>
      Option.isSome(
        Schema.decodeUnknownOption(CouncilTool.Input)({
          prompt: "Why?",
          models: Array.from({ length: count }, (_, index) => `test/${index}`),
        }),
      )

    expect([decodes(2), decodes(5)]).toEqual([true, true])
    expect([decodes(1), decodes(6)]).toEqual([false, false])
  })

  test("asks each distinct model once and drops repeats while keeping request order", async () => {
    const { generate, calls } = stub()
    const result = await execute(generate, { prompt: "Why?", models: ["test/a", "test/a", "test/b"] })

    expect(calls.map((call) => refText(call.model))).toEqual(
      ["test/a", "test/b"].map((model) => refText(Model.Ref.parse(model))),
    )
    expect(result.output.answers.map((answer) => answer.model)).toEqual(["test/a", "test/b"])
    expect(result.metadata).toEqual({ count: 2 })
  })

  test("asks every model once and keeps one answer per model in request order", async () => {
    const { generate, calls } = stub()
    const result = await execute(generate, { prompt: "Why?", models: ["test/c", "test/a"] })

    expect(calls).toHaveLength(2)
    expect(calls.map((call) => call.prompt)).toEqual(["Why?", "Why?"])
    expect(result.output.answers.map((answer) => answer.model)).toEqual(["test/c", "test/a"])
    expect(result.output.answers.map((answer) => answer.ok)).toEqual([true, true])
    expect(result.output.answers[0].text).toContain("answer")
    expect(result.metadata).toEqual({ count: 2 })
    expect(Option.isSome(Schema.decodeUnknownOption(CouncilTool.Output)(result.output))).toBe(true)
  })

  test("a failing model reports its error and keeps the other answers", async () => {
    const { generate } = stub()
    const result = await execute(generate, { prompt: "Why?", models: ["test/a", "test/b"] })

    expect(result.output.answers.map((answer) => answer.model)).toEqual(["test/a", "test/b"])
    expect(result.output.answers[0]).toMatchObject({ ok: true })
    expect(result.output.answers[1]).toEqual({ model: "test/b", ok: false, text: "provider rejected the request" })
  })

  test("appends context to every model prompt and the synthesis prompt", async () => {
    const { generate, calls } = stub()
    const result = await execute(generate, {
      prompt: "Why?",
      context: "diff:\n+const x = 1",
      models: ["test/c", "test/a"],
      synthesize: true,
    })

    expect(calls).toHaveLength(3)
    for (const call of calls.slice(0, 2)) {
      expect(call.prompt).toContain("Why?")
      expect(call.prompt).toContain("## Context")
      expect(call.prompt).toContain("+const x = 1")
    }
    expect(calls[2].prompt).toContain("## Context")
    expect(calls[2].prompt).toContain("+const x = 1")
    expect(calls[2].prompt).toContain("## Question")
    expect(result.output.answers).toHaveLength(2)
    expect(result.output.synthesis).toBeDefined()
  })

  test("ignores an empty or whitespace-only context", async () => {
    const { generate, calls } = stub()
    await execute(generate, { prompt: "Why?", context: "  \n ", models: ["test/c", "test/a"] })

    expect(calls.map((call) => call.prompt)).toEqual(["Why?", "Why?"])
  })

  test("synthesize: true spends one extra call and reports a Synthesis section", async () => {
    const { generate, calls } = stub()
    const result = await execute(generate, { prompt: "Why?", models: ["test/c", "test/a"], synthesize: true })

    expect(calls).toHaveLength(3)
    expect(calls[2].prompt).toContain("## Answers")
    expect(calls[2].prompt).toContain("answer from")
    expect(result.output.synthesis).toBe("answer from " + refText(Model.Ref.parse("test/c")))
    expect(result.output.answers).toHaveLength(2)
    expect(result.content[0]).toMatchObject({ type: "text", text: expect.stringContaining("## Synthesis") })
    expect(Option.isSome(Schema.decodeUnknownOption(CouncilTool.Output)(result.output))).toBe(true)
  })

  test("without synthesize the tool makes no extra call", async () => {
    const { generate, calls } = stub()
    const result = await execute(generate, { prompt: "Why?", models: ["test/c", "test/a"] })

    expect(calls).toHaveLength(2)
    expect(result.output.synthesis).toBeUndefined()
    expect(result.content.some((part) => JSON.stringify(part).includes("## Synthesis"))).toBe(false)
  })

  test("synthesis is skipped when fewer than two models answer", async () => {
    const { generate, calls } = stub()
    const result = await execute(generate, { prompt: "Why?", models: ["test/a", "test/b"], synthesize: true })

    expect(calls).toHaveLength(2)
    expect(result.output.synthesis).toBeUndefined()
  })

  test("a configured synthesizer reconciles instead of the first model", async () => {
    const { generate, calls } = stub()
    const result = await execute(
      generate,
      { prompt: "Why?", models: ["test/c", "test/a"], synthesize: true },
      { synthesizer: "test/s" },
    )

    expect(calls).toHaveLength(3)
    expect(refText(calls[2].model)).toBe(refText(Model.Ref.parse("test/s")))
    expect(result.output.synthesis).toContain(refText(Model.Ref.parse("test/s")))
  })

  test("a failed synthesis keeps the answers", async () => {
    const failingSynthesis: CouncilTool.TextGenerator = {
      text: (input) =>
        refText(input.model) === refText(Model.Ref.parse("test/s"))
          ? Effect.fail({ message: "synthesizer unavailable" })
          : Effect.succeed("answer"),
    }
    const result = await execute(
      failingSynthesis,
      { prompt: "Why?", models: ["test/a", "test/b"], synthesize: true },
      { synthesizer: "test/s" },
    )

    expect(result.output.answers).toHaveLength(2)
    expect(result.output.synthesis).toBeUndefined()
    expect(result.content.some((part) => JSON.stringify(part).includes("## Synthesis"))).toBe(false)
  })

  test("an unparseable model ref is reported instead of failing the call", async () => {
    const { generate, calls } = stub()
    const result = await execute(generate, { prompt: "Why?", models: ["test/a", "not a ref"] })

    expect(calls).toHaveLength(1)
    expect(result.output.answers[0]).toMatchObject({ model: "test/a", ok: true })
    expect(result.output.answers[1]).toMatchObject({ model: "not a ref", ok: false })
    expect(result.output.answers[1].text).toContain("invalid model ref")
  })

  test("the tool is not registered when the council flag is off", () => {
    const { added, editor: target } = editor()
    const { generate } = stub()
    CouncilTool.register(target, { enabled: false, generate })

    expect(added).toEqual([])
  })

  test("register adds the tool when enabled", () => {
    const { added, editor: target } = editor()
    const { generate } = stub()
    CouncilTool.register(target, { enabled: true, generate })

    expect(added.map((tool) => tool.name)).toEqual(["council"])
    expect(added[0]?.input).toBe(CouncilTool.Input)
  })

  it.effect("Plugin registers the tool regardless of the flag and gates execution live", () =>
    Effect.gen(function* () {
      type AddedTool = {
        readonly name: string
        readonly execute: (
          input: { readonly prompt: string; readonly models: readonly string[] },
          context: never,
        ) => Effect.Effect<{ readonly content?: unknown }, { readonly message: string }>
      }
      const mount = (generate = stub().generate) =>
        Effect.gen(function* () {
          const added: AddedTool[] = []
          yield* CouncilTool.Plugin.effect(
            host({
              tool: {
                list: () => Effect.die("unused tool.list"),
                transform: (callback) => {
                  callback({
                    list: () => [],
                    get: () => undefined,
                    namespace: () => {},
                    update: () => {},
                    remove: () => {},
                    add: (tool) => void added.push(tool as unknown as AddedTool),
                  })
                  return Effect.succeed({ dispose: Effect.void })
                },
                reload: () => Effect.die("unused tool.reload"),
                hook: () => Effect.die("unused tool.hook"),
              },
            }),
          ).pipe(Effect.provideService(Generate.Service, generate as unknown as Generate.Interface))
          return added
        })
      const registered = (overrides: string) =>
        mount().pipe(Effect.provide(Flag.testLayer([], { overrides })))
      const input = { prompt: "Why?", models: ["test/a", "test/b"] }

      const off = yield* registered("-council")
      expect(off.map((tool) => tool.name)).toEqual(["council"])
      const disabled = off[0]
      if (!disabled) return yield* Effect.die("council tool was not registered")
      const error = yield* Effect.flip(disabled.execute(input, {} as never))
      expect(error.message).toContain("council")
      expect(error.message).toContain("OPENCODE_FLAGS=council")

      const on = yield* registered("council")
      expect(on).toHaveLength(1)
    }),
  )

  it.effect("enables the council tool after a config update without rebuilding the plugin", () =>
    withLiveFlags([], {}, ({ setEntries }) =>
      Effect.gen(function* () {
        type AddedTool = {
          readonly name: string
          readonly execute: (
            input: { readonly prompt: string; readonly models: readonly string[] },
            context: never,
          ) => Effect.Effect<unknown, { readonly message: string }>
        }
        const { generate, calls } = stub()
        const added: AddedTool[] = []
        yield* CouncilTool.Plugin.effect(
          host({
            tool: {
              list: () => Effect.die("unused tool.list"),
              transform: (callback) => {
                callback({
                  list: () => [],
                  get: () => undefined,
                  namespace: () => {},
                  update: () => {},
                  remove: () => {},
                  add: (tool) => void added.push(tool as unknown as AddedTool),
                })
                return Effect.succeed({ dispose: Effect.void })
              },
              reload: () => Effect.die("unused tool.reload"),
              hook: () => Effect.die("unused tool.hook"),
            },
          }),
        ).pipe(Effect.provideService(Generate.Service, generate as unknown as Generate.Interface))
        const tool = added[0]
        if (!tool) return yield* Effect.die("council tool was not registered")
        const input = { prompt: "Why?", models: ["test/a", "test/b"] }
        const error = yield* Effect.flip(tool.execute(input, {} as never))
        expect(error.message).toContain("council")
        const document = Config.parseInline(JSON.stringify({ experimental: { council: true } }))
        yield* setEntries([Option.getOrThrow(document)])
        yield* tool.execute(input, {} as never)
        expect(calls).toHaveLength(2)
      }),
    ),
  )
})
