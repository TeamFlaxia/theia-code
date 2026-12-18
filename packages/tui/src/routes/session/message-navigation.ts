import type { SessionMessageInfo } from "@opencode/client"

type MessageChild = {
  readonly id?: string
  readonly y: number
}

type MessagePositionIndex = {
  readonly length: number
  readonly positions: Map<string, number>
}

const messageIndexes = new WeakMap<readonly SessionMessageInfo[], MessagePositionIndex>()

function buildMessageIndex(messages: readonly SessionMessageInfo[]): MessagePositionIndex {
  const positions = new Map<string, number>()
  for (const [position, message] of messages.entries()) positions.set(message.id, position)
  return { length: messages.length, positions }
}

/**
 * Create an ID lookup for one pass over rows or layout children. The index is
 * reused while the store array keeps its length; lookups still read live
 * message objects, and structural changes refresh the index once.
 */
export function createMessageLookup(messages: readonly SessionMessageInfo[]) {
  const cachedIndex = messageIndexes.get(messages)
  const cached = cachedIndex && cachedIndex.length === messages.length ? cachedIndex : undefined
  let refreshed = cached === undefined
  let index = cached ?? buildMessageIndex(messages)
  if (refreshed) messageIndexes.set(messages, index)
  const missing = new Set<string>()
  return (id: string) => {
    if (missing.has(id)) return undefined
    if (index.length !== messages.length) {
      index = buildMessageIndex(messages)
      messageIndexes.set(messages, index)
      refreshed = true
    }
    const position = index.positions.get(id)
    if (position !== undefined) {
      const message = messages[position]
      if (message?.id === id) return message
    }
    if (!refreshed) {
      index = buildMessageIndex(messages)
      messageIndexes.set(messages, index)
      refreshed = true
      const refreshedPosition = index.positions.get(id)
      if (refreshedPosition !== undefined) {
        const message = messages[refreshedPosition]
        if (message?.id === id) return message
      }
    }
    missing.add(id)
    return undefined
  }
}

export function messageNavigationSlack(input: {
  top: number
  viewportHeight: number
  scrollHeight: number
  currentSlack: number
}) {
  const contentHeight = input.scrollHeight - input.currentSlack
  return Math.max(0, Math.ceil(input.top + input.viewportHeight - contentHeight))
}

export function findMessageBoundary(input: {
  direction: "next" | "prev"
  children: readonly MessageChild[]
  messages: readonly SessionMessageInfo[]
  scrollTop: number
  viewportY: number
  currentID?: string
  userOnly?: boolean
}) {
  const findMessage = createMessageLookup(input.messages)
  const visible = input.children
    .flatMap((child) => {
      if (!child.id) return []
      const message = findMessage(child.id)
      if (!message) return []
      if (message.type === "user" && message.text.trim()) {
        const y = input.scrollTop + child.y - input.viewportY
        return [{ id: child.id, y, top: y }]
      }
      if (input.userOnly || message.type !== "assistant") return []
      if (!message.content.some((content) => content.type === "text" && content.text.trim())) return []
      const y = input.scrollTop + child.y - input.viewportY
      return [{ id: child.id, y, top: Math.max(0, y - 1) }]
    })
    .sort((a, b) => a.y - b.y)

  const current = visible.findIndex((child) => child.id === input.currentID)
  if (current !== -1) return visible[current + (input.direction === "next" ? 1 : -1)] ?? null
  if (input.direction === "next") return visible.find((child) => child.y > input.scrollTop) ?? null
  return visible.findLast((child) => child.y < input.scrollTop) ?? null
}
