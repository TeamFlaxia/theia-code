export * as WorkspaceSpawn from "./workspace-spawn.js"

import { TaskGraph } from "@opencode/schema/task-graph"
import { eq } from "drizzle-orm"
import { Effect, Option, Schema } from "effect"
import path from "path"
import { Config } from "../config.js"
import { Database } from "../database/database.js"
import { Flag } from "../flag.js"
import { Project } from "../project.js"
import type { AbsolutePath } from "../schema.js"
import { Session } from "../session.js"
import { SessionSchema } from "../session/schema.js"
import { SessionWorkspace } from "../session-workspace.js"
import { SessionWorkspaceTable } from "../session-workspace/sql.js"
import { Worktree } from "../worktree.js"
import { SessionRunnerBudget } from "./runner/budget.js"
import { SessionTable } from "./sql.js"

// The subagent workspace option is opt-in, so its refusal lives next to the
// orchestration that consumes it instead of in the tool schema.
export const disabledMessage =
  'The subagent "workspace" option requires the "agent_workspaces" flag. Enable it with OPENCODE_FLAGS=agent_workspaces or experimental.agent_workspaces: true.'

export class SpawnError extends Schema.TaggedError<SpawnError>()("WorkspaceSpawn.SpawnError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

export interface WorkspaceRequest {
  readonly name?: string
  readonly taskID?: string
  readonly bookmark?: string
}

/** The child limit resolved from `experimental.budget.fanout`, defaults already applied. */
export interface FanoutLimits {
  readonly max_children: number
  readonly max_tree_tokens?: number
}

/** The parent's workspace children and the tokens they have spent. */
export interface ChildrenUsage {
  readonly count: number
  readonly tokens: number
}

export interface SpawnInput extends WorkspaceRequest {
  readonly sessionID: SessionSchema.ID
  readonly projectID: Project.ID
  readonly source: AbsolutePath
  /** The current task graph, read only when `taskID` links the worktree to a task. */
  readonly tasks?: ReadonlyArray<TaskGraph.Task>
  /** The fanout guard, read only when `budget_guard` is enabled and `experimental.budget.fanout` is set. */
  readonly fanout?: {
    readonly limits: FanoutLimits
    readonly usage: Effect.Effect<ChildrenUsage, unknown>
  }
}

export interface Info {
  readonly name: string
  readonly directory: AbsolutePath
  readonly pin: SessionWorkspace.Info
}

/** The side effects `run` sequences, split out so the rollback order is testable without a full Location. */
export interface Operations {
  readonly createWorktree: (input: {
    readonly projectID: Project.ID
    readonly source: AbsolutePath
    readonly name?: string
  }) => Effect.Effect<Worktree.Info, unknown>
  readonly pin: (input: SessionWorkspace.PinInput) => Effect.Effect<SessionWorkspace.Info, unknown>
  readonly move: (input: {
    readonly sessionID: SessionSchema.ID
    readonly directory: AbsolutePath
  }) => Effect.Effect<void, unknown>
  readonly unpin: (input: { readonly sessionID: SessionSchema.ID }) => Effect.Effect<void, unknown>
  readonly removeWorktree: (input: {
    readonly projectID: Project.ID
    readonly directory: AbsolutePath
  }) => Effect.Effect<void, unknown>
}

export const guard = (input: {
  readonly workspace?: WorkspaceRequest
  readonly enabled: boolean
}): Effect.Effect<void, SpawnError> =>
  input.workspace === undefined || input.enabled
    ? Effect.void
    : Effect.fail(new SpawnError({ message: disabledMessage }))

/**
 * An explicit bookmark wins, then a task from the current graph, then the given
 * name; omitting all three lets the worktree layer generate a slug.
 */
export const resolveName = (input: {
  readonly name?: string
  readonly taskID?: string
  readonly bookmark?: string
  readonly tasks?: ReadonlyArray<TaskGraph.Task>
}): Effect.Effect<string | undefined, SpawnError> => {
  if (input.bookmark !== undefined) return derivedName(input.bookmark, `bookmark "${input.bookmark}"`)
  if (input.taskID === undefined) return Effect.succeed(input.name)
  const task = input.tasks?.find((task) => task.id === input.taskID)
  if (task === undefined)
    return Effect.fail(
      new SpawnError({
        message: `Unknown task "${input.taskID}": the current task graph has no task with that ID. Add it with taskwrite first.`,
      }),
    )
  return derivedName(task.bookmark ?? task.title, `task "${task.id}"`)
}

function derivedName(value: string, source: string): Effect.Effect<string, SpawnError> {
  const name = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .slice(0, 48)
    .replace(/^-+|-+$/g, "")
  if (name === "") return Effect.fail(new SpawnError({ message: `Cannot derive a worktree name from ${source}.` }))
  return Effect.succeed(name)
}

/**
 * Worktree creation, pin, and relocation happen in that order. Any failure
 * after the worktree exists removes it and its pin before the error surfaces,
 * so a failed spawn never leaves an orphan worktree or pin.
 */
export const run = Effect.fn("WorkspaceSpawn.run")(function* (input: SpawnInput, operations: Operations) {
  const name = yield* resolveName(input)
  if (input.fanout !== undefined) {
    const usage = yield* input.fanout.usage.pipe(
      Effect.mapError(
        (cause) => new SpawnError({ message: "Failed to read the parent session's workspace children", cause }),
      ),
    )
    yield* checkFanout(input.fanout.limits, usage)
  }
  const created = yield* operations
    .createWorktree({
      projectID: input.projectID,
      source: input.source,
      ...(name === undefined ? {} : { name }),
    })
    .pipe(
      Effect.mapError(
        (cause) => new SpawnError({ message: "Failed to create the subagent workspace worktree", cause }),
      ),
    )

  const cleanup = Effect.all(
    [
      operations.unpin({ sessionID: input.sessionID }).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Workspace rollback could not remove the session pin", {
            sessionID: input.sessionID,
            cause,
          }),
        ),
      ),
      operations.removeWorktree({ projectID: input.projectID, directory: created.directory }).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Workspace rollback could not remove the worktree", {
            directory: created.directory,
            cause,
          }),
        ),
      ),
    ],
    { discard: true },
  )

  const pin = yield* Effect.gen(function* () {
    const pinned = yield* operations.pin({ sessionID: input.sessionID, directory: created.directory })
    yield* operations.move({ sessionID: input.sessionID, directory: created.directory })
    return pinned
  }).pipe(
    Effect.catch((cause) =>
      cleanup.pipe(
        Effect.andThen(
          Effect.fail(
            new SpawnError({
              message: "Failed to move the child session into its workspace",
              cause,
            }),
          ),
        ),
      ),
    ),
  )

  return { name: path.basename(created.directory), directory: created.directory, pin }
})

