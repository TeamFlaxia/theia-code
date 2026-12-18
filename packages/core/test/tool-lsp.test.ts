import { afterAll, describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { writeFile } from "fs/promises"
import { join } from "path"
import { pathToFileURL } from "url"
import { Document, Info } from "@opencode/schema/config"
import { Config } from "../src/config.js"
import { Pool } from "../src/tool/lsp/pool.js"
import { LSPTool } from "../src/tool/plugin/lsp.js"
import { tmpdir } from "./fixture/tmpdir"

const directories: Array<Awaited<ReturnType<typeof tmpdir>>> = []

const fixture = async () => {
  const directory = await tmpdir("lsp-tool-")
  directories.push(directory)
  return directory
}

afterAll(async () => {
  await Pool.disposeAll()
  await Promise.all(directories.map((directory) => directory[Symbol.asyncDispose]()))
})

const server = (path: string) =>
  writeFile(
    path,
    [
      `let buffer = ""`,
      `const send = (message) => {`,
      `  const body = JSON.stringify(message)`,
      `  process.stdout.write("Content-Length: " + Buffer.byteLength(body) + "\\r\\n\\r\\n" + body)`,
      `}`,
      `const handle = (message) => {`,
      `  if (message.method === "initialize") send({ jsonrpc: "2.0", id: message.id, result: { capabilities: {} } })`,
      `  if (message.method === "textDocument/didOpen")`,
      `    send({`,
      `      jsonrpc: "2.0",`,
      `      method: "textDocument/publishDiagnostics",`,
      `      params: {`,
      `        uri: message.params.textDocument.uri,`,
      `        diagnostics: [`,
      `          {`,
      `            range: { start: { line: 0, character: 6 }, end: { line: 0, character: 12 } },`,
      `            severity: 1,`,
      `            message: "Unused variable",`,
      `            source: "fake-lsp",`,
      `          },`,
      `        ],`,
      `      },`,
      `    })`,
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

const pooledServer = (path: string, counter?: string) =>
  writeFile(
    path,
    [
      `import { appendFileSync } from "fs"`,
      counter === undefined ? "" : `appendFileSync(${JSON.stringify(counter)}, "start\\n")`,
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

const navigationServer = (path: string, target: string, options: { hover?: boolean } = {}) =>
  writeFile(
    path,
    [
      `let buffer = ""`,
      `const fileUri = ${JSON.stringify(pathToFileURL(target).href)}`,
      `const marker = process.env.LSP_MARKER`,
      `const send = (message) => {`,
      `  const body = JSON.stringify(message)`,
      `  process.stdout.write("Content-Length: " + Buffer.byteLength(body) + "\\r\\n\\r\\n" + body)`,
      `}`,
      `const capabilities = {`,
      `  definitionProvider: true,`,
      `  referencesProvider: true,`,
      `  hoverProvider: ${options.hover === false ? "false" : "{ workDoneProgress: false }"},`,
      `  documentSymbolProvider: true,`,
      `  workspaceSymbolProvider: true,`,
      `}`,
      `const locations = () => ([`,
      `  { uri: fileUri, range: { start: { line: 4, character: 2 }, end: { line: 4, character: 8 } } },`,
      `  { targetUri: fileUri, targetRange: { start: { line: 9, character: 1 }, end: { line: 9, character: 5 } } },`,
      `])`,
      `const references = () => Array.from({ length: 60 }, (_, index) => ({`,
      `  uri: fileUri,`,
      `  range: { start: { line: index, character: 0 }, end: { line: index, character: 1 } },`,
      `}))`,
      `const hover = { contents: { kind: "markdown", value: "**Type:** number\\n\\nSecond line" } }`,
      `const symbols = [`,
      `  {`,
      `    name: "outer",`,
      `    kind: 12,`,
      `    range: { start: { line: 0, character: 0 }, end: { line: 5, character: 0 } },`,
      `    selectionRange: { start: { line: 0, character: 6 }, end: { line: 0, character: 11 } },`,
      `    children: [`,
      `      {`,
      `        name: "inner",`,
      `        kind: 13,`,
      `        range: { start: { line: 2, character: 4 }, end: { line: 2, character: 9 } },`,
      `        selectionRange: { start: { line: 2, character: 4 }, end: { line: 2, character: 9 } },`,
      `        children: [],`,
      `      },`,
      `    ],`,
      `  },`,
      `]`,
      `const workspace = [`,
      `  { name: "alphaOne", kind: 12, location: { uri: fileUri, range: { start: { line: 3, character: 0 }, end: { line: 3, character: 5 } } } },`,
      `  { name: "betaTwo", kind: 13, location: { uri: fileUri, range: { start: { line: 7, character: 0 }, end: { line: 7, character: 5 } } } },`,
      `]`,
      `const handle = (message) => {`,
      `  if (message.method === "initialize") send({ jsonrpc: "2.0", id: message.id, result: { capabilities } })`,
      `  if (message.method === "textDocument/didOpen")`,
      `    send({`,
      `      jsonrpc: "2.0",`,
      `      method: "textDocument/publishDiagnostics",`,
      `      params: {`,
      `        uri: message.params.textDocument.uri,`,
      `        diagnostics: [`,
      `          {`,
      `            range: { start: { line: 1, character: 2 }, end: { line: 1, character: 3 } },`,
      `            severity: 1,`,
      `            message: "Navigation diagnostic",`,
      `          },`,
      `        ],`,
      `      },`,
      `    })`,
      `  if (message.method === "textDocument/definition") send({ jsonrpc: "2.0", id: message.id, result: locations() })`,
      `  if (message.method === "textDocument/references") {`,
      `    if (marker) require("fs").appendFileSync(marker, JSON.stringify(message.params.context) + "\\n")`,
      `    send({ jsonrpc: "2.0", id: message.id, result: message.params.context?.includeDeclaration ? references() : [] })`,
      `  }`,
      `  if (message.method === "textDocument/hover") send({ jsonrpc: "2.0", id: message.id, result: hover })`,
      `  if (message.method === "textDocument/documentSymbol") send({ jsonrpc: "2.0", id: message.id, result: symbols })`,
      `  if (message.method === "workspace/symbol") {`,
      `    const query = String(message.params.query || "").toLowerCase()`,
      `    send({ jsonrpc: "2.0", id: message.id, result: workspace.filter((symbol) => symbol.name.toLowerCase().includes(query)) })`,
      `  }`,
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

describe("languageId", () => {
  test("maps supported extensions", () => {
    expect(LSPTool.languageId("file.ts")).toBe("typescript")
    expect(LSPTool.languageId("file.tsx")).toBe("typescriptreact")
    expect(LSPTool.languageId("file.js")).toBe("javascript")
    expect(LSPTool.languageId("file.jsx")).toBe("javascriptreact")
    expect(LSPTool.languageId("file.py")).toBe("python")
    expect(LSPTool.languageId("file.go")).toBe("go")
    expect(LSPTool.languageId("file.rs")).toBe("rust")
    expect(LSPTool.languageId("file.java")).toBe("java")
    expect(LSPTool.languageId("file.c")).toBe("c")
    expect(LSPTool.languageId("file.h")).toBe("c")
    expect(LSPTool.languageId("file.cpp")).toBe("cpp")
    expect(LSPTool.languageId("file.rb")).toBe("ruby")
    expect(LSPTool.languageId("file.lua")).toBe("lua")
    expect(LSPTool.languageId("file.json")).toBe("json")
    expect(LSPTool.languageId("file.md")).toBe("markdown")
    expect(LSPTool.languageId("FILE.TS")).toBe("typescript")
  })

  test("returns undefined for unknown or missing extensions", () => {
    expect(LSPTool.languageId("file.txt")).toBeUndefined()
    expect(LSPTool.languageId("Makefile")).toBeUndefined()
  })
})

describe("pickServer", () => {
  const typescript = { command: ["ts-server"], extensions: [".ts", ".TSX"] }
  const python = { command: ["py-server"], extensions: [".py"] }
  const any = { command: ["any-server"] }
  const info = { typescript, python }

  test("picks the server whose extensions contain the file extension", () => {
    expect(LSPTool.pickServer(info, "src/main.ts")).toBe(typescript)
    expect(LSPTool.pickServer(info, "src/main.PY")).toBe(python)
  })

  test("picks the first extension-less server as a fallback", () => {
    expect(LSPTool.pickServer({ any, python }, "src/main.rb")).toBe(any)
  })

  test("skips disabled entries", () => {
    expect(LSPTool.pickServer({ off: { disabled: true }, typescript }, "src/main.ts")).toBe(typescript)
    expect(LSPTool.pickServer({ off: { disabled: true } }, "src/main.ts")).toBeUndefined()
  })

  test("skips servers that do not serve the extension", () => {
    expect(LSPTool.pickServer({ python }, "src/main.ts")).toBeUndefined()
  })

  test("returns undefined for boolean or missing config", () => {
    expect(LSPTool.pickServer(true, "src/main.ts")).toBeUndefined()
    expect(LSPTool.pickServer(false, "src/main.ts")).toBeUndefined()
    expect(LSPTool.pickServer(undefined, "src/main.ts")).toBeUndefined()
  })
})

describe("frame and parseFrames", () => {
  test("round-trips two messages in one buffer", () => {
    const first = { jsonrpc: "2.0", id: 1, method: "initialize" }
    const second = { jsonrpc: "2.0", method: "initialized", params: {} }
    const parsed = LSPTool.parseFrames(LSPTool.frame(first) + LSPTool.frame(second))
    expect(parsed.messages).toEqual([first, second])
    expect(parsed.rest).toBe("")
  })

  test("keeps a partial frame as the remainder", () => {
    const first = { jsonrpc: "2.0", id: 1, method: "initialize" }
    const second = { jsonrpc: "2.0", method: "initialized", params: {} }
    const suffix = LSPTool.frame(second)
    const parsed = LSPTool.parseFrames(LSPTool.frame(first) + suffix.slice(0, 12))
    expect(parsed.messages).toEqual([first])
    expect(parsed.rest).toBe(suffix.slice(0, 12))
  })

  test("returns the whole buffer when no header is present yet", () => {
    expect(LSPTool.parseFrames("Content-Len")).toEqual({ messages: [], rest: "Content-Len" })
  })

  test("counts the body in bytes, not characters", () => {
    const message = { message: "héllo" }
    const parsed = LSPTool.parseFrames(LSPTool.frame(message))
    expect(parsed.messages).toEqual([message])
    expect(parsed.rest).toBe("")
  })
})

describe("format", () => {
  test("writes one line per diagnostic", () => {
    expect(
      LSPTool.format(
        [
          { line: 2, character: 4, severity: "error", message: "Unused variable" },
          { line: 9, character: 0, severity: "hint", message: "Prefer const", source: "eslint" },
        ],
        "src/main.ts",
      ),
    ).toBe(["src/main.ts:2:4 error Unused variable", "src/main.ts:9:0 hint Prefer const"].join("\n"))
  })
})

describe("diagnose", () => {
  test("returns the published diagnostics for the opened file", async () => {
    const directory = await fixture()
    const serverPath = join(directory.path, "server.ts")
    const filePath = join(directory.path, "file.ts")
    const text = "const unused = 1\n"
    await server(serverPath)
    await writeFile(filePath, text)

    const diagnostics = await LSPTool.diagnose({
      command: [process.execPath, serverPath],
      root: directory.path,
      path: filePath,
      text,
      languageId: "typescript",
      timeoutMs: 1_000,
    })

    expect(diagnostics).toEqual([
      { line: 0, character: 6, severity: "error", message: "Unused variable", source: "fake-lsp" },
    ])
  }, 10_000)

  test("returns an empty list when the command does not exist", async () => {
    const directory = await fixture()
    const diagnostics = await LSPTool.diagnose({
      command: [join(directory.path, "missing-server")],
      root: directory.path,
      path: join(directory.path, "file.ts"),
      text: "",
      languageId: "typescript",
      timeoutMs: 200,
    })
    expect(diagnostics).toEqual([])
  }, 10_000)

  test("returns an empty list when the server exits without publishing", async () => {
    const directory = await fixture()
    const serverPath = join(directory.path, "quiet.ts")
    await writeFile(serverPath, "process.exit(0)\n")
    const diagnostics = await LSPTool.diagnose({
      command: [process.execPath, serverPath],
      root: directory.path,
      path: join(directory.path, "file.ts"),
      text: "",
      languageId: "typescript",
      timeoutMs: 1_000,
    })
    expect(diagnostics).toEqual([])
  }, 10_000)
})

describe("pool", () => {
  test("reuses one server process for repeated diagnostics on the same root", async () => {
    const directory = await fixture()
    const counter = join(directory.path, "starts.txt")
    const serverPath = join(directory.path, "pooled.ts")
    const first = join(directory.path, "first.ts")
    const second = join(directory.path, "second.ts")
    const firstText = "const first = 1\n"
    const secondText = "const second = 2\n"
    await pooledServer(serverPath, counter)
    await writeFile(first, firstText)
    await writeFile(second, secondText)
    await Pool.disposeAll()

    const input = {
      command: [process.execPath, serverPath],
      root: directory.path,
      languageId: "typescript",
      timeoutMs: 2_000,
    }
    const a = await LSPTool.diagnose({ ...input, path: first, text: firstText })
    const b = await LSPTool.diagnose({ ...input, path: second, text: secondText })
    const c = await LSPTool.diagnose({ ...input, path: first, text: "const first = 2\n" })

    expect(a).toEqual([{ line: 1, character: 2, severity: "warning", message: "Pooled diagnostic" }])
    expect(b).toEqual([{ line: 1, character: 2, severity: "warning", message: "Pooled diagnostic" }])
    expect(c).toEqual([{ line: 1, character: 2, severity: "warning", message: "Pooled diagnostic" }])
    expect((await Bun.file(counter).text()).trim().split("\n")).toHaveLength(1)
    expect(Pool.size()).toBe(1)
  }, 15_000)

  test("returns an empty list when the server never answers initialize", async () => {
    const directory = await fixture()
    const serverPath = join(directory.path, "mute.ts")
    await writeFile(serverPath, "process.stdin.resume()\n")
    await Pool.disposeAll()

    const started = Date.now()
    const diagnostics = await LSPTool.diagnose({
      command: [process.execPath, serverPath],
      root: directory.path,
      path: join(directory.path, "file.ts"),
      text: "",
      languageId: "typescript",
      timeoutMs: 500,
      requestTimeoutMs: 100,
    })

    expect(diagnostics).toEqual([])
    expect(Date.now() - started).toBeLessThan(5_000)
  }, 15_000)

  test("blacklists a command that fails to start", async () => {
    const directory = await fixture()
    const marker = join(directory.path, "attempts.txt")
    const runner = join(directory.path, "runner.ts")
    await writeFile(
      runner,
      [
        `import { appendFileSync } from "fs"`,
        `appendFileSync(${JSON.stringify(marker)}, "attempt\\n")`,
        `process.exit(0)`,
      ].join("\n"),
    )
    await Pool.disposeAll()

    const input = {
      command: [process.execPath, runner],
      root: directory.path,
      path: join(directory.path, "file.ts"),
      text: "",
      languageId: "typescript",
      timeoutMs: 200,
      requestTimeoutMs: 100,
    }
    expect(await LSPTool.diagnose(input)).toEqual([])
    expect(await LSPTool.diagnose(input)).toEqual([])
    expect((await Bun.file(marker).text()).trim().split("\n")).toHaveLength(1)
  }, 15_000)

  test("stops an idle server after idleTimeoutMs", async () => {
    const directory = await fixture()
    const serverPath = join(directory.path, "idle.ts")
    await pooledServer(serverPath)
    await Pool.disposeAll()

    const diagnostics = await LSPTool.diagnose({
      command: [process.execPath, serverPath],
      root: directory.path,
      path: join(directory.path, "idle-file.ts"),
      text: "const idle = 1\n",
      languageId: "typescript",
      timeoutMs: 2_000,
      idleTimeoutMs: 50,
    })

    expect(diagnostics).toHaveLength(1)
    expect(Pool.size()).toBe(1)
    await Bun.sleep(300)
    expect(Pool.size()).toBe(0)
  }, 15_000)
})

describe("navigation modes", () => {
  test("definition normalises locations and location links", async () => {
    const directory = await fixture()
    const serverPath = join(directory.path, "navigate.ts")
    const filePath = join(directory.path, "file.ts")
    const text = "const value = 1\n"
    await navigationServer(serverPath, filePath)
    await writeFile(filePath, text)

    const result = await LSPTool.definition({
      command: [process.execPath, serverPath],
      root: directory.path,
      path: filePath,
      text,
      languageId: "typescript",
      line: 1,
      character: 7,
      timeoutMs: 1_000,
    })

    expect(result.locations).toEqual([
      { path: filePath, line: 5, character: 3 },
      { path: filePath, line: 10, character: 2 },
    ])
    expect(result.text).toContain(`${filePath}:5:3`)
  }, 15_000)

  test("references sets includeDeclaration and applies the limit", async () => {
    const directory = await fixture()
    const serverPath = join(directory.path, "navigate.ts")
    const filePath = join(directory.path, "file.ts")
    const marker = join(directory.path, "references.txt")
    const text = "const value = 1\n"
    await navigationServer(serverPath, filePath)
    await writeFile(filePath, text)

    const result = await LSPTool.references({
      command: [process.execPath, serverPath],
      root: directory.path,
      path: filePath,
      text,
      languageId: "typescript",
      line: 1,
      character: 7,
      env: { LSP_MARKER: marker },
      timeoutMs: 1_000,
    })

    expect(result.locations).toHaveLength(50)
    expect(result.locations[0]).toEqual({ path: filePath, line: 1, character: 1 })
    expect(JSON.parse((await Bun.file(marker).text()).trim())).toEqual({ includeDeclaration: true })
  }, 15_000)

  test("hover renders markup contents as plain text", async () => {
    const directory = await fixture()
    const serverPath = join(directory.path, "navigate.ts")
    const filePath = join(directory.path, "file.ts")
    const text = "const value = 1\n"
    await navigationServer(serverPath, filePath)
    await writeFile(filePath, text)

    const result = await LSPTool.hover({
      command: [process.execPath, serverPath],
      root: directory.path,
      path: filePath,
      text,
      languageId: "typescript",
      line: 1,
      character: 7,
      timeoutMs: 1_000,
    })

    expect(result.contents).toContain("Type:")
    expect(result.contents).toContain("number")
    expect(result.contents).toContain("Second line")
    expect(result.text.split("\n").length).toBeLessThanOrEqual(10)
  }, 15_000)

  test("symbols flattens nested children with 1-based lines and containers", async () => {
    const directory = await fixture()
    const serverPath = join(directory.path, "navigate.ts")
    const filePath = join(directory.path, "file.ts")
    const text = "const value = 1\n"
    await navigationServer(serverPath, filePath)
    await writeFile(filePath, text)

    const result = await LSPTool.symbols({
      command: [process.execPath, serverPath],
      root: directory.path,
      path: filePath,
      text,
      languageId: "typescript",
      timeoutMs: 1_000,
    })

    expect(result.symbols).toEqual([
      { name: "outer", kind: "function", line: 1 },
      { name: "inner", kind: "variable", line: 3, container: "outer" },
    ])
  }, 15_000)

  test("workspace-symbols returns only the queried symbols", async () => {
    const directory = await fixture()
    const serverPath = join(directory.path, "navigate.ts")
    const filePath = join(directory.path, "file.ts")
    await navigationServer(serverPath, filePath)
    await writeFile(filePath, "")

    const result = await LSPTool.workspaceSymbols({
      command: [process.execPath, serverPath],
      root: directory.path,
      query: "alpha",
    })

    expect(result.symbols).toEqual([{ name: "alphaOne", kind: "function", path: filePath, line: 4 }])
  }, 15_000)

  test("returns an explanation when the server lacks the capability", async () => {
    const directory = await fixture()
    const serverPath = join(directory.path, "navigate.ts")
    const filePath = join(directory.path, "file.ts")
    const text = "const value = 1\n"
    await navigationServer(serverPath, filePath, { hover: false })
    await writeFile(filePath, text)

    const result = await LSPTool.hover({
      command: [process.execPath, serverPath],
      root: directory.path,
      path: filePath,
      text,
      languageId: "typescript",
      line: 1,
      character: 7,
      timeoutMs: 1_000,
    })

    expect(result.contents).toBe("")
    expect(result.text).toContain("does not support hover")
  }, 15_000)

  test("diagnosticsFor returns nothing cold and diagnostics warm", async () => {
    const directory = await fixture()
    const serverPath = join(directory.path, "warm.ts")
    const filePath = join(directory.path, "file.ts")
    const text = "const warm = 1\n"
    await pooledServer(serverPath)
    await writeFile(filePath, text)
    await Pool.disposeAll()

    const config = Config.testLayer([
      new Document({
        type: "document",
        info: new Info({ lsp: { warm: { command: [process.execPath, serverPath] } } }),
      }),
    ])
    const run = (target: string) =>
      Effect.runPromise(LSPTool.diagnosticsFor(target, { allowCold: false }).pipe(Effect.provide(config)))

    expect(await run(filePath)).toEqual([])

    await LSPTool.diagnose({
      command: [process.execPath, serverPath],
      root: directory.path,
      path: filePath,
      text,
      languageId: "typescript",
      timeoutMs: 1_000,
    })

    expect(await run(filePath)).toEqual([
      { line: 1, character: 2, severity: "warning", message: "Pooled diagnostic" },
    ])
  }, 15_000)
})
