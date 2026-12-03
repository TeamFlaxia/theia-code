import { describe, expect } from "bun:test"
import { Effect, Layer } from "effect"
import path from "path"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Database } from "@opencode/core/database/database"
import { Project } from "@opencode/core/project"
import { ProjectTable } from "@opencode/core/project/sql"
import { AbsolutePath } from "@opencode/core/schema"
import { SessionWorkspace } from "@opencode/core/session-workspace"
import { SessionSchema } from "@opencode/core/session/schema"
import { SessionTable } from "@opencode/core/session/sql"
import { WorkspaceSpawn } from "@opencode/core/session/workspace-spawn"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { withTempDir } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"

const it = testEffect(Layer.empty)

const sessionID = SessionSchema.ID.make("ses_workspace_spawn")

describe("WorkspaceSpawn", () => {
  it.live("creates a worktree, pins the child, and moves the child into it", () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        const layer = workspaceLayer(tmp.path)
        yield* Effect.gen(function* () {
          yield* setup([sessionID])
          const workspace = yield* SessionWorkspace.Service
          const calls: string[] = []
          const directory = AbsolutePath.make(path.join(tmp.path, "worktrees", "calm-river"))

          const result = yield* WorkspaceSpawn.run(
            {
              sessionID,
              projectID: Project.ID.global,
              source: AbsolutePath.make(tmp.path),
              name: "calm-river",
            },
            operations(workspace, calls, { directory }),
          )

          expect(result.name).toBe("calm-river")
          expect(result.directory).toBe(directory)
          expect(result.pin.sessionID).toBe(sessionID)
          expect(calls).toEqual(["create:calm-river", `pin:${directory}`, `move:${directory}`])
          expect((yield* workspace.get({ sessionID }))?.directory).toBe(directory)
        }).pipe(Effect.provide(layer))
      }),
    ),
  )

  it.live("rolls back the pin and worktree when relocation fails", () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        const layer = workspaceLayer(tmp.path)
        yield* Effect.gen(function* () {
          yield* setup([sessionID])
          const workspace = yield* SessionWorkspace.Service
          const calls: string[] = []
          const directory = AbsolutePath.make(path.join(tmp.path, "worktrees", "rollback"))

          const error = yield* WorkspaceSpawn.run(
            { sessionID, projectID: Project.ID.global, source: AbsolutePath.make(tmp.path) },
            operations(workspace, calls, {
              directory,
              move: () => Effect.fail(new globalThis.Error("relocation unavailable")),
            }),
          ).pipe(Effect.flip)

          expect(error.message).toContain("move the child session")
          expect(yield* workspace.get({ sessionID })).toBeUndefined()
          expect(calls).toContain(`remove:${directory}`)
        }).pipe(Effect.provide(layer))
      }),
    ),
  )

  it.live("removes the worktree when pinning fails", () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        const layer = workspaceLayer(tmp.path)
        yield* Effect.gen(function* () {
          yield* setup([sessionID])
          const workspace = yield* SessionWorkspace.Service
          const calls: string[] = []
          const directory = AbsolutePath.make(path.join(tmp.path, "worktrees", "pin-failure"))

          const error = yield* WorkspaceSpawn.run(
            { sessionID, projectID: Project.ID.global, source: AbsolutePath.make(tmp.path) },
            operations(workspace, calls, {
              directory,
              pin: () => Effect.fail(new globalThis.Error("pin refused")),
            }),
          ).pipe(Effect.flip)

          expect(error.message).toContain("move the child session")
          expect(yield* workspace.get({ sessionID })).toBeUndefined()
          expect(calls).toContain(`remove:${directory}`)
        }).pipe(Effect.provide(layer))
      }),
    ),
  )

  it.live("creates nothing when the worktree cannot be created", () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        const layer = workspaceLayer(tmp.path)
        yield* Effect.gen(function* () {
          yield* setup([sessionID])
          const workspace = yield* SessionWorkspace.Service
          const calls: string[] = []

          const error = yield* WorkspaceSpawn.run(
            { sessionID, projectID: Project.ID.global, source: AbsolutePath.make(tmp.path) },
            operations(workspace, calls, {
              directory: AbsolutePath.make(path.join(tmp.path, "worktrees", "never-created")),
              createWorktree: () => Effect.fail(new globalThis.Error("git unavailable")),
            }),
          ).pipe(Effect.flip)

          expect(error.message).toContain("create the subagent workspace worktree")
          expect(yield* workspace.get({ sessionID })).toBeUndefined()
          expect(calls).toEqual([])
        }).pipe(Effect.provide(layer))
      }),
    ),
  )

  it.live("refuses a workspace request when the flag is off", () =>
    Effect.gen(function* () {
      const error = yield* WorkspaceSpawn.guard({ workspace: {}, enabled: false }).pipe(Effect.flip)
      expect(error.message).toContain("agent_workspaces")
      yield* WorkspaceSpawn.guard({ enabled: false })
      yield* WorkspaceSpawn.guard({ workspace: {}, enabled: true })
    }),
  )
})

function operations(
  workspace: SessionWorkspace.Interface,
  calls: string[],
  overrides: {
    readonly directory: AbsolutePath
    readonly createWorktree?: WorkspaceSpawn.Operations["createWorktree"]
    readonly pin?: WorkspaceSpawn.Operations["pin"]
    readonly move?: WorkspaceSpawn.Operations["move"]
  },
): WorkspaceSpawn.Operations {
  return {
    createWorktree:
      overrides.createWorktree ??
      ((input) =>
        Effect.sync(() => {
          calls.push(`create:${input.name}`)
          return { directory: overrides.directory }
        })),
    pin:
      overrides.pin ??
      ((input) =>
        Effect.sync(() => {
          calls.push(`pin:${input.directory}`)
        }).pipe(Effect.andThen(workspace.pin(input)))),
    move:
      overrides.move ??
      ((input) =>
        Effect.sync(() => {
          calls.push(`move:${input.directory}`)
        })),
    unpin: workspace.unpin,
    removeWorktree: (input) =>
      Effect.sync(() => {
        calls.push(`remove:${input.directory}`)
      }),
  }
}

function workspaceLayer(data: string) {
  return AppNodeBuilder.build(LayerNode.group([SessionWorkspace.node, Database.node]), [
    Global.node.replace(Global.layerWith({ data, config: path.join(data, "config") })),
  ])
}

function setup(sessionIDs: readonly SessionSchema.ID[]) {
  return Effect.gen(function* () {
    const database = yield* Database.Service
    const db = database.db
    yield* db
      .insert(ProjectTable)
      .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
      .onConflictDoNothing()
      .run()
      .pipe(Effect.orDie)
    yield* db
      .insert(SessionTable)
      .values(
        sessionIDs.map((id) => ({
          id,
          project_id: Project.ID.global,
          slug: "workspace-spawn-test",
          directory: "/project",
          version: "test",
        })),
      )
      .run()
      .pipe(Effect.orDie)
    return db
  })
}
