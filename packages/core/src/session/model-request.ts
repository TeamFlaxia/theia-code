export * as SessionModelRequest from "./model-request.js"

import {
  ai,
  AssistantMessage,
  GenerationOptions,
  type GenerationOptionsFields,
  type LLMRequest,
  Media,
  type MediaPart,
  Message,
  SystemPart,
  ToolMessage,
  ToolResultPart,
  UserMessage,
  TextPart,
  type StreamOptions,
} from "@opencode/ai/effect"
import type {
  SessionCompaction,
  SessionContext,
  SessionGenerate,
  SessionRequest,
  SessionRequestKind,
  SessionTitle,
} from "@opencode/plugin/effect/session"
import type { Agent } from "@opencode/schema/agent"
import type { Model } from "@opencode/schema/model"
import type { ContentPart } from "@opencode/ai/effect"
import type { Content } from "@opencode/schema/tool"
import { Cause, Context, Effect, Layer, Option, Result, Stream } from "effect"
import { HttpClientRequest, HttpClientResponse } from "effect/http"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { App } from "../app.js"
import { Flag } from "../flag.js"
import { Instructions } from "../instructions/index.js"
import { Mime } from "../mime.js"
import { Pdf } from "../pdf.js"
import { Permission } from "../permission.js"
import { PluginHooks } from "../plugin/hooks.js"
import { QuestionTool } from "../tool/plugin/question.js"
import { Tool } from "../tool.js"
import { Token } from "../util/token.js"
import { SessionAffinity } from "./affinity.js"
import { SessionHookMessage } from "./hook-message.js"
import { MediaLimit } from "./media-limit.js"
import { SessionModelTransport } from "./model-transport.js"
import { SessionRunnerModel } from "./runner/model.js"
import { SessionSchema } from "./schema.js"
import { SessionSystemPrompt } from "./system-prompt.js"
import { SessionToolDeclarations } from "./tool-declarations.js"
import { type AttachmentPaths, toLLMMessage } from "./runner/to-llm-message.js"
import type { SessionMessage } from "./message.js"

const IMAGE_BYTES_TRIGGER = 25 * 1024 * 1024 // 25 MiB
const IMAGE_BYTES_TARGET = 15 * 1024 * 1024 // 15 MiB
// Audio and video are larger and fewer, so they keep a few of the newest within a budget of their own. Together with the
// image budget a request stays under Gemini's 100 MB inline limit.
const AUDIO_VIDEO_TRIGGER = { bytes: 60 * 1024 * 1024, count: 4 }
const AUDIO_VIDEO_TARGET = { bytes: 30 * 1024 * 1024, count: 2 }
const IMAGE_REMOVED =
  "[This image was removed to reduce the request size and is no longer visible. Do not make claims about its contents from memory. If needed, retrieve it again with an available tool or ask the user to attach it again.]"
// Used when the catalog has no output limit for the model.
const OUTPUT_TOKEN_FALLBACK = 32_000
// No reply needs more, however much the model allows.
const OUTPUT_TOKEN_MAX = 256_000
// Prompt text is estimated at about 4 characters per token, which can run low on dense text such as code.
const ESTIMATE_ERROR = 0.15
// Share of the window a turn leaves unused when its output limit is fitted to the room left. Providers count a few
// tokens more than we do (chat template, tool schemas), and strict ones reject input plus output past the window.
// Compaction sizes its summary against its own reserve instead.
const WINDOW_HEADROOM = 0.01
// Never ask for less; only reachable with automatic compaction off, since it keeps the window from filling this far.
const OUTPUT_TOKEN_MIN = 1_024
// Newest tool results kept once the prompt fills half the model window.
const TRIM_KEEP_1 = 20
// Newest tool results kept once the prompt fills four fifths of the model window.
const TRIM_KEEP_2 = 10
// Prompt fill, as a share of the window, where old tool results start being replaced.
const TRIM_THRESHOLD_1 = 0.5
// Prompt fill, as a share of the window, where fewer tool results are kept.
const TRIM_THRESHOLD_2 = 0.8
// Trim the frontier in fixed chunks so it holds still while new tool results arrive instead of advancing on every
// step and rewriting a prompt cache prefix each time.
const TRIM_CHUNK = 5
const TOOL_RESULT_REMOVED =
  "[An earlier tool result was removed to reduce the request size and is no longer visible. Re-run the tool if you need it again.]"

export type InteractionError = Permission.DeclinedError | Permission.CancelledError | QuestionTool.CancelledError
/** Tool failures and interactions that stop the step or require a new Location. */
export type ExecuteError = Tool.Error | InteractionError

export interface Prepared<Event = SessionRequest> {
  readonly event: Event
  readonly request: LLMRequest
  readonly options: StreamOptions
  /** Provide around the call: the WebSocket pool and this request's plugin taps, when it uses WebSocket. */
  readonly context?: Context.Context<never>
  readonly retry: (event: PluginHooks.Domains["session"]["retry"]) => Effect.Effect<void>
  /** Runs a tool call against the tools this request advertised. */
  readonly executeTool: (
    input: Parameters<Tool.Snapshot["execute"]>[0],
  ) => Effect.Effect<Tool.NormalizedResult, ExecuteError>
}

export interface Input {
  readonly session: SessionSchema.Info
  readonly agent: Agent.ID
  readonly model: SessionRunnerModel.Resolved
  readonly tools?: Tool.Snapshot
  readonly system: Array<SystemPart>
  readonly messages: Array<SessionHookMessage.RequestMessage>
  /** Only the durable runner may use a stateful WebSocket. */
  readonly webSocket?: "session"
  /** Prompt size, measured by the provider or estimated. The default output limit leaves room for it. */
  readonly inputTokens?: { readonly measured: number; readonly estimated: number }
  /** Replace old tool results with a notice once the prompt fills the window. Request-only, never stored. */
  readonly trim?: boolean
}

