import { describe, expect, test } from "bun:test"
import { Media, Message, ToolCallPart, ToolResultPart, type Message as LLMMessage } from "@opencode/ai/effect"
import { estimateMessages, trimKeep, trimToolResults } from "@opencode/core/session/model-request"

const REMOVED =
  "[An earlier tool result was removed to reduce the request size and is no longer visible. Re-run the tool if you need it again.]"

const callPart = (index: number) =>
  ToolCallPart.make({ id: `call_${index}`, name: "read", input: { path: `file_${index}` } })
const toolResult = (index: number) =>
  Message.tool(
    ToolResultPart.make({
      id: `call_${index}`,
      name: "read",
      result: { type: "text", value: `result_${index}` },
    }),
  )
const exchange = (index: number): LLMMessage[] => [Message.assistant(callPart(index)), toolResult(index)]
/** One assistant step with `count` parallel calls, followed by their results. */
const parallel = (count: number, offset = 0): LLMMessage[] => [
  Message.assistant(Array.from({ length: count }, (_, index) => callPart(offset + index))),
  ...Array.from({ length: count }, (_, index) => toolResult(offset + index)),
]

const toolMessages = (messages: ReadonlyArray<LLMMessage>) =>
  messages.filter((message) => message.role === "tool")
const callParts = (messages: ReadonlyArray<LLMMessage>) =>
  messages.flatMap((message) =>
    message.role === "assistant" ? message.content.filter((part) => part.type === "tool-call") : [],
  )

/** Every call still has a result message carrying its id. */
const paired = (messages: ReadonlyArray<LLMMessage>) => {
  const answered = new Set(toolMessages(messages).map((message) => message.content[0]!.id))
  return callParts(messages).every((part) => answered.has(part.id))
}

