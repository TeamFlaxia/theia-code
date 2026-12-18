export * as LSPTool from "./lsp.js"

import { ToolFailure } from "@opencode/ai/effect"
import type { Context } from "@opencode/plugin/effect/plugin"
import { ConfigLSP } from "@opencode/schema/config/lsp"
import { Effect, Option, Schema } from "effect"
import { dirname, extname, isAbsolute, join } from "path"
import { pathToFileURL } from "url"
import { Config } from "../../config.js"
import { Environment } from "../../environment/index.js"
import { Flag } from "../../flag.js"
import { record } from "../../metrics/lsp.js"
import { Permission } from "../../permission.js"
import type { Client } from "../lsp/client.js"
import { flattenSymbols, flattenWorkspaceSymbols, hoverText, normalizeLocations, position } from "../lsp/convert.js"
import { Pool } from "../lsp/pool.js"

export { frame, parseFrames } from "../lsp/client.js"

export const name = "lsp"

export interface Diagnostic {
  line: number
  character: number
  severity: "error" | "warning" | "info" | "hint"
  message: string
  source?: string
}

const DiagnosticSchema = Schema.Struct({
  line: Schema.Number,
  character: Schema.Number,
  severity: Schema.Literals(["error", "warning", "info", "hint"]),
  message: Schema.String,
  source: Schema.optionalKey(Schema.String),
})

const modes = ["diagnostics", "definition", "references", "hover", "symbols", "workspace-symbols"] as const

const Input = Schema.Struct({
  mode: Schema.optionalKey(Schema.Literals(modes)).annotate({
    description:
      'Navigation mode: "diagnostics" (default), "definition", "references", "hover", "symbols", or "workspace-symbols"',
  }),
  path: Schema.optionalKey(Schema.String).annotate({
    description: "File to inspect. Required for every mode except workspace-symbols",
  }),
  line: Schema.optionalKey(Schema.Number).annotate({
    description: "1-based line. Required for definition, references, and hover",
  }),
  character: Schema.optionalKey(Schema.Number).annotate({
    description: "1-based character. Required for definition, references, and hover",
  }),
  query: Schema.optionalKey(Schema.String).annotate({
    description: "Symbol query. Required for workspace-symbols",
  }),
})

const LocationSchema = Schema.Struct({
  path: Schema.String,
  line: Schema.Number,
  character: Schema.Number,
})

const SymbolSchema = Schema.Struct({
  name: Schema.String,
  kind: Schema.String,
  line: Schema.Number,
  container: Schema.optionalKey(Schema.String),
  path: Schema.optionalKey(Schema.String),
})

const Output = Schema.Struct({
  mode: Schema.String,
  diagnostics: Schema.optionalKey(Schema.Array(DiagnosticSchema)),
  locations: Schema.optionalKey(Schema.Array(LocationSchema)),
  symbols: Schema.optionalKey(Schema.Array(SymbolSchema)),
  hover: Schema.optionalKey(Schema.String),
})

const description = [
  "Query the language server configured for a file's extension.",
  'The default "diagnostics" mode starts the server, opens the file, and returns its published diagnostics.',
  'The navigation modes are "definition", "references", "hover", "symbols", and "workspace-symbols".',
  "Modes report an empty result with an explanation when the server cannot start, exits early, misses the timeout, or does not advertise the matching capability.",
  "Experimental: available only when the lsp_tool flag is enabled, and it may change without compatibility guarantees.",
].join(" ")

const LANGUAGES: Record<string, string> = {
  ".ts": "typescript",
  ".tsx": "typescriptreact",
  ".js": "javascript",
  ".jsx": "javascriptreact",
  ".py": "python",
  ".go": "go",
  ".rs": "rust",
  ".java": "java",
  ".c": "c",
  ".h": "c",
  ".cpp": "cpp",
  ".rb": "ruby",
  ".lua": "lua",
  ".json": "json",
  ".md": "markdown",
}

/** The LSP language identifier for a file path, or undefined when this tool has no mapping for its extension. */
export function languageId(path: string): string | undefined {
  return LANGUAGES[extname(path).toLowerCase()]
}

/**
 * The first enabled server in `lsp` config that serves `path`: one with no extension filter, or one whose
 * extensions contain the file's extension with the dot, compared case-insensitively.
 */