/** The default output limit: the catalog limit, fitted to the room the prompt leaves in the context window. */
export const outputLimit = (limit: Model.Info["limit"], inputTokens?: Input["inputTokens"], headroom = 0) => {
  const requested = Math.min(limit.output > 0 ? limit.output : OUTPUT_TOKEN_FALLBACK, OUTPUT_TOKEN_MAX)
  if (inputTokens === undefined || limit.context <= 0) return requested
  const room =
    Math.floor(limit.context * (1 - headroom)) -
    inputTokens.measured -
    Math.ceil(inputTokens.estimated * (1 + ESTIMATE_ERROR))
  return Math.min(requested, Math.max(OUTPUT_TOKEN_MIN, room))
}

// Mirrors SessionCompaction's input window, so a prompt trims against the same budget summarization measures.
const inputWindow = (limit: Model.Info["limit"]) =>
  limit.input && limit.context ? Math.min(limit.input, limit.context) : limit.input || limit.context

/** Newest tool results to keep at the prompt's current fill; `undefined` keeps every result. */
export const trimKeep = (limit: Model.Info["limit"], fill: number) => {
  const window = inputWindow(limit)
  if (window <= 0) return
  if (fill >= window * TRIM_THRESHOLD_2) return TRIM_KEEP_2
  if (fill >= window * TRIM_THRESHOLD_1) return TRIM_KEEP_1
}

// Media token estimates mirror SessionCompaction's estimator so trimming measures the same payloads.
const IMAGE_TOKEN_ESTIMATE = 1_500
const PDF_TOKEN_ESTIMATE = 2_000
// Gemini spends about 300 tokens a second on video and 32 on audio, about 500 or 650 base64 characters per token.
const VIDEO_BASE64_PER_TOKEN = 500
const AUDIO_BASE64_PER_TOKEN = 650

const estimateMedia = (mime: string, base64Length: number) => {
  const type = mime.toLowerCase()
  if (type.startsWith("image/")) return IMAGE_TOKEN_ESTIMATE
  if (type === "application/pdf") return PDF_TOKEN_ESTIMATE
  if (type.startsWith("video/")) return Math.max(IMAGE_TOKEN_ESTIMATE, Math.ceil(base64Length / VIDEO_BASE64_PER_TOKEN))
  if (type.startsWith("audio/")) return Math.ceil(base64Length / AUDIO_BASE64_PER_TOKEN)
  return 0
}

// Deliberately mirrors SessionCompaction's estimator, minus system and tool schemas, so the trim triggers slightly
// later rather than earlier.
const estimatePart = (part: ContentPart) => {
  // An encrypted native compaction has no locally measurable size.
  if (part.type === "compaction") return Token.estimate(part.text ?? "")
  if (part.type === "effort") return 0
  if (part.type === "text" || part.type === "reasoning") return Token.estimate(part.text)
  if (part.type === "media") return estimateMedia(part.media.mediaType, mediaBytes(part.media))
  if (part.type === "tool-call") return Token.estimate(part.name + (JSON.stringify(part.input) ?? ""))
  if (part.result.type === "content")
    return part.result.value.reduce(
      (sum, content) =>
        sum +
        (content.type === "text" ? Token.estimate(content.text) : estimateMedia(content.mime, content.uri.length)),
      0,
    )
  const value = part.result.value
  return Token.estimate(typeof value === "string" ? value : (JSON.stringify(value) ?? ""))
}

export const estimateMessages = (messages: LLMRequest["messages"]) =>
  messages.reduce((sum, message) => sum + message.content.reduce((parts, part) => parts + estimatePart(part), 0), 0)

const isRemovedToolResult = (part: ToolResultPart) => {
  const result = part.result
  return (
    typeof result === "object" &&
    result !== null &&
    "type" in result &&
    result.type === "text" &&
    "value" in result &&
    result.value === TOOL_RESULT_REMOVED
  )
}

/**
 * Replaces old tool results with a notice, keeping at least the newest `keep` results and every result from the
 * newest step, which the model is about to reason over. Messages stay in place, so call/result pairing and message
 * indices survive; the model still sees a result for every call.
 *
 * The cut advances only in chunks of `TRIM_CHUNK` old results and never moves backward. Holding the frontier still
 * while new results arrive keeps the request prefix, and with it the provider prompt cache, stable across steps
 * instead of rewriting one more early result each time. Results that already carry the notice are left untouched,
 * so lowering `keep` from the first threshold to the second rewrites only the results it newly removes.
 */