describe("SessionModelRequest.trimToolResults", () => {
  test("replaces only the results older than the newest 20 and keeps ids, calls and later messages intact", () => {
    const messages = Array.from({ length: 25 }, (_, index) => exchange(index)).flat()
    const originalTools = toolMessages(messages)
    const trimmed = trimToolResults(messages, 20)

    const tools = toolMessages(trimmed)
    expect(tools).toHaveLength(25)
    expect(tools.slice(0, 5).map((message) => message.content[0]!.result)).toEqual(
      Array.from({ length: 5 }, () => ({ type: "text", value: REMOVED })),
    )
    expect(tools.slice(0, 5).map((message) => message.content[0]!.id)).toEqual([
      "call_0",
      "call_1",
      "call_2",
      "call_3",
      "call_4",
    ])
    for (const [index, message] of tools.slice(5).entries()) expect(message).toBe(originalTools[index + 5])
    expect(trimmed.filter((message) => message.role === "assistant")).toEqual(
      messages.filter((message) => message.role === "assistant"),
    )
  })

  test("keeps every call paired with a result", () => {
    const messages = Array.from({ length: 25 }, (_, index) => exchange(index)).flat()
    expect(paired(messages)).toBe(true)
    expect(callParts(messages)).toHaveLength(25)

    const trimmed = trimToolResults(messages, 10)
    expect(callParts(trimmed)).toHaveLength(25)
    expect(toolMessages(trimmed)).toHaveLength(25)
    expect(paired(trimmed)).toBe(true)
  })

  test("returns the same array when there are at most keep results", () => {
    const messages = Array.from({ length: 20 }, (_, index) => exchange(index)).flat()
    expect(trimToolResults(messages, 20)).toBe(messages)
    expect(trimToolResults(messages, 25)).toBe(messages)
  })

  test("leaves user and assistant text messages untouched", () => {
    const user = Message.user("hello")
    const text = Message.assistant("thinking out loud")
    const messages = [user, text, ...exchange(0), ...exchange(1)]
    const trimmed = trimToolResults(messages, 1)
    expect(trimmed[0]).toBe(user)
    expect(trimmed[1]).toBe(text)
  })

  test("keeps every result of the newest step even past the keep count", () => {
    const messages = parallel(12)
    const keep = trimKeep({ context: 200_000, input: 100_000, output: 32_000 }, 160_000)!
    expect(keep).toBe(10)

    const trimmed = trimToolResults(messages, keep)
    expect(trimmed).toBe(messages)
    expect(toolMessages(trimmed)).toHaveLength(12)
    expect(
      toolMessages(trimmed).filter((message) => JSON.stringify(message.content[0]!.result).includes("removed")),
    ).toHaveLength(0)
  })

  test("keeps only the newest step when older results also fill the keep count", () => {
    const messages = [...Array.from({ length: 12 }, (_, index) => exchange(index)).flat(), ...parallel(12, 100)]
    const keep = trimKeep({ context: 200_000, input: 100_000, output: 32_000 }, 160_000)!
    const originalTools = toolMessages(messages)
    const trimmed = trimToolResults(messages, keep)
    const tools = toolMessages(trimmed)

    expect(tools).toHaveLength(24)
    // The cut is still rounded down to a chunk, keeping the two older results the chunk cannot justify removing.
    expect(tools.slice(0, 10).map((message) => message.content[0]!.result)).toEqual(
      Array.from({ length: 10 }, () => ({ type: "text", value: REMOVED })),
    )
    for (const [index, message] of tools.slice(10).entries()) {
      expect(message).toBe(originalTools[index + 10])
      if (index < 2) expect(message.content[0]!.result).toEqual({ type: "text", value: `result_${index + 10}` })
    }
    expect(
      tools.slice(12).filter((message) => JSON.stringify(message.content[0]!.result).includes("removed")),
    ).toHaveLength(0)
  })

  test("trims provider-executed tool results nested in assistant content in chunks", () => {
    const hostedResult = (index: number) =>
      ToolResultPart.make({
        id: `call_${index}`,
        name: "read",
        result: { type: "text", value: `hosted_${index}` },
        providerExecuted: true,
      })
    const hostedExchange = (index: number): LLMMessage[] => [
      Message.assistant([callPart(index), hostedResult(index)]),
    ]
    const messages = Array.from({ length: 26 }, (_, index) => hostedExchange(index)).flat()
    const trimmed = trimToolResults(messages, 20)
    const results = trimmed.flatMap((message) =>
      message.role === "assistant" ? message.content.filter((part) => part.type === "tool-result") : [],
    )
    expect(results).toHaveLength(26)
    expect(results.slice(0, 5).map((part) => part.result)).toEqual(
      Array.from({ length: 5 }, () => ({ type: "text", value: REMOVED })),
    )
    expect(results.slice(0, 5).every((part) => part.providerExecuted === true)).toBe(true)
    expect(results.slice(5).map((part) => part.result)).toEqual(
      Array.from({ length: 21 }, (_, index) => ({ type: "text", value: `hosted_${index + 5}` })),
    )
    expect(callParts(trimmed)).toHaveLength(26)
  })

  test("rounds the cut to a chunk when the newest step alone fills the keep count", () => {
    const messages = [...Array.from({ length: 8 }, (_, index) => exchange(index)).flat(), ...parallel(3, 100)]
    const trimmed = trimToolResults(messages, 2)
    const tools = toolMessages(trimmed)
    expect(tools).toHaveLength(11)
    expect(tools.slice(0, 5).map((message) => message.content[0]!.result)).toEqual(
      Array.from({ length: 5 }, () => ({ type: "text", value: REMOVED })),
    )
    expect(tools.slice(5, 8).map((message) => message.content[0]!.result)).toEqual(
      Array.from({ length: 3 }, (_, index) => ({ type: "text", value: `result_${index + 5}` })),
    )
    expect(tools.slice(8)).toHaveLength(3)
    expect(tools.slice(8).every((message) => !JSON.stringify(message.content[0]!.result).includes("removed"))).toBe(
      true,
    )
  })

  test("advances the trim frontier in chunks, never backward, as new results arrive", () => {
    const messages = Array.from({ length: 60 }, (_, index) => exchange(index)).flat()
    const frontiers: number[] = []
    for (let count = 25; count <= 60; count++) {
      const trimmed = trimToolResults(messages.slice(0, count * 2), 20)
      const removed = toolMessages(trimmed).filter((message) =>
        JSON.stringify(message.content[0]!.result).includes("removed"),
      ).length
      expect(removed).toBe(Math.floor((count - 20) / 5) * 5)
      frontiers.push(removed)
    }
    for (let index = 1; index < frontiers.length; index++) {
      expect(frontiers[index]!).toBeGreaterThanOrEqual(frontiers[index - 1]!)
    }
    const transitions = frontiers.filter((frontier, index) => index > 0 && frontier !== frontiers[index - 1]).length
    // The old sliding window rewrote a new position on every one of the 35 steps.
    expect(transitions).toBe(7)
  })

  test("does not rewrite results that already carry the removal notice when keep drops", () => {
    const messages = Array.from({ length: 40 }, (_, index) => exchange(index)).flat()
    const originalTools = toolMessages(messages)
    const first = trimToolResults(messages, 20)
    const second = trimToolResults(first, 10)
    const firstTools = toolMessages(first)
    const secondTools = toolMessages(second)

    expect(firstTools.slice(0, 20).every((message) => JSON.stringify(message.content[0]!.result).includes("removed")))
      .toBe(true)
    expect(secondTools.slice(0, 20).entries().every(([index, message]) => message === firstTools[index])).toBe(true)
    expect(secondTools.slice(20, 30).map((message) => message.content[0]!.result)).toEqual(
      Array.from({ length: 10 }, () => ({ type: "text", value: REMOVED })),
    )
    for (const [index, message] of secondTools.slice(30).entries()) {
      expect(message).toBe(originalTools[index + 30])
    }
    expect(paired(second)).toBe(true)
  })

  test("keeps the newest keep results intact when the newest step is smaller than keep", () => {
    const messages = [...Array.from({ length: 15 }, (_, index) => exchange(index)).flat(), ...parallel(4, 100)]
    const originalTools = toolMessages(messages)
    const trimmed = trimToolResults(messages, 10)
    const tools = toolMessages(trimmed)

    for (const [index, message] of tools.slice(-10).entries()) {
      expect(message).toBe(originalTools[originalTools.length - 10 + index])
    }
    expect(paired(trimmed)).toBe(true)
  })
})

