import fs from "fs/promises"
import path from "path"
import { afterAll, describe, expect } from "bun:test"
import { Effect, Layer } from "effect"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Environment } from "@opencode/core/environment/index"
import { FileMutation } from "@opencode/core/file-mutation"
import { FileWrite } from "@opencode/core/file-write"
import { Config } from "@opencode/core/config"
import { Flag } from "@opencode/core/flag"
import { Formatter } from "@opencode/core/formatter"
import { Location } from "@opencode/core/location"
import { FileAccess } from "@opencode/core/file-access"
import { Permission } from "@opencode/core/permission"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { Tool } from "@opencode/core/tool"
import { EditTool } from "@opencode/core/tool/plugin/edit"
import { WriteTool } from "@opencode/core/tool/plugin/write"
import { PatchTool } from "@opencode/core/tool/plugin/patch"
import { LSPTool } from "@opencode/core/tool/plugin/lsp"
import { Pool } from "../src/tool/lsp/pool.js"
import { Document, Info } from "@opencode/schema/config"
import { transformEnvironmentFiles } from "./fixture/environment"
import { location } from "./fixture/location"
import { withTempDir } from "./fixture/tmpdir"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { testEffect } from "./lib/effect"
import { permissionLayer } from "./lib/permission"
import { toolIdentity, executeTool, registerToolPlugin } from "./lib/tool"

const editToolNode = makeLocationNode({
  name: "test/edit-diagnostics-tool-plugin",
  layer: Layer.effectDiscard(registerToolPlugin(EditTool.Plugin)),
  deps: [
    Tool.node,
    FileWrite.node,
    FileMutation.node,
    Environment.node,
    Location.node,
    Permission.node,
    Config.node,
    Flag.node,
  ],
})

const writeToolNode = makeLocationNode({
  name: "test/write-diagnostics-tool-plugin",
  layer: Layer.effectDiscard(registerToolPlugin(WriteTool.Plugin)),
  deps: [
    Tool.node,
    FileWrite.node,
    FileMutation.node,
    Environment.node,
    Location.node,
    Permission.node,
    Config.node,
    Flag.node,
  ],
})

const patchToolNode = makeLocationNode({
  name: "test/patch-diagnostics-tool-plugin",
  layer: Layer.effectDiscard(registerToolPlugin(PatchTool.Plugin)),
  deps: [
    Tool.node,
    FileAccess.node,
    FileMutation.node,
    Environment.node,
    Formatter.node,
    Location.node,
    Permission.node,
    Config.node,
    Flag.node,
  ],
})

const sessionID = Session.ID.make("ses_edit_diagnostics_tool_test")

const server = (configPath: string) =>
  fs.writeFile(
    configPath,
    [
      `let buffer = ""`,
      `const send = (message) => {`,
      `  const body = JSON.stringify(message)`,
      `  process.stdout.write("Content-Length: " + Buffer.byteLength(body) + "\\r\\n\\r\\n" + body)`,
      `}`,
      `const publish = (message) =>`,
      `  send({`,
      `    jsonrpc: "2.0",`,
      `    method: "textDocument/publishDiagnostics",`,
      `    params: {`,
      `      uri: message.params.textDocument.uri,`,
      `      diagnostics: [`,
      `        {`,
      `          range: { start: { line: 1, character: 2 }, end: { line: 1, character: 3 } },`,
      `          severity: 2,`,
      `          message: "Pooled diagnostic",`,
      `        },`,
      `      ],`,
      `    },`,
      `  })`,
      `const handle = (message) => {`,
      `  if (message.method === "initialize") send({ jsonrpc: "2.0", id: message.id, result: { capabilities: {} } })`,
      `  if (message.method === "textDocument/didOpen") publish(message)`,
      `  if (message.method === "textDocument/didChange") publish(message)`,
      `  if (message.method === "shutdown") {`,
      `    send({ jsonrpc: "2.0", id: message.id, result: null })`,
      `    process.exit(0)`,
      `  }`,
      `}`,
      `process.stdin.on("data", (chunk) => {`,
      `  buffer += chunk`,
      `  for (;;) {`,
      `    const headerEnd = buffer.indexOf("\\r\\n\\r\\n")`,
      `    if (headerEnd === -1) return`,
      `    const length = Number(/Content-Length: (\\d+)/i.exec(buffer.slice(0, headerEnd))[1])`,
      `    const body = buffer.slice(headerEnd + 4)`,
      `    if (body.length < length) return`,
      `    const message = JSON.parse(body.slice(0, length))`,
      `    buffer = body.slice(length)`,
      `    handle(message)`,
      `  }`,
      `})`,
    ].join("\n"),
  )