export function pickServer(
  info: Schema.Schema.Type<typeof ConfigLSP.Info> | undefined,
  path: string,
): ConfigLSP.Server | undefined {
  if (info === undefined || typeof info === "boolean") return undefined
  const extension = extname(path).toLowerCase()
  for (const entry of Object.values(info)) {
    if (!("command" in entry) || entry.disabled === true) continue
    if (entry.extensions === undefined || entry.extensions.some((value) => value.toLowerCase() === extension))
      return entry
  }
  return undefined
}

/** The first enabled server without an extension filter, falling back to the first enabled server. */
function pickWorkspaceServer(
  info: Schema.Schema.Type<typeof ConfigLSP.Info> | undefined,
): ConfigLSP.Server | undefined {
  if (info === undefined || typeof info === "boolean") return undefined
  const servers = Object.values(info).filter(
    (entry): entry is ConfigLSP.Server => "command" in entry && entry.disabled !== true,
  )
  return servers.find((entry) => entry.extensions === undefined) ?? servers[0]
}

/** One line per diagnostic: `<path>:<line>:<character> <severity> <message>`. */
export function format(diagnostics: readonly Diagnostic[], path: string): string {
  return diagnostics
    .map((entry) => `${path}:${entry.line}:${entry.character} ${entry.severity} ${entry.message}`)
    .join("\n")
}

const Notification = Schema.Struct({
  method: Schema.String,
  params: Schema.Struct({
    uri: Schema.String,
    diagnostics: Schema.Array(
      Schema.Struct({
        range: Schema.Struct({
          start: Schema.Struct({ line: Schema.Number, character: Schema.Number }),
        }),
        severity: Schema.optionalKey(Schema.Number),
        message: Schema.String,
        source: Schema.optionalKey(Schema.String),
      }),
    ),
  }),
})

const severity = (value: number | undefined): Diagnostic["severity"] => {
  switch (value) {
    case 1:
      return "error"
    case 2:
      return "warning"
    case 4:
      return "hint"
    default:
      return "info"
  }
}

export interface ServerInput {
  command: readonly string[]
  root: string
  env?: Record<string, string>
  initialization?: Record<string, unknown>
  idleTimeoutMs?: number
  requestTimeoutMs?: number
}

export interface DiagnoseInput extends ServerInput {
  path: string
  text: string
  languageId: string
  timeoutMs?: number
}

export interface NavigateInput extends DiagnoseInput {
  line: number
  character: number
}

export interface WorkspaceInput extends ServerInput {
  query: string
}

export interface LocationEntry {
  path: string
  line: number
  character: number
}

export interface LocationsResult {
  locations: LocationEntry[]
  text: string
}

export interface HoverResult {
  text: string
  contents: string
}

export interface SymbolResult {
  name: string
  kind: string
  line: number
  container?: string
  path?: string
}

export interface SymbolsResult {
  symbols: SymbolResult[]
  text: string
}

const DIAGNOSTICS_TIMEOUT_MS = 3_000

const documents = new WeakMap<Client, Map<string, number>>()

/** The shared client for `input`, started on demand, or undefined when the server cannot start. */
async function connect(input: ServerInput): Promise<Client | undefined> {
  const result = await Pool.get(
    {
      command: input.command,
      env: input.env,
      initialization: input.initialization,
      idleTimeoutMs: input.idleTimeoutMs,
      requestTimeoutMs: input.requestTimeoutMs,
    },
    input.root,
  )
  return "failure" in result ? undefined : result.client
}

/** True when the initialize response advertised a capability as a boolean or an options object. */
function supports(client: Client, capability: string): boolean {
  const value = client.capabilities[capability]
  return value !== undefined && value !== null && value !== false
}

/** Opens `path` on first use and sends `didChange` afterwards, so every mode shares one document version. */
async function sync(client: Client, path: string, text: string, languageId: string, root: string): Promise<void> {
  void root
  const uri = pathToFileURL(path).href
  const versions = documents.get(client) ?? new Map<string, number>()
  documents.set(client, versions)
  const version = versions.get(uri)
  if (version === undefined) {
    versions.set(uri, 1)
    await client.notify("textDocument/didOpen", {
      textDocument: { uri, languageId, version: 1, text },
    })
    return
  }
  versions.set(uri, version + 1)
  await client.notify("textDocument/didChange", {
    textDocument: { uri, version: version + 1 },
    contentChanges: [{ text }],
  })
}

