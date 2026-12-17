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

      // Cut once, at the line or byte limit, whichever comes first, so a line too long for the space left shows its
      // start. The preview never ends on a line break.
      const end = Math.min(afterLines(text, limits.maxLines), byteBoundary(text, limits.maxBytes))
      const shown = text.slice(0, text.endsWith("\r\n", end) ? end - 2 : text.endsWith("\n", end) ? end - 1 : end)
      const file = path.join(directory, fileName())
      const failure = yield* fs.ensureDir(directory).pipe(
        Effect.andThen(fs.writeFileString(file, text)),
        Effect.tap(() => Effect.sync(sweeper.wake)),
        Effect.as(undefined),
        Effect.catch((error) =>
          Effect.logWarning("failed to save full tool output", { file, cause: error }).pipe(Effect.as(describe(error))),
        ),
      )
      // Counted before the final line break is stripped, so a blank last line still counts.
      const shownLines = countLines(text.slice(0, end))
      const lastLineCut =
        shownLines > 0 &&
        shown.length < text.length &&
        !text.startsWith("\n", shown.length) &&
        !text.startsWith("\r\n", shown.length)
      const range = shownLines === 0 ? "0 lines" : `lines 1-${shownLines}`
      const marker = `[showing ${range} of ${totalLines}${lastLineCut ? " (last line cut)" : ""}; ${
        failure === undefined ? `full output saved to ${file}` : `full output could not be saved: ${failure}`
      }]`
      const bounded: Tool.Content[] = []
      let remaining = shown.length
      let separator = false
      let marked = false
      for (const item of content) {
        if (item.type === "file") {
          bounded.push(item)
          continue
        }
        if (separator && remaining > 0) remaining--
        separator = item.text !== "" && !item.text.endsWith("\n")
        if (!marked && remaining >= item.text.length) {
          bounded.push(item)
          remaining -= item.text.length
          continue
        }
        if (remaining > 0) bounded.push({ ...item, text: item.text.slice(0, remaining) })
        if (!marked) bounded.push({ type: "text", text: marker })
        remaining = 0
        marked = true
      }
      if (!marked) bounded.push({ type: "text", text: marker })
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
