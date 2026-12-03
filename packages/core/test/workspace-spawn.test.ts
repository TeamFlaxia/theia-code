import { describe, expect } from "bun:test"
import { eq } from "drizzle-orm"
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
import { TaskGraph } from "@opencode/schema/task-graph"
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

  it.live("names the worktree after the linked task's bookmark", () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        const layer = workspaceLayer(tmp.path)
        yield* Effect.gen(function* () {
          yield* setup([sessionID])
          const workspace = yield* SessionWorkspace.Service
          const calls: string[] = []
          const directory = AbsolutePath.make(path.join(tmp.path, "worktrees", "task-build"))

          yield* WorkspaceSpawn.run(
            {
              sessionID,
              projectID: Project.ID.global,
              source: AbsolutePath.make(tmp.path),
              taskID: "parser",
              tasks: TaskGraph.parse([
                { id: "parser", title: "Add a parser", status: "active", dependsOn: [], bookmark: "task/build" },
              ]),
            },
            operations(workspace, calls, { directory }),
          )

          expect(calls[0]).toBe("create:task-build")
          expect(calls).toEqual(["create:task-build", `pin:${directory}`, `move:${directory}`])
        }).pipe(Effect.provide(layer))
      }),
    ),
  )

  it.live("sanitizes an explicit bookmark into a directory name", () =>
    Effect.gen(function* () {
      expect(yield* WorkspaceSpawn.resolveName({ bookmark: "task/build" })).toBe("task-build")
      expect(yield* WorkspaceSpawn.resolveName({ bookmark: "Feature: Parser!" })).toBe("feature-parser")
    }),
  )

  it.live("derives the worktree name from the linked task's title when it has no bookmark", () =>
    Effect.gen(function* () {
      const name = yield* WorkspaceSpawn.resolveName({
        taskID: "tests",
        tasks: TaskGraph.parse([
          { id: "tests", title: "Add parser and tests", status: "pending", dependsOn: ["parser"] },
          { id: "parser", title: "Add a parser", status: "pending", dependsOn: [] },
        ]),
      })
      expect(name).toBe("add-parser-and-tests")
    }),
  )

  it.live("rejects a task ID that is not in the current graph", () =>
    Effect.gen(function* () {
      const error = yield* WorkspaceSpawn.resolveName({ taskID: "missing", tasks: [] }).pipe(Effect.flip)
      expect(error.message).toContain('Unknown task "missing"')
    }),
  )

  it.live("keeps the provided name when no bookmark or task is linked", () =>
    Effect.gen(function* () {
      expect(yield* WorkspaceSpawn.resolveName({ name: "calm-river" })).toBe("calm-river")
      expect(yield* WorkspaceSpawn.resolveName({})).toBeUndefined()
    }),
  )

  it.live("refuses a workspace request when the flag is off", () =>
    Effect.gen(function* () {
      const error = yield* WorkspaceSpawn.guard({ workspace: {}, enabled: false }).pipe(Effect.flip)
      expect(error.message).toContain("agent_workspaces")
      yield* WorkspaceSpawn.guard({ enabled: false })
      yield* WorkspaceSpawn.guard({ workspace: {}, enabled: true })
    }),
  )

  it.live("rejects a spawn once the parent has max_children workspace children", () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        const layer = workspaceLayer(tmp.path)
        yield* Effect.gen(function* () {
          const parentID = SessionSchema.ID.make("ses_fanout_parent")
          const children = [SessionSchema.ID.make("ses_fanout_a"), SessionSchema.ID.make("ses_fanout_b")]
          yield* setup([sessionID])
          yield* setup([parentID])
          yield* setup(children, parentID)
          const workspace = yield* SessionWorkspace.Service
          const database = yield* Database.Service
          yield* Effect.all(
            children.map((child) =>
              workspace.pin({
                sessionID: child,
                directory: AbsolutePath.make(path.join(tmp.path, "worktrees", child)),
              }),
            ),
            { discard: true },
          )
          const calls: string[] = []

          const error = yield* WorkspaceSpawn.run(
            {
              sessionID,
              projectID: Project.ID.global,
              source: AbsolutePath.make(tmp.path),
              fanout: { limits: { max_children: 2 }, usage: WorkspaceSpawn.childrenOf(parentID, database) },
            },
            operations(workspace, calls, {
              directory: AbsolutePath.make(path.join(tmp.path, "worktrees", "rejected")),
            }),
          ).pipe(Effect.flip)

          expect(error.message).toContain("experimental.budget.fanout.max_children")
          expect(calls).toEqual([])
          expect(yield* workspace.get({ sessionID })).toBeUndefined()
        }).pipe(Effect.provide(layer))
      }),
    ),
  )

  it.live("rejects a spawn when the parent's children exhaust max_tree_tokens", () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        const layer = workspaceLayer(tmp.path)
        yield* Effect.gen(function* () {
          const parentID = SessionSchema.ID.make("ses_fanout_parent")
          const child = SessionSchema.ID.make("ses_fanout_used")
          yield* setup([sessionID])
          yield* setup([parentID])
          yield* setup([child], parentID)
          const workspace = yield* SessionWorkspace.Service
          const database = yield* Database.Service
          yield* database.db
            .update(SessionTable)
            .set({ tokens_input: 60, tokens_output: 40 })
            .where(eq(SessionTable.id, child))
            .run()
            .pipe(Effect.orDie)
          yield* workspace.pin({
            sessionID: child,
            directory: AbsolutePath.make(path.join(tmp.path, "worktrees", "used")),
          })
          const calls: string[] = []

          const error = yield* WorkspaceSpawn.run(
            {
              sessionID,
              projectID: Project.ID.global,
              source: AbsolutePath.make(tmp.path),
              fanout: {
                limits: { max_children: 3, max_tree_tokens: 100 },
                usage: WorkspaceSpawn.childrenOf(parentID, database),
              },
            },
            operations(workspace, calls, {
              directory: AbsolutePath.make(path.join(tmp.path, "worktrees", "over-budget")),
            }),
          ).pipe(Effect.flip)

          expect(error.message).toContain("experimental.budget.fanout.max_tree_tokens")
          expect(calls).toEqual([])
          expect(yield* workspace.get({ sessionID })).toBeUndefined()
        }).pipe(Effect.provide(layer))
      }),
    ),
  )

  it.live("spawns while the parent is under max_children", () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        const layer = workspaceLayer(tmp.path)
        yield* Effect.gen(function* () {
          const parentID = SessionSchema.ID.make("ses_fanout_parent")
          const sibling = SessionSchema.ID.make("ses_fanout_sibling")
          yield* setup([sessionID])
          yield* setup([parentID])
          yield* setup([sibling], parentID)
          const workspace = yield* SessionWorkspace.Service
          const database = yield* Database.Service
          yield* workspace.pin({
            sessionID: sibling,
            directory: AbsolutePath.make(path.join(tmp.path, "worktrees", "sibling")),
          })
          const calls: string[] = []
          const directory = AbsolutePath.make(path.join(tmp.path, "worktrees", "allowed"))

          const result = yield* WorkspaceSpawn.run(
            {
              sessionID,
              projectID: Project.ID.global,
              source: AbsolutePath.make(tmp.path),
              name: "allowed",
              fanout: { limits: { max_children: 2 }, usage: WorkspaceSpawn.childrenOf(parentID, database) },
            },
            operations(workspace, calls, { directory }),
          )

          expect(result.directory).toBe(directory)
          expect(calls).toEqual(["create:allowed", `pin:${directory}`, `move:${directory}`])
        }).pipe(Effect.provide(layer))
      }),
    ),
  )

  it.live("counts only pinned children and folds their token usage", () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        const layer = workspaceLayer(tmp.path)
        yield* Effect.gen(function* () {
          const parentID = SessionSchema.ID.make("ses_fanout_parent")
          const pinned = SessionSchema.ID.make("ses_fanout_pinned")
          const unpinned = SessionSchema.ID.make("ses_fanout_unpinned")
          yield* setup([parentID])
          yield* setup([pinned, unpinned], parentID)
          const workspace = yield* SessionWorkspace.Service
          const database = yield* Database.Service
          yield* database.db
            .update(SessionTable)
            .set({ tokens_input: 7 })
            .where(eq(SessionTable.id, pinned))
            .run()
            .pipe(Effect.orDie)
          yield* database.db
            .update(SessionTable)
            .set({ tokens_input: 1_000 })
            .where(eq(SessionTable.id, unpinned))
            .run()
            .pipe(Effect.orDie)
          yield* workspace.pin({
            sessionID: pinned,
            directory: AbsolutePath.make(path.join(tmp.path, "worktrees", "pinned")),
          })

          expect(yield* WorkspaceSpawn.childrenOf(parentID, database)).toEqual({ count: 1, tokens: 7 })
        }).pipe(Effect.provide(layer))
      }),
    ),
  )

  it.live("applies the default child limit when max_children is absent", () =>
    Effect.gen(function* () {
      expect(WorkspaceSpawn.limitsOf({})).toEqual({ max_children: 3 })
      expect(WorkspaceSpawn.limitsOf({ max_tree_tokens: 10 })).toEqual({ max_children: 3, max_tree_tokens: 10 })
      expect(WorkspaceSpawn.limitsOf({ max_children: 1 })).toEqual({ max_children: 1 })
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

function setup(sessionIDs: readonly SessionSchema.ID[], parentID?: SessionSchema.ID) {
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
          parent_id: parentID,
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
