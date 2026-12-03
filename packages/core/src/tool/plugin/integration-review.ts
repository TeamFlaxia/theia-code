export * as IntegrationReviewTool from "./integration-review.js"

import { ToolFailure } from "@opencode/ai/effect"
import type { Context } from "@opencode/plugin/effect/plugin"
import { eq } from "drizzle-orm"
import { Effect, Option, Schema } from "effect"
import path from "path"
import { Database } from "../../database/database.js"
import { Flag } from "../../flag.js"
import type { AbsolutePath } from "../../schema.js"
import { SessionSchema } from "../../session/schema.js"
import { SessionTable } from "../../session/sql.js"
import { SessionWorkspaceTable } from "../../session-workspace/sql.js"

export const name = "reviewworkspaces"

// Per worktree the list is capped so one noisy checkout cannot flood the model.
const MAX_FILES = 50

export const disabledMessage =
  'The integration review tool requires the "integration_review" flag. Enable it with OPENCODE_FLAGS=integration_review or experimental.integration_review: true.'

export const noChildrenMessage = "No workspace children to review."

const mergingMessage =
  "Merging is the user's call; this tool only reads the worktrees and never merges or writes to them."

const description = [
  "Read the parent's workspace children and summarize each worktree's uncommitted changes.",
  "Reports files changed in two or more worktrees as merge-conflict or duplicate-implementation candidates that a repository's own diff view cannot see.",
  "This tool is read-only: it never merges, never writes to a worktree, and never creates a session. Merging is the user's call.",
  "Experimental: available only when the integration_review flag is enabled, and it may change without compatibility guarantees.",
].join(" ")

export const ChangedFile = Schema.Struct({
  path: Schema.String.annotate({ description: "Repository-relative path changed in the worktree" }),
  added: Schema.Number.annotate({
    description: "Lines added, best effort; zero when the diff command does not report counts",
  }),
  removed: Schema.Number.annotate({
    description: "Lines removed, best effort; zero when the diff command does not report counts",
  }),
})

export const WorkspaceSummary = Schema.Struct({
  name: Schema.String.annotate({ description: "Worktree name, taken from the worktree directory" }),
  directory: Schema.String.annotate({ description: "Absolute worktree directory" }),
  files: Schema.Array(ChangedFile).annotate({ description: `Changed files, capped at ${MAX_FILES}` }),
  truncated: Schema.Number.annotate({ description: "Changed files omitted by the cap" }),
  error: Schema.optionalKey(Schema.String).annotate({
    description: "Why this worktree's changes could not be read, when reading failed",
  }),
})

export type WorkspaceSummary = typeof WorkspaceSummary.Type

export const OverlapCandidate = Schema.Struct({
  path: Schema.String.annotate({ description: "Path changed in more than one worktree" }),
  workspaces: Schema.Array(Schema.String).annotate({ description: "Worktrees that changed this path" }),
})

export type OverlapCandidate = typeof OverlapCandidate.Type

export const Output = Schema.Struct({
  workspaces: Schema.Array(WorkspaceSummary).annotate({
    description: "One summary per workspace child, in query order",
  }),
  overlapCandidates: Schema.Array(OverlapCandidate).annotate({
    description: "Paths changed in two or more worktrees, ordered by path",
  }),
  message: Schema.String.annotate({
    description: "One-line summary plus the reminder that merging is the user's call",
  }),
})

export const Input = Schema.Struct({})

export interface ChangedFileInfo {
  readonly path: string
  readonly added: number
  readonly removed: number
}

export interface ChildWorkspace {
  readonly name: string
  readonly directory: AbsolutePath
}

export interface Report {
  readonly workspaces: WorkspaceSummary[]
  readonly overlapCandidates: OverlapCandidate[]
  readonly message: string
}

export class ReviewError extends Schema.TaggedError<ReviewError>()("IntegrationReview.ReviewError", {
  message: Schema.String,
}) {}

