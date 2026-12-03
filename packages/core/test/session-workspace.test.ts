import { describe, expect } from "bun:test"
import { eq } from "drizzle-orm"
import { Effect, Layer } from "effect"
import path from "path"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Database } from "@opencode/core/database/database"
import { Project } from "@opencode/core/project"
import { ProjectTable } from "@opencode/core/project/sql"
import { SessionWorkspace } from "@opencode/core/session-workspace"
import { SessionSchema } from "@opencode/core/session/schema"
import { SessionTable } from "@opencode/core/session/sql"
import { AbsolutePath } from "@opencode/core/schema"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { withTempDir } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"

const it = testEffect(Layer.empty)

describe("SessionWorkspace", () => {
  it.live("pins a session and replaces the pin on re-pin", () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        const sessionID = SessionSchema.ID.make("ses_workspace_pin")
        const layer = workspaceLayer(tmp.path)

        yield* Effect.gen(function* () {
          yield* setup([sessionID])
          const workspace = yield* SessionWorkspace.Service

          const first = yield* workspace.pin({
            sessionID,
            directory: AbsolutePath.make(path.join(tmp.path, "worktrees", "one")),
          })
          expect(first.sessionID).toBe(sessionID)
          expect(first.directory).toBe(AbsolutePath.make(path.join(tmp.path, "worktrees", "one")))
          expect(yield* workspace.get({ sessionID })).toEqual(first)

          const second = yield* workspace.pin({
            sessionID,
            directory: AbsolutePath.make(path.join(tmp.path, "worktrees", "two")),
          })
          expect(second.directory).toBe(AbsolutePath.make(path.join(tmp.path, "worktrees", "two")))
          expect((yield* workspace.get({ sessionID }))?.directory).toBe(second.directory)
        }).pipe(Effect.provide(layer))
      }),
    ),
  )

  it.live("lists only the sessions pinned to a directory", () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        const first = SessionSchema.ID.make("ses_workspace_list_first")
        const second = SessionSchema.ID.make("ses_workspace_list_second")
        const elsewhere = SessionSchema.ID.make("ses_workspace_list_elsewhere")
        const layer = workspaceLayer(tmp.path)
        const shared = AbsolutePath.make(path.join(tmp.path, "worktrees", "shared"))
        const other = AbsolutePath.make(path.join(tmp.path, "worktrees", "other"))

        yield* Effect.gen(function* () {
          yield* setup([first, second, elsewhere])
          const workspace = yield* SessionWorkspace.Service
          yield* workspace.pin({ sessionID: first, directory: shared })
          yield* workspace.pin({ sessionID: second, directory: shared })
          yield* workspace.pin({ sessionID: elsewhere, directory: other })

          expect((yield* workspace.list({ directory: shared })).map((pin) => pin.sessionID).sort()).toEqual(
            [first, second].sort(),
          )
          expect((yield* workspace.list({ directory: other })).map((pin) => pin.sessionID)).toEqual([elsewhere])
          expect(
            yield* workspace.list({ directory: AbsolutePath.make(path.join(tmp.path, "worktrees", "empty")) }),
          ).toEqual([])
        }).pipe(Effect.provide(layer))
      }),
    ),
  )

  it.live("unpins idempotently and removes the pin when the session is deleted", () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        const unpinned = SessionSchema.ID.make("ses_workspace_unpin")
        const deleted = SessionSchema.ID.make("ses_workspace_delete")
        const layer = workspaceLayer(tmp.path)
        const directory = AbsolutePath.make(path.join(tmp.path, "worktrees", "main"))

        yield* Effect.gen(function* () {
          const db = yield* setup([unpinned, deleted])
          const workspace = yield* SessionWorkspace.Service

          yield* workspace.pin({ sessionID: unpinned, directory })
          yield* workspace.unpin({ sessionID: unpinned })
          expect(yield* workspace.get({ sessionID: unpinned })).toBeUndefined()
          yield* workspace.unpin({ sessionID: unpinned })

          yield* workspace.pin({ sessionID: deleted, directory })
          yield* db.delete(SessionTable).where(eq(SessionTable.id, deleted)).run().pipe(Effect.orDie)
          expect(yield* workspace.get({ sessionID: deleted })).toBeUndefined()
        }).pipe(Effect.provide(layer))
      }),
    ),
  )
})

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
          slug: "session-workspace-test",
          directory: "/project",
          version: "test",
        })),
      )
      .run()
      .pipe(Effect.orDie)
    return db
  })
}
