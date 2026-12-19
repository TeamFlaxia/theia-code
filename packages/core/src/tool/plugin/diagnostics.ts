export * as DiagnosticsTool from "./diagnostics.js"

import { ToolFailure } from "@opencode/ai/effect"
import type { Context } from "@opencode/plugin/effect/plugin"
import { dirname, join, resolve } from "path"
import { Duration, Effect, Option, Schema } from "effect"
import { bunCommand } from "../../bun.js"
import { Environment } from "../../environment/index.js"
import { Flag } from "../../flag.js"
import { Permission } from "../../permission.js"

export const name = "diagnostics"

const command = "bun run typecheck"
const MAX_OUTPUT = 4_000
const MAX_DIAGNOSTICS = 50
const MAX_FOCUS = 32
const MAX_PARENTS = 12
const MAX_LINES = 20

const description = [
  "Report type diagnostics for the files you touched, so you can fix them instead of waiting for the user to paste errors.",
  "It runs the nearest package's own typecheck script, which is slower than reading a file, and returns only the diagnostics that mention your files. The raw output is trimmed.",
  "Call it after editing files when you want to confirm the change type-checks.",
  "Experimental: available only when the diagnostics flag is enabled, and it may change without compatibility guarantees.",
].join(" ")

export const Input = Schema.Struct({
  paths: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
    description: "Files to report diagnostics for, relative to workdir. Omit to report every diagnostic in the package.",
  }),
  workdir: Schema.optionalKey(Schema.String).annotate({
    description: "Directory to find the package in. Defaults to the working directory.",
  }),
  timeout: Schema.optionalKey(Schema.Number).annotate({
    description: "Seconds before the typecheck is stopped (default 180, max 600).",
  }),
})

export interface Diagnostic extends Schema.Schema.Type<typeof Diagnostic> {}
export const Diagnostic = Schema.Struct({
  file: Schema.String.annotate({ description: "File as the typecheck printed it" }),
  line: Schema.optionalKey(Schema.Number).annotate({ description: "1-based line, when printed" }),
  column: Schema.optionalKey(Schema.Number).annotate({ description: "1-based column, when printed" }),
  code: Schema.optionalKey(Schema.String).annotate({ description: "Diagnostic code, such as TS2345" }),
  message: Schema.String.annotate({ description: "The diagnostic message" }),
})

export type Status = "clean" | "errors" | "unavailable"

export const Output = Schema.Struct({
  status: Schema.Literals(["clean", "errors", "unavailable"]).annotate({
    description: "Whether the package is clean, has diagnostics, or has no typecheck script",
  }),
  exitCode: Schema.Number.annotate({ description: "The typecheck command's exit code" }),
  packageDirectory: Schema.String.annotate({ description: "Directory of the nearest package with a typecheck script" }),
  command: Schema.String.annotate({ description: "The command that ran, or an empty string when none was found" }),
  diagnostics: Schema.Array(Diagnostic).annotate({ description: "Parsed diagnostics, capped at 50" }),
  total: Schema.Number.annotate({ description: "Diagnostics before the 50-entry cap" }),
  truncated: Schema.Boolean.annotate({
    description: "Whether diagnostics were capped or the raw output was clipped",
  }),
  output: Schema.String.annotate({ description: "Trimmed typecheck output, keeping the tail when it is long" }),
})

interface Result {
  readonly status: Status
  readonly exitCode: number
  readonly packageDirectory: string
  readonly command: string
  readonly diagnostics: Diagnostic[]
  readonly total: number
  readonly truncated: boolean
  readonly output: string
}

const clip = (text: string) => (text.length <= MAX_OUTPUT ? text : `…\n${text.slice(-MAX_OUTPUT)}`)