/**
 * Runs one diagnostics round trip on an already-acquired client. Resolves to the diagnostics the server publishes
 * for `path`, or to an empty list when it never publishes within the timeout.
 */
async function collect(
  client: Client,
  path: string,
  text: string,
  languageId: string,
  root: string,
  timeoutMs: number = DIAGNOSTICS_TIMEOUT_MS,
): Promise<Diagnostic[]> {
  const uri = pathToFileURL(path).href
  const diagnostics: Diagnostic[] = []
  let unsubscribe = () => {}
  const received = new Promise<void>((resolve) => {
    const remove = client.onNotification((notification) => {
      const parsed = Schema.decodeUnknownOption(Notification)(notification)
      if (Option.isNone(parsed)) return
      if (parsed.value.method !== "textDocument/publishDiagnostics") return
      if (parsed.value.params.uri !== uri) return
      for (const entry of parsed.value.params.diagnostics) {
        diagnostics.push({
          line: entry.range.start.line,
          character: entry.range.start.character,
          severity: severity(entry.severity),
          message: entry.message,
          ...(entry.source === undefined ? {} : { source: entry.source }),
        })
      }
      remove()
      resolve()
    })
    unsubscribe = remove
  })

  await sync(client, path, text, languageId, root)

  let timer: ReturnType<typeof setTimeout> | undefined
  await Promise.race([
    received,
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, timeoutMs)
    }),
  ])
  clearTimeout(timer)
  unsubscribe()
  return diagnostics
}

/**
 * Runs one diagnostics round trip through the pooled language server for `input.root` and `input.command`. Resolves to
 * the diagnostics the server publishes for `path`, and to an empty list when the server cannot start, exits early, or
 * misses the timeout. It never rejects.
 */
export async function diagnose(input: DiagnoseInput): Promise<Diagnostic[]> {
  try {
    return await run(input)
  } catch {
    return []
  }
}

async function run(input: DiagnoseInput): Promise<Diagnostic[]> {
  const client = await connect(input)
  if (client === undefined) return []
  return collect(client, input.path, input.text, input.languageId, input.root, input.timeoutMs)
}

async function locations(
  input: NavigateInput,
  options: {
    method: string
    capability: string
    label: string
    limit: number
    extra?: Record<string, unknown>
  },
): Promise<LocationsResult> {
  const client = await connect(input)
  if (client === undefined) return { locations: [], text: `Unable to start the language server for ${options.label}.` }
  if (!supports(client, options.capability))
    return { locations: [], text: `The language server does not support ${options.label}.` }

  await sync(client, input.path, input.text, input.languageId, input.root)
  const result = await client.request(options.method, {
    textDocument: { uri: pathToFileURL(input.path).href },
    position: position(input.line, input.character),
    ...options.extra,
  })
  if (result === undefined)
    return { locations: [], text: `The language server did not respond to ${options.label}.` }

  const located = normalizeLocations(result, options.limit)
  return {
    locations: located.map((entry) => ({
      path: entry.path,
      line: entry.range.start.line + 1,
      character: entry.range.start.character + 1,
    })),
    text:
      located
        .map((entry) => `${entry.path}:${entry.range.start.line + 1}:${entry.range.start.character + 1}`)
        .join("\n") || "No locations.",
  }
}

/** Resolves definitions for the 1-based `line`/`character`, at most 20 locations. */
export function definition(input: NavigateInput): Promise<LocationsResult> {
  return locations(input, {
    method: "textDocument/definition",
    capability: "definitionProvider",
    label: "go-to-definition",
    limit: 20,
  })
}

/** Resolves references for the 1-based `line`/`character`, at most 50 locations, including the declaration. */
export function references(input: NavigateInput): Promise<LocationsResult> {
  return locations(input, {
    method: "textDocument/references",
    capability: "referencesProvider",
    label: "references",
    limit: 50,
    extra: { context: { includeDeclaration: true } },
  })
}

/** Renders the hover contents for the 1-based `line`/`character` as plain text. */
export async function hover(input: NavigateInput): Promise<HoverResult> {
  const client = await connect(input)
  if (client === undefined) return { text: "Unable to start the language server for hover.", contents: "" }
  if (!supports(client, "hoverProvider")) return { text: "The language server does not support hover.", contents: "" }

  await sync(client, input.path, input.text, input.languageId, input.root)
  const result = await client.request("textDocument/hover", {
    textDocument: { uri: pathToFileURL(input.path).href },
    position: position(input.line, input.character),
  })
  if (result === undefined) return { text: "The language server did not respond to hover.", contents: "" }

  const contents = hoverText(
    typeof result === "object" && result !== null && "contents" in result
      ? (result as { contents: unknown }).contents
      : undefined,
  )
  return contents.trim().length === 0
    ? { text: "No hover.", contents: "" }
    : { text: contents, contents }
}