afterAll(async () => {
  await Pool.disposeAll()
})

const lspConfig = (serverPath: string) =>
  Config.testLayer([
    new Document({
      type: "document",
      info: new Info({ lsp: { fake: { command: [process.execPath, serverPath] } } }),
    }),
  ])

const makeFixture = () => {
  const fixture: {
    assertions: Permission.AssertInput[]
    formatFile: (target: string) => Effect.Effect<boolean>
  } = {
    assertions: [],
    formatFile: () => Effect.succeed(false),
  }

  const permission = permissionLayer({
    allows: (input) => Effect.succeed(input.action === "read"),
    assert: (input) =>
      Effect.sync(() => fixture.assertions.push(input)).pipe(Effect.asVoid),
  })

  const formatter = Layer.mock(Formatter.Service, {
    file: (target) => fixture.formatFile(target.absolute),
  })

  return Object.assign(fixture, { permission, formatter })
}

const withTool = <A, E, R>(
  directory: string,
  serverPath: string,
  fixture: ReturnType<typeof makeFixture>,
  body: (registry: Tool.Interface) => Effect.Effect<A, E, R>,
) => {
  const activeLocation = Layer.succeed(
    Location.Service,
    Location.Service.of(location({ directory: AbsolutePath.make(directory) })),
  )
  return Effect.gen(function* () {
    const registry = yield* Tool.Service
    return yield* body(registry)
  }).pipe(
    Effect.provide(
      AppNodeBuilder.build(
        LayerNode.group([Tool.node, FileAccess.node, FileMutation.node, editToolNode, writeToolNode, patchToolNode]),
        [
          Environment.node.replace(
            transformEnvironmentFiles((files) => ({
              read: (target, range) => files.read(target, range),
              write: (target, content) => files.write(target, content),
            })),
          ),
          Location.node.replace(activeLocation),
          Formatter.node.replace(fixture.formatter),
          Permission.node.replace(fixture.permission),
          Config.node.replace(lspConfig(serverPath)),
        ],
      ),
    ),
  )
}

const editCall = (input: typeof EditTool.Input.Type, id = "call-edit") => ({
  sessionID,
  ...toolIdentity,
  call: { type: "tool-call" as const, id, name: "edit", input },
})

const writeCall = (input: typeof WriteTool.Input.Type, id = "call-write") => ({
  sessionID,
  ...toolIdentity,
  call: { type: "tool-call" as const, id, name: "write", input },
})

const patchCall = (patchText: string, id = "call-patch") => ({
  sessionID,
  ...toolIdentity,
  call: { type: "tool-call" as const, id, name: "patch", input: { patchText } },
})

const warm = (directory: string, serverPath: string, filePath: string, text: string) =>
  Effect.promise(() =>
    LSPTool.diagnose({
      command: [process.execPath, serverPath],
      root: directory,
      path: filePath,
      text,
      languageId: "typescript",
      timeoutMs: 1_000,
    }),
  )

const itOff = testEffect(Layer.succeed(Flag.Overrides, undefined))
const itOn = testEffect(Layer.succeed(Flag.Overrides, "lsp_after_edit"))