/** Reads the parent's children that own a workspace pin, with the worktree directory attached. */
export const childrenWithWorkspace = Effect.fn("IntegrationReview.childrenWithWorkspace")(function* (
  parentID: SessionSchema.ID,
  database: Database.Interface,
) {
  const rows = yield* database.db
    .select({
      id: SessionTable.id,
      directory: SessionWorkspaceTable.directory,
    })
    .from(SessionTable)
    .innerJoin(SessionWorkspaceTable, eq(SessionWorkspaceTable.session_id, SessionTable.id))
    .where(eq(SessionTable.parent_id, parentID))
    .all()
    .pipe(Effect.orDie)
  return rows.map(
    (row): ChildWorkspace => ({
      name: path.basename(row.directory),
      directory: row.directory,
    }),
  )
})

/** Lists a path once per worktree, then keeps the paths seen in at least two worktrees. */
export const overlapOf = (
  workspaces: readonly { readonly name: string; readonly files: readonly ChangedFileInfo[] }[],
) => {
  const grouped = new Map<string, string[]>()
  for (const workspace of workspaces) {
    for (const file of workspace.files) {
      const names = grouped.get(file.path) ?? []
      if (!names.includes(workspace.name)) names.push(workspace.name)
      grouped.set(file.path, names)
    }
  }
  return [...grouped]
    .flatMap(([file, workspaces]) => (workspaces.length >= 2 ? [{ path: file, workspaces }] : []))
    .sort((a, b) => a.path.localeCompare(b.path))
}

/** Parses `git diff --stat HEAD` lines such as ` src/a.ts | 3 +-`. */
export const parseGitStat = (output: string): ChangedFileInfo[] =>
  output.split("\n").flatMap((line) => {
    const match = /^\s*(.+?)\s+\|\s+\d+\s*([+-]*)\s*$/.exec(line)
    if (!match) return []
    const file = match[1]?.trim()
    if (!file) return []
    const marks = match[2] ?? ""
    return [{ path: file, added: marks.split("+").length - 1, removed: marks.split("-").length - 1 }]
  })

/** Parses `git status --porcelain` untracked entries, which the HEAD diff does not include. */
export const parsePorcelain = (output: string): ChangedFileInfo[] =>
  output.split("\n").flatMap((line) => {
    if (!line.startsWith("?? ")) return []
    const file = line.slice(3).trim()
    return file ? [{ path: file, added: 0, removed: 0 }] : []
  })

/** Parses `jj diff --summary` status lines; jj summaries carry no per-file line counts. */
export const parseJjSummary = (output: string): ChangedFileInfo[] =>
  output.split("\n").flatMap((line) => {
    const match = /^[A-Z]\s+(.+)$/.exec(line.trim())
    const file = match?.[1]?.trim()
    return file ? [{ path: file, added: 0, removed: 0 }] : []
  })

const mergeChanges = (tracked: readonly ChangedFileInfo[], untracked: readonly ChangedFileInfo[]) => {
  const byPath = new Map(tracked.map((file) => [file.path, file]))
  for (const file of untracked) if (!byPath.has(file.path)) byPath.set(file.path, file)
  return [...byPath.values()]
}

const run = async (command: string[], directory: string) => {
  const child = Bun.spawn(command, { cwd: directory, stdin: "ignore", stdout: "pipe", stderr: "pipe" })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  return { stdout, stderr, exitCode }
}

const isJj = async (directory: string) => {
  if (Bun.which("jj") === null) return false
  return (await run(["jj", "root"], directory)).exitCode === 0
}

/** Reads a directory's working-copy changes without touching it, using jj when the directory is a jj repo. */
export const changedFiles = (directory: AbsolutePath): Effect.Effect<readonly ChangedFileInfo[]> =>
  Effect.promise(async () => {
    if (await isJj(directory)) {
      const result = await run(["jj", "diff", "--summary"], directory)
      return result.exitCode === 0 ? parseJjSummary(result.stdout) : []
    }
    const [stat, status] = await Promise.all([
      run(["git", "diff", "--stat", "HEAD"], directory),
      run(["git", "status", "--porcelain"], directory),
    ])
    return mergeChanges(parseGitStat(stat.stdout), parsePorcelain(status.stdout))
  })