/** Flattens document symbols, descending into nested children, at most 200 entries. */
export async function symbols(input: DiagnoseInput): Promise<SymbolsResult> {
  const client = await connect(input)
  if (client === undefined)
    return { symbols: [], text: "Unable to start the language server for document symbols." }
  if (!supports(client, "documentSymbolProvider"))
    return { symbols: [], text: "The language server does not support document symbols." }

  await sync(client, input.path, input.text, input.languageId, input.root)
  const result = await client.request("textDocument/documentSymbol", {
    textDocument: { uri: pathToFileURL(input.path).href },
  })
  if (result === undefined)
    return { symbols: [], text: "The language server did not respond to document symbols." }

  const flattened = flattenSymbols(result).slice(0, 200)
  return {
    symbols: flattened,
    text:
      flattened
        .map(
          (entry) =>
            `${input.path}:${entry.line} ${entry.kind} ${entry.container === undefined ? "" : entry.container + "."}${entry.name}`,
        )
        .join("\n") || "No symbols.",
  }
}

/** Queries workspace symbols for `input.query`, at most 50 entries. */
export async function workspaceSymbols(input: WorkspaceInput): Promise<SymbolsResult> {
  const client = await connect(input)
  if (client === undefined)
    return { symbols: [], text: "Unable to start the language server for workspace symbols." }
  if (!supports(client, "workspaceSymbolProvider"))
    return { symbols: [], text: "The language server does not support workspace symbols." }

  const result = await client.request("workspace/symbol", { query: input.query })
  if (result === undefined)
    return { symbols: [], text: "The language server did not respond to workspace symbols." }

  const symbols = flattenWorkspaceSymbols(result).slice(0, 50)
  return {
    symbols,
    text: symbols.map((entry) => `${entry.path}:${entry.line} ${entry.kind} ${entry.name}`).join("\n") || "No symbols.",
  }
}

const readText = (path: string): Effect.Effect<string> =>
  Effect.promise(() => Bun.file(path).text()).pipe(Effect.orElseSucceed(() => ""))

/**
 * Diagnostics for `path` for use by other tools. With `allowCold: false` it returns an empty list unless a client for
 * the path's server and root is already warm in the pool; otherwise it behaves like `diagnose`.
 */
export function diagnosticsFor(path: string, options?: { allowCold?: boolean }): Effect.Effect<Diagnostic[]> {
  return Effect.gen(function* () {
    const config = yield* Effect.serviceOption(Config.Service)
    if (Option.isNone(config)) return []
    const server = pickServer(Config.latest(yield* config.value.entries(), "lsp"), path)
    const language = languageId(path)
    if (server === undefined || language === undefined) return []

    const absolute = isAbsolute(path) ? path : join(process.cwd(), path)
    const root = dirname(absolute)
    const serverConfig = {
      command: server.command,
      env: server.env,
      initialization: server.initialization,
      idleTimeoutMs: server.idleTimeoutMs,
      requestTimeoutMs: server.requestTimeoutMs,
    }

    if (options?.allowCold === false) {
      const client = Pool.peek(serverConfig, root)
      if (client === undefined) return []
      const text = yield* readText(absolute)
      return yield* Effect.promise(() => collect(client, absolute, text, language, root))
    }

    const text = yield* readText(absolute)
    return yield* Effect.promise(() =>
      diagnose({ ...serverConfig, root, path: absolute, text, languageId: language }),
    )
  })
}

const textResult = (mode: string, text: string) => ({
  output: { mode },
  content: [{ type: "text" as const, text }],
  metadata: { count: 0 },
})

const noServerMessage = (input: string, path: string) => {
  const extension = extname(path)
  return extension
    ? `No language server is configured for ${extension} files.`
    : `No language server is configured for ${input}.`
}

