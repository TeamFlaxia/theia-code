export * as SessionModelRequest from "./model-request.js"

import {
  ai,
  AssistantMessage,
  type ContentPart,
  GENERATION_KEYS,
  type GenerationOptionsFields,
  LanguageModel,
  type LLM,
  type LLMRequest,
  type Media,
  type MediaPart,
  Message,
  SystemPart,
  ToolMessage,
  ToolResultPart,
  UserMessage,
  TextPart,
} from "@opencode/ai/effect"
import type { StreamOptions } from "@opencode/ai/route"
import type {
  SessionCompaction,
  SessionContext,
  SessionGenerate,
  SessionRequest,
  SessionRequestKind,
  SessionRequestMessage,
  SessionTitle,
} from "@opencode/plugin/effect/session"
import type { Agent } from "@opencode/schema/agent"
import type { Model } from "@opencode/schema/model"
import type { Content } from "@opencode/schema/tool"
import { Cause, Context, Effect, Layer, Result, Stream } from "effect"
import { HttpClientRequest, HttpClientResponse } from "effect/http"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { App } from "../app.js"
import { Flag } from "../flag.js"
import { Instructions } from "../instructions/index.js"
import { Permission } from "../permission.js"
import { PluginHooks } from "../plugin/hooks.js"
import { QuestionTool } from "../tool/plugin/question.js"
import { Tool } from "../tool.js"
import { Token } from "../util/token.js"
import { SessionAffinity } from "./affinity.js"
import { SessionModelTransport } from "./model-transport.js"
import { SessionRunnerModel } from "./runner/model.js"
import { SessionSchema } from "./schema.js"
import { SessionSystemPrompt } from "./system-prompt.js"
import { SessionToolDeclarations } from "./tool-declarations.js"
import { toLLMMessages } from "./runner/to-llm-message.js"
import type { SessionMessage } from "./message.js"

const IMAGE_BYTES_TRIGGER = 25 * 1024 * 1024 // 25 MiB
const IMAGE_BYTES_TARGET = 15 * 1024 * 1024 // 15 MiB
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

/** Tool errors, plus the user declining a permission or dismissing a question. */
export type ExecuteError = Tool.Error | Permission.DeclinedError | QuestionTool.CancelledError

export interface Prepared<Event = SessionRequest> {
  readonly event: Event
  readonly request: LLMRequest
  readonly options: StreamOptions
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
  readonly messages: Array<SessionRequestMessage>
  readonly toolChoice?: LLM.LLMRequestInput["toolChoice"]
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

// Deliberately mirrors SessionCompaction's estimator, minus system and tool schemas, so the trim triggers slightly
// later rather than earlier.
const estimatePart = (part: ContentPart) => {
  if (part.type === "text" || part.type === "reasoning") return Token.estimate(part.text)
  if (part.type === "tool-call") return Token.estimate(JSON.stringify(part.input) ?? "")
  if (part.type !== "tool-result") return 0
  if (part.result.type === "content")
    return part.result.value.reduce(
      (sum, content) => sum + (content.type === "text" ? Token.estimate(content.text) : 0),
      0,
    )
  const value = part.result.value
  return Token.estimate(typeof value === "string" ? value : (JSON.stringify(value) ?? ""))
}

const estimateMessages = (messages: LLMRequest["messages"]) =>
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
  const indices = messages.flatMap((message, index) => (message.role === "tool" ? [index] : []))
  // The last assistant message with a tool call opens the step in progress; everything from there on is kept.
  const newestStep = messages.findLastIndex(
    (message) => message.role === "assistant" && message.content.some((part) => part.type === "tool-call"),
  )
  const eligible = indices.filter((index) => newestStep < 0 || index < newestStep)
  const newest = indices.length - eligible.length
  const wanted = Math.max(0, keep)
  // When the newest step alone fills the keep count, every older result can be replaced. Otherwise stop at the
  // newest `wanted` results and round down to a chunk, keeping any results the chunk cannot yet justify removing.
  const maxCut =
    newest >= wanted ? eligible.length : Math.min(eligible.length, Math.max(0, indices.length - wanted))
  const cutCount = newest >= wanted ? maxCut : Math.floor(maxCut / TRIM_CHUNK) * TRIM_CHUNK
  if (cutCount === 0) return messages
  const cut = new Set(eligible.slice(0, cutCount))
  let changed = false
  const next = messages.map((message, index) => {
    if (message.role !== "tool" || !cut.has(index)) return message
    const content = message.content.map((part) =>
      isRemovedToolResult(part)
        ? part
        : ToolResultPart.make({ ...part, result: TOOL_RESULT_REMOVED, resultType: "text" }),
    )
    if (content.every((part, position) => part === message.content[position])) return message
    changed = true
    return new ToolMessage({ ...message, content })
  })
  return changed ? next : messages
}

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

