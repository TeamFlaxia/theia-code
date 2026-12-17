import { expect, test } from "bun:test"
import {
  append,
  groupHasRef,
  groupRefs,
  hasPart,
  partitionPending,
  type SessionRow,
} from "../../../src/routes/session/grouping/session"

test("a pending tool does not hide a later tool reusing its call ID in another message", () => {
  const rows: SessionRow[] = []
  const blocked = { messageID: "assistant-a", partID: "call-reused" }
  const later = { messageID: "assistant-b", partID: "call-reused" }
  append(rows, blocked, { type: "tool", name: "read" }, rows.length, "medium")
  partitionPending(rows, new Set([blocked.partID]))
  append(rows, later, { type: "tool", name: "read" }, rows.length, "medium")

  const group = rows[0]
  if (group.type !== "group" || group.kind !== "exploration") throw new Error("Expected exploration group")
  expect(groupRefs(group)).toEqual([later])
  expect(group.pending).toEqual([blocked])
  expect(groupRefs(group, true)).toEqual([later, blocked])

  partitionPending(rows, new Set())
  expect(groupRefs(group)).toEqual([later, blocked])
  expect(group.pending).toEqual([])
})

test("updates cached part lookups incrementally as parts and pending change", () => {
  const rows: SessionRow[] = []
  const first = { messageID: "assistant-a", partID: "read-1" }
  const second = { messageID: "assistant-b", partID: "read-2" }
  expect(hasPart(rows, first)).toBe(false)

  append(rows, first, { type: "tool", name: "read" }, rows.length, "medium")
  expect(hasPart(rows, first)).toBe(true)
  expect(hasPart(rows, second)).toBe(false)
  append(rows, second, { type: "tool", name: "read" }, rows.length, "medium")
  expect(hasPart(rows, second)).toBe(true)

  const group = rows[0]
  if (group.type !== "group" || group.kind !== "exploration") throw new Error("Expected exploration group")
  expect(groupHasRef(group, second)).toBe(true)

  partitionPending(rows, new Set([second.partID]))
  expect(group.pending).toEqual([second])
  expect(groupRefs(group)).toEqual([first])
  expect(groupHasRef(group, second)).toBe(false)

  partitionPending(rows, new Set())
  expect(groupRefs(group)).toEqual([first, second])
  expect(groupHasRef(group, second)).toBe(true)
})