/**
 * Resolves the worktree and pin services at use time so consumers that never
 * request a workspace do not require them in their layer graph.
 */
export const attach = Effect.fn("WorkspaceSpawn.attach")(function* (input: SpawnInput, sessions: Session.Interface) {
  const worktrees = Option.getOrUndefined(yield* Effect.serviceOption(Worktree.Service))
  const workspace = Option.getOrUndefined(yield* Effect.serviceOption(SessionWorkspace.Service))
  if (worktrees === undefined || workspace === undefined)
    return yield* new SpawnError({
      message:
        "The subagent workspace feature is unavailable in this build; the worktree and session workspace services are not loaded.",
    })

  const fanout = input.fanout ?? (yield* fanoutGate(input.sessionID, sessions))
  return yield* run(
    { ...input, ...(fanout === undefined ? {} : { fanout }) },
    {
      createWorktree: (request) =>
        worktrees.create({
          projectID: request.projectID,
          from: request.source,
          ...(request.name === undefined ? {} : { name: request.name }),
        }),
      pin: workspace.pin,
      move: (request) => sessions.move(request),
      unpin: workspace.unpin,
      removeWorktree: (request) => worktrees.remove({ ...request, force: false }),
    },
  )
})

/** Applies the reader defaults to the optional `experimental.budget.fanout` config. */
export const limitsOf = (fanout: {
  readonly max_children?: number
  readonly max_tree_tokens?: number
}): FanoutLimits => ({
  max_children: fanout.max_children ?? 3,
  ...(fanout.max_tree_tokens === undefined ? {} : { max_tree_tokens: fanout.max_tree_tokens }),
})

/** Reads the parent's children that own a workspace pin and folds their token usage. */
export const childrenOf = Effect.fn("WorkspaceSpawn.childrenOf")(function* (
  parentID: SessionSchema.ID,
  database: Database.Interface,
) {
  const rows = yield* database.db
    .select({
      cost: SessionTable.cost,
      input: SessionTable.tokens_input,
      output: SessionTable.tokens_output,
      reasoning: SessionTable.tokens_reasoning,
      cacheRead: SessionTable.tokens_cache_read,
      cacheWrite: SessionTable.tokens_cache_write,
    })
    .from(SessionTable)
    .innerJoin(SessionWorkspaceTable, eq(SessionWorkspaceTable.session_id, SessionTable.id))
    .where(eq(SessionTable.parent_id, parentID))
    .all()
    .pipe(Effect.orDie)
  return rows.reduce<ChildrenUsage>(
    (usage, row) => ({ count: usage.count + 1, tokens: usage.tokens + SessionRunnerBudget.usageOf(row).tokens }),
    { count: 0, tokens: 0 },
  )
})

const checkFanout = (limits: FanoutLimits, usage: ChildrenUsage): Effect.Effect<void, SpawnError> => {
  if (usage.count >= limits.max_children)
    return Effect.fail(
      new SpawnError({
        message: `Workspace child limit reached: this session already has ${usage.count} workspace children (limit ${limits.max_children}). Raise experimental.budget.fanout.max_children to allow more.`,
      }),
    )
  if (limits.max_tree_tokens !== undefined && usage.tokens >= limits.max_tree_tokens)
    return Effect.fail(
      new SpawnError({
        message: `Workspace children token budget exceeded: ${usage.tokens} of ${limits.max_tree_tokens} tokens used. Raise experimental.budget.fanout.max_tree_tokens to allow more.`,
      }),
    )
  return Effect.void
}

/**
 * Reads the fanout guard when `budget_guard` is on and `experimental.budget.fanout`
 * is configured. The services are resolved at use time so builds without them keep
 * spawning exactly as before.
 */
const fanoutGate = (sessionID: SessionSchema.ID, sessions: Session.Interface) =>
  Effect.gen(function* () {
    const flags = Option.getOrUndefined(yield* Effect.serviceOption(Flag.Service))
    if (flags === undefined || !(yield* flags.enabled("budget_guard"))) return undefined
    const config = Option.getOrUndefined(yield* Effect.serviceOption(Config.Service))
    const database = Option.getOrUndefined(yield* Effect.serviceOption(Database.Service))
    if (config === undefined || database === undefined) return undefined
    const entries = yield* config.entries()
    const entry = entries.findLast((item) => item.type === "document" && item.info.experimental?.budget !== undefined)
    if (entry?.type !== "document") return undefined
    const fanout = entry.info.experimental?.budget?.fanout
    if (fanout === undefined) return undefined
    const parent = Option.getOrUndefined(yield* Effect.option(sessions.get(sessionID)))
    if (parent?.parentID === undefined) return undefined
    return { limits: limitsOf(fanout), usage: childrenOf(parent.parentID, database) }
  })