export const trimToolResults = (messages: LLMRequest["messages"], keep: number): LLMRequest["messages"] => {
  const targets: Array<{ readonly index: number; readonly part?: number }> = []
  messages.forEach((message, index) => {
    if (message.role === "tool") {
      targets.push({ index })
      return
    }
    if (message.role !== "assistant") return
    message.content.forEach((part, partIndex) => {
      if (part.type === "tool-result") targets.push({ index, part: partIndex })
    })
  })
  if (targets.length === 0) return messages
  // The last assistant message with a tool call opens the step in progress; everything from there on is kept.
  const newestStep = messages.findLastIndex(
    (message) => message.role === "assistant" && message.content.some((part) => part.type === "tool-call"),
  )
  const eligible = targets.filter((target) => newestStep < 0 || target.index < newestStep)
  const newest = targets.length - eligible.length
  const wanted = Math.max(0, keep)
  // When the newest step alone fills the keep count, every older result can be replaced. Otherwise stop at the
  // newest `wanted` results and round down to a chunk, keeping any results the chunk cannot yet justify removing.
  const maxCut =
    newest >= wanted ? eligible.length : Math.min(eligible.length, Math.max(0, targets.length - wanted))
  const cutCount = Math.floor(maxCut / TRIM_CHUNK) * TRIM_CHUNK
  if (cutCount === 0) return messages
  const cut = new Set(eligible.slice(0, cutCount).map((target) => targetKey(target.index, target.part)))
  let changed = false
  const next = messages.map((message, index) => {
    if (message.role === "tool") {
      if (!cut.has(targetKey(index))) return message
      const content = message.content.map((part) =>
        isRemovedToolResult(part)
          ? part
          : ToolResultPart.make({ ...part, result: TOOL_RESULT_REMOVED, resultType: "text" }),
      )
      if (content.every((part, position) => part === message.content[position])) return message
      changed = true
      return new ToolMessage({ ...message, content })
    }
    if (message.role !== "assistant") return message
    if (!message.content.some((_, partIndex) => cut.has(targetKey(index, partIndex)))) return message
    const content = message.content.map((part, partIndex) => {
      if (part.type !== "tool-result" || !cut.has(targetKey(index, partIndex)) || isRemovedToolResult(part)) return part
      return ToolResultPart.make({ ...part, result: TOOL_RESULT_REMOVED, resultType: "text" })
    })
    if (content.every((part, position) => part === message.content[position])) return message
    changed = true
    return new AssistantMessage({ ...message, content })
  })
  return changed ? next : messages
}

const targetKey = (index: number, part?: number) => `${index}:${part ?? "message"}`

const compareToolNames = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

interface SchemaCow {
  readonly source: object
  live: object | undefined
}

interface SchemaProxy {
  readonly cow: SchemaCow
  readonly path: ReadonlyArray<PropertyKey>
}

const schemaProxies = new WeakMap<object, SchemaProxy>()

const schemaRecord = (node: object) => node as Record<PropertyKey, unknown>

const schemaNodeAt = (root: object, path: ReadonlyArray<PropertyKey>): unknown => {
  let node: unknown = root
  for (const key of path) {
    if (typeof node !== "object" || node === null) return undefined
    node = schemaRecord(node)[key]
  }
  return node
}

const schemaNode = (cow: SchemaCow, path: ReadonlyArray<PropertyKey>) =>
  schemaNodeAt(cow.live ?? cow.source, path)

const cloneSchema = (cow: SchemaCow) => {
  cow.live ??= structuredClone(cow.source)
  return cow.live
}

const unwrapSchema = (value: unknown): unknown => {
  if (typeof value !== "object" || value === null) return value
  const proxy = schemaProxies.get(value)
  return proxy ? schemaNode(proxy.cow, proxy.path) : value
}

const schemaOwnKeys = (node: object): Array<string | symbol> => [
  ...Object.getOwnPropertyNames(node),
  ...Object.getOwnPropertySymbols(node),
]

/**
 * Gives a hook a mutable view of a shared tool schema without copying it up front. Reads share
 * the original object and the first write clones the whole schema with structuredClone, so an
 * untouched tool keeps its schema identity and every request sees only its own hook edits.
 */
const editableSchema = <T>(schema: T): T => {
  if (typeof schema !== "object" || schema === null) return schema
  const cow: SchemaCow = { source: schema, live: undefined }
  const wrap = (path: ReadonlyArray<PropertyKey>, target: object): object => {
    const proxy = new Proxy(target, {
      get(_target, prop) {
        const node = schemaNode(cow, path)
        if (typeof node !== "object" || node === null) return undefined
        const value = schemaRecord(node)[prop]
        if (typeof value !== "object" || value === null) return value
        return wrap([...path, prop], value)
      },
      set(_target, prop, value) {
        const live = cloneSchema(cow)
        const node = schemaNodeAt(live, path)
        if (typeof node !== "object" || node === null) return false
        schemaRecord(node)[prop] = unwrapSchema(value)
        return true
      },
      deleteProperty(_target, prop) {
        const live = cloneSchema(cow)
        const node = schemaNodeAt(live, path)
        if (typeof node !== "object" || node === null) return false
        return delete schemaRecord(node)[prop]
      },
      defineProperty(_target, prop, descriptor) {
        const live = cloneSchema(cow)
        const node = schemaNodeAt(live, path)
        if (typeof node !== "object" || node === null) return false
        Object.defineProperty(node, prop, descriptor)
        return true
      },
      has(_target, prop) {
        const node = schemaNode(cow, path)
        return typeof node === "object" && node !== null ? prop in node : false
      },
      ownKeys() {
        const node = schemaNode(cow, path)
        return typeof node === "object" && node !== null ? schemaOwnKeys(node) : []
      },
      getOwnPropertyDescriptor(_target, prop) {
        const node = schemaNode(cow, path)
        if (typeof node !== "object" || node === null) return undefined
        return Object.getOwnPropertyDescriptor(node, prop)
      },
    })
    schemaProxies.set(proxy, { cow, path })
    return proxy
  }
  return wrap([], schema) as T
}

/** Returns the shared schema when untouched, or the hook's clone after an in-place edit. */
const materializeSchema = <T>(schema: T): T => {
  if (typeof schema !== "object" || schema === null) return schema
  const proxy = schemaProxies.get(schema)
  return proxy ? (schemaNode(proxy.cow, proxy.path) as T) : schema
}

interface History {
  readonly model: SessionRunnerModel.Resolved
  readonly messages: ReadonlyArray<SessionMessage.Info>
  readonly spotlight?: boolean
  readonly attachmentPaths?: AttachmentPaths
}

