export * as WorktreeJJ from "./jj.js"

import { Effect } from "effect"
import { ChildProcess } from "effect/process"
import path from "path"
import { FSUtil } from "@opencode/util/fs-util"
import { AppProcess } from "@opencode/util/process"
import { Worktree } from "@opencode/schema/worktree"
import { AbsolutePath } from "../schema.js"
import { canonical, DirectoryUnavailableError } from "./directory.js"
import type { Strategy } from "./strategies.js"

export const id = Worktree.StrategyID.make("jj")

/** A jj repository, colocated or not, has a `.jj` entry at or above `directory`. */
export const detect = Effect.fnUntraced(function* (fs: FSUtil.Interface, directory: AbsolutePath) {
  const matches = yield* fs
    .up({ targets: [".jj"], start: directory, mode: "first" })
    .pipe(Effect.orElseSucceed(() => []))
  return matches.length > 0
})

export const make = Effect.gen(function* () {
  const fs = yield* FSUtil.Service
  const processService = yield* AppProcess.Service

  const run = Effect.fnUntraced(function* (directory: AbsolutePath, args: string[]) {
    const result = yield* processService
      .run(ChildProcess.make("jj", args, { cwd: directory, extendEnv: true, stdin: "ignore" }))
      .pipe(
        Effect.mapError(
          (cause) => new Worktree.OperationError({ message: `jj ${args.join(" ")} failed to start: ${cause.message}` }),
        ),
      )
    if (result.exitCode === 0) return result.stdout.toString("utf8")
    const message = result.stderr.toString("utf8").trim() || result.stdout.toString("utf8").trim() || "jj failed"
    return yield* new Worktree.OperationError({ message })
  })

  const workspaces = Effect.fnUntraced(function* (directory: AbsolutePath) {
    const output = yield* run(directory, ["workspace", "list", "-T", 'name ++ "\\t" ++ root ++ "\\n"'])
    return output.split("\n").flatMap((line) => {
      const separator = line.indexOf("\t")
      if (separator <= 0) return []
      const root = line.slice(separator + 1).trim()
      if (!root) return []
      return [{ name: line.slice(0, separator), directory: AbsolutePath.make(path.resolve(directory, root)) }]
    })
  })

  return {
    id,
    create: Effect.fn("Worktree.JJ.create")(function* (input) {
      if (!(yield* detect(fs, input.sourceDirectory)))
        return yield* new DirectoryUnavailableError({ directory: input.sourceDirectory })
      // A workspace gets its own working-copy commit on top of the selected ref; Git worktrees would fight jj's
      // working-copy index in a colocated repository.
      yield* run(input.sourceDirectory, [
        "workspace",
        "add",
        "--name",
        path.basename(input.directory),
        ...(input.branch ? ["--revision", input.branch] : []),
        "--",
        input.directory,
      ])
      return { directory: yield* canonical(fs, input.directory) }
    }),
    remove: Effect.fn("Worktree.JJ.remove")(function* (input) {
      const target = yield* canonical(fs, input.directory)
      const found = (yield* workspaces(input.directory)).find((workspace) => workspace.directory === target)
      // Git worktree removal refuses a dirty checkout without force, so mirror that safety for jj workspaces.
      // `--summary` prints nothing for a clean working copy; `--stat` always prints a zero-change line.
      if (!input.force && (yield* run(input.directory, ["diff", "--summary"])).trim())
        return yield* new Worktree.OperationError({
          message: `Workspace has uncommitted changes: ${input.directory}`,
        })
      if (found) yield* run(input.directory, ["workspace", "forget", found.name])
      yield* fs.remove(input.directory, { recursive: true, force: true })
    }),
    list: Effect.fn("Worktree.JJ.list")(function* (directory) {
      // Both strategies scan every root, so an absent repository is an empty inventory rather than a warning.
      if (!(yield* detect(fs, directory))) return []
      const current = yield* canonical(fs, directory).pipe(
        Effect.catchTag("Worktree.DirectoryUnavailableError", () => Effect.succeed(directory)),
      )
      const entries = yield* workspaces(directory)
      return entries.map(
        (entry): Worktree.ListEntry => ({
          directory: entry.directory,
          type: entry.directory === current ? "root" : "worktree",
        }),
      )
    }),
  } satisfies Strategy
})