export const baseTranscript = (input: {
  readonly agent: Agent.Info
  readonly model: SessionRunnerModel.Resolved
  readonly tools: Tool.Snapshot
  readonly initial: ReadonlyArray<Instructions.Rendered>
  readonly messages: ReadonlyArray<SessionMessage.Info>
  readonly spotlight?: boolean
}) => {
  const providerMetadataKey = input.model.model.route.providerMetadataKey ?? input.model.model.provider
  return {
    providerMetadataKey,
    system: [
      SystemPart.make(input.agent.system ? input.agent.system : SessionSystemPrompt.make()),
      {
        ...SystemPart.make(Instructions.join(input.initial)),
        metadata: { experimental: { instructions: input.initial } },
      },
    ].filter((part) => part.text.length > 0),
    // Hooks read each stored message's metadata on the messages built from it; `prepare` strips it before the request.
    messages: input.messages.flatMap((message) =>
      toLLMMessages([message], input.model.ref, providerMetadataKey, input.spotlight).map(
        (item): SessionRequestMessage =>
          message.metadata === undefined || item.id !== message.id ? item : { ...item, metadata: message.metadata },
      ),
    ),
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

const unsupportedMedia = (
  mime: string,
  name: string | undefined,
  capabilities: Model.Capabilities,
  provider: string | undefined,
) => {
  const modality = mimeToModality(mime)
  if (!modality) return
  const unsupported = !capabilities.input.some((item) => item.startsWith(modality))
    ? modality
    : provider === "xai" && modality === "image" && !XAI_IMAGE_MIMES.has(mime.toLowerCase())
      ? mime
      : undefined
  if (!unsupported) return
  return `ERROR: Cannot read ${name ? `"${name}"` : modality} (this model does not support ${unsupported} input). Inform the user.`
}

// The inline budget counts base64 characters, which are ASCII, so a string's length is its size without scanning it.
// Remote and provider-referenced media carry no local payload and never count toward the inline budget.
const mediaBytes = (media: Media.Asset) => {
  if (media.source.type === "base64") return media.source.data.length
  if (media.source.type === "bytes") return Math.ceil(media.source.data.byteLength / 3) * 4
  return 0
}

/** Replaces media with the returned text; messages without replacements are returned unchanged. */
const replaceMedia = (
  messages: LLMRequest["messages"],
  replace: (media: { mime: string; name: string | undefined; bytes: () => number }) => string | undefined,
) => {
  const media = (part: MediaPart) => {
    const text = replace({ mime: part.media.mediaType, name: part.filename, bytes: () => mediaBytes(part.media) })
    return text === undefined ? part : TextPart.make(text)
  }
  const toolResult = (part: ToolResultPart) => {
    if (part.result.type !== "content") return part
    const result = part.result
    const value = result.value.map((item): Content => {
      if (item.type !== "file") return item
      const text = replace({ mime: item.mime, name: item.name, bytes: () => item.uri.length })
      return text === undefined ? item : { type: "text", text }
    })
    return value.every((item, index) => item === result.value[index]) ? part : { ...part, result: { ...result, value } }
  }
  return messages.map((message) => {
    switch (message.role) {
      case "system":
        return message
      case "user": {
        const content = message.content.map((part) => (part.type === "media" ? media(part) : part))
        return sameParts(content, message.content) ? message : new UserMessage({ ...message, content })
      }
      case "assistant": {
        const content = message.content.map((part) => {
          if (part.type === "media") return media(part)
          return part.type === "tool-result" ? toolResult(part) : part
        })
        return sameParts(content, message.content) ? message : new AssistantMessage({ ...message, content })
      }
      case "tool": {
        const content = message.content.map(toolResult)
        return sameParts(content, message.content) ? message : new ToolMessage({ ...message, content })
      }
    }
  })
}

const sameParts = (next: ReadonlyArray<ContentPart>, previous: ReadonlyArray<ContentPart>) =>
  next.every((part, index) => part === previous[index])

export const unsupportedParts = (
  messages: LLMRequest["messages"],
  capabilities: Model.Capabilities,
  provider?: string,
) => replaceMedia(messages, (media) => unsupportedMedia(media.mime, media.name, capabilities, provider))

export const boundImages = (messages: LLMRequest["messages"]) => {
  const isImage = (mime: string) => mime.toLowerCase().startsWith("image/")
  const sizes = messages.flatMap((message) =>
    message.content.flatMap((part) => {
      if (part.type === "media") return isImage(part.media.mediaType) ? [mediaBytes(part.media)] : []
      if (part.type !== "tool-result" || part.result.type !== "content") return []
      return part.result.value.flatMap((item: Content) =>
        item.type === "file" && isImage(item.mime) ? [item.uri.length] : [],
      )
    }),
  )
  // Replay the images in order, dropping the oldest down to the target whenever the kept payload passes the trigger.
  // A new image then moves the cut only every (trigger - target) bytes instead of on every request, so the replaced
  // prefix, and with it the provider's prompt cache, stays the same between cuts.
  let cut = 0
  let kept = 0
  for (const size of sizes) {
    kept += size
    if (kept <= IMAGE_BYTES_TRIGGER) continue
    while (kept > IMAGE_BYTES_TARGET) kept -= sizes[cut++]!
  }
  if (cut === 0) return messages

  let index = 0
  return replaceMedia(messages, (media) => {
    if (!isImage(media.mime)) return
    return index++ < cut ? IMAGE_REMOVED : undefined
  })
}

type Definitions = PluginHooks.Domains["session"]["context"]["tools"]

/** Builds the model request for each session flow. Each entry runs its own plugin hook. */
export interface Interface {
  readonly primary: (input: Input) => Effect.Effect<Prepared<SessionContext>>
  readonly compaction: (input: Input) => Effect.Effect<Prepared<SessionCompaction>>
  readonly generate: (input: Input) => Effect.Effect<Prepared<SessionGenerate>>
  readonly title: (input: Input) => Effect.Effect<Prepared<SessionTitle>>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SessionModelRequest") {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const hooks = yield* PluginHooks.Service
    const transport = yield* SessionModelTransport.Service
    const app = yield* App.Service
    const flags = yield* Flag.Service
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
      // Remember which tool each definition object came from. Hooks rename a tool by moving
      // its definition to a new key, so after the hook we find the tool by object identity.
      // Definitions are shared across steps and sessions, and hooks may edit schemas in place,
      // so each hook gets a copy-on-write view: untouched schemas keep their identity and only
      // an actual mutation clones one. Sort by name so registration or discovery order does
      // not change the prompt cache prefix or the tools advertised in the request.
      const definitions = [...tools.definitions].sort((a, b) => compareToolNames(a.name, b.name))
      const given = new Map(
        definitions.map((t) => {
          const d = { description: t.description, input: editableSchema(t.inputSchema) }
          return [d, t] as const
        }),
      )
      // Hooks see the default output limit and may change or remove it. Titles and generate keep the provider default,
      // because their reasoning is hard to budget.
      const shaped = yield* shape(
        {
          sessionID: session.id,
          model: model.ref,
          system: input.system,
          messages: input.messages,
          options:
            kind === "primary"
              ? { maxTokens: outputLimit(model.limit, input.inputTokens, WINDOW_HEADROOM) }
              : kind === "compaction"
                ? { maxTokens: outputLimit(model.limit, input.inputTokens) }
                : {},
        },
        Object.fromEntries(Array.from(given, ([d, t]) => [t.name, d])),
      )
      // Match by identity first, then by key. Entries matching neither were invented by a
      // hook and are dropped. `t.name` stays the real name so execution can map renames back.
      const byName = new Map(definitions.map((t) => [t.name, t]))
      const hookedEntries = Object.entries(shaped.tools ?? {})
        .flatMap(([name, d]) => {
          const t = given.get(d) ?? byName.get(name)
          return t
            ? [[name, { ...t, description: d.description, inputSchema: materializeSchema(d.input) }] as const]
            : []
        })
        .sort((left, right) => compareToolNames(left[0], right[0]))
      const hooked = new Map(hookedEntries)
      const entries = Object.entries(shaped.options)
      const generation = Object.fromEntries(entries.filter(([k]) => GENERATION_KEYS.has(k))) as GenerationOptionsFields
      const providerOptions = Object.fromEntries(entries.filter(([k]) => !GENERATION_KEYS.has(k)))
      const affinity = SessionAffinity.get(session)
      // Estimate the untrimmed request, so the decision does not depend on the trimmed size it produces.
      const fill = estimateMessages(shaped.messages)
      const keep = input.trim === true ? trimKeep(model.limit, fill) : undefined
      // Strip the stored metadata hooks could read, so it never reaches the provider.
      const stripped = shaped.messages.map((message) => {
        const { metadata, ...rest } = message
        return metadata === undefined ? message : Message.make(rest)
      })
      // Trim old tool results before bounding images, so the media scan sees less data. The trim is request-only:
      // stored history keeps every result.
      const messages = keep === undefined ? stripped : trimToolResults(stripped, keep)
      const wireMessages = boundImages(unsupportedParts(messages, model.capabilities, model.model.provider))
      const toolEntries = Array.from(hooked, ([name, t]) => ({ ...t, name }))
      // Keep the first turn's top-level tools fixed and let the AI layer send late changes as native
      // `Message.tools` markers (or fold them for routes that cannot). Compaction and auxiliary requests
      // keep the current tools directly.
      const declarations =
        kind === "primary" && (yield* flags.enabled("native_tool_updates"))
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
            "User-Agent": App.useragent(app),
            "x-opencode-project": session.projectID,
            "x-opencode-session": affinity,
            "x-opencode-client": app.name,
          },
        },
        // TODO: Persist cache lineage so nested forks reuse the root session's cache key.
        affinity: /^ses_[0-9a-f]{64}$/.test(affinity) ? affinity.slice(4) : affinity,
        cache: model.cache?.ttl === undefined ? undefined : { ttl: model.cache.ttl },
        system: shaped.system,
        messages: declarations?.messages ?? wireMessages,
        tools: declarations?.tools ?? toolEntries,
        toolChoice: input.toolChoice,
        ...generation,
        providerOptions: Object.keys(providerOptions).length === 0 ? undefined : providerOptions,
      })

      const baseURL = base.model.route.endpoint.baseURL
      const modelHook = yield* hooks.trigger("session", "model.request", {
        ...scope,
        baseURL,
        headers: { ...base.http?.headers },
      })
      const route =
        modelHook.baseURL !== undefined && modelHook.baseURL !== baseURL
          ? base.model.route.with({ endpoint: { baseURL: modelHook.baseURL } })
          : base.model.route
      const request = {
        ...base,
        model: route === base.model.route ? base.model : LanguageModel.update(base.model, { route }),
        http: { ...base.http, headers: Object.keys(modelHook.headers).length === 0 ? undefined : modelHook.headers },
      }
      const hasHttpHooks =
        (yield* hooks.has("session", "http.request", model.ref.providerID)) ||
        (yield* hooks.has("session", "http.response", model.ref.providerID))
      const http: StreamOptions["http"] = hasHttpHooks
        ? (req, handler) =>
            Effect.gen(function* () {
              const request = yield* HttpClientRequest.toWeb(req)
              const before = yield* hooks.trigger("session", "http.request", { ...scope, request })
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
              const after = yield* hooks.trigger("session", "http.response", {
                ...scope,
                request: before.request,
                response: new Response(
                  [204, 205, 304].includes(res.status) ? null : yield* Stream.toReadableStreamEffect(res.stream),
                  { status: res.status, headers: res.headers },
                ),
              })
              return HttpClientResponse.fromWeb(sent, after.response)
            })
        : undefined
      // HTTP hooks wrap every HTTP request, including the WebSocket fallback path. The route decides
      // which transport actually carries the request, so both hook families are always offered.
      const webSocket =
        input.webSocket === "session" && model.transport === "websocket"
          ? transport.bind(
              session.id,
              {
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
              },
              model.chunkTimeout,
            )
          : undefined

      return {
        event: shaped,
        request,
        options: { ...(http ? { http } : {}), ...(webSocket ? { webSocket } : {}) },
        retry: (event: Parameters<Prepared["retry"]>[0]) =>
          hooks.trigger("session", "retry", event).pipe(Effect.asVoid),
        // Permission.assert and the question tool throw declines as defects so tools cannot
        // catch them and turn a "no" into model-visible output. Recover them here as failures,
        // including declines a tool rethrew and its wrapper attached to a Tool.Error, as Promise
        // plugin tools do.
        executeTool: (call: Parameters<Prepared["executeTool"]>[0]) =>
          tools.execute({ ...call, definitions: hooked }).pipe(
            Effect.catchCauseFilter(
              (cause) => {
                const decline = cause.reasons
                  .map((r) => (Cause.isDieReason(r) ? r.defect : Cause.isFailReason(r) ? r.error.error : undefined))
                  .find(
                    (value): value is Permission.DeclinedError | QuestionTool.CancelledError =>
                      value instanceof Permission.DeclinedError || value instanceof QuestionTool.CancelledError,
                  )
                return decline ? Result.succeed(decline) : Result.fail(cause)
              },
              (decline) => Effect.fail(decline),
            ),
          ),
      }
    })

    const agentHook =
      (name: "context" | "compaction" | "generate", agent: Agent.ID) => (draft: SessionRequest, tools: Definitions) =>
        hooks.trigger("session", name, { ...draft, agent, tools })

    return Service.of({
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
  deps: [PluginHooks.node, SessionModelTransport.node, App.node, Flag.node],
})
