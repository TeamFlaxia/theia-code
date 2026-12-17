import type { SessionMessageAssistant, SessionMessageInfo } from "@opencode/client"
import { groupEntries, mergeGroups, splitGroups, type GroupNode } from "./tree"

export type PartRef = {
  messageID: string
  partID: string
}

export type CacheUsage = {
  read: number
  model: SessionMessageAssistant["model"]
}

export type SessionEntry =
  | { type: "message"; messageID: string }
  | { type: "compaction-queued"; inboxID: string }
  | { type: "part"; ref: PartRef }
  | { type: "assistant-footer"; messageID: string }
  | { type: "turn-usage"; messageIDs: string[]; previousCache?: CacheUsage }

export type GroupKind = "activity" | "reasoning" | "exploration" | "instructions"
export type SessionNode = GroupNode<SessionEntry, GroupKind>
export type SessionGroup = {
  type: "group"
  children: readonly GroupNode<SessionEntry, GroupKind>[]
  size: number
  completed: boolean
} & ({ kind: "reasoning" | "instructions" } | { kind: "exploration" | "activity"; pending: PartRef[] })

/** Experimental transcript detail; undefined selects the default production rules. */
export type Verbosity = "low" | "medium" | "high"
export const defaultVerbosity: Verbosity = "low"

export type SessionRow = SessionEntry | SessionGroup

export type AppendPart =
  | { type: "text" }
  | { type: "reasoning"; time?: { completed?: number } }
  | { type: "tool"; name: string }

export type ProjectionEntry = {
  entry: SessionEntry
  part?: AppendPart
  path?: readonly GroupKind[]
  closesPrevious?: boolean
}

/** Hydrate a fresh history batch in one pass rather than merging one leaf at a time. */
export function projectEntries(entries: ProjectionEntry[]): SessionRow[] {
  const nodes = groupEntries(entries, (item) => item.path ?? [])
  return nodes.map((node, index) => {
    if (node.type === "entry") return node.entry.entry
    const next = nodes[index + 1]
    const completed =
      (next !== undefined && (next.type === "group" || next.entry.closesPrevious !== false)) ||
      (node.kind === "reasoning" &&
        node.children.every(
          (child) =>
            child.type === "entry" &&
            child.entry.part?.type === "reasoning" &&
            child.entry.part.time?.completed !== undefined,
        ))
    return sessionGroup({ ...node, children: node.children.map(unwrap) }, completed)
  })
}

function sessionGroup(node: Extract<SessionNode, { type: "group" }>, completed: boolean): SessionGroup {
  if (node.kind === "exploration" || node.kind === "activity")
    return { ...node, kind: node.kind, pending: [], completed }
  return { ...node, kind: node.kind, completed }
}

function unwrap(node: GroupNode<ProjectionEntry, GroupKind>): GroupNode<SessionEntry, GroupKind> {
  if (node.type === "entry") return { ...node, entry: node.entry.entry }
  return { ...node, children: node.children.map(unwrap) }
}

const explorationTools = new Set(["read", "glob", "grep", "webfetch", "websearch"])

/**
 * Grouping path for an assistant part. Adjacent thoughts group, as do reads, searches
 * and web fetches. Low wraps every run of tools and thoughts in one activity summary.
 * Questions always stand alone.
 */
export function partPath(part: AppendPart, verbosity: Verbosity): readonly GroupKind[] {
  if (part.type === "tool" && part.name.toLowerCase() === "question") return []
  const activity: GroupKind[] = verbosity === "low" && part.type !== "text" ? ["activity"] : []
  if (part.type === "reasoning") return [...activity, "reasoning"]
  if (part.type === "tool" && explorationTools.has(part.name.toLowerCase())) return [...activity, "exploration"]
  return activity
}

/** Instruction loads group; other messages stand alone. */
export function messagePath(message: SessionMessageInfo, verbosity: Verbosity): readonly GroupKind[] {
  if (instructionPaths(message).length === 0) return []
  return verbosity === "low" ? ["activity", "instructions"] : ["instructions"]
}

/** Files loaded by an instruction message; one load can carry several. */
export function instructionPaths(message: SessionMessageInfo | undefined): string[] {
  if (message?.type !== "synthetic") return []
  const instruction = message.metadata?.instruction
  if (typeof instruction !== "object" || instruction === null || Array.isArray(instruction)) return []
  return Array.isArray(instruction.paths)
    ? instruction.paths.filter((path): path is string => typeof path === "string")
    : []
}

