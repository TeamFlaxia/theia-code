export * as ToolOutput from "./tool-output.js"

import path from "path"
import type { Tool } from "./tool.js"
import { Context, Duration, Effect, Layer, Queue } from "effect"
import { makeGlobalNode, makeLocationNode } from "@opencode/util/effect/app-node"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { Identifier } from "@opencode/schema/identifier"
import { FileRetention } from "./file-retention.js"
import { State } from "./state.js"

export const MAX_LINES = 2_000
export const MAX_BYTES = 50 * 1024 // 50 KiB
export const RETENTION = Duration.days(7)
export const DIRECTORY = "tool-output"

export const fileName = (timestamp?: number) => "tool_" + Identifier.create(false, timestamp)

type Result = Tool.NormalizedResult

type Limits = {
  maxLines: number
  maxBytes: number
}

// Configured limits are overrides; unset fields derive from the active model's context window.
type Settings = Partial<Limits>

export type Editor = {
  configure: (limits: Partial<Limits>) => void
}

export interface TruncateOptions {
  /**
   * Active model context window in tokens. Missing or invalid values fall back to `MAX_LINES` and `MAX_BYTES`.
   * Explicitly configured `maxLines`/`maxBytes` still take precedence.
   */
  readonly contextLimit?: number
}

export interface Interface extends State.Transformable<Editor> {
  /** Truncates `result` once; results that already report a truncation state are returned unchanged. */
  readonly truncate: (result: Result, options?: TruncateOptions) => Effect.Effect<Result>
  /** Writes bytes the model cannot receive inline to a retained file and returns its path. */
  readonly save: (bytes: Uint8Array, extension: string) => Effect.Effect<string>
  readonly cleanup: () => Effect.Effect<void>
}

// The defaults are budgeted for a 200k-token context (about 6.4% of the window at 4 bytes per token).
const REFERENCE_CONTEXT = 200_000
const MIN_MODEL_BYTES = 1_024
const MAX_MODEL_BYTES = 256 * 1024
const MIN_MODEL_LINES = 50
const MAX_MODEL_LINES = 4_000

export class Service extends Context.Service<Service, Interface>()("@opencode/ToolOutput") {}

class Cleanup extends Context.Service<Cleanup, { readonly wake: () => void }>()("@opencode/ToolOutputCleanup") {}

const listToolOutputs = (fs: FSUtil.Interface, directory: string) =>
  fs.readDirectory(directory).pipe(
    Effect.map((entries) => entries.filter((entry) => /^tool_[0-9a-f]{12}/.test(entry))),
    Effect.orElseSucceed(() => []),
  )

const cleanup = Effect.fn("ToolOutput.cleanup")(function* (fs: FSUtil.Interface, directory: string) {
  const entries = yield* listToolOutputs(fs, directory)
  if (entries.length === 0) return 0
  yield* FileRetention.cleanup(
    fs,
    entries.map((entry) => path.join(directory, entry)),
    RETENTION,
  )
  return (yield* listToolOutputs(fs, directory)).length
})

