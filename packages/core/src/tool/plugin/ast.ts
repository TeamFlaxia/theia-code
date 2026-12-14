export * as AstTool from "./ast.js"

import type { Context } from "@opencode/plugin/effect/plugin"
import { ToolFailure } from "@opencode/ai/effect"
import { Effect, Schema } from "effect"
import path from "path"
import { Flag } from "../../flag.js"
import { Location } from "../../location.js"
import { Permission } from "../../permission.js"

export const name = "ast"

const MISSING_BINARY = [
  "ast-grep is not installed, so structural search is unavailable.",
  "Install the CLI with `npm i -g @ast-grep/cli` (it provides both `ast-grep` and `sg` on PATH), then retry.",
  "This tool does nothing until the binary is installed.",
].join(" ")

export const Input = Schema.Struct({
  pattern: Schema.String.check(Schema.isMinLength(1, { message: "Pattern must not be empty" })).annotate({
    description:
      "An ast-grep structural pattern such as `console.log($ARG)`. Use `$VAR` metavariables for single nodes and `$$$VARS` for sequences.",
  }),
  path: Schema.optionalKey(Schema.String).annotate({
    description: "Directory to search. Defaults to the project directory.",
  }),
  lang: Schema.optionalKey(Schema.String).annotate({
    description:
      'Language to parse as, such as "typescript", "tsx", "javascript" or "python". Inferred from `glob` or `path` when obvious, otherwise ast-grep decides.',
  }),
  glob: Schema.optionalKey(Schema.String).annotate({
    description: 'Files to include, passed to ast-grep as `--globs` (for example, "**/*.ts").',
  }),
})

export const Output = Schema.Struct({
  matches: Schema.Array(
    Schema.Struct({
      file: Schema.String,
      line: Schema.Number,
      column: Schema.Number,
      text: Schema.String,
    }),
  ),
})

type AstInput = Schema.Schema.Type<typeof Input>
export type Match = Schema.Schema.Type<typeof Output>["matches"][number]

const languages: Record<string, string> = {
  ts: "typescript",
  mts: "typescript",
  cts: "typescript",
  tsx: "tsx",
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  jsx: "jsx",
  py: "python",
  rb: "ruby",
  rs: "rust",
  go: "go",
  java: "java",
  kt: "kotlin",
  swift: "swift",
  php: "php",
  cs: "csharp",
  cpp: "cpp",
  cc: "cpp",
  cxx: "cpp",
  hpp: "cpp",
  c: "c",
  h: "c",
  css: "css",
  html: "html",
  json: "json",
  yaml: "yaml",
  yml: "yaml",
  sh: "bash",
  bash: "bash",
}

const extension = (value: string) => value.replace(/^.*[./]/, "").toLowerCase()

/** Infer an ast-grep language id from an obvious glob or path extension. */
const inferLang = (input: Pick<AstInput, "glob" | "path">) => {
  if (input.glob) {
    const fromGlob = languages[extension(input.glob.replace(/^.*\*\./, ""))]
    if (fromGlob) return fromGlob
  }
  if (input.path) return languages[extension(path.basename(input.path))]
  return undefined
}

/** The ast-grep arguments for one search. */
export const buildArgs = (input: AstInput): string[] => {
  const args = ["run", "--pattern", input.pattern, "--json=stream"]
  const lang = input.lang ?? inferLang(input)
  if (lang) args.push("--lang", lang)
  if (input.glob) args.push("--globs", input.glob)
  args.push(input.path ?? ".")
  return args
}

const toMatch = (value: unknown): Match[] => {
  if (typeof value !== "object" || value === null) return []
  const record = value as Record<string, unknown>
  const range = record.range as Record<string, unknown> | undefined
  const start = range?.start as Record<string, unknown> | undefined
  if (typeof record.file !== "string" || typeof record.text !== "string") return []
  if (typeof start?.line !== "number" || typeof start.column !== "number") return []
  // ast-grep reports 0-based positions; tools and editors use 1-based ones.
  return [{ file: record.file, line: start.line + 1, column: start.column + 1, text: record.text }]
}

