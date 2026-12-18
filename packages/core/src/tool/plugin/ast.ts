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
  pattern: Schema.optionalKey(
    Schema.String.check(Schema.isMinLength(1, { message: "Pattern must not be empty" })),
  ).annotate({
    description:
      "An ast-grep structural pattern such as `console.log($ARG)`. Use `$VAR` metavariables for single nodes and `$$$VARS` for sequences. Required unless `rule` is set.",
  }),
  rule: Schema.optionalKey(Schema.String).annotate({
    description:
      "Path to an ast-grep YAML rule file, run with `scan --rule`. Replaces `pattern`; the rule declares its own language and may carry its own `fix`.",
  }),
  rewrite: Schema.optionalKey(Schema.String).annotate({
    description:
      "Replacement text for each match, using ast-grep metavariables such as `$ARG`. A preview only: files are left untouched unless `apply` is also true.",
  }),
  apply: Schema.optionalKey(Schema.Boolean).annotate({
    description:
      "Write `rewrite` to disk. Only meaningful with `rewrite`, and false when omitted, so a rewrite never modifies files on its own.",
  }),
  path: Schema.optionalKey(Schema.String).annotate({
    description: "Directory to search. Defaults to the project directory.",
  }),
  lang: Schema.optionalKey(Schema.String).annotate({
    description:
      'Language to parse as, such as "typescript", "tsx", "javascript" or "python". Inferred from `glob` or `path` when obvious, otherwise ast-grep decides. Applies to `pattern` searches only, because a rule declares its own language.',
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
  rewrite: Schema.optionalKey(Schema.String),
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
  const args = input.rule
    ? ["scan", "--rule", input.rule, "--json=stream"]
    : ["run", "--pattern", requirePattern(input), "--json=stream"]
  // `scan` has no `--lang`: a rule file names the language it parses.
  if (!input.rule) {
    const lang = input.lang ?? inferLang(input)
    if (lang) args.push("--lang", lang)
  }
  if (input.glob) args.push("--globs", input.glob)
  const plan = rewritePlan(input)
  if (plan.kind === "preview" || plan.kind === "apply") args.push("--rewrite", plan.rewrite)
  if (plan.kind === "apply") args.push("--update-all")
  args.push(input.path ?? ".")
  return args
}

/**
 * How a `rewrite` reaches ast-grep. `--update-all` is ast-grep's only non-interactive way to
 * write files, so leaving it off is what makes a preview non-destructive; ast-grep has no
 * `--dry-run`. `scan` accepts no `--rewrite` at all, so a rule owns its replacement in `fix`
 * and cannot be previewed through this tool.
 */
export const rewritePlan = (input: Pick<AstInput, "rule" | "rewrite" | "apply">) => {
  if (!input.rewrite) return { kind: "none" as const }
  if (input.rule) return { kind: "preview-unavailable" as const }
  if (input.apply) return { kind: "apply" as const, rewrite: input.rewrite }
  return { kind: "preview" as const, rewrite: input.rewrite }
}

const requirePattern = (input: AstInput) => {
  if (input.pattern) return input.pattern
  throw new Error("An ast-grep `pattern` is required unless `rule` is set")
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

/** Path shown to the model: relative to the search directory when the file is inside it. */
const relative = (file: string, directory: string) => {
  const value = path.relative(directory, file)
  return value.startsWith("..") ? file : value
}

/** Render matches as `<file>:<line>:<column> <first line of text>`, relative to the search directory when possible. */
export const format = (matches: readonly Match[], directory: string): string => {
  if (matches.length === 0) return "No matches."
  return matches
    .map((match) => {
      const first = match.text.split("\n")[0]?.trim() ?? ""
      return `${relative(match.file, directory)}:${match.line}:${match.column} ${first}`
    })
    .join("\n")
}

/** The trailing line that tells the model whether a requested rewrite touched the files. */
const rewriteStatus = (
  plan: ReturnType<typeof rewritePlan>,
  matches: readonly Match[],
  changed: readonly string[] | undefined,
) => {
  if (plan.kind === "preview")
    return [
      `Preview only: ${matches.length} match(es) would be rewritten and no files were modified. Pass \`apply: true\` to write the changes.`,
    ]
  if (plan.kind === "preview-unavailable")
    return [
      "Rewrite preview is unavailable for a `rule`; a rule carries its own `fix`. No files were modified.",
    ]
  if (plan.kind === "apply")
    return [
      changed && changed.length > 0
        ? `Applied the rewrite to ${changed.length} file(s): ${changed.join(", ")}`
        : "Applied the rewrite, but no files changed.",
    ]
  return []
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
            "Pass `rule` instead of `pattern` to search with an ast-grep YAML rule file, run as `scan --rule`; the rule supplies its own language.",
            "Returns matching files, 1-based line and column positions, and the matched text. Narrows with `path`, `lang`, and `glob`.",
            "`rewrite` replaces every match using ast-grep metavariables. It is a preview that reports what would change and leaves files untouched unless `apply: true` is also set; with `apply: true` the changed files are returned and the rewrite is written to disk.",
            "A rule's own `fix` is not applied or previewed by this tool.",
            "Requires the `ast-grep` CLI to be installed (`npm i -g @ast-grep/cli`).",
          ].join(" "),
          input: Input,
          output: Output,
          execute: (input, context) =>
            Effect.gen(function* () {
              const target = input.pattern ?? input.rule
              if (!target)
                return {
                  output: { matches: [] },
                  ...textResult("Provide a `pattern` or a `rule`."),
                  metadata: { count: 0 },
                }

              const binary = Bun.which("ast-grep") ?? Bun.which("sg")
              if (!binary) return { output: { matches: [] }, ...textResult(MISSING_BINARY), metadata: { count: 0 } }

              yield* permission.assert({
                action: name,
                resources: [target],
                save: ["*"],
                metadata: {
                  root: ".",
                  path: input.path,
                  rule: input.rule,
                  lang: input.lang,
                  glob: input.glob,
                  apply: input.apply === true,
                },
                ...Permission.invocation(context),
              })

              const directory = input.path ? path.resolve(location.directory, input.path) : location.directory
              const result = yield* Effect.tryPromise({
                try: () => run({ binary, ...input }, directory),
                catch: (error) => new ToolFailure({ message: `Unable to run ast-grep`, error }),
              })

              // `scan` exits non-zero when an error-severity rule matches, so a non-zero exit
              // is only a failure when ast-grep produced neither matches nor diagnostics.
              if (result.exitCode !== 0 && !result.stdout.trim() && result.stderr.trim())
                return {
                  output: { matches: [] },
                  ...textResult(`ast-grep failed: ${result.stderr.trim()}`),
                  metadata: { count: 0 },
                }

              const matches = yield* Effect.try({
                try: () => parse(result.stdout),
                catch: (error) => new ToolFailure({ message: `Unable to parse ast-grep output`, error }),
              })
              const plan = rewritePlan(input)
              const changed =
                plan.kind === "apply"
                  ? [...new Set(matches.map((match) => relative(match.file, directory)))]
                  : undefined
              return {
                output: {
                  matches,
                  ...(plan.kind === "preview" || plan.kind === "apply" ? { rewrite: plan.rewrite } : {}),
                },
                ...textResult(
                  [format(matches, directory), ...rewriteStatus(plan, matches, changed)].join("\n"),
                ),
                metadata: {
                  count: matches.length,
                  ...(changed ? { changed } : {}),
                  ...(plan.kind === "preview-unavailable" ? { preview: "unavailable" as const } : {}),
                },
              }
            }).pipe(
              Effect.mapError((error) => {
                if (error instanceof ToolFailure) return error
                return new ToolFailure({ message: `Unable to search with ast-grep`, error })
              }),
            ),
        }),
      )
      .pipe(Effect.orDie)
  }),
}