const summarize = (child: ChildWorkspace, files: readonly ChangedFileInfo[]): WorkspaceSummary => ({
  name: child.name,
  directory: child.directory,
  files: files.slice(0, MAX_FILES).map((file) => ({ ...file })),
  truncated: Math.max(0, files.length - MAX_FILES),
})

/** Builds the read-only report. `enabled` mirrors the plugin gate so the refusal is testable on its own. */
export const review = (input: {
  readonly enabled: boolean
  readonly children: readonly ChildWorkspace[]
  readonly changed: (directory: AbsolutePath) => Effect.Effect<readonly ChangedFileInfo[], unknown>
}): Effect.Effect<Report, ReviewError> =>
  Effect.gen(function* () {
    if (!input.enabled) return yield* new ReviewError({ message: disabledMessage })
    if (input.children.length === 0) {
      return { workspaces: [], overlapCandidates: [], message: `${noChildrenMessage} ${mergingMessage}` }
    }
    const workspaces = yield* Effect.forEach(
      input.children,
      (child) =>
        input.changed(child.directory).pipe(
          Effect.map((files) => summarize(child, files)),
          Effect.catch((error) =>
            Effect.succeed({
              ...summarize(child, []),
              error: error instanceof Error ? error.message : "Unable to read this worktree's changes",
            }),
          ),
        ),
      { concurrency: 4 },
    )
    const overlapCandidates = overlapOf(workspaces)
    const overlapCount = overlapCandidates.length
    return {
      workspaces,
      overlapCandidates,
      message:
        overlapCount === 0
          ? `${input.children.length} workspace children reviewed; no paths are changed in more than one worktree. ${mergingMessage}`
          : `${input.children.length} workspace children reviewed; ${overlapCount} path${overlapCount === 1 ? " is" : "s are"} changed in more than one worktree. ${mergingMessage}`,
    }
  })

export const Plugin = {
  id: "opencode.tool.reviewworkspaces",
  effect: Effect.fn("IntegrationReviewTool.Plugin")(function* (ctx: Context) {
    if (!(yield* Flag.enabled("integration_review"))) return

    yield* ctx.tool
      .transform((editor) => {
        editor.add({
          name,
          options: { codemode: false },
          description,
          input: Input,
          output: Output,
          execute: (_input, context) =>
            Effect.gen(function* () {
              const database = Option.getOrUndefined(yield* Effect.serviceOption(Database.Service))
              if (database === undefined)
                return yield* new ToolFailure({
                  message:
                    "The integration review tool is unavailable in this build; the database service is not loaded.",
                })
              const children = yield* childrenWithWorkspace(context.sessionID, database)
              const report = yield* review({ enabled: true, children, changed: changedFiles })
              return {
                output: report,
                content: [{ type: "text" as const, text: reportText(report) }],
                metadata: report,
              }
            }).pipe(
              Effect.mapError((error) =>
                error instanceof ToolFailure
                  ? error
                  : new ToolFailure({ message: "Unable to review the workspace children", error }),
              ),
            ),
        })
      })
      .pipe(Effect.orDie)
  }),
}

const reportText = (report: Report) => {
  if (report.workspaces.length === 0) return report.message
  const summaries = report.workspaces.map((workspace) => {
    const files =
      workspace.files.length === 0
        ? "  no changed files"
        : workspace.files.map((file) => `  ${file.path} (+${file.added}/-${file.removed})`).join("\n") +
          (workspace.truncated > 0 ? `\n  … ${workspace.truncated} more` : "")
    const error = workspace.error === undefined ? "" : `\n  error: ${workspace.error}`
    return `${workspace.name} (${workspace.directory})\n${files}${error}`
  })
  const overlap =
    report.overlapCandidates.length === 0
      ? "Overlaps: none."
      : ["Overlaps:", ...report.overlapCandidates.map((item) => `  ${item.path}: ${item.workspaces.join(", ")}`)].join(
          "\n",
        )
  return [report.message, "", ...summaries, "", overlap].join("\n")
}