export const replay = (input: History) => {
  const metadataKey = input.model.model.api.metadataKey ?? input.model.model.provider
  const messages: SessionHookMessage.RequestMessage[] = []
  for (const message of input.messages) {
    for (const item of toLLMMessage(
      message,
      input.model.ref,
      metadataKey,
      input.attachmentPaths,
      input.model.credentialID,
      input.spotlight,
    )) {
      // Hooks read each stored message's metadata on the messages built from it; `prepare` strips it before the request.
      messages.push(
        message.metadata === undefined || item.id !== message.id ? item : { ...item, metadata: message.metadata },
      )
    }
  }
  return { metadataKey, messages }
}

export const baseTranscript = (
  input: History & {
    readonly agent: Agent.Info
    readonly tools: Tool.Snapshot
    readonly initial: ReadonlyArray<Instructions.Rendered>
  },
) => {
  return {
    ...replay(input),
    system: [
      SystemPart.make(input.agent.system ? input.agent.system : SessionSystemPrompt.make()),
      {
        ...SystemPart.make(Instructions.join(input.initial)),
        metadata: { experimental: { instructions: input.initial } },
      },
    ].filter((part) => part.text.length > 0),
  }
}

const mimeToModality = (mime: string) => {
  if (mime.startsWith("image/")) return "image"
  if (mime.startsWith("audio/")) return "audio"
  if (mime.startsWith("video/")) return "video"
  if (mime === "application/pdf") return "pdf"
}

// xAI rejects any other image type (e.g. GIF) with invalid_image, and the stored image would fail every later turn.
const XAI_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/webp"])

// Which APIs can carry audio and video at all; whether a model accepts them comes from its input modalities. Other
// APIs reject them, even for a model that lists the modality (e.g. a Gemini model behind an OpenAI Chat-compatible route).
const AUDIO_APIS = new Set(["generate-content", "interactions", "responses"])
const VIDEO_APIS = new Set(["generate-content", "interactions"])

type MediaUpdate = string | { readonly mime: string } | undefined

const unsupportedMedia = (
  media: {
    readonly mime: string
    readonly name: string | undefined
    readonly inline:
      | { readonly kind: "base64"; readonly data: string }
      | { readonly kind: "bytes"; readonly data: Uint8Array }
      | undefined
    readonly data: () => Uint8Array | undefined
  },
  capabilities: Model.Capabilities,
  provider: string | undefined,
  api: string | undefined,
): MediaUpdate => {
  // Stored media can carry any case or parameters (MCP servers report them as-is), so classify the bare type.
  const declared = Mime.essence(media.mime)
  const modality = mimeToModality(declared)
  if (!modality) return
  const label = media.name ? `"${media.name}"` : modality
  let mime = declared
  if (modality === "image" && media.inline !== undefined) {
    const valid =
      media.inline.kind === "base64" ? Mime.isValidBase64(media.inline.data) : media.inline.data.byteLength > 0
    if (!valid) return `ERROR: Cannot read ${label} (the image data is empty or not valid base64). Inform the user.`
    const detected =
      media.inline.kind === "base64"
        ? Mime.detectMediaFromBase64(media.inline.data)
        : Mime.detectMedia(media.inline.data.subarray(0, 64))
    if (detected !== undefined && !detected.startsWith("image/"))
      return `ERROR: Cannot read ${label} (unsupported image format: ${detected}). Inform the user.`
    if (detected !== undefined) mime = detected
  }
  const apis = modality === "audio" ? AUDIO_APIS : modality === "video" ? VIDEO_APIS : undefined
  const unsupported =
    !capabilities.input.some((item) => item.startsWith(modality)) ||
    (apis !== undefined && api !== undefined && !apis.has(api))
      ? modality
      : provider === "xai" && modality === "image" && !XAI_IMAGE_MIMES.has(mime)
        ? mime
        : undefined
  if (unsupported)
    return `ERROR: Cannot read ${label} (this model does not support ${unsupported} input). Inform the user.`
  // Providers reject a PDF that needs a password, and the stored one would fail every later turn.
  const bytes = modality === "pdf" ? media.data() : undefined
  if (bytes && Pdf.needsPassword(bytes))
    return `ERROR: Cannot read ${media.name ? `"${media.name}"` : "pdf"} (the PDF is password protected). Inform the user and ask for a copy without a password.`
  if (mime !== declared) return { mime }
}

// The inline budget counts base64 characters, which are ASCII, so a string's length is its size without scanning it.
// Remote and provider-referenced media carry no local payload and never count toward the inline budget.
export const mediaBytes = (media: Media.Asset) => {
  if (media.source.type === "base64") return media.source.data.length
  if (media.source.type === "bytes") return Math.ceil(media.source.data.byteLength / 3) * 4
  return 0
}

const mapChanged = <T>(items: ReadonlyArray<T>, map: (item: T) => T): ReadonlyArray<T> => {
  let out: Array<T> | undefined
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!
    const next = map(item)
    if (out) {
      out.push(next)
      continue
    }
    if (next === item) continue
    out = items.slice(0, i)
    out.push(next)
  }
  return out ?? items
}

