import { afterEach, describe, expect, it } from "bun:test"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { buildArgs, format, parse, run } from "@opencode/core/tool/plugin/ast"

const directories: string[] = []

const tempDir = async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "opencode-ast-"))
  directories.push(directory)
  return directory
}

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => fs.rm(directory, { recursive: true, force: true })))
})

describe("AstTool.buildArgs", () => {
  it("passes the pattern, language, globs, and path to ast-grep", () => {
    const args = buildArgs({ pattern: "console.log($ARG)", path: "src", lang: "typescript", glob: "**/*.ts" })
    expect(args).toEqual([
      "run",
      "--pattern",
      "console.log($ARG)",
      "--json=stream",
      "--lang",
      "typescript",
      "--globs",
      "**/*.ts",
      "src",
    ])
  })

  it("infers the language from an obvious glob and defaults the path to the current directory", () => {
    const args = buildArgs({ pattern: "$A", glob: "**/*.tsx" })
    expect(args).toContain("--lang")
    expect(args.at(args.indexOf("--lang") + 1)).toBe("tsx")
    expect(args.at(-1)).toBe(".")
  })
})

describe("AstTool.parse", () => {
  it("reads a single JSON array and converts 0-based positions to 1-based", () => {
    const stdout = JSON.stringify([
      { file: "src/a.ts", range: { start: { line: 0, column: 4 } }, text: "console.log(a)" },
      { file: "src/b.ts", range: { start: { line: 9, column: 0 } }, text: "console.log(b)" },
    ])
    expect(parse(stdout)).toEqual([
      { file: "src/a.ts", line: 1, column: 5, text: "console.log(a)" },
      { file: "src/b.ts", line: 10, column: 1, text: "console.log(b)" },
    ])
  })

  it("reads one JSON object per line", () => {
    const stdout = [
      JSON.stringify({ file: "src/a.ts", range: { start: { line: 2, column: 7 } }, text: "console.log(a)" }),
      "",
      JSON.stringify({ file: "src/b.ts", range: { start: { line: 5, column: 1 } }, text: "console.log(b)" }),
    ].join("\n")
    expect(parse(stdout)).toEqual([
      { file: "src/a.ts", line: 3, column: 8, text: "console.log(a)" },
      { file: "src/b.ts", line: 6, column: 2, text: "console.log(b)" },
    ])
  })

  it("returns no matches for empty output", () => {
    expect(parse("")).toEqual([])
    expect(parse("  \n")).toEqual([])
  })
})

describe("AstTool.format", () => {
  const matches = [
    { file: "/project/src/a.ts", line: 3, column: 1, text: "console.log(a)\n  more" },
    { file: "/project/src/b.ts", line: 8, column: 5, text: "console.log(b)" },
  ]

  it("renders one line per match with the first line of text", () => {
    expect(format(matches, "/project")).toBe(
      ["src/a.ts:3:1 console.log(a)", "src/b.ts:8:5 console.log(b)"].join("\n"),
    )
  })

  it("says no matches when there are none", () => {
    expect(format([], "/project")).toBe("No matches.")
  })
})

describe("AstTool.run", () => {
  it("runs the supplied binary and parses its JSON output", async () => {
    const directory = await tempDir()
    const binary = path.join(directory, "fake-ast-grep")
    await Bun.write(
      binary,
      [
        "#!/usr/bin/env bun",
        `console.log(JSON.stringify([{ file: ${JSON.stringify(path.join(directory, "src/a.ts"))}, range: { start: { line: 4, column: 2 } }, text: "console.log(a)" }]))`,
      ].join("\n"),
    )
    await fs.chmod(binary, 0o755)

    const result = await run({ binary, pattern: "console.log($ARG)", path: "." }, directory)

    expect(result.exitCode).toBe(0)
    expect(parse(result.stdout)).toEqual([
      { file: path.join(directory, "src/a.ts"), line: 5, column: 3, text: "console.log(a)" },
    ])
    expect(format(parse(result.stdout), directory)).toBe("src/a.ts:5:3 console.log(a)")
  }, 15000)
})