/** Production rules only: keep lifecycle/status decisions outside the tree engine. */
export function append(
  rows: SessionRow[],
  ref: PartRef,
  part: AppendPart,
  index = rows.length,
  verbosity = defaultVerbosity,
) {
  const rowIndex = currentRowRefIndex(rows)
  const [node] = groupEntries<SessionEntry, GroupKind>([{ type: "part", ref }], () => partPath(part, verbosity))
  if (node.type === "entry") {
    completePrevious(rows, index)
    rows.splice(index, 0, node.entry)
    recordPartRef(rowIndex, rows, ref)
    return
  }
  const previous = rows[index - 1]
  if (previous?.type === "group" && previous.kind === node.kind) {
    // Permission-blocked tools remain at the end, just as the former refs/pending
    // partition did. Inserting a new ref must precede those blocked tools.
    const pending = previous.kind === "exploration" ? previous.pending.length : 0
    const [left, right]: readonly [
      readonly GroupNode<SessionEntry, GroupKind>[],
      readonly GroupNode<SessionEntry, GroupKind>[],
    ] =
      pending === 0 ? [[previous], []] : splitGroups([previous], previous.size - pending)
    const [merged] = mergeGroups(mergeGroups(left, [node]), right)
    if (merged.type !== "group") throw new Error("Expected merged session group")
    previous.children = merged.children
    previous.size = merged.size
    if (part.type === "reasoning") previous.completed &&= part.time?.completed !== undefined
    recordPartRef(rowIndex, rows, ref)
    return
  }
  completePrevious(rows, index)
  rows.splice(
    index,
    0,
    sessionGroup(node, node.kind === "reasoning" && part.type === "reasoning" && part.time?.completed !== undefined),
  )
  recordPartRef(rowIndex, rows, ref)
}

export function completePrevious(rows: SessionRow[], index = rows.length) {
  const previous = rows[index - 1]
  if (previous?.type === "group") previous.completed = true
}

type SessionGroupNode = Extract<GroupNode<SessionEntry, GroupKind>, { type: "group" }>

type GroupRefs = {
  readonly epoch: number
  readonly kind: GroupKind
  readonly children: readonly GroupNode<SessionEntry, GroupKind>[]
  readonly refs: PartRef[]
  readonly keys: Set<string>
  readonly byPartID: Map<string, number[]>
}

type GroupView = {
  readonly epoch: number
  readonly kind: "exploration" | "activity"
  readonly children: readonly GroupNode<SessionEntry, GroupKind>[]
  readonly pending: readonly PartRef[]
  readonly refs: PartRef[]
  readonly keys: Set<string>
}

type RowRefIndex = {
  readonly epoch: number
  length: number
  readonly keys: Set<string>
}

let cacheEpoch = 0
const groupRefsCache = new WeakMap<SessionGroupNode, GroupRefs>()
const groupViewCache = new WeakMap<SessionGroupNode, GroupView>()
const rowRefIndexes = new WeakMap<readonly SessionRow[], RowRefIndex>()

/** Invalidate cached indexes after rows are replaced or reconciled in place. */
export function invalidateGroupingCaches() {
  cacheEpoch++
}

function refKey(ref: PartRef) {
  return `${ref.messageID}\u0000${ref.partID}`
}

function groupNodeRefs(node: SessionGroupNode): GroupRefs {
  const cached = groupRefsCache.get(node)
  if (
    cached &&
    cached.epoch === cacheEpoch &&
    cached.kind === node.kind &&
    cached.children === node.children
  )
    return cached
  const refs: PartRef[] = []
  const keys = new Set<string>()
  const byPartID = new Map<string, number[]>()
  const appendRef = (ref: PartRef) => {
    const position = refs.length
    refs.push(ref)
    keys.add(refKey(ref))
    const positions = byPartID.get(ref.partID)
    if (positions) {
      positions.push(position)
      return
    }
    byPartID.set(ref.partID, [position])
  }
  node.children.forEach((child) => {
    if (child.type === "group") {
      groupNodeRefs(child).refs.forEach(appendRef)
      return
    }
    if (child.entry.type !== "part") return
    appendRef(child.entry.ref)
  })
  const entry = { epoch: cacheEpoch, kind: node.kind, children: node.children, refs, keys, byPartID }
  groupRefsCache.set(node, entry)
  return entry
}