/** Replaces media with text or a repaired MIME type; messages without changes are returned unchanged. */
const replaceMedia = (
  messages: LLMRequest["messages"],
  replace: (media: {
    mime: string
    name: string | undefined
    bytes: () => number
    inline:
      | { readonly kind: "base64"; readonly data: string }
      | { readonly kind: "bytes"; readonly data: Uint8Array }
      | undefined
    data: () => Uint8Array | undefined
  }) => MediaUpdate,
) => {
  const media = (part: MediaPart) => {
    const source = part.media.source
    const inline =
      source.type === "bytes"
        ? ({ kind: "bytes", data: source.data } as const)
        : source.type === "base64"
          ? ({ kind: "base64", data: source.data } as const)
          : undefined
    const update = replace({
      mime: part.media.mediaType,
      name: part.filename,
      bytes: () => mediaBytes(part.media),
      inline,
      data: () =>
        source.type === "bytes"
          ? source.data
          : source.type === "base64"
            ? Buffer.from(source.data, "base64")
            : undefined,
    })
    if (update === undefined) return part
    if (typeof update === "string") return TextPart.make(update)
    if (source.type !== "base64" && source.type !== "bytes") return part
    return { ...part, media: Media.from({ ...source, mediaType: update.mime }, part.media) }
  }
  const toolResult = (part: ToolResultPart) => {
    if (part.result.type !== "content") return part
    const result = part.result
    const value = mapChanged(result.value, (item): Content => {
      if (item.type !== "file") return item
      const base64 = /^data:[^,]*;base64,/i.test(item.uri) ? item.uri.slice(item.uri.indexOf(",") + 1) : undefined
      const update = replace({
        mime: item.mime,
        name: item.name,
        bytes: () => item.uri.length,
        inline: base64 === undefined ? undefined : { kind: "base64", data: base64 },
        data: () => (base64 === undefined ? undefined : Buffer.from(base64, "base64")),
      })
      if (update === undefined) return item
      if (typeof update === "string") return { type: "text", text: update }
      if (base64 === undefined) return { ...item, mime: update.mime }
      return { ...item, mime: update.mime, uri: `data:${update.mime};base64,${base64}` }
    })
    return value === result.value ? part : { ...part, result: { ...result, value } }
  }
  return mapChanged(messages, (message) => {
    switch (message.role) {
      case "system":
        return message
      case "user": {
        const content = mapChanged(message.content, (part) => (part.type === "media" ? media(part) : part))
        return content === message.content ? message : new UserMessage({ ...message, content })
      }
      case "assistant": {
        const content = mapChanged(message.content, (part) => {
          if (part.type === "media") return media(part)
          return part.type === "tool-result" ? toolResult(part) : part
        })
        return content === message.content ? message : new AssistantMessage({ ...message, content })
      }
      case "tool": {
        const content = mapChanged(message.content, toolResult)
        return content === message.content ? message : new ToolMessage({ ...message, content })
      }
    }
  })
}

export const unsupportedParts = (
  messages: LLMRequest["messages"],
  capabilities: Model.Capabilities,
  provider?: string,
  api?: string,
) => replaceMedia(messages, (media) => unsupportedMedia(media, capabilities, provider, api))

const mediaKind = (mime: string): MediaLimit.MediaKind | undefined => mimeToModality(Mime.essence(mime))

const removedNote = (media: { mime: string; name: string | undefined }) => {
  const kind = mediaKind(media.mime)
  if (kind === "image") return IMAGE_REMOVED
  const label = kind === "pdf" ? "PDF" : (kind ?? "attachment")
  return `[This ${label} was removed to reduce the request size and is no longer available. Do not make claims about its contents from memory. If needed, read ${media.name ?? "the file"} again or ask the user to attach it again.]`
}

const forEachMedia = (messages: LLMRequest["messages"], visit: (mime: string, size: number) => void) => {
  for (const message of messages) {
    for (const part of message.content) {
      if (part.type === "media") {
        visit(part.media.mediaType, mediaBytes(part.media))
        continue
      }
      if (part.type !== "tool-result" || part.result.type !== "content") continue
      for (const item of part.result.value) {
        if (item.type === "file") visit(item.mime, item.uri.startsWith("data:") ? item.uri.length : 0)
      }
    }
  }
}

/** Counts sendable media parts per kind and sums their inline byte size in `boundMedia` units. */
export const measureMedia = (messages: LLMRequest["messages"]) => {
  const counts = { image: 0, pdf: 0, video: 0, audio: 0 }
  let bytes = 0
  forEachMedia(messages, (mime, size) => {
    const kind = mediaKind(mime)
    if (kind === undefined) return
    counts[kind]++
    bytes += size
  })
  return { counts, bytes }
}

/** Keeps the newest media within default and learned budgets, replacing older items with a note to read them again. */
export const boundMedia = (messages: LLMRequest["messages"], overrides?: MediaLimit.Bounds) => {
  const base = bound(
    bound(
      messages,
      (mime) => mediaKind(mime) === "image",
      { bytes: IMAGE_BYTES_TRIGGER },
      { bytes: IMAGE_BYTES_TARGET },
    ),
    (mime) => {
      const kind = mediaKind(mime)
      return kind === "audio" || kind === "video"
    },
    AUDIO_VIDEO_TRIGGER,
    AUDIO_VIDEO_TARGET,
  )
  if (overrides === undefined) return base
  const counted = MediaLimit.KINDS.reduce((current, kind) => {
    const cap = overrides.counts?.[kind]
    if (cap === undefined) return current
    return bound(
      current,
      (mime) => mediaKind(mime) === kind,
      { bytes: Infinity, count: cap.trigger },
      { bytes: Infinity, count: cap.target },
    )
  }, base)
  if (overrides.totalBytes === undefined) return counted
  return bound(
    counted,
    (mime) => mediaKind(mime) !== undefined,
    { bytes: overrides.totalBytes.trigger },
    { bytes: overrides.totalBytes.target },
  )
}

type Budget = { readonly bytes: number; readonly count?: number }

