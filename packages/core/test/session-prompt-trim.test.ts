import { describe, expect, test } from "bun:test"
import { Message, ToolCallPart, ToolResultPart, type Message as LLMMessage } from "@opencode/ai/effect"
import { trimKeep, trimToolResults } from "@opencode/core/session/model-request"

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
    expect(tools.slice(0, 12).map((message) => message.content[0]!.result)).toEqual(
      Array.from({ length: 12 }, () => ({ type: "text", value: REMOVED })),
    )
    for (const [index, message] of tools.slice(12).entries()) expect(message).toBe(originalTools[index + 12])
    expect(
      tools.slice(12).filter((message) => JSON.stringify(message.content[0]!.result).includes("removed")),
    ).toHaveLength(0)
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