export const Plugin = {
  id: "opencode.tool.lsp",
  effect: Effect.fn("LSPTool.Plugin")(function* (ctx: Context) {
    const config = yield* Config.Service
    const permission = yield* Permission.Service
    const workingDirectory = yield* Environment.workingDirectoryResolver
    if (!(yield* Flag.enabled("lsp_tool"))) return

    yield* ctx.tool
      .transform((editor) =>
        editor.add({
          name,
          options: { codemode: false },
          description,
          input: Input,
          output: Output,
          execute: (input, context) => {
            const measuredAt = performance.now()
            const measuredMode = input.mode ?? "diagnostics"
            return Effect.gen(function* () {
              const mode = input.mode ?? "diagnostics"
              const directory = (yield* workingDirectory).absolute
              const info = Config.latest(yield* config.entries(), "lsp")

              if (mode === "workspace-symbols") {
                const query = input.query
                if (query === undefined) return textResult(mode, "The workspace-symbols mode requires a query.")
                const server = pickWorkspaceServer(info)
                if (server === undefined) return textResult(mode, "No enabled language server is configured.")
                const result = yield* Effect.promise(() =>
                  workspaceSymbols({
                    command: server.command,
                    root: directory,
                    query,
                    env: server.env,
                    initialization: server.initialization,
                    idleTimeoutMs: server.idleTimeoutMs,
                    requestTimeoutMs: server.requestTimeoutMs,
                  }),
                )
                return {
                  output: { mode, symbols: result.symbols },
                  content: [{ type: "text" as const, text: result.text }],
                  metadata: { count: result.symbols.length },
                }
              }

              if (input.path === undefined) return textResult(mode, `The ${mode} mode requires a path.`)
              const path = isAbsolute(input.path) ? input.path : join(directory, input.path)
              const language = languageId(path)
              const server = pickServer(info, path)
              if (server === undefined || language === undefined)
                return textResult(mode, noServerMessage(input.path, path))

              yield* permission
                .assert({
                  action: "read",
                  resources: [path],
                  save: ["*"],
                  ...Permission.invocation(context),
                })
                .pipe(Effect.mapError((error) => new ToolFailure({ message: `Unable to read ${input.path}`, error })))

              const text = yield* Effect.tryPromise(() => Bun.file(path).text()).pipe(
                Effect.mapError(() => new ToolFailure({ message: `File not found: ${input.path}` })),
              )
              const common = {
                command: server.command,
                root: dirname(path),
                path,
                text,
                languageId: language,
                env: server.env,
                initialization: server.initialization,
                idleTimeoutMs: server.idleTimeoutMs,
                requestTimeoutMs: server.requestTimeoutMs,
              }

              if (mode === "diagnostics") {
                const diagnostics = yield* Effect.promise(() => diagnose(common))
                return {
                  output: { mode, diagnostics },
                  content: [
                    {
                      type: "text" as const,
                      text: format(diagnostics, path) || `No diagnostics in ${input.path}.`,
                    },
                  ],
                  metadata: { count: diagnostics.length },
                }
              }

              if (mode === "symbols") {
                const result = yield* Effect.promise(() => symbols(common))
                return {
                  output: { mode, symbols: result.symbols },
                  content: [{ type: "text" as const, text: result.text }],
                  metadata: { count: result.symbols.length },
                }
              }

              if (input.line === undefined || input.character === undefined)
                return textResult(mode, `The ${mode} mode requires line and character.`)

              const navigate = { ...common, line: input.line, character: input.character }

              if (mode === "hover") {
                const result = yield* Effect.promise(() => hover(navigate))
                return {
                  output: { mode, hover: result.contents },
                  content: [{ type: "text" as const, text: result.text }],
                  metadata: { count: result.contents.length === 0 ? 0 : 1 },
                }
              }

              const result = yield* Effect.promise(() =>
                mode === "definition" ? definition(navigate) : references(navigate),
              )
              return {
                output: { mode, locations: result.locations },
                content: [{ type: "text" as const, text: result.text }],
                metadata: { count: result.locations.length },
              }
            }).pipe(
              Effect.tap(() =>
                Effect.sync(() =>
                  record({ type: "call", mode: measuredMode, ok: true, ms: Math.round(performance.now() - measuredAt) }),
                ),
              ),
              Effect.tapError(() =>
                Effect.sync(() =>
                  record({ type: "call", mode: measuredMode, ok: false, ms: Math.round(performance.now() - measuredAt) }),
                ),
              ),
            )
          },
        }),
      )
      .pipe(Effect.orDie)
  }),
}