describe("tool diagnostics", () => {
  itOff.live("attaches diagnostics from a warm server to an edit result", () =>
    withTempDir((tmp) => {
      const fixture = makeFixture()
      const serverPath = path.join(tmp.path, "warm-server.ts")
      const target = path.join(tmp.path, "file.ts")
      const original = "const a = 1\n"
      return Effect.promise(() => server(serverPath)).pipe(
        Effect.andThen(() => Effect.promise(() => fs.writeFile(target, original))),
        Effect.andThen(() => warm(tmp.path, serverPath, target, original)),
        Effect.andThen(
          withTool(tmp.path, serverPath, fixture, (registry) =>
            Effect.gen(function* () {
              const settled = yield* executeTool(
                registry,
                editCall({ path: "file.ts", oldString: "const a = 1", newString: "const a = 2" }),
              )
              expect(settled.status).toBe("completed")
              expect(JSON.stringify(settled)).toContain("Diagnostics:")
              expect(JSON.stringify(settled)).toContain("Pooled diagnostic")
              expect(JSON.stringify(settled)).toContain('"diagnostics":1')
            }),
          ),
        ),
      )
    }),
  )

  itOff.live("leaves a cold edit unchanged when lsp_after_edit is off", () =>
    withTempDir((tmp) => {
      const fixture = makeFixture()
      const serverPath = path.join(tmp.path, "cold-server.ts")
      const target = path.join(tmp.path, "file.ts")
      return Effect.promise(() => Pool.disposeAll()).pipe(
        Effect.andThen(() => Effect.promise(() => server(serverPath))),
        Effect.andThen(() => Effect.promise(() => fs.writeFile(target, "const a = 1\n"))),
        Effect.andThen(
          withTool(tmp.path, serverPath, fixture, (registry) =>
            Effect.gen(function* () {
              const settled = yield* executeTool(
                registry,
                editCall({ path: "file.ts", oldString: "const a = 1", newString: "const a = 2" }),
              )
              expect(settled.status).toBe("completed")
              expect(JSON.stringify(settled)).not.toContain("Diagnostics:")
              expect(yield* Effect.promise(() => fs.readFile(target, "utf8"))).toBe("const a = 2\n")
            }),
          ),
        ),
      )
    }),
  )

  itOn.live("starts a cold server and attaches diagnostics when lsp_after_edit is on", () =>
    withTempDir((tmp) => {
      const fixture = makeFixture()
      const serverPath = path.join(tmp.path, "cold-server.ts")
      const target = path.join(tmp.path, "file.ts")
      return Effect.promise(() => Pool.disposeAll()).pipe(
        Effect.andThen(() => Effect.promise(() => server(serverPath))),
        Effect.andThen(() => Effect.promise(() => fs.writeFile(target, "const a = 1\n"))),
        Effect.andThen(
          withTool(tmp.path, serverPath, fixture, (registry) =>
            Effect.gen(function* () {
              const settled = yield* executeTool(
                registry,
                editCall({ path: "file.ts", oldString: "const a = 1", newString: "const a = 2" }),
              )
              expect(settled.status).toBe("completed")
              expect(JSON.stringify(settled)).toContain("Diagnostics:")
              expect(JSON.stringify(settled)).toContain("Pooled diagnostic")
            }),
          ),
        ),
      )
    }),
  )

  itOff.live("attaches diagnostics to write and patch results", () =>
    withTempDir((tmp) => {
      const fixture = makeFixture()
      const serverPath = path.join(tmp.path, "warm-server.ts")
      const seed = path.join(tmp.path, "seed.ts")
      const seedText = "const seed = 1\n"
      return Effect.promise(() => server(serverPath)).pipe(
        Effect.andThen(() => Effect.promise(() => fs.writeFile(seed, seedText))),
        Effect.andThen(() => warm(tmp.path, serverPath, seed, seedText)),
        Effect.andThen(
          withTool(tmp.path, serverPath, fixture, (registry) =>
            Effect.gen(function* () {
              const written = yield* executeTool(
                registry,
                writeCall({ path: "written.ts", content: "const written = 1\n" }),
              )
              expect(written.status).toBe("completed")
              expect(JSON.stringify(written)).toContain("Diagnostics:")
              expect(JSON.stringify(written)).toContain("Pooled diagnostic")

              const patched = yield* executeTool(
                registry,
                patchCall("*** Begin Patch\n*** Add File: patched.ts\n+const patched = 1\n*** End Patch"),
              )
              expect(patched.status).toBe("completed")
              expect(JSON.stringify(patched)).toContain("Diagnostics:")
              expect(JSON.stringify(patched)).toContain("Pooled diagnostic")
            }),
          ),
        ),
      )
    }),
  )
})