// The system error message ("ENOSPC: no space left on device, write") without the stack or wrapper text.
const describe = (error: FSUtil.Error) => {
  const cause = error._tag === "PlatformError" ? error.reason.cause : error.cause
  return cause instanceof Error ? cause.message.split("\n")[0] : error.message
}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const fs = yield* FSUtil.Service
    const global = yield* Global.Service
    const sweeper = yield* Cleanup
    const directory = path.join(global.data, DIRECTORY)
    const state = State.create<Settings, Editor>({
      name: "tool-output",
      initial: () => ({}),
      editor: (editor) => ({
        configure: (limits) => {
          if (limits.maxLines !== undefined) editor.maxLines = limits.maxLines
          if (limits.maxBytes !== undefined) editor.maxBytes = limits.maxBytes
        },
      }),
    })

    const truncate = Effect.fnUntraced(function* (result: Result, options?: TruncateOptions) {
      // A result already reports its final truncation state: re-truncating a stored result under a later model budget
      // would alter history, and the full output is already retained on disk.
      if (result.metadata?.truncated !== undefined) return result
      const content = result.content
      // A line break joins text parts unless the text before already ends in one.
      const text = content.reduce(
        (joined, item) =>
          item.type !== "text"
            ? joined
            : joined === "" || joined.endsWith("\n")
              ? joined + item.text
              : `${joined}\n${item.text}`,
        "",
      )
      const configured = state.get()
      const scaled = modelLimits(options?.contextLimit)
      const limits = {
        maxLines: configured.maxLines ?? scaled?.maxLines ?? MAX_LINES,
        maxBytes: configured.maxBytes ?? scaled?.maxBytes ?? MAX_BYTES,
      }
      const totalLines = countLines(text)
      if (totalLines <= limits.maxLines && Buffer.byteLength(text, "utf-8") <= limits.maxBytes)
        return { ...result, metadata: { ...result.metadata, truncated: false } }

      // Keep the start and end of the output within the line and byte budgets, so late error/result lines survive.
      // The marker is a separate line and is not counted against the preview budget.
      const lineSplit = totalLines > limits.maxLines
      const headLineTarget = Math.ceil(limits.maxLines / 2)
      const tailLineTarget = limits.maxLines - headLineTarget
      const headEnd = lineSplit ? afterLines(text, headLineTarget) : text.length
      const tailStart = lineSplit ? afterLines(text, totalLines - tailLineTarget) : text.length
      const headCandidateBytes = Buffer.byteLength(text.slice(0, headEnd), "utf-8")
      const tailCandidateBytes = Buffer.byteLength(text.slice(tailStart), "utf-8")
      const headByteBudget = Math.floor(limits.maxBytes / 2)
      const tailByteBudget = limits.maxBytes - headByteBudget
      let headCut: number
      let tailCut: number
      if (headCandidateBytes + tailCandidateBytes <= limits.maxBytes) {
        headCut = headEnd
        tailCut = tailStart
      } else if (!lineSplit) {
        headCut = byteBoundary(text, headByteBudget)
        tailCut = suffixBoundary(text, tailByteBudget)
      } else if (tailCandidateBytes === 0) {
        headCut = byteBoundary(text, limits.maxBytes)
        tailCut = text.length
      } else if (headCandidateBytes <= headByteBudget) {
        headCut = headEnd
        tailCut = suffixBoundary(text, limits.maxBytes - headCandidateBytes)
      } else if (tailCandidateBytes <= tailByteBudget) {
        tailCut = tailStart
        headCut = byteBoundary(text, limits.maxBytes - tailCandidateBytes)
      } else {
        headCut = byteBoundary(text, headByteBudget)
        tailCut = suffixBoundary(text, tailByteBudget)
      }
      const headShown = stripTrailingLineBreak(text.slice(0, headCut))
      const tailShown = text.slice(tailCut)
      const headShownLines = headCut === 0 ? 0 : countLines(text.slice(0, headCut))
      const tailStartLine = tailShown.length === 0 ? undefined : text.slice(0, tailCut).split("\n").length
      const hasHead = headShownLines > 0
      const hasTail = tailShown.length > 0
      const lastLineCut =
        headShown.length > 0 &&
        headShown.length < text.length &&
        !text.startsWith("\n", headShown.length) &&
        !text.startsWith("\r\n", headShown.length)
      let range: string
      if (!hasHead && !hasTail) range = `0 lines of ${totalLines}`
      else if (!hasTail)
        range = `lines 1-${Math.max(1, headShownLines)} of ${totalLines}${lastLineCut ? " (last line cut)" : ""}`
      else if (!hasHead) range = `lines ${tailStartLine}-${totalLines} of ${totalLines}`
      else if ((tailStartLine ?? totalLines) <= headShownLines)
        range = `start and end of ${totalLines === 1 ? "line 1" : `lines 1-${totalLines}`} of ${totalLines} (middle omitted)`
      else range = `lines 1-${headShownLines} and ${tailStartLine}-${totalLines} of ${totalLines} (middle omitted)`

      const file = path.join(directory, fileName())
      const failure = yield* fs.ensureDir(directory).pipe(
        Effect.andThen(fs.writeFileString(file, text)),
        Effect.tap(() => Effect.sync(sweeper.wake)),
        Effect.as(undefined),
        Effect.catch((error) =>
          Effect.logWarning("failed to save full tool output", { file, cause: error }).pipe(Effect.as(describe(error))),
        ),
      )
      const marker = `[showing ${range}; ${
        failure === undefined ? `full output saved to ${file}` : `full output could not be saved: ${failure}`
      }]`

      type TextSegment = {
        readonly kind: "text"
        readonly item: Extract<Tool.Content, { type: "text" }>
        readonly start: number
        readonly end: number
        readonly value: string
      }
      type FileSegment = {
        readonly kind: "file"
        readonly item: Extract<Tool.Content, { type: "file" }>
        readonly position: number
      }
      const segments: Array<TextSegment | FileSegment> = []
      let joined = ""
      for (const item of content) {
        if (item.type !== "text") {
          segments.push({ kind: "file", item, position: joined.length })
          continue
        }
        const separator = joined === "" || joined.endsWith("\n") ? "" : "\n"
        const start = joined.length
        const value = separator + item.text
        joined += value
        segments.push({ kind: "text", item, start, end: joined.length, value })
      }
      const sliceText = (segment: TextSegment, from: number, to: number) => {
        const start = Math.max(from, segment.start) - segment.start
        const end = Math.min(to, segment.end) - segment.start
        return end > start ? segment.value.slice(start, end) : ""
      }
      const headCutAt = headShown.length
      const bounded: Tool.Content[] = []
      for (const segment of segments) {
        if (segment.kind === "file") {
          if (segment.position <= headCutAt) bounded.push(segment.item)
          continue
        }
        const slice = sliceText(segment, 0, headCutAt)
        if (slice.length > 0) bounded.push({ ...segment.item, text: slice })
      }
      bounded.push({ type: "text", text: marker })
      for (const segment of segments) {
        if (segment.kind === "file") {
          if (segment.position > headCutAt) bounded.push(segment.item)
          continue
        }
        const slice = sliceText(segment, tailCut, text.length)
        if (slice.length > 0) bounded.push({ ...segment.item, text: slice })
      }
      return {
        ...result,
        content: bounded,
        metadata: { ...result.metadata, truncated: true, ...(failure === undefined && { outputPath: file }) },
      }
    })

    const save = Effect.fnUntraced(function* (bytes: Uint8Array, extension: string) {
      const file = path.join(directory, fileName() + extension)
      yield* fs.writeWithDirs(file, bytes).pipe(Effect.orDie)
      sweeper.wake()
      return file
    })

    return Service.of({
      transform: state.transform,
      reload: state.reload,
      truncate,
      save,
      cleanup: () => cleanup(fs, directory).pipe(Effect.asVoid),
    })
  }),
)

