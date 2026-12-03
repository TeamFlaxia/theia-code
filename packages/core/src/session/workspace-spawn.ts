export * as WorkspaceSpawn from "./workspace-spawn.js"

import { Effect, Option, Schema } from "effect"
import path from "path"
import { Project } from "../project.js"
import type { AbsolutePath } from "../schema.js"
import { Session } from "../session.js"
import { SessionSchema } from "../session/schema.js"
import { SessionWorkspace } from "../session-workspace.js"
import { Worktree } from "../worktree.js"

// The subagent workspace option is opt-in, so its refusal lives next to the
// orchestration that consumes it instead of in the tool schema.
export const disabledMessage =
  'The subagent "workspace" option requires the "agent_workspaces" flag. Enable it with OPENCODE_FLAGS=agent_workspaces or experimental.agent_workspaces: true.'

export class SpawnError extends Schema.TaggedError<SpawnError>()("WorkspaceSpawn.SpawnError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

export interface SpawnInput {
  readonly sessionID: SessionSchema.ID
  readonly projectID: Project.ID
  readonly source: AbsolutePath
  readonly name?: string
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
  readonly workspace?: { readonly name?: string }
  readonly enabled: boolean
}): Effect.Effect<void, SpawnError> =>
  input.workspace === undefined || input.enabled
    ? Effect.void
    : Effect.fail(new SpawnError({ message: disabledMessage }))

/**
 * Worktree creation, pin, and relocation happen in that order. Any failure
 * after the worktree exists removes it and its pin before the error surfaces,
 * so a failed spawn never leaves an orphan worktree or pin.
 */
export const run = Effect.fn("WorkspaceSpawn.run")(function* (input: SpawnInput, operations: Operations) {
  const created = yield* operations
    .createWorktree({
      projectID: input.projectID,
      source: input.source,
      ...(input.name === undefined ? {} : { name: input.name }),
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

  return yield* run(input, {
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
  })
})
