export * as SessionToolDeclarations from "./tool-declarations.js"

import {
  Message,
  ToolEntry,
  type LLMRequest,
  type ToolEntryInput,
} from "@opencode/ai/effect"
import { isDeepStrictEqual } from "node:util"

// Keep the declarations a session first advertised fixed, and express late tool changes as
// `Message.tools` markers anchored where the change happened. A route with native tool updates
// keeps those markers in place, so the leading declaration and the prompt cache behind it stay
// fixed; a route without them folds the markers into the top-level tools as before. Markers are
// request-only and never written to history. The state below is per process/layer: after a restart
// (or layer rebuild) the next request declares the then-current tools once and tracks changes from
// there. History rewrites (compaction, rewind, revert) invalidate the old anchors and rebase a
// single marker from the fixed leading declaration to the current tools.
const MAX_SESSIONS = 256

interface Marker {
  readonly index: number
  readonly before: string | undefined
  readonly first: string | undefined
  readonly add: ReadonlyArray<ToolEntry>
  readonly remove: ReadonlyArray<string>
}

interface State {
  readonly declared: ReadonlyArray<ToolEntry>
  effective: ReadonlyArray<ToolEntry>
  markers: Array<Marker>
}

export interface Plan {
  readonly tools: ReadonlyArray<ToolEntry>
  readonly messages: LLMRequest["messages"]
}

export const make = () => {
  const sessions = new Map<string, State>()

  const plan = (
    sessionID: string,
    tools: ReadonlyArray<ToolEntryInput>,
    messages: LLMRequest["messages"],
  ): Plan => {
    const current = tools.map(ToolEntry.make)
    // Before the conversation starts, a change in the available tools belongs in the leading
    // declaration itself; there is no cached conversation prefix to preserve yet.
    if (!messages.some((message) => message.role !== "system")) {
      sessions.delete(sessionID)
      return { tools: current, messages }
    }
    let state = sessions.get(sessionID)
    if (state) {
      sessions.delete(sessionID)
      sessions.set(sessionID, state)
    }
    if (!state) {
      state = { declared: current, effective: current, markers: [] }
      remember(sessions, sessionID, state)
      return { tools: current, messages }
    }
    if (!anchorsMatch(messages, state.markers)) {
      state.markers = []
      state.effective = state.declared
    }
    if (!sameTools(state.effective, current)) {
      const previousByName = new Map(state.effective.map((tool) => [tool.name, tool]))
      const currentNames = new Set(current.map((tool) => tool.name))
      const add = current.filter((tool) => {
        const previous = previousByName.get(tool.name)
        return previous === undefined || !sameTool(previous, tool)
      })
      const remove = state.effective.filter((tool) => !currentNames.has(tool.name)).map((tool) => tool.name)
      if (add.length > 0 || remove.length > 0) {
        state.markers.push({
          index: messages.length,
          before: messageKey(messages.at(-1)),
          first: messageKey(messages[0]),
          add,
          remove,
        })
        state.effective = current
        sessions.delete(sessionID)
        sessions.set(sessionID, state)
      }
    }
    return { tools: state.declared, messages: inject(messages, state.markers) }
  }

  return { plan }
}

const remember = (sessions: Map<string, State>, sessionID: string, state: State) => {
  sessions.delete(sessionID)
  sessions.set(sessionID, state)
  while (sessions.size > MAX_SESSIONS) {
    const oldest = sessions.keys().next().value
    if (oldest === undefined) break
    sessions.delete(oldest)
  }
}

// Tool definitions are rebuilt as fresh wrapper objects each step while their descriptions,
// schemas, and native payloads stay shared references unless the snapshot actually changed.
// Shallow identity catches the common unchanged case without deep-comparing every JSON schema.
const sameTool = (left: ToolEntry, right: ToolEntry) => {
  if (left === right) return true
  if (Object.getPrototypeOf(left) !== Object.getPrototypeOf(right)) return false
  const leftKeys = Object.keys(left)
  const rightKeys = Object.keys(right)
  if (leftKeys.length !== rightKeys.length || leftKeys.length === 0) return isDeepStrictEqual(left, right)
  const leftRecord = left as Record<string, unknown>
  const rightRecord = right as Record<string, unknown>
  for (const key of leftKeys) {
    if (!Object.hasOwn(rightRecord, key) || !Object.is(leftRecord[key], rightRecord[key])) {
      return isDeepStrictEqual(left, right)
    }
  }
  return true
}

const sameTools = (left: ReadonlyArray<ToolEntry>, right: ReadonlyArray<ToolEntry>) => {
  if (left.length !== right.length) return false
  const previousByName = new Map(left.map((tool) => [tool.name, tool]))
  return right.every((tool) => {
    const previous = previousByName.get(tool.name)
    return previous !== undefined && sameTool(previous, tool)
  })
}

const anchorsMatch = (messages: LLMRequest["messages"], markers: ReadonlyArray<Marker>) =>
  markers.every((marker) => {
    if (marker.index > messages.length) return false
    if (marker.index === 0) return true
    return (
      messageKey(messages[marker.index - 1]) === marker.before &&
      messageKey(messages[0]) === marker.first
    )
  })

const messageKey = (message: Message | undefined): string | undefined => {
  if (message === undefined) return undefined
  if (message.id !== undefined) return `${message.role}:${message.id}`
  if (message.role === "system" && message.tools !== undefined)
    return `system:tools:${message.tools.add.map((tool) => tool.name).join(",")}:${message.tools.remove.join(",")}`
  return `${message.role}:${message.content
    .map((part) =>
      part.type === "text"
        ? part.text
        : part.type === "tool-result"
          ? `${part.id}:${part.name}`
          : part.type,
    )
    .join("|")}`
}

const inject = (messages: LLMRequest["messages"], markers: ReadonlyArray<Marker>) => {
  if (markers.length === 0) return messages
  const result: Array<Message> = []
  let next = 0
  for (let index = 0; index <= messages.length; index++) {
    while (next < markers.length && markers[next]!.index === index) {
      const marker = markers[next++]!
      result.push(Message.make(Message.tools({ add: [...marker.add], remove: [...marker.remove] })))
    }
    if (index < messages.length) result.push(messages[index]!)
  }
  return result
}
