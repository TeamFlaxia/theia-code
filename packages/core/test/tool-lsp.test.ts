import { afterAll, describe, expect, test } from "bun:test"
import { writeFile } from "fs/promises"
import { join } from "path"
import { LSPTool } from "../src/tool/plugin/lsp.js"
import { tmpdir } from "./fixture/tmpdir"

const directories: Array<Awaited<ReturnType<typeof tmpdir>>> = []

const fixture = async () => {
  const directory = await tmpdir("lsp-tool-")
  directories.push(directory)
  return directory
}

afterAll(async () => {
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
