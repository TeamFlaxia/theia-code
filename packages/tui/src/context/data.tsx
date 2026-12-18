import { createData } from "@opencode/client/solid"
import { withMediaRefs, type LocationRef } from "@opencode/client"
import type { Plugin } from "@opencode/plugin/tui"
import { createEffect, on, onCleanup } from "solid-js"
import { createStore } from "solid-js/store"
import { createSimpleContext } from "./helper"
import { useClient } from "./client"
import { useTranscriptMedia } from "../config/flag"

export { locationKey } from "@opencode/client/solid"
export type { FormWithLocation } from "@opencode/client/solid"

type EventSource = Parameters<typeof createData>[0]["event"]
type EventEnvelope = Parameters<Parameters<EventSource["listen"]>[0]>[0]
type OpenCodeEvent = EventEnvelope["details"]
type OpenCodeEventMap = { [Type in OpenCodeEvent["type"]]: Extract<OpenCodeEvent, { type: Type }> }
type DeltaEvent =
  | Extract<OpenCodeEvent, { type: "session.text.delta" }>
  | Extract<OpenCodeEvent, { type: "session.reasoning.delta" }>
  | Extract<OpenCodeEvent, { type: "session.tool.input.delta" }>
  | Extract<OpenCodeEvent, { type: "session.compaction.delta" }>

/**
 * Coalesces consecutive streaming deltas per target into one trailing update so token
 * bursts cost one store mutation and one render pass instead of one per event. Any
 * other event flushes pending deltas synchronously first, preserving event order; the
 * terminating `*.ended` event (or a barrier) therefore always publishes the final state.
 */
export function createCoalescedEventSource(source: EventSource, options?: { intervalMs?: number }) {
  const intervalMs = options?.intervalMs ?? 16
  const listeners = new Set<(event: EventEnvelope) => void>()
  const subscribers = new Map<OpenCodeEvent["type"], Set<(event: OpenCodeEvent) => void>>()
  const queue = new Map<string, { event: DeltaEvent; text: string }>()
  const order: string[] = []
  let timer: ReturnType<typeof setTimeout> | undefined

  function deltaOf(event: OpenCodeEvent): { key: string; text: string; event: DeltaEvent } | undefined {
    switch (event.type) {
      case "session.text.delta":
      case "session.reasoning.delta":
        return {
          key: `${event.type}\0${event.data.sessionID}\0${event.data.assistantMessageID}\0${event.data.ordinal}`,
          text: event.data.delta,
          event,
        }
      case "session.tool.input.delta":
        return {
          key: `${event.type}\0${event.data.sessionID}\0${event.data.assistantMessageID}\0${event.data.id}`,
          text: event.data.delta,
          event,
        }
      case "session.compaction.delta":
        return { key: `${event.type}\0${event.data.sessionID}`, text: event.data.text, event }
      default:
        return undefined
    }
  }

  function withDelta(event: DeltaEvent, text: string): OpenCodeEvent {
    switch (event.type) {
      case "session.text.delta":
        return { ...event, data: { ...event.data, delta: text } }
      case "session.reasoning.delta":
        return { ...event, data: { ...event.data, delta: text } }
      case "session.tool.input.delta":
        return { ...event, data: { ...event.data, delta: text } }
      case "session.compaction.delta":
        return { ...event, data: { ...event.data, text } }
    }
  }

  function emit(event: OpenCodeEvent) {
    const envelope: EventEnvelope = { name: event.type, details: event }
    for (const listener of [...listeners]) listener(envelope)
    for (const listener of [...(subscribers.get(event.type) ?? [])]) listener(event)
  }

  function flush() {
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
    if (order.length === 0) return
    const keys = order.splice(0)
    const events: OpenCodeEvent[] = []
    for (const key of keys) {
      const pending = queue.get(key)
      queue.delete(key)
      if (pending) events.push(withDelta(pending.event, pending.text))
    }
    for (const event of events) emit(event)
  }

  function schedule() {
    if (timer !== undefined) return
    timer = setTimeout(() => {
      timer = undefined
      flush()
    }, intervalMs)
  }

  function receive(event: OpenCodeEvent) {
    const delta = deltaOf(event)
    if (delta) {
      const pending = queue.get(delta.key)
      if (pending) {
        pending.text += delta.text
        schedule()
        return
      }
      queue.set(delta.key, { event: delta.event, text: delta.text })
      order.push(delta.key)
      schedule()
      return
    }
    flush()
    emit(event)
  }

  const unsubscribe = source.listen(({ details }) => receive(details))

  function on<Type extends OpenCodeEvent["type"]>(type: Type, handler: (event: OpenCodeEventMap[Type]) => void) {
    let set = subscribers.get(type)
    if (!set) {
      set = new Set()
      subscribers.set(type, set)
    }
    const listener = (event: OpenCodeEvent) => {
      if (event.type === type) handler(event as OpenCodeEventMap[Type])
    }
    set.add(listener)
    return () => {
      set.delete(listener)
    }
  }

  const listen: EventSource["listen"] = (handler) => {
    listeners.add(handler)
    return () => {
      listeners.delete(handler)
    }
  }

  return {
    on,
    listen,
    flush,
    dispose() {
      unsubscribe()
      if (timer !== undefined) clearTimeout(timer)
      timer = undefined
      queue.clear()
      order.length = 0
    },
  }
}

export const { use: useData, provider: DataProvider, context: DataContext } = createSimpleContext({
  name: "Data",
  init: (props: { directory: string }) => {
    const client = useClient()
    const transcriptMedia = useTranscriptMedia()
    const events = createCoalescedEventSource(client.event)
    onCleanup(events.dispose)
    const data = createData({
      // Only the transcript store reads stored media as `media:<hash>` refs; plugins and other callers keep inline bytes.
      api: () => withMediaRefs(client.api),
      event: events,
      connection: client.connection,
      directory: props.directory,
      // Live tool events carry screenshots as inline base64, which open tabs would otherwise hold for the whole run.
      // Read per event, so toggling previews applies to new results without a restart.
      omitToolFileData: () => !transcriptMedia(),
    })
    // Turning previews on brings back the screenshots dropped while they were off.
    createEffect(
      on(
        transcriptMedia,
        (preview) => {
          if (preview) void data.session.message.restoreFiles()
        },
        { defer: true },
      ),
    )
    data satisfies Plugin.Context["data"]
    const [generatingTitles, setGeneratingTitles] = createStore<Record<string, boolean | undefined>>({})
    return {
      ...data,
      location: {
        ...data.location,
        async sync(ref?: LocationRef) {
          await data.location.syncInfo(ref)
          await Promise.all([data.location.sync(ref), data.location.config.sync(ref)])
        },
      },
      session: {
        ...data.session,
        title: {
          pending: (sessionID: string) => generatingTitles[sessionID] === true,
          async generate(sessionID: string) {
            if (generatingTitles[sessionID]) return
            setGeneratingTitles(sessionID, true)
            await client.api.session
              .update({ sessionID, title: "" })
              .then(() => {
                // The HTTP response can beat the renamed event. Keep pending until the new title is projected locally.
                data.session.invalidate(sessionID)
                return data.session.sync(sessionID)
              })
              .finally(() => setGeneratingTitles(sessionID, undefined))
          },
        },
      },
    }
  },
})