const cleanupLayer = Layer.effect(
  Cleanup,
  Effect.gen(function* () {
    const fs = yield* FSUtil.Service
    const global = yield* Global.Service
    const directory = path.join(global.data, DIRECTORY)
    const wake = yield* Queue.sliding<void>(1)
    const sweep = Effect.gen(function* () {
      yield* Queue.clear(wake)
      return yield* cleanup(fs, directory)
    })
    // Run one startup sweep, then only keep the hourly timer armed while retained files exist on disk.
    yield* sweep.pipe(
      Effect.flatMap((remaining) => (remaining === 0 ? Queue.take(wake) : Effect.void)),
      Effect.andThen(Effect.sleep(Duration.hours(1))),
      Effect.forever,
      Effect.forkScoped,
    )
    return Cleanup.of({ wake: () => Queue.offerUnsafe(wake, undefined) })
  }),
)

const cleanupNode = makeGlobalNode({
  service: Cleanup,
  layer: cleanupLayer,
  deps: [FSUtil.node, Global.node],
})

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [FSUtil.node, Global.node, cleanupNode],
})

/** Budgets output to a fraction of the model's context window, matching the defaults at 200k tokens. */
function modelLimits(contextLimit: number | undefined): Limits | undefined {
  if (contextLimit === undefined || !Number.isFinite(contextLimit) || contextLimit <= 0) return undefined
  const scale = contextLimit / REFERENCE_CONTEXT
  return {
    maxLines: clamp(Math.floor(MAX_LINES * scale), MIN_MODEL_LINES, MAX_MODEL_LINES),
    maxBytes: clamp(Math.floor(MAX_BYTES * scale), MIN_MODEL_BYTES, MAX_MODEL_BYTES),
  }
}

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value))

