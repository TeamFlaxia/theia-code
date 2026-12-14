export * as Convert from "./convert.js"

import { fileURLToPath } from "url"

/** Converts a 1-based line and character into the 0-based LSP position. */
export function position(line: number, character: number) {
  return { line: Math.max(0, line - 1), character: Math.max(0, character - 1) }
}

const SYMBOL_KINDS = [
  "file",
  "module",
  "namespace",
  "package",
  "class",
  "method",
  "property",
  "field",
  "constructor",
  "enum",
  "interface",
  "function",
  "variable",
  "constant",
  "string",
  "number",
  "boolean",
  "array",
  "object",
  "key",
  "null",
  "enum-member",
  "struct",
  "event",
  "operator",
  "type-parameter",
]

/** The name of an LSP `SymbolKind` value, or "unknown" outside the protocol's range. */
export function symbolKind(value: number): string {
  return SYMBOL_KINDS[value - 1] ?? "unknown"
}

/** The filesystem path of a `file:` URI, or undefined for other schemes or malformed input. */
export function uriToPath(uri: string): string | undefined {
  if (!uri.startsWith("file:")) return undefined
  try {
    return fileURLToPath(uri)
  } catch {
    return undefined
  }
}

export interface Position {
  line: number
  character: number
}

export interface Range {
  start: Position
  end: Position
}

export interface Location {
  uri: string
  range: Range
}

export interface LocationLink {
  targetUri: string
  targetRange: Range
  targetSelectionRange?: Range
  originSelectionRange?: Range
}

export interface NormalizedLocation {
  path: string
  range: Range
}

/** Flattens a `Location` or `LocationLink` into a path and range, or undefined when the target is not a file. */
export function normalizeLocation(location: Location | LocationLink): NormalizedLocation | undefined {
  const uri = "uri" in location ? location.uri : location.targetUri
  const range = "uri" in location ? location.range : location.targetRange
  const path = uriToPath(uri)
  if (path === undefined) return undefined
  return { path, range }
}

type UnknownRecord = Record<string, unknown>

const record = (value: unknown): UnknownRecord | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as UnknownRecord) : undefined

function readPosition(value: unknown): Position | undefined {
  const entry = record(value)
  if (entry === undefined || typeof entry.line !== "number" || typeof entry.character !== "number") return undefined
  return { line: entry.line, character: entry.character }
}

function readRange(value: unknown): Range | undefined {
  const entry = record(value)
  if (entry === undefined) return undefined
  const start = readPosition(entry.start)
  const end = readPosition(entry.end)
  if (start === undefined || end === undefined) return undefined
  return { start, end }
}

/** Normalises a `Location`, `LocationLink`, or an array of them into file locations, keeping at most `limit`. */
export function normalizeLocations(value: unknown, limit: number): NormalizedLocation[] {
  const entries = Array.isArray(value) ? value : value === undefined || value === null ? [] : [value]
  const locations: NormalizedLocation[] = []
  for (const entry of entries) {
    const location = normalizeUnknownLocation(entry)
    if (location === undefined) continue
    locations.push(location)
    if (locations.length >= limit) break
  }
  return locations
}

function normalizeUnknownLocation(value: unknown): NormalizedLocation | undefined {
  const entry = record(value)
  if (entry === undefined) return undefined
  const uri =
    typeof entry.uri === "string" ? entry.uri : typeof entry.targetUri === "string" ? entry.targetUri : undefined
  const range = readRange(entry.uri !== undefined ? entry.range : entry.targetRange)
  if (uri === undefined || range === undefined) return undefined
  const path = uriToPath(uri)
  if (path === undefined) return undefined
  return { path, range }
}

/** Plain text of an LSP hover `contents` value (`MarkupContent`, `MarkedString`, or an array of them), first 10 lines. */
export function hoverText(contents: unknown): string {
  const parts: string[] = []
  collectHover(contents, parts)
  return parts.join("\n").split("\n").slice(0, 10).join("\n")
}

function collectHover(value: unknown, parts: string[]): void {
  if (typeof value === "string") {
    parts.push(value)
    return
  }
  if (Array.isArray(value)) {
    for (const entry of value) collectHover(entry, parts)
    return
  }
  const entry = record(value)
  if (entry !== undefined && typeof entry.value === "string") parts.push(entry.value)
}

export interface SymbolEntry {
  name: string
  kind: string
  line: number
  container?: string
}

/** Flattens `DocumentSymbol[]` (descending into `children`) or `SymbolInformation[]` into 1-based symbol entries. */
export function flattenSymbols(value: unknown): SymbolEntry[] {
  if (!Array.isArray(value)) return []
  const symbols: SymbolEntry[] = []
  for (const entry of value) flattenSymbol(entry, undefined, symbols)
  return symbols
}

function flattenSymbol(value: unknown, container: string | undefined, symbols: SymbolEntry[]): void {
  const entry = record(value)
  if (entry === undefined) return
  const name = typeof entry.name === "string" ? entry.name : undefined
  const kind = typeof entry.kind === "number" ? symbolKind(entry.kind) : undefined
  const line = symbolLine(entry)
  if (name !== undefined && kind !== undefined && line !== undefined) {
    symbols.push({ name, kind, line, ...(container === undefined ? {} : { container }) })
  }
  if (Array.isArray(entry.children)) {
    for (const child of entry.children) flattenSymbol(child, name ?? container, symbols)
  }
}

function symbolLine(entry: UnknownRecord): number | undefined {
  const location = record(entry.location)
  const range = record(location?.range) ?? record(entry.range) ?? record(entry.selectionRange)
  const start = record(range?.start)
  if (typeof start?.line !== "number") return undefined
  return start.line + 1
}

export interface WorkspaceSymbolEntry {
  name: string
  kind: string
  path: string
  line: number
}

/** Normalises `SymbolInformation[]` from `workspace/symbol` into file-backed entries with 1-based lines. */
export function flattenWorkspaceSymbols(value: unknown): WorkspaceSymbolEntry[] {
  if (!Array.isArray(value)) return []
  const symbols: WorkspaceSymbolEntry[] = []
  for (const item of value) {
    const entry = record(item)
    if (entry === undefined) continue
    const name = typeof entry.name === "string" ? entry.name : undefined
    const kind = typeof entry.kind === "number" ? symbolKind(entry.kind) : undefined
    const location = record(entry.location)
    if (name === undefined || kind === undefined || location === undefined) continue
    const uri = typeof location.uri === "string" ? location.uri : undefined
    const range = readRange(location.range)
    if (uri === undefined || range === undefined) continue
    const path = uriToPath(uri)
    if (path === undefined) continue
    symbols.push({ name, kind, path, line: range.start.line + 1 })
  }
  return symbols
}
