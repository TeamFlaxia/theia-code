import { afterEach, describe, expect, it } from "bun:test"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { buildArgs, format, parse, rewritePlan, run } from "@opencode/core/tool/plugin/ast"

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

describe("AstTool.buildArgs with a rule", () => {
  it("runs the rule with scan --rule instead of a pattern", () => {
    expect(buildArgs({ rule: "rules/no-console.yml", glob: "**/*.ts", path: "src" })).toEqual([
      "scan",
      "--rule",
      "rules/no-console.yml",
      "--json=stream",
      "--globs",
      "**/*.ts",
      "src",
    ])
  })

  it("omits --lang because the rule declares the language", () => {
    expect(buildArgs({ rule: "rules/no-console.yml", lang: "typescript" })).toEqual([
      "scan",
      "--rule",
      "rules/no-console.yml",
      "--json=stream",
      ".",
    ])
  })

  it("reports an unpreviewable rewrite instead of passing --rewrite to scan", () => {
    const input = { rule: "rules/no-console.yml", rewrite: "logger.log($ARG)" }
    expect(buildArgs(input)).not.toContain("--rewrite")
    expect(buildArgs(input)).not.toContain("--update-all")
    expect(rewritePlan(input)).toEqual({ kind: "preview-unavailable" })
  })
})

describe("AstTool.rewritePlan", () => {
  it("previews a rewrite by default and never passes the apply flag", () => {
    const input = { pattern: "console.log($ARG)", rewrite: "logger.log($ARG)", path: "src" }
    const args = buildArgs(input)
    expect(args).toEqual([
      "run",
      "--pattern",
      "console.log($ARG)",
      "--json=stream",
      "--rewrite",
      "logger.log($ARG)",
      "src",
    ])
    expect(args).not.toContain("--update-all")
    expect(args).not.toContain("--interactive")
    expect(rewritePlan(input)).toEqual({ kind: "preview", rewrite: "logger.log($ARG)" })
  })

  it("applies only when apply is true", () => {
    expect(rewritePlan({ rewrite: "logger.log($ARG)" })).toEqual({ kind: "preview", rewrite: "logger.log($ARG)" })
    expect(rewritePlan({ rewrite: "logger.log($ARG)", apply: false })).toEqual({
      kind: "preview",
      rewrite: "logger.log($ARG)",
    })
    expect(rewritePlan({ rewrite: "logger.log($ARG)", apply: true })).toEqual({
      kind: "apply",
      rewrite: "logger.log($ARG)",
    })
    expect(buildArgs({ pattern: "a", rewrite: "b", apply: true })).toEqual([
      "run",
      "--pattern",
      "a",
      "--json=stream",
      "--rewrite",
      "b",
      "--update-all",
      ".",
    ])
  })

  it("does nothing without a rewrite even when apply is true", () => {
    expect(rewritePlan({ apply: true })).toEqual({ kind: "none" })
    expect(buildArgs({ pattern: "a", apply: true })).not.toContain("--update-all")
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

  it("reads scan-mode output, which carries rule metadata around the same match shape", () => {
    const stdout = [
      JSON.stringify({
        ruleId: "no-console",
        severity: "warning",
        message: "no console",
        note: null,
        file: "src/a.ts",
        range: { start: { line: 3, column: 2 }, end: { line: 3, column: 16 } },
        text: "console.log(a)",
        replacement: "logger.log(a)",
      }),
      JSON.stringify({
        ruleId: "no-console",
        severity: "warning",
        message: "no console",
        file: "src/b.ts",
        range: { start: { line: 7, column: 0 }, end: { line: 7, column: 13 } },
        text: "console.log(b)",
      }),
    ].join("\n")
    expect(parse(stdout)).toEqual([
      { file: "src/a.ts", line: 4, column: 3, text: "console.log(a)" },
      { file: "src/b.ts", line: 8, column: 1, text: "console.log(b)" },
    ])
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

  it("records the argv ast-grep receives, and only applies with apply set", async () => {
    const directory = await tempDir()
    const binary = path.join(directory, "fake-ast-grep")
    const argv = path.join(directory, "argv.json")
    await Bun.write(
      binary,
      [
        "#!/usr/bin/env bun",
        `await Bun.write(${JSON.stringify(argv)}, JSON.stringify(Bun.argv.slice(2)))`,
        `console.log(JSON.stringify([{ file: ${JSON.stringify(path.join(directory, "src/a.ts"))}, range: { start: { line: 0, column: 0 } }, text: "console.log(a)" }]))`,
      ].join("\n"),
    )
    await fs.chmod(binary, 0o755)

    const preview = await run({ binary, pattern: "console.log($ARG)", rewrite: "logger.log($ARG)" }, directory)
    expect(preview.exitCode).toBe(0)
    expect(parse(preview.stdout)).toEqual([
      { file: path.join(directory, "src/a.ts"), line: 1, column: 1, text: "console.log(a)" },
    ])
    expect(JSON.parse(await Bun.file(argv).text())).toEqual([
      "run",
      "--pattern",
      "console.log($ARG)",
      "--json=stream",
      "--rewrite",
      "logger.log($ARG)",
      ".",
    ])

    const applied = await run(
      { binary, pattern: "console.log($ARG)", rewrite: "logger.log($ARG)", apply: true },
      directory,
    )
    expect(applied.exitCode).toBe(0)
    expect(JSON.parse(await Bun.file(argv).text())).toEqual([
      "run",
      "--pattern",
      "console.log($ARG)",
      "--json=stream",
      "--rewrite",
      "logger.log($ARG)",
      "--update-all",
      ".",
    ])
  }, 15000)
})