const bound = (
  messages: LLMRequest["messages"],
  matches: (mime: string) => boolean,
  trigger: Budget,
  target: Budget,
) => {
  const sizes: Array<number> = []
  forEachMedia(messages, (mime, size) => {
    if (matches(mime)) sizes.push(size)
  })
  if (sizes.length === 0) return messages
  // Replay the media in order, dropping the oldest down to the target whenever the kept payload passes the trigger.
  // A new item then moves the cut only every (trigger - target) instead of on every request, so the replaced prefix,
  // and with it the provider's prompt cache, stays the same between cuts.
  let cut = 0
  let kept = 0
  for (let index = 0; index < sizes.length; index++) {
    kept += sizes[index]!
    if (kept <= trigger.bytes && index + 1 - cut <= (trigger.count ?? Infinity)) continue
    while (kept > target.bytes || index + 1 - cut > (target.count ?? Infinity)) kept -= sizes[cut++]!
  }
  if (cut === 0) return messages

  let index = 0
  return replaceMedia(messages, (media) => {
    if (!matches(media.mime)) return
    const position = index++
    if (position >= cut) return
    // Remote media in the trimmed prefix only helps satisfy a count limit.
    if (trigger.count === undefined && sizes[position] === 0) return
    return removedNote(media)
  })
}

type Definitions = PluginHooks.Domains["session"]["context"]["tools"]