/** Parse ast-grep JSON output, accepting both one array and one object per line. */
export const parse = (stdout: string): Match[] => {
  const trimmed = stdout.trim()
  if (!trimmed) return []
  const values: unknown[] = trimmed.startsWith("[")
    ? JSON.parse(trimmed)
    : trimmed
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line.length > 0)
        .map((line) => JSON.parse(line))
  return values.flatMap(toMatch)
}

/** Render matches as `<file>:<line>:<column> <first line of text>`, relative to the search directory when possible. */
export const format = (matches: readonly Match[], directory: string): string => {
  if (matches.length === 0) return "No matches."
  return matches
    .map((match) => {
      const relative = path.relative(directory, match.file)
      const file = relative.startsWith("..") ? match.file : relative
      const first = match.text.split("\n")[0]?.trim() ?? ""
      return `${file}:${match.line}:${match.column} ${first}`
    })
    .join("\n")
}

/** Run ast-grep in `directory`. Kept separate from the plugin so tests can supply a fake binary. */
export const run = async (input: { binary: string } & AstInput, directory: string) => {
  const proc = Bun.spawn([input.binary, ...buildArgs(input)], {
    cwd: directory,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  return { stdout, stderr, exitCode }
}

const textResult = (text: string) => ({ content: [{ type: "text" as const, text }] })

export const Plugin = {
  id: "opencode.tool.ast",
  effect: Effect.fn("AstTool.Plugin")(function* (ctx: Context) {
    if (!(yield* Flag.enabled("ast_tool"))) return
    const location = yield* Location.Service
    const permission = yield* Permission.Service

    yield* ctx.tool
      .transform((editor) =>
        editor.add({
          name,
          options: { codemode: false },
          description: [
            "Search code by structure with ast-grep, not by text. The pattern uses ast-grep pattern syntax with `$VAR` metavariables, so `console.log($ARG)` matches calls regardless of the argument.",
            "Returns matching files, 1-based line and column positions, and the matched text. Narrows with `path`, `lang`, and `glob`.",
            "Requires the `ast-grep` CLI to be installed (`npm i -g @ast-grep/cli`).",
          ].join(" "),
          input: Input,
          output: Output,
          execute: (input, context) =>
            Effect.gen(function* () {
              const binary = Bun.which("ast-grep") ?? Bun.which("sg")
              if (!binary) return { output: { matches: [] }, ...textResult(MISSING_BINARY), metadata: { count: 0 } }

              yield* permission.assert({
                action: name,
                resources: [input.pattern],
                save: ["*"],
                metadata: {
                  root: ".",
                  path: input.path,
                  lang: input.lang,
                  glob: input.glob,
                },
                ...Permission.invocation(context),
              })

              const directory = input.path ? path.resolve(location.directory, input.path) : location.directory
              const result = yield* Effect.tryPromise({
                try: () => run({ binary, ...input }, directory),
                catch: (error) => new ToolFailure({ message: `Unable to run ast-grep`, error }),
              })

              if (result.exitCode !== 0 && result.stderr.trim())
                return {
                  output: { matches: [] },
                  ...textResult(`ast-grep failed: ${result.stderr.trim()}`),
                  metadata: { count: 0 },
                }

              const matches = yield* Effect.try({
                try: () => parse(result.stdout),
                catch: (error) => new ToolFailure({ message: `Unable to parse ast-grep output`, error }),
              })
              return {
                output: { matches },
                ...textResult(format(matches, directory)),
                metadata: { count: matches.length },
              }
            }).pipe(
              Effect.mapError((error) => {
                if (error instanceof ToolFailure) return error
                return new ToolFailure({ message: `Unable to search for ${input.pattern}`, error })
              }),
            ),
        }),
      )
      .pipe(Effect.orDie)
  }),
}
