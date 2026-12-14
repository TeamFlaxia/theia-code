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
import { Permission } from "../../permission.js"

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

const Input = Schema.Struct({
  path: Schema.String.annotate({ description: "File to report diagnostics for" }),
  line: Schema.optionalKey(Schema.Number).annotate({
    description: "Accepted for future navigation but ignored: diagnostics are returned for the whole file",
  }),
  character: Schema.optionalKey(Schema.Number).annotate({
    description: "Accepted for future navigation but ignored: diagnostics are returned for the whole file",
  }),
})

const Output = Schema.Struct({
  diagnostics: Schema.Array(DiagnosticSchema),
})

const description = [
  "Report diagnostics for a file from the language server configured for its extension.",
  "It starts the configured server, speaks the minimal Language Server Protocol handshake over stdio, opens the file, and waits for the server's published diagnostics.",
  "It returns an empty list when the server cannot start, exits early, or does not report within the timeout.",
  "The line and character inputs are accepted for future navigation but ignored today.",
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

/** Encodes one JSON-RPC message with a `Content-Length` header. */
export function frame(message: unknown): string {
  const body = JSON.stringify(message)
  return `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`
}

/** Splits a `Content-Length` framed buffer into complete messages and the partial remainder. */
export function parseFrames(buffer: string): { messages: unknown[]; rest: string } {
  const messages: unknown[] = []
  let rest = buffer
  for (;;) {
    const headerEnd = rest.indexOf("\r\n\r\n")
    if (headerEnd === -1) return { messages, rest }
    const header = rest.slice(0, headerEnd)
    const length = /Content-Length:\s*(\d+)/i.exec(header)
    if (length === null) {
      rest = rest.slice(headerEnd + 4)
      continue
    }
    const bytes = Buffer.from(rest.slice(headerEnd + 4))
    const size = Number(length[1])
    if (bytes.byteLength < size) return { messages, rest }
    messages.push(JSON.parse(bytes.subarray(0, size).toString()))
    rest = bytes.subarray(size).toString()
  }
}

/** One line per diagnostic: `<path>:<line>:<character> <severity> <message>`. */
export function format(diagnostics: readonly Diagnostic[], path: string): string {
  return diagnostics
    .map((entry) => `${path}:${entry.line}:${entry.character} ${entry.severity} ${entry.message}`)
    .join("\n")
}

/** The stdin sink of a spawned subprocess when its stdio is piped. */
type Stdin = Exclude<Bun.Subprocess["stdin"], number | undefined>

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

export interface DiagnoseInput {
  command: readonly string[]
  root: string
  path: string
  text: string
  languageId: string
  env?: Record<string, string>
  initialization?: Record<string, unknown>
  timeoutMs?: number
}

/**
 * Runs one diagnostics round trip with the given server command. Resolves to the diagnostics the server publishes for
 * `path`, and to an empty list when the server cannot start, exits early, or misses the timeout. It never rejects.
 */
export async function diagnose(input: DiagnoseInput): Promise<Diagnostic[]> {
  try {
    return await run(input)
  } catch {
    return []
  }
}

async function run(input: DiagnoseInput): Promise<Diagnostic[]> {
  const uri = pathToFileURL(input.path).href
  const env = Object.fromEntries(
    Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
  )
  const child = Bun.spawn([...input.command], {
    cwd: input.root,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    env: { ...env, ...input.env },
  })
  const stdin = child.stdin
  const stdout = child.stdout
  try {
    if (typeof stdin === "number" || stdin === undefined || typeof stdout === "number" || stdout === undefined) {
      child.kill()
      return []
    }
    return await exchange(stdin, stdout, input, uri)
  } finally {
    terminate(child, typeof stdin === "number" ? undefined : stdin)
  }
}

async function exchange(
  stdin: Stdin,
  stdout: ReadableStream<Uint8Array>,
  input: DiagnoseInput,
  uri: string,
): Promise<Diagnostic[]> {
  const diagnostics: Diagnostic[] = []
  const send = (message: unknown) => {
    stdin.write(frame(message))
  }
  send({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      processId: process.pid,
      rootUri: pathToFileURL(input.root).href,
      capabilities: {},
      ...input.initialization,
    },
  })
  send({ jsonrpc: "2.0", method: "initialized", params: {} })
  send({
    jsonrpc: "2.0",
    method: "textDocument/didOpen",
    params: { textDocument: { uri, languageId: input.languageId, version: 1, text: input.text } },
  })
  void stdin.flush()

  let timer: ReturnType<typeof setTimeout> | undefined
  await Promise.race([
    collect(stdout, uri, diagnostics).catch(() => undefined),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, input.timeoutMs ?? 5_000)
    }),
  ])
  clearTimeout(timer)
  return diagnostics
}

const collect = async (stdout: ReadableStream<Uint8Array>, uri: string, diagnostics: Diagnostic[]) => {
  const decoder = new TextDecoder()
  const reader = stdout.getReader()
  let buffer = ""
  for (;;) {
    const { done, value } = await reader.read()
    if (done) return
    buffer += decoder.decode(value, { stream: true })
    let parsed: { messages: unknown[]; rest: string }
    try {
      parsed = parseFrames(buffer)
    } catch {
      continue
    }
    buffer = parsed.rest
    for (const message of parsed.messages) {
      const notification = Schema.decodeUnknownOption(Notification)(message)
      if (Option.isNone(notification)) continue
      if (notification.value.method !== "textDocument/publishDiagnostics") continue
      if (notification.value.params.uri !== uri) continue
      for (const entry of notification.value.params.diagnostics) {
        diagnostics.push({
          line: entry.range.start.line,
          character: entry.range.start.character,
          severity: severity(entry.severity),
          message: entry.message,
          ...(entry.source === undefined ? {} : { source: entry.source }),
        })
      }
    }
  }
}

const terminate = (child: Bun.Subprocess, stdin: Stdin | undefined) => {
  if (stdin !== undefined)
    try {
      stdin.write(frame({ jsonrpc: "2.0", id: 2, method: "shutdown" }))
      stdin.write(frame({ jsonrpc: "2.0", method: "exit" }))
      void stdin.flush()
    } catch {
      // The server already closed its stdin or exited; nothing left to ask it politely.
    }
  const timer = setTimeout(() => child.kill(), 1_000)
  timer.unref()
  void child.exited.catch(() => undefined)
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
          execute: (input, context) =>
            Effect.gen(function* () {
              const directory = (yield* workingDirectory).absolute
              const path = isAbsolute(input.path) ? input.path : join(directory, input.path)
              const language = languageId(path)
              const server = pickServer(Config.latest(yield* config.entries(), "lsp"), path)
              if (server === undefined || language === undefined) {
                const extension = extname(path)
                return {
                  output: { diagnostics: [] },
                  content: [
                    {
                      type: "text" as const,
                      text: extension
                        ? `No language server is configured for ${extension} files.`
                        : `No language server is configured for ${input.path}.`,
                    },
                  ],
                  metadata: { count: 0 },
                }
              }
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
              const diagnostics = yield* Effect.promise(() =>
                diagnose({
                  command: server.command,
                  root: dirname(path),
                  path,
                  text,
                  languageId: language,
                  env: server.env,
                  initialization: server.initialization,
                }),
              )
              return {
                output: { diagnostics },
                content: [
                  {
                    type: "text" as const,
                    text: format(diagnostics, path) || `No diagnostics in ${input.path}.`,
                  },
                ],
                metadata: { count: diagnostics.length },
              }
            }),
        }),
      )
      .pipe(Effect.orDie)
  }),
}
