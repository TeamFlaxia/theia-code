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

// Test-only: a signal 0 probe throws ESRCH once the process is gone.
const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

const gone = async (pid: number) => {
  for (let attempt = 0; attempt < 40; attempt++) {
    if (!alive(pid)) return true
    await Bun.sleep(50)
  }
  return false
}

describe("parse", () => {
  test("reads a path(file,line,col): error TSxxxx: message line", () => {
    expect(
      DiagnosticsTool.parse("packages/core/src/a.ts(12,5): error TS2304: Cannot find name 'x'.", undefined).diagnostics,
    ).toEqual([
      { file: "packages/core/src/a.ts", line: 12, column: 5, code: "TS2304", message: "Cannot find name 'x'." },
    ])
  })

  test("reads a path:line:col - error TSxxxx: message line", () => {
    expect(
      DiagnosticsTool.parse("src/a.ts:7:1 - warning TS6133: 'x' is declared but never used.", undefined).diagnostics,
    ).toEqual([{ file: "src/a.ts", line: 7, column: 1, code: "TS6133", message: "'x' is declared but never used." }])
  })

  test("reads a path:line:col: error message line without a code", () => {
    expect(DiagnosticsTool.parse("src/a.ts:3:9: error Unexpected token.", undefined).diagnostics).toEqual([
      { file: "src/a.ts", line: 3, column: 9, message: "Unexpected token." },
    ])
  })

  test("reads a path(line,col): error message line without a code", () => {
    expect(DiagnosticsTool.parse("src/a.ts(3,9): error Unexpected token.", undefined).diagnostics).toEqual([
      { file: "src/a.ts", line: 3, column: 9, message: "Unexpected token." },
    ])
  })

  test("reads the lint-changed path:line:col  CODE  message line", () => {
    expect(
      DiagnosticsTool.parse("packages/core/src/a.ts:3:9  no-unused-vars  'x' is unused", undefined).diagnostics,
    ).toEqual([
      {
        file: "packages/core/src/a.ts",
        line: 3,
        column: 9,
        code: "no-unused-vars",
        message: "'x' is unused",
      },
    ])
  })

  test("strips ANSI escapes", () => {
    const output = "\u001b[31msrc/a.ts:1:1: error boom…\u001b[0m"
    expect(DiagnosticsTool.parse(output, undefined).diagnostics).toEqual([
      { file: "src/a.ts", line: 1, column: 1, message: "boom…" },
    ])
  })

  test("ignores lines that are not diagnostics", () => {
    const output = ["hello world", "Found 3 errors.", "src/a.ts:1:1: error real"].join("\n")
    expect(
      DiagnosticsTool.parse(output, undefined).diagnostics.map((diagnostic) => diagnostic.message),
    ).toEqual(["real"])
  })

  test("keeps only files matching the focus by path suffix", () => {
    const output = [
      "packages/core/src/a.ts:1:1: error first",
      "packages/core/src/b.ts:2:2: error second",
      "packages/core/test/a.test.ts:3:3: error third",
    ].join("\n")
    expect(
      DiagnosticsTool.parse(output, ["src/a.ts"]).diagnostics.map((diagnostic) => diagnostic.file),
    ).toEqual(["packages/core/src/a.ts"])
  })

  test("matches focus paths written with a leading ./", () => {
    const output = ["packages/core/src/a.ts:1:1: error first", "packages/core/src/b.ts:2:2: error second"].join("\n")
    expect(
      DiagnosticsTool.parse(output, ["./src/a.ts"]).diagnostics.map((diagnostic) => diagnostic.file),
    ).toEqual(["packages/core/src/a.ts"])
  })

  test("matches absolute focus paths by suffix", () => {
    const output = "packages/core/src/a.ts:1:1: error first"
    expect(
      DiagnosticsTool.parse(output, ["/abs/project/packages/core/src/a.ts"]).diagnostics.map((diagnostic) => diagnostic.file),
    ).toEqual(["packages/core/src/a.ts"])
  })

  test("matches focus paths with a trailing slash", () => {
    const output = "src/a.ts:1:1: error first"
    expect(
      DiagnosticsTool.parse(output, ["src/a.ts/"]).diagnostics.map((diagnostic) => diagnostic.file),
    ).toEqual(["src/a.ts"])
  })

  test("does not match a file whose name merely extends the focus path", () => {
    const output = "src/a.tsx:1:1: error first"
    expect(DiagnosticsTool.parse(output, ["src/a.ts"]).diagnostics).toEqual([])
  })

  test("caps the diagnostics at 50 while reporting the uncapped total", () => {
    const output = Array.from({ length: 60 }, (_, index) => `src/a.ts:${index + 1}:1: error ${index}`).join("\n")
    const parsed = DiagnosticsTool.parse(output, undefined)
    expect(parsed.diagnostics).toHaveLength(50)
    expect(parsed.total).toBe(60)
  })

  test("reports a total of 50 and no truncation when exactly 50 diagnostics are produced", () => {
    const output = Array.from({ length: 50 }, (_, index) => `src/a.ts:${index + 1}:1: error ${index}`).join("\n")
    const parsed = DiagnosticsTool.parse(output, undefined)
    expect(parsed.diagnostics).toHaveLength(50)
    expect(parsed.total).toBe(50)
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
    expect(result.total).toBe(4)
    expect(result.truncated).toBe(false)
    expect(Option.isSome(Schema.decodeUnknownOption(DiagnosticsTool.Output)(result))).toBe(true)
  })

  test("reports errors and output when the typecheck fails without parseable diagnostics", async () => {
    const directory = await fixture({
      "package.json": JSON.stringify({ scripts: { typecheck: "bun ./check.js" } }),
      "check.js": "console.error(\"boom\"); process.exit(1)",
    })
    const result = await Effect.runPromise(DiagnosticsTool.run({ directory, focus: undefined, timeoutMs: 30_000 }))
    expect(result.status).toBe("errors")
    expect(result.exitCode).toBe(1)
    expect(result.diagnostics).toEqual([])
    expect(result.total).toBe(0)
    expect(result.output).toContain("boom")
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
      "package.json": JSON.stringify({ name: "fixture" }),
      "nested/placeholder.txt": "",
    })
    const result = await Effect.runPromise(DiagnosticsTool.run({ directory, focus: undefined, timeoutMs: 30_000 }))
    expect(result.status).toBe("unavailable")
    expect(result.command).toBe("")
    expect(result.packageDirectory).toBe(directory)
    expect(result.diagnostics).toEqual([])
  })

  test("finds a nested package whose parent has no typecheck script", async () => {
    const directory = await fixture({
      "package.json": JSON.stringify({ name: "fixture" }),
      "packages/a/package.json": JSON.stringify({ scripts: { typecheck: "bun ./check.js" } }),
      "packages/a/check.js": "process.exit(0)",
      "packages/a/src/placeholder.txt": "",
    })
    const result = await Effect.runPromise(
      DiagnosticsTool.run({ directory: join(directory, "packages/a/src"), focus: undefined, timeoutMs: 30_000 }),
    )
    expect(result.status).toBe("clean")
    expect(result.packageDirectory).toBe(join(directory, "packages/a"))
  })

  test("reports a total of 50 and no truncation when exactly 50 diagnostics are produced", async () => {
    const directory = await fixture({
      "package.json": JSON.stringify({ scripts: { typecheck: "bun ./check.js" } }),
      "check.js": [
        ...Array.from({ length: 50 }, (_, index) => `console.log("src/a.ts:${index + 1}:1: error ${index}")`),
        "process.exit(1)",
      ].join("\n"),
    })
    const result = await Effect.runPromise(DiagnosticsTool.run({ directory, focus: undefined, timeoutMs: 30_000 }))
    expect(result.diagnostics).toHaveLength(50)
    expect(result.total).toBe(50)
    expect(result.truncated).toBe(false)
  })

  test("reports an uncapped total of 60 while truncating the diagnostics to 50", async () => {
    const directory = await fixture({
      "package.json": JSON.stringify({ scripts: { typecheck: "bun ./check.js" } }),
      "check.js": [
        ...Array.from({ length: 60 }, (_, index) => `console.log("src/a.ts:${index + 1}:1: error ${index}")`),
        "process.exit(1)",
      ].join("\n"),
    })
    const result = await Effect.runPromise(DiagnosticsTool.run({ directory, focus: undefined, timeoutMs: 30_000 }))
    expect(result.diagnostics).toHaveLength(50)
    expect(result.total).toBe(60)
    expect(result.truncated).toBe(true)
  })

  test("stops a typecheck that runs past the timeout and the child process exits", async () => {
    const directory = await fixture({
      "package.json": JSON.stringify({ scripts: { typecheck: "bun ./check.js" } }),
      "check.js": [
        'require("fs").writeFileSync("pid.txt", String(process.pid))',
        "setTimeout(() => {}, 10_000)",
      ].join("\n"),
    })
    const result = await Effect.runPromise(DiagnosticsTool.run({ directory, focus: undefined, timeoutMs: 750 }))
    expect(result.status).toBe("errors")
    expect(result.diagnostics).toEqual([])
    expect(result.output).toContain("timed out after")

    const pidFile = join(directory, "pid.txt")
    const pid = await (async () => {
      for (let attempt = 0; attempt < 40; attempt++) {
        if (await Bun.file(pidFile).exists()) return Number(await Bun.file(pidFile).text())
        await Bun.sleep(25)
      }
      throw new Error("fixture did not write its pid")
    })()
    expect(await gone(pid)).toBe(true)
  })
})
