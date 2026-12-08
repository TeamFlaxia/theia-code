import { afterAll, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, writeFile } from "fs/promises"
import { tmpdir } from "os"
import { dirname, join } from "path"
import { Effect, Option, Schema } from "effect"
import { DiagnosticsTool } from "../src/tool/plugin/diagnostics.js"

const roots: string[] = []

const fixture = async (files: Record<string, string>) => {
  const directory = await mkdtemp(join(tmpdir(), "diagnostics-"))
  roots.push(directory)
  await Promise.all(
    Object.entries(files).map(async ([name, content]) => {
      const target = join(directory, name)
      await mkdir(dirname(target), { recursive: true })
      await writeFile(target, content)
    }),
  )
  return directory
}

afterAll(async () => {
  await Promise.all(roots.map((directory) => rm(directory, { recursive: true, force: true })))
})

describe("parse", () => {
  test("reads a path(file,line,col): error TSxxxx: message line", () => {
    expect(DiagnosticsTool.parse("packages/core/src/a.ts(12,5): error TS2304: Cannot find name 'x'.", undefined)).toEqual([
      { file: "packages/core/src/a.ts", line: 12, column: 5, code: "TS2304", message: "Cannot find name 'x'." },
    ])
  })

  test("reads a path:line:col - error TSxxxx: message line", () => {
    expect(DiagnosticsTool.parse("src/a.ts:7:1 - warning TS6133: 'x' is declared but never used.", undefined)).toEqual([
      { file: "src/a.ts", line: 7, column: 1, code: "TS6133", message: "'x' is declared but never used." },
    ])
  })

  test("reads a path:line:col: error message line without a code", () => {
    expect(DiagnosticsTool.parse("src/a.ts:3:9: error Unexpected token.", undefined)).toEqual([
      { file: "src/a.ts", line: 3, column: 9, message: "Unexpected token." },
    ])
  })

  test("reads a path(line,col): error message line without a code", () => {
    expect(DiagnosticsTool.parse("src/a.ts(3,9): error Unexpected token.", undefined)).toEqual([
      { file: "src/a.ts", line: 3, column: 9, message: "Unexpected token." },
    ])
  })

  test("strips ANSI escapes", () => {
    const output = "\u001b[31msrc/a.ts:1:1: error boom…\u001b[0m"
    expect(DiagnosticsTool.parse(output, undefined)).toEqual([
      { file: "src/a.ts", line: 1, column: 1, message: "boom…" },
    ])
  })

  test("ignores lines that are not diagnostics", () => {
    const output = ["hello world", "Found 3 errors.", "src/a.ts:1:1: error real"].join("\n")
    expect(DiagnosticsTool.parse(output, undefined).map((diagnostic) => diagnostic.message)).toEqual(["real"])
  })

  test("keeps only files matching the focus by path suffix", () => {
    const output = [
      "packages/core/src/a.ts:1:1: error first",
      "packages/core/src/b.ts:2:2: error second",
      "packages/core/test/a.test.ts:3:3: error third",
    ].join("\n")
    expect(DiagnosticsTool.parse(output, ["src/a.ts"]).map((diagnostic) => diagnostic.file)).toEqual([
      "packages/core/src/a.ts",
    ])
  })

  test("matches focus paths written with a leading ./", () => {
    const output = ["packages/core/src/a.ts:1:1: error first", "packages/core/src/b.ts:2:2: error second"].join("\n")
    expect(DiagnosticsTool.parse(output, ["./src/a.ts"]).map((diagnostic) => diagnostic.file)).toEqual([
      "packages/core/src/a.ts",
    ])
  })

  test("caps the result at 50 diagnostics", () => {
    const output = Array.from({ length: 60 }, (_, index) => `src/a.ts:${index + 1}:1: error ${index}`).join("\n")
    expect(DiagnosticsTool.parse(output, undefined)).toHaveLength(50)
  })
})

describe("run", () => {
  test("reports errors parsed from the package typecheck", async () => {
    const directory = await fixture({
      "package.json": JSON.stringify({ scripts: { typecheck: "bun ./check.js" } }),
      "check.js": [
        "console.log(\"check.ts(1,2): error TS1000: first\")",
        "console.log(\"check.ts:3:4 - error TS1001: second\")",
        "console.log(\"check.ts:5:6: error third\")",
        "console.error(\"check.ts(7,8): warning fourth\")",
        "process.exit(1)",
      ].join("\n"),
    })
    const result = await Effect.runPromise(
      DiagnosticsTool.run({ directory, focus: undefined, timeoutMs: 30_000 }),
    )
    expect(result.status).toBe("errors")
    expect(result.exitCode).toBe(1)
    expect(result.packageDirectory).toBe(directory)
    expect(result.command).toBe("bun run typecheck")
    expect(result.diagnostics.map((diagnostic) => diagnostic.message)).toEqual([
      "first",
      "second",
      "third",
      "fourth",
    ])
    expect(result.truncated).toBe(false)
    expect(Option.isSome(Schema.decodeUnknownOption(DiagnosticsTool.Output)(result))).toBe(true)
  })

  test("reports clean when the typecheck exits zero", async () => {
    const directory = await fixture({
      "package.json": JSON.stringify({ scripts: { typecheck: "bun ./check.js" } }),
      "check.js": "process.exit(0)",
    })
    const result = await Effect.runPromise(DiagnosticsTool.run({ directory, focus: undefined, timeoutMs: 30_000 }))
    expect(result.status).toBe("clean")
    expect(result.exitCode).toBe(0)
    expect(result.diagnostics).toEqual([])
  })

  test("reports unavailable when no package has a typecheck script", async () => {
    const directory = await fixture({
      "package.json": JSON.stringify({ name: "no-typecheck" }),
      "nested/placeholder.txt": "",
    })
    const nested = join(directory, "nested")
    const result = await Effect.runPromise(DiagnosticsTool.run({ directory: nested, focus: undefined, timeoutMs: 30_000 }))
    expect(result.status).toBe("unavailable")
    expect(result.command).toBe("")
    expect(result.packageDirectory).toBe(nested)
    expect(result.diagnostics).toEqual([])
  })

  test("stops a typecheck that runs past the timeout", async () => {
    const directory = await fixture({
      "package.json": JSON.stringify({ scripts: { typecheck: "bun ./check.js" } }),
      "check.js": "setTimeout(() => {}, 10_000)",
    })
    const result = await Effect.runPromise(DiagnosticsTool.run({ directory, focus: undefined, timeoutMs: 300 }))
    expect(result.status).toBe("errors")
    expect(result.diagnostics).toEqual([])
    expect(result.output).toContain("timed out after")
  })
})