/** Builds the model request for each session flow. Each entry runs its own plugin hook. */
export interface Interface {
  /** Apply provider routing and HTTP hooks to a prepared request without changing its prompt. */
  readonly provider: (
    scope: Omit<PluginHooks.Domains["session"]["model.request"], "baseURL" | "headers">,
    projectID: Project.ID,
    base: LLMRequest,
  ) => Effect.Effect<Pick<Prepared, "request" | "options">>
  readonly primary: (input: Input) => Effect.Effect<Prepared<SessionContext>>
  readonly compaction: (input: Input) => Effect.Effect<Prepared<SessionCompaction>>
  readonly generate: (input: Input) => Effect.Effect<Prepared<SessionGenerate>>
  readonly title: (input: Input) => Effect.Effect<Prepared<SessionTitle>>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SessionModelRequest") {}

const replaceCodeModeParallel = (system: Array<SystemPart>): Array<SystemPart> => {
  const first = system[0]
  if (first === undefined) return system
  const text = first.text.replace(SessionSystemPrompt.PARALLEL_TOOLS_LINE, SessionSystemPrompt.CODEMODE_PARALLEL_LINE)
  if (text === first.text) return system
  return [{ ...first, text }, ...system.slice(1)]
}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const hooks = yield* PluginHooks.Service
    const transport = yield* SessionModelTransport.Service
    const app = yield* App.Service
    const flags = Option.getOrUndefined(yield* Effect.serviceOption(Flag.Service))
    const mediaLimits = Option.getOrUndefined(yield* Effect.serviceOption(MediaLimit.Service))
    const toolDeclarations = SessionToolDeclarations.make()
    const prepare = Effect.fn("SessionModelRequest.prepare")(function* <
      S extends SessionRequest & { tools?: Definitions },
    >(kind: SessionRequestKind, input: Input, shape: (draft: SessionRequest, tools: Definitions) => Effect.Effect<S>) {
      const session = input.session
      const model = input.model
      const scope = { sessionID: session.id, agent: input.agent, model: model.ref, kind }
      const tools = input.tools ?? {
        definitions: [],
        execute: () => new Tool.Error({ message: "Tools are not available for this request" }),
      }
      // Hooks see messages in hook shape; with none to run, the history isn't converted at all
      // and the tool copy-on-write views below are skipped too.
      const hookName = kind === "primary" ? "context" : kind
      const converted = yield* hooks.has("session", hookName, model.ref.providerID)
      // Sort by name so registration or discovery order does not change the prompt cache prefix
      // or the tools advertised in the request.
      const definitions = [...tools.definitions].sort((a, b) => compareToolNames(a.name, b.name))
      // Hooks see the default output limit and may change or remove it. Titles and generate keep the provider default,
      // because their reasoning is hard to budget.
      const defaultOptions =
        kind === "primary"
          ? { maxTokens: outputLimit(model.limit, input.inputTokens, WINDOW_HEADROOM) }
          : kind === "compaction"
            ? { maxTokens: outputLimit(model.limit, input.inputTokens) }
            : {}
      // Remember which tool each definition object came from. Hooks rename a tool by moving
      // its definition to a new key, so after the hook we find the tool by object identity.
      // Definitions are shared across steps and sessions, and hooks may edit schemas in place,
      // so each hook gets a copy-on-write view: untouched schemas keep their identity and only
      // an actual mutation clones one.
      const given = converted
        ? new Map(
            definitions.map((t) => {
              const d = { description: t.description, input: editableSchema(t.inputSchema) }
              return [d, t] as const
            }),
          )
        : undefined
      const shaped = converted
        ? yield* shape(
            {
              sessionID: session.id,
              model: model.ref,
              system: input.system,
              messages: input.messages.map(SessionHookMessage.toHook),
              options: defaultOptions,
            },
            Object.fromEntries(Array.from(given!, ([d, t]) => [t.name, d])),
          )
        : undefined
      // Match by identity first, then by key. Entries matching neither were invented by a
      // hook and are dropped. `t.name` stays the real name so execution can map renames back.
      const byName = converted ? new Map(definitions.map((t) => [t.name, t])) : undefined
      const hookedEntries = shaped
        ? Object.entries(shaped.tools ?? {})
            .flatMap(([name, d]) => {
              const t = given!.get(d) ?? byName!.get(name)
              return t
                ? [[name, { ...t, description: d.description, inputSchema: materializeSchema(d.input) }] as const]
                : []
            })
            .sort((left, right) => compareToolNames(left[0], right[0]))
        : definitions.map((t) => [t.name, t] as const)
      const hooked = new Map(hookedEntries)
      const shapedSystem = shaped?.system ?? input.system
      const system =
        hookedEntries.some(([name]) => name === "execute") &&
        flags !== undefined &&
        (yield* flags.enabled("full_codemode"))
          ? replaceCodeModeParallel(shapedSystem)
          : shapedSystem
      const shapedOptions = shaped?.options ?? defaultOptions
      const entries = Object.entries(shapedOptions)
      const generation = Object.fromEntries(
        entries.filter(([k]) => Object.hasOwn(GenerationOptions.fields, k)),
      ) as GenerationOptionsFields
      const native = Object.fromEntries(entries.filter(([k]) => !Object.hasOwn(GenerationOptions.fields, k)))
      const affinity = SessionAffinity.get(session)
      const modelMessages = shaped ? shaped.messages.map(SessionHookMessage.fromHook) : input.messages
      // Estimate the untrimmed request only when trimming, so the decision does not depend on the
      // trimmed size it produces.
      const keep = input.trim === true ? trimKeep(model.limit, estimateMessages(modelMessages)) : undefined
      // Strip the stored metadata hooks could read, so it never reaches the provider.
      const stripped = mapChanged(modelMessages, (message) => {
        if (message.metadata === undefined) return message
        const { metadata, ...rest } = message
        return Message.make(rest)
      })
      // Trim old tool results before bounding media, so the media scan sees less data. The trim is request-only:
      // stored history keeps every result.
      const messages = keep === undefined ? stripped : trimToolResults(stripped, keep)
      const wireMessages = boundMedia(
        unsupportedParts(messages, model.capabilities, model.model.provider, model.model.api.name),
        mediaLimits?.bounds(session.id, model),
      )
      const toolEntries = Array.from(hooked, ([name, t]) => ({ ...t, name }))
      // Keep the first turn's top-level tools fixed and let the AI layer send late changes as native
      // `Message.tools` markers (or fold them for routes that cannot). Compaction and auxiliary requests
      // keep the current tools directly.
      const declarations =
        kind === "primary" && flags !== undefined && (yield* flags.enabled("native_tool_updates"))
          ? toolDeclarations.plan(session.id, toolEntries, wireMessages)
          : undefined
      const base = ai.request({
        model: model.model,
        http: {
          headers: {
            "x-opencode-session-id": session.id,
            ...(session.parentID ? { "x-opencode-parent-session-id": session.parentID } : {}),
            "x-session-affinity": affinity,
            "X-Session-Id": affinity,
            ...(session.parentID ? { "x-parent-session-id": session.parentID } : {}),
            "x-opencode-session": affinity,
          },
          fetch: model.fetch,
        },
        // TODO: Persist cache lineage so nested forks reuse the root session's cache key.
        affinity: /^ses_[0-9a-f]{64}$/.test(affinity) ? affinity.slice(4) : affinity,
        cache: model.cache?.ttl === undefined ? undefined : { ttl: model.cache.ttl },
        system,
        messages: declarations?.messages ?? wireMessages,
        tools: declarations?.tools ?? toolEntries,
        toolChoice: input.toolChoice,
        ...generation,
        native: Object.keys(native).length === 0 ? undefined : native,
      })

      const baseURL = base.model.api.baseURL
      const modelHook = (yield* hooks.has("session", "model.request", model.ref.providerID))
        ? yield* hooks.trigger("session", "model.request", {
            ...scope,
            baseURL,
            headers: { ...base.http?.headers },
          })
        : undefined
      const request = modelHook
        ? {
            ...base,
            model:
              modelHook.baseURL !== undefined && modelHook.baseURL !== baseURL
                ? { ...base.model, api: base.model.api.with({ baseURL: modelHook.baseURL }) }
                : base.model,
            http: { ...base.http, headers: Object.keys(modelHook.headers).length === 0 ? undefined : modelHook.headers },
          }
        : base
      const hasHttpHooks =
        (yield* hooks.has("session", "http.request", model.ref.providerID)) ||
        (yield* hooks.has("session", "http.response", model.ref.providerID))
      const http: StreamOptions["http"] = hasHttpHooks
        ? (req, handler) =>
            Effect.gen(function* () {
              const request = yield* HttpClientRequest.toWeb(req)
              const before = yield* hooks.trigger("session", "http.request", { ...scope, request, response: undefined })
              const reply = (sent: HttpClientRequest.HttpClientRequest, response: Response) =>
                hooks
                  .trigger("session", "http.response", { ...scope, request: before.request, response })
                  .pipe(Effect.map((after) => HttpClientResponse.fromWeb(sent, after.response)))
              if (before.response) return yield* reply(HttpClientRequest.fromWeb(before.request), before.response)
              // A hook that kept the request object cannot have replaced its body, so the original body is sent as is.
              // Reading it back would hold a second full copy of the request, screenshots included, for the whole call.
              const sent =
                before.request === request
                  ? HttpClientRequest.setBody(HttpClientRequest.fromWeb(request), req.body)
                  : before.request.body
                    ? HttpClientRequest.bodyUint8Array(
                        HttpClientRequest.fromWeb(before.request),
                        new Uint8Array(yield* Effect.promise(() => before.request.clone().arrayBuffer())),
                        before.request.headers.get("content-type") ?? undefined,
                      )
                    : HttpClientRequest.fromWeb(before.request)
              const res = yield* handler(sent)
              const response = new Response(
                [204, 205, 304].includes(res.status) ? null : yield* Stream.toReadableStreamEffect(res.stream),
                { status: res.status, headers: res.headers },
              )
              return yield* reply(sent, response)
            })
        : undefined
      // HTTP hooks wrap every HTTP request, including the WebSocket fallback path. The route decides
      // which transport actually carries the request, so both hook families are always offered.
      const interceptor: SessionModelTransport.Interceptor | undefined =
        input.webSocket === "session" && model.transport === "websocket"
          ? {
              handshake: (connect) =>
                hooks
                  .trigger("session", "experimental.ws.handshake", {
                    ...scope,
                    url: connect.url,
                    headers: connect.headers,
                  })
                  .pipe(Effect.map((event) => ({ url: event.url, headers: event.headers }))),
              send: (frame) =>
                hooks
                  .trigger("session", "experimental.ws.send", { ...scope, frame })
                  .pipe(Effect.map((event) => event.frame)),
              receive: (frame) =>
                hooks
                  .trigger("session", "experimental.ws.receive", { ...scope, frame })
                  .pipe(Effect.map((event) => event.frame)),
            }
          : undefined

      // With no hooks to observe it, the event is still shaped for callers that read it.
      const fallbackTools = shaped
        ? undefined
        : Object.fromEntries(
            definitions.map((t) => [t.name, { description: t.description, input: t.inputSchema }] as const),
          )
      const event = (
        shaped === undefined
          ? {
              sessionID: session.id,
              model: model.ref,
              ...(kind === "title" ? {} : { agent: input.agent }),
              system,
              messages: input.messages,
              options: shapedOptions,
              tools: fallbackTools,
            }
          : system === shaped.system
            ? shaped
            : { ...shaped, system }
      ) as S
      return {
        event,
        request,
        options: {
          ...prepared.options,
          ...(interceptor
            ? {
                webSocket: {
                  session: session.id,
                  idleTimeout: model.chunkTimeout ?? SessionModelTransport.IDLE_TIMEOUT_MS,
                },
              }
            : {}),
        },
        context: transport.context(interceptor),
        retry: (event: Parameters<Prepared["retry"]>[0]) =>
          hooks.trigger("session", "retry", event).pipe(Effect.asVoid),
        // Permission and question tools raise interaction errors as defects. Promise plugins
        // can also rethrow them wrapped in a Tool.Error.
        executeTool: (call: Parameters<Prepared["executeTool"]>[0]) =>
          tools.execute({ ...call, definitions: hooked }).pipe(
            Effect.catchCauseFilter(
              (cause) => {
                const interaction = cause.reasons
                  .map((r) => (Cause.isDieReason(r) ? r.defect : Cause.isFailReason(r) ? r.error.error : undefined))
                  .find(
                    (value): value is InteractionError =>
                      value instanceof Permission.DeclinedError ||
                      value instanceof Permission.CancelledError ||
                      value instanceof QuestionTool.CancelledError,
                  )
                return interaction ? Result.succeed(interaction) : Result.fail(cause)
              },
              (interaction) => Effect.fail(interaction),
            ),
          ),
      }
    })