/** How many lines `text` has, not counting an empty one after a final line break. Counts without splitting. */
function countLines(text: string) {
  if (text === "") return 0
  let count = 1
  for (let index = text.indexOf("\n"); index !== -1 && index < text.length - 1; index = text.indexOf("\n", index + 1))
    count++
  return count
}

/** Where the line after the first `count` lines starts, or the end of `text`. */
function afterLines(text: string, count: number) {
  let index = 0
  for (let line = 0; line < count; line++) {
    const next = text.indexOf("\n", index)
    if (next === -1) return text.length
    index = next + 1
  }
  return index
}

const encoder = new TextEncoder()
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" })

/** The longest start of `text` that fits in `budget` UTF-8 bytes without splitting a character, emoji included. */
function byteBoundary(text: string, budget: number) {
  // encodeInto only encodes what fits in the buffer, and stops at a whole code point.
  const index = encoder.encodeInto(text, new Uint8Array(Math.max(0, budget))).read
  if (index === text.length || index === 0) return index
  const before = text.charCodeAt(index - 1)
  const after = text.charCodeAt(index)
  // Two ASCII characters always have a boundary between them, except the two halves of \r\n.
  if (before < 0x80 && after < 0x80) return before === 13 && after === 10 ? index - 1 : index
  // Otherwise back off to the start of the grapheme the cut is in. A line break always ends one, so segmenting from the
  // start of the line keeps flag pairs and long emoji sequences exact; one code point past the cut gives the context.
  const start = text.lastIndexOf("\n", index - 1) + 1
  return start + (graphemes.segment(text.slice(start, index + 2)).containing(index - start)?.index ?? index - start)
}

/** The earliest start of a suffix of `text` that fits in `budget` UTF-8 bytes without splitting a grapheme. */
function suffixBoundary(text: string, budget: number) {
  if (budget <= 0) return text.length
  if (Buffer.byteLength(text, "utf-8") <= budget) return 0
  let low = 0
  let high = text.length
  while (low < high) {
    const middle = Math.floor((low + high) / 2)
    if (Buffer.byteLength(text.slice(middle), "utf-8") <= budget) high = middle
    else low = middle + 1
  }
  const index = low
  if (index >= text.length) return index
  const before = text.charCodeAt(index - 1)
  const after = text.charCodeAt(index)
  if (before < 0x80 && after < 0x80) return before === 13 && after === 10 ? index + 1 : index
  const start = text.lastIndexOf("\n", index - 1) + 1
  const segment = graphemes.segment(text.slice(start, index + 2)).containing(index - start)
  if (!segment || segment.index === index - start) return index
  return start + segment.index + segment.segment.length
}

function stripTrailingLineBreak(text: string) {
  if (text.endsWith("\r\n")) return text.slice(0, -2)
  if (text.endsWith("\n")) return text.slice(0, -1)
  return text
}
