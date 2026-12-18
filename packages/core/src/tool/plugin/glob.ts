export * as GlobTool from "./glob.js"

import { ToolFailure } from "@opencode/ai/effect"
import type { Context } from "@opencode/plugin/effect/plugin"
import { Effect, Schema } from "effect"
import path from "path"
import { toolFailure } from "../runtime.js"
import { ToolSearch } from "../search.js"
import { FileSystem } from "../../filesystem.js"
import { Location } from "../../location.js"
import { FileAccess } from "../../file-access.js"
import { Config } from "../../config.js"
import { Ripgrep } from "../../ripgrep.js"
import { RelativePath } from "../../schema.js"
import { ToolOutput } from "../../tool-output.js"
import { Permission } from "../../permission.js"

export const name = "glob"

export const Input = Schema.Struct({
  pattern: FileSystem.GlobInput.fields.pattern.annotate({ description: "Glob pattern to match files against" }),
  path: Schema.optionalKey(RelativePath).annotate({
    description: "Directory to search. Defaults to the current working directory.",
  }),
  hidden: FileSystem.GlobInput.fields.hidden.annotate({
    description: "Include hidden files and directories (default: false).",
  }),
  limit: FileSystem.GlobInput.fields.limit.annotate({
    description: `Maximum number of matching files to return (default: ${FileSystem.DEFAULT_SEARCH_LIMIT})`,
  }),
})

export const Output = Schema.Array(FileSystem.Entry)
type EncodedOutput = typeof Output.Encoded

const notice = (shown: number) =>
  `(Results are truncated: showing first ${shown} results. Consider using a more specific path or pattern.)`

/** Renders relative paths within the tool output byte budget, leaving room for the truncation notice. */
export const render = (entries: EncodedOutput, truncated = false, maxBytes = ToolOutput.MAX_BYTES) => {
  if (entries.length === 0) return { content: "No files found", truncated: false }
  const budget = maxBytes - Buffer.byteLength(`\n\n${notice(entries.length)}`)
  const lines: string[] = []
  let bytes = 0
  for (const entry of entries) {
    const line = entry.path
    const cost = Buffer.byteLength(line) + (lines.length > 0 ? 1 : 0)
    if (lines.length > 0 && bytes + cost > budget) break
    lines.push(line)
    bytes += cost
  }
  const cut = truncated || lines.length < entries.length
  if (cut) lines.push("", notice(lines.length))
  return { content: lines.join("\n"), truncated: cut }
}

/** Format raw search results into the concise line-oriented output models expect. */
export const toModelContent = (entries: EncodedOutput, truncated = false, maxBytes = ToolOutput.MAX_BYTES) =>
  render(entries, truncated, maxBytes).content

/** Glob leaf that defaults its filesystem root to the active Location. */
export const Plugin = {
  id: "opencode.tool.glob",
  effect: Effect.fn("GlobTool.Plugin")(function* (ctx: Context) {
    const ripgrep = yield* Ripgrep.Service
    const location = yield* Location.Service
    const access = yield* FileAccess.Service
    const permission = yield* Permission.Service
    const config = yield* Config.Service

    yield* ctx.tool
      .transform((editor) =>
        editor.add({
          name,
          options: { codemode: false },
          description: 'Search file paths using a glob pattern (examples: "**/*.ts", "src/**/*.tsx").',
          input: Input,
          output: Output,
          execute: (input, context) =>
            Effect.gen(function* () {
              const searchPath = input.path ?? "."
              const target = yield* access.resolve({ path: searchPath, kind: "directory" })
              yield* ToolSearch.available(target.environment)
              yield* access.authorizeExternal([target], context)
              yield* permission.assert({
                action: name,
                resources: [input.pattern],
                save: ["*"],
                metadata: {
                  root: searchPath,
                  path: input.path,
                  hidden: input.hidden,
                  limit: input.limit,
                },
                ...Permission.invocation(context),
              })
              const type = yield* ToolSearch.pathType(target.environment.files, target.absolute, searchPath)
              if (type !== "directory")
                return yield* Effect.fail(new ToolFailure({ message: `Search path is not a directory: ${searchPath}` }))
              const root = target.absolute
              const result = yield* ToolSearch.bounded(input.limit ?? FileSystem.DEFAULT_SEARCH_LIMIT, (limit) =>
                ripgrep.glob({
                  environment: target.environment,
                  cwd: root,
                  pattern: input.pattern,
                  hidden: input.hidden,
                  limit,
                }),
              )
              return {
                entries: result.items.map((entry) =>
                  FileSystem.Entry.make({
                    ...entry,
                    path: RelativePath.make(path.relative(location.directory, path.resolve(root, entry.path))),
                  }),
                ),
                truncated: result.truncated,
                maxBytes: Config.latest(yield* config.entries(), "tool_output")?.max_bytes,
              }
            }).pipe(
              Effect.map((result) => {
                const rendered = render(result.entries, result.truncated, result.maxBytes)
                return {
                  output: result.entries,
                  content: rendered.content,
                  metadata: { count: result.entries.length, truncated: rendered.truncated },
                }
              }),
              Effect.mapError((error) =>
                error instanceof Ripgrep.InvalidGlobError
                  ? new ToolFailure({ message: `Invalid glob in pattern ${error.message}` })
                  : toolFailure(`Unable to find files matching ${input.pattern}`)(error),
              ),
            ),
        }),
      )
      .pipe(Effect.orDie)
  }),
}