    const provider: Interface["provider"] = Effect.fnUntraced(function* (scope, projectID, base) {
      const baseURL = base.model.api.baseURL
      const modelHook = yield* hooks.trigger("session", "model.request", {
        ...scope,
        baseURL,
        headers: {
          ...base.http?.headers,
          "User-Agent": App.useragent(app),
          "x-opencode-project": projectID,
          "x-opencode-client": app.name,
        },
      })
      const request = {
        ...base,
        model:
          modelHook.baseURL !== undefined && modelHook.baseURL !== baseURL
            ? { ...base.model, api: base.model.api.with({ baseURL: modelHook.baseURL }) }
            : base.model,
        http: { ...base.http, headers: Object.keys(modelHook.headers).length === 0 ? undefined : modelHook.headers },
      }
      const hasHttpHooks =
        (yield* hooks.has("session", "http.request", scope.model.providerID)) ||
        (yield* hooks.has("session", "http.response", scope.model.providerID))
      const http: StreamOptions["http"] = hasHttpHooks
        ? (req, handler) =>
            Effect.gen(function* () {
              const request = yield* HttpClientRequest.toWeb(req)
              const before = yield* hooks.trigger("session", "http.request", { ...scope, request, response: undefined })
              const reply = (sent: HttpClientRequest.HttpClientRequest, response: Response) =>
                hooks
                  .trigger("session", "http.response", { ...scope, request: before.request, response })
                  .pipe(Effect.map((after) => HttpClientResponse.fromWeb(sent, after.response)))
              if (before.response) return yield* reply(HttpClientRequest.fromWeb(before.request), before.response)
              // A hook that kept the request object cannot have replaced its body, so the original body is sent as is.
              // Reading it back would hold a second full copy of the request, screenshots included, for the whole call.
              const sent =
                before.request === request
                  ? HttpClientRequest.setBody(HttpClientRequest.fromWeb(request), req.body)
                  : before.request.body
                    ? HttpClientRequest.bodyUint8Array(
                        HttpClientRequest.fromWeb(before.request),
                        new Uint8Array(yield* Effect.promise(() => before.request.clone().arrayBuffer())),
                        before.request.headers.get("content-type") ?? undefined,
                      )
                    : HttpClientRequest.fromWeb(before.request)
              const res = yield* handler(sent)
              const response = new Response(
                [204, 205, 304].includes(res.status) ? null : yield* Stream.toReadableStreamEffect(res.stream),
                { status: res.status, headers: res.headers },
              )
              return yield* reply(sent, response)
            })
        : undefined
      return { request, options: http ? { http } : {} }
    })

    const agentHook =
      (name: "context" | "compaction" | "generate", agent: Agent.ID) => (draft: SessionRequest, tools: Definitions) =>
        hooks.trigger("session", name, { ...draft, agent, tools })

    return Service.of({
      provider,
      primary: (input) => prepare("primary", input, agentHook("context", input.agent)),
      compaction: (input) => prepare("compaction", input, agentHook("compaction", input.agent)),
      generate: (input) => prepare("generate", input, agentHook("generate", input.agent)),
      title: (input) => prepare("title", input, (draft) => hooks.trigger("session", "title", draft)),
    })
  }),
)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [PluginHooks.node, SessionModelTransport.node, App.node, Flag.node, MediaLimit.node],
})