describe("SessionModelRequest.estimateMessages", () => {
  test("counts media parts with the compaction estimator semantics", () => {
    const image = Message.user({ type: "media", media: Media.base64("aGVsbG8=", "image/png"), filename: "a.png" })
    const pdf = Message.user({ type: "media", media: Media.base64("JVBERg==", "application/pdf"), filename: "a.pdf" })
    const video = Message.user({
      type: "media",
      media: Media.base64("a".repeat(1_000_000), "video/mp4"),
      filename: "a.mp4",
    })
    const audio = Message.user({
      type: "media",
      media: Media.base64("a".repeat(650_000), "audio/mpeg"),
      filename: "a.mp3",
    })
    expect(estimateMessages([image])).toBe(1_500)
    expect(estimateMessages([pdf])).toBe(2_000)
    expect(estimateMessages([video])).toBe(2_000)
    expect(estimateMessages([audio])).toBe(1_000)
  })

  test("counts file payloads nested in tool-result content", () => {
    const result = ToolResultPart.make({
      id: "call_1",
      name: "read",
      result: {
        type: "content",
        value: [
          { type: "text", text: "x".repeat(400) },
          { type: "file", uri: `data:image/png;base64,${"a".repeat(100)}`, mime: "image/png", name: "shot.png" },
          { type: "file", uri: `data:application/pdf;base64,${"a".repeat(100)}`, mime: "application/pdf", name: "doc.pdf" },
        ],
      },
    })
    const message = Message.tool(result)
    const withMedia = estimateMessages([message])
    expect(withMedia).toBeGreaterThanOrEqual(100 + 1_500 + 2_000)
    const textOnly = Message.tool(
      ToolResultPart.make({
        id: "call_1",
        name: "read",
        result: { type: "content", value: [{ type: "text", text: "x".repeat(400) }] },
      }),
    )
    expect(withMedia - estimateMessages([textOnly])).toBe(3_500)
  })
})

describe("SessionModelRequest.trimKeep", () => {
  const limit = { context: 200_000, input: 100_000, output: 32_000 }

  test("keeps 20 at half the window and 10 past four fifths", () => {
    expect(trimKeep(limit, 49_000)).toBeUndefined()
    expect(trimKeep(limit, 50_000)).toBe(20)
    expect(trimKeep(limit, 79_000)).toBe(20)
    expect(trimKeep(limit, 80_000)).toBe(10)
    expect(trimKeep(limit, 95_000)).toBe(10)
  })

  test("keeps everything below half the window", () => {
    expect(trimKeep(limit, 0)).toBeUndefined()
    expect(trimKeep(limit, 40_000)).toBeUndefined()
  })

  test("falls back to the context window when input is unset", () => {
    expect(trimKeep({ context: 100_000, output: 32_000 }, 50_000)).toBe(20)
    expect(trimKeep({ context: 100_000, output: 32_000 }, 80_000)).toBe(10)
  })

  test("keeps everything when the model has no usable window", () => {
    expect(trimKeep({ context: 0, output: 32_000 }, 10_000)).toBeUndefined()
  })
})