function visibleGroupRefs(
  node: SessionGroupNode,
  kind: "exploration" | "activity",
  pending: readonly PartRef[],
) {
  const cached = groupViewCache.get(node)
  if (
    cached &&
    cached.epoch === cacheEpoch &&
    cached.kind === kind &&
    cached.children === node.children &&
    cached.pending === pending
  )
    return cached
  const all = groupNodeRefs(node)
  const excluded = new Set(pending.map(refKey))
  const refs = excluded.size === 0 ? all.refs : all.refs.filter((ref) => !excluded.has(refKey(ref)))
  const keys = excluded.size === 0 ? all.keys : new Set(refs.map(refKey))
  const entry = { epoch: cacheEpoch, kind, children: node.children, pending, refs, keys }
  groupViewCache.set(node, entry)
  return entry
}

function pendingGroup(row: SessionGroup): row is SessionGroup & { kind: "exploration" | "activity"; pending: PartRef[] } {
  return row.kind === "exploration" || row.kind === "activity"
}

/** Part references for an existing production subgroup, not a flat timeline. */
export function groupRefs(row: SessionGroup, includePending = false): PartRef[] {
  if (!includePending && pendingGroup(row) && row.pending.length > 0)
    return visibleGroupRefs(row, row.kind, row.pending).refs
  return groupNodeRefs(row).refs
}

export function firstGroupRef(row: SessionGroup): PartRef | undefined {
  return groupRefs(row)[0]
}

export function groupHasRef(row: SessionGroup, ref: PartRef, includePending = false) {
  const key = refKey(ref)
  if (includePending || !pendingGroup(row) || row.pending.length === 0)
    return groupNodeRefs(row).keys.has(key)
  return visibleGroupRefs(row, row.kind, row.pending).keys.has(key)
}

function pendingRefs(row: SessionGroupNode, pending: Set<string>) {
  if (pending.size === 0) return []
  const refs = groupNodeRefs(row)
  const matched: { order: number; ref: PartRef }[] = []
  for (const partID of pending) {
    const positions = refs.byPartID.get(partID)
    if (!positions) continue
    for (const order of positions) {
      const ref = refs.refs[order]
      if (ref) matched.push({ order, ref })
    }
  }
  if (matched.length < 2) return matched.map((item) => item.ref)
  matched.sort((a, b) => a.order - b.order)
  return matched.map((item) => item.ref)
}

export function partitionPending(rows: SessionRow[], pending: Set<string>) {
  rows.forEach((row) => {
    if (row.type !== "group" || (row.kind !== "exploration" && row.kind !== "activity")) return
    // The production exploration rule creates direct part children. Preserve the
    // existing stable partition order when permissions are admitted or dismissed.
    // Activity groups render blocked tools outside the summary without reordering.
    if (row.kind === "exploration" && pending.size > 0) {
      const blocked = (node: GroupNode<SessionEntry, GroupKind>) =>
        node.type === "entry" && node.entry.type === "part" && pending.has(node.entry.ref.partID)
      const visible: GroupNode<SessionEntry, GroupKind>[] = []
      const deferred: GroupNode<SessionEntry, GroupKind>[] = []
      row.children.forEach((node) => {
        if (blocked(node)) deferred.push(node)
        else visible.push(node)
      })
      row.children = [...visible, ...deferred]
    }
    row.pending = pendingRefs(row, pending)
  })
}

function currentRowRefIndex(rows: readonly SessionRow[]) {
  const cached = rowRefIndexes.get(rows)
  return cached && cached.epoch === cacheEpoch && cached.length === rows.length ? cached : undefined
}

function recordPartRef(index: RowRefIndex | undefined, rows: readonly SessionRow[], ref: PartRef) {
  if (!index) return
  index.keys.add(refKey(ref))
  index.length = rows.length
}

function rowRefIndex(rows: readonly SessionRow[]) {
  const cached = currentRowRefIndex(rows)
  if (cached) return cached
  const keys = new Set<string>()
  rows.forEach((row) => {
    if (row.type === "part") {
      keys.add(refKey(row.ref))
      return
    }
    if (row.type !== "group") return
    groupNodeRefs(row).keys.forEach((key) => keys.add(key))
  })
  const entry: RowRefIndex = { epoch: cacheEpoch, length: rows.length, keys }
  rowRefIndexes.set(rows, entry)
  return entry
}

export function hasPart(rows: SessionRow[], ref: PartRef) {
  return rowRefIndex(rows).keys.has(refKey(ref))
}