const ANSI = /\u001b\[[0-9;]*m/g

// Each shape captures file, line, column, an optional code, and the message in the same group order.
const SHAPES = [
  /^(.+?)\((\d+),(\d+)\):\s*(?:error|warning)\s+(?:(TS\d+):\s*)?(.*)$/,
  /^(.+?):(\d+):(\d+)\s+-\s+(?:error|warning)\s+(?:(TS\d+):\s*)?(.*)$/,
  /^(.+?):(\d+):(\d+):\s*(?:error|warning)\s+(?:(TS\d+):\s*)?(.*)$/,
  /^(.+?):(\d+):(\d+)\s{2,}(\S+)\s+(.*)$/,
]

const normalise = (path: string) => path.replaceAll("\\", "/")

const matchesFocus = (file: string, focus: readonly string[]) => {
  const normalised = normalise(file)
  return focus.some((entry) => {
    const target = normalise(entry).replace(/^\.\//, "").replace(/\/$/, "")
    // Absolute focus entries match by suffix because diagnostics print relative files.
    return normalised === target || normalised.endsWith(`/${target}`) || target.endsWith(`/${normalised}`)
  })
}

/** Parses the diagnostic line shapes this repository's tooling prints, keeping only `focus` files when given. */
export const parse = (output: string, focus: readonly string[] | undefined): { diagnostics: Diagnostic[]; total: number } => {
  const diagnostics = output
    .replace(ANSI, "")
    .split("\n")
    .flatMap((line) => {
      const match = SHAPES.map((shape) => shape.exec(line)).find((candidate) => candidate !== null)
      if (!match) return []
      const diagnostic: Diagnostic = {
        file: match[1]!,
        line: Number(match[2]),
        column: Number(match[3]),
        ...(match[4] === undefined ? {} : { code: match[4] }),
        message: match[5] ?? "",
      }
      return [diagnostic]
    })
    .filter((diagnostic) => focus === undefined || matchesFocus(diagnostic.file, focus))
  return { diagnostics: diagnostics.slice(0, MAX_DIAGNOSTICS), total: diagnostics.length }
}

const Manifest = Schema.Struct({ scripts: Schema.optionalKey(Schema.Unknown) })

const hasTypecheck = (manifest: Schema.Schema.Type<typeof Manifest> | undefined) => {
  const scripts = manifest?.scripts
  return !!scripts && typeof scripts === "object" && "typecheck" in scripts
}

const readManifest = (path: string) =>
  Effect.gen(function* () {
    const file = Bun.file(path)
    if (!(yield* Effect.promise(() => file.exists()))) return undefined
    const manifest = yield* Effect.promise(() => file.json()).pipe(
      Effect.map((value) => Schema.decodeUnknownOption(Manifest)(value)),
      Effect.orElseSucceed(() => Option.none()),
    )
    return Option.isSome(manifest) ? manifest.value : undefined
  })

const findPackage = (directory: string) =>
  Effect.gen(function* () {
    let current = resolve(directory)
    for (let depth = 0; depth <= MAX_PARENTS; depth++) {
      if (hasTypecheck(yield* readManifest(join(current, "package.json")))) return current
      const parent = dirname(current)
      if (parent === current) break
      current = parent
    }
    return undefined
  })

const unavailable = (directory: string): Result => ({
  status: "unavailable",
  exitCode: 0,
  packageDirectory: directory,
  command: "",
  diagnostics: [],
  total: 0,
  truncated: false,
  output: "",
})

export const run = ({
  directory,
  focus,
  timeoutMs,
}: {
  directory: string
  focus: readonly string[] | undefined
  timeoutMs: number
}): Effect.Effect<Result> =>
  Effect.gen(function* () {
    const packageDirectory = yield* findPackage(directory)
    if (packageDirectory === undefined) return unavailable(directory)

    const spawnCommand = bunCommand(["run", "typecheck"])
    if (spawnCommand === undefined)
      return {
        status: "errors",
        exitCode: -1,
        packageDirectory,
        command,
        diagnostics: [],
        total: 0,
        truncated: false,
        output: "bun was not found in PATH; cannot run typecheck.",
      }

    const child = Bun.spawn(spawnCommand, {
      cwd: packageDirectory,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    })
    const finished = yield* Effect.promise(async () => {
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ])
      return { raw: [stdout, stderr].filter((part) => part.trim().length > 0).join("\n"), exitCode }
    }).pipe(
      Effect.timeoutOption(Duration.millis(timeoutMs)),
      Effect.ensuring(
        Effect.sync(() => {
          if (child.exitCode === null) child.kill()
        }),
      ),
    )

    if (Option.isNone(finished)) {
      return {
        status: "errors",
        exitCode: -1,
        packageDirectory,
        command,
        diagnostics: [],
        total: 0,
        truncated: false,
        output: `Typecheck timed out after ${Math.round(timeoutMs / 1_000)}s`,
      }
    }

    const raw = finished.value.raw.trim()
    const parsed = parse(raw, focus)
    return {
      status: finished.value.exitCode === 0 ? "clean" : "errors",
      exitCode: finished.value.exitCode,
      packageDirectory,
      command,
      diagnostics: parsed.diagnostics,
      total: parsed.total,
      truncated: parsed.total > MAX_DIAGNOSTICS || raw.length > MAX_OUTPUT,
      output: clip(raw),
    }
  })

const format = (diagnostic: Diagnostic) =>
  [
    diagnostic.file,
    diagnostic.line === undefined ? "" : `:${diagnostic.line}`,
    diagnostic.column === undefined ? "" : `:${diagnostic.column}`,
    diagnostic.code === undefined ? "" : ` ${diagnostic.code}`,
    ` ${diagnostic.message}`,
  ].join("")

const summary = (result: Result) => {
  if (result.status === "clean") return `No diagnostics in ${result.packageDirectory}.`
  if (result.status === "unavailable")
    return `No package with a typecheck script was found from ${result.packageDirectory}. Read the file directly, or run the project's check command manually.`
  const omitted = Math.max(result.total - Math.min(result.diagnostics.length, MAX_LINES), 0)
  return [
    `${result.total} diagnostics in ${result.packageDirectory}.`,
    ...result.diagnostics.slice(0, MAX_LINES).map(format),
    ...(omitted > 0 ? [`…${omitted} more diagnostics omitted.`] : []),
    ...(result.diagnostics.length === 0 && result.output ? ["Output:", result.output] : []),
  ].join("\n")
}

export const Plugin = {
  id: "opencode.tool.diagnostics",
  effect: Effect.fn("DiagnosticsTool.Plugin")(function* (ctx: Context) {
    const permission = yield* Permission.Service
    const flags = yield* Flag.Service
    const workingDirectory = yield* Environment.workingDirectoryResolver

    yield* ctx.tool
      .transform((editor) => {
        if (!flags.current().diagnostics.enabled) return
        editor.add({
          name,
          options: { codemode: false },
          description,
          input: Input,
          output: Output,
          execute: (input, context) =>
            Effect.gen(function* () {
              const directory = input.workdir ?? (yield* workingDirectory).absolute
              yield* permission
                .assert({
                  action: name,
                  resources: [directory],
                  save: [directory],
                  ...Permission.invocation(context),
                })
                .pipe(Effect.mapError((error) => new ToolFailure({ message: "Unable to check diagnostics", error })))
              const paths = input.paths?.slice(0, MAX_FOCUS)
              const result = yield* run({
                directory,
                focus: paths && paths.length > 0 ? paths : undefined,
                timeoutMs: Math.min(Math.max(Math.floor(input.timeout ?? 180), 5), 600) * 1_000,
              })
              return {
                output: result,
                content: [{ type: "text" as const, text: summary(result) }],
                metadata: result,
              }
            }),
        })
      })
      .pipe(Effect.orDie)
  }),
}
