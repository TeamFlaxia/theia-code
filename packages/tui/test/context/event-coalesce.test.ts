import { expect, test } from "bun:test"
import type { OpenCodeEvent } from "@opencode/client"
import type { createData } from "@opencode/client/solid"
import { createCoalescedEventSource } from "../../src/context/data"

type EventSource = Parameters<typeof createData>[0]["event"]
type EventEnvelope = Parameters<Parameters<EventSource["listen"]>[0]>[0]
type OpenCodeEventMap = { [Type in OpenCodeEvent["type"]]: Extract<OpenCodeEvent, { type: Type }> }

function createSource() {
  const typeHandlers = new Map<OpenCodeEvent["type"], Set<(event: OpenCodeEvent) => void>>()
  const listeners = new Set<(event: EventEnvelope) => void>()
  function on<Type extends OpenCodeEvent["type"]>(type: Type, handler: (event: OpenCodeEventMap[Type]) => void) {
    let set = typeHandlers.get(type)
    if (!set) {
      set = new Set()
      typeHandlers.set(type, set)
    }
    const listener = (event: OpenCodeEvent) => {
      if (event.type === type) handler(event as OpenCodeEventMap[Type])
    }
    set.add(listener)
    return () => {
      set.delete(listener)
    }
  }
  function listen(handler: (event: EventEnvelope) => void) {
    listeners.add(handler)
    return () => {
      listeners.delete(handler)
    }
  }
  const source: EventSource = { on, listen }
  return {
    source,
    emit(event: OpenCodeEvent) {
      for (const listener of [...listeners]) listener({ name: event.type, details: event })
      for (const listener of [...(typeHandlers.get(event.type) ?? [])]) listener(event)
    },
  }
}

const textDelta = (messageID: string, delta: string, ordinal = 0): OpenCodeEvent => ({
  id: "evt_delta",
  created: 1,
  type: "session.text.delta",
  data: { sessionID: "ses_test", assistantMessageID: messageID, ordinal, delta },
})

const textEnded = (messageID: string, text: string, ordinal = 0): OpenCodeEvent => ({
  id: "evt_ended",
  created: 2,
  type: "session.text.ended",
  durable: { aggregateID: "ses_test", seq: 2, version: 1 },
  data: { sessionID: "ses_test", assistantMessageID: messageID, ordinal, text },
})

const reasoningDelta = (messageID: string, delta: string, ordinal = 0): OpenCodeEvent => ({
  id: "evt_reasoning",
  created: 1,
  type: "session.reasoning.delta",
  data: { sessionID: "ses_test", assistantMessageID: messageID, ordinal, delta },
})

const toolDelta = (messageID: string, id: string, delta: string): OpenCodeEvent => ({
  id: "evt_tool",
  created: 1,
  type: "session.tool.input.delta",
  data: { sessionID: "ses_test", assistantMessageID: messageID, id, delta },
})

const compactionDelta = (text: string): OpenCodeEvent => ({
  id: "evt_compaction",
  created: 1,
  type: "session.compaction.delta",
  data: { sessionID: "ses_test", text },
})

test("coalesces streaming deltas into one trailing event per target and flushes before other events", () => {
  const raw = createSource()
  const coalesced = createCoalescedEventSource(raw.source)
  const deltas: string[] = []
  const ended: string[] = []
  const heard: OpenCodeEvent["type"][] = []
  coalesced.on("session.text.delta", (event) => deltas.push(event.data.delta))
  coalesced.on("session.text.ended", (event) => ended.push(event.data.text))
  coalesced.listen(({ details }) => heard.push(details.type))

  raw.emit(textDelta("msg_1", "Hel"))
  raw.emit(textDelta("msg_1", "lo"))
  raw.emit(textDelta("msg_1", "!", 1))
  expect(deltas).toEqual([])

  // A non-delta event is a barrier: pending deltas publish in order before it.
  raw.emit(textEnded("msg_1", "Hello!"))
  expect(deltas).toEqual(["Hello", "!"])
  expect(ended).toEqual(["Hello!"])
  expect(heard).toEqual(["session.text.delta", "session.text.delta", "session.text.ended"])
  coalesced.dispose()
})

test("keeps deltas for distinct targets separate across reasoning, tool and compaction streams", () => {
  const raw = createSource()
  const coalesced = createCoalescedEventSource(raw.source)
  const seen: OpenCodeEvent[] = []
  coalesced.listen(({ details }) => seen.push(details))

  raw.emit(textDelta("msg_1", "a"))
  raw.emit(reasoningDelta("msg_1", "r"))
  raw.emit(toolDelta("msg_1", "call_1", "{"))
  raw.emit(toolDelta("msg_1", "call_2", "["))
  raw.emit(compactionDelta("sum"))
  raw.emit(textDelta("msg_1", "b"))
  raw.emit(reasoningDelta("msg_1", "s"))
  raw.emit(toolDelta("msg_1", "call_1", "}"))
  raw.emit(compactionDelta("mary"))
  coalesced.flush()

  expect(
    seen.map((event) =>
      event.type === "session.compaction.delta"
        ? event.data.text
        : event.type === "session.tool.input.delta"
          ? `${event.data.id}:${event.data.delta}`
          : event.type === "session.reasoning.delta"
            ? `reasoning:${event.data.delta}`
            : event.type === "session.text.delta"
              ? `text:${event.data.delta}`
              : event.type,
    ),
  ).toEqual(["text:ab", "reasoning:rs", "call_1:{}", "call_2:[", "summary"])
  coalesced.dispose()
})

test("dispose drops pending deltas and removes source subscriptions", () => {
  const raw = createSource()
  const coalesced = createCoalescedEventSource(raw.source)
  const seen: OpenCodeEvent[] = []
  coalesced.listen(({ details }) => seen.push(details))

  raw.emit(textDelta("msg_1", "lost"))
  coalesced.dispose()
  coalesced.flush()
  raw.emit(textDelta("msg_1", "also lost"))
  expect(seen).toEqual([])
})
