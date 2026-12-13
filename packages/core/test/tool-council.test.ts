import { describe, expect, test } from "bun:test"
import { Model } from "@opencode/schema/model"
import { Effect, Option, Schema } from "effect"
import { CouncilTool } from "../src/tool/plugin/council.js"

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

const execute = (generate: CouncilTool.TextGenerator, input: Schema.Schema.Type<typeof CouncilTool.Input>) =>
  Effect.runPromise(CouncilTool.create(generate).execute(input))

describe("council tool", () => {
  test("registers as council and its input accepts a prompt with two model refs", () => {
    const { added, editor: target } = editor()
    const { generate } = stub()
    CouncilTool.register(target, { enabled: true, generate })

    expect(added.map((tool) => tool.name)).toEqual(["council"])
    expect(Option.isSome(Schema.decodeUnknownOption(CouncilTool.Input)({ prompt: "Why?", models: ["test/a", "test/b"] }))).toBe(
      true,
    )
    expect(added[0].description).toContain("costs one request per model")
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
})
