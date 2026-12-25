import { describe, expect } from "bun:test"
import { Effect, Layer } from "effect"
import { mkdirSync, writeFileSync } from "node:fs"
import path from "path"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Project } from "@opencode/core/project"
import { ProjectTable } from "@opencode/core/project/sql"
import { AbsolutePath } from "@opencode/core/schema"
import { SessionSchema } from "@opencode/core/session/schema"
import { SessionTable } from "@opencode/core/session/sql"
import { SessionWorkspaceTable } from "@opencode/core/session-workspace/sql"
import {
  changedFiles,
  childrenWithWorkspace,
  disabledMessage,
  overlapOf,
  parseGitStat,
  parseJjSummary,
  parsePorcelain,
  review,
} from "@opencode/core/tool/plugin/integration-review"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { withTempDir } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"

const it = testEffect(Layer.empty)

const file = (value: string, added = 1, removed = 0) => ({ path: value, added, removed })

describe("IntegrationReview", () => {
  it.live("parses git stat lines into additions and deletions", () =>
    Effect.gen(function* () {
      expect(parseGitStat(" src/a.ts | 3 +-\n 2 files changed, 2 insertions(+), 1 deletion(-)\n")).toEqual([
        { path: "src/a.ts", added: 1, removed: 1 },
      ])
    }),
  )

  it.live("parses only untracked porcelain entries", () =>
    Effect.gen(function* () {
      expect(parsePorcelain("?? new.ts\n M tracked.ts\n")).toEqual([{ path: "new.ts", added: 0, removed: 0 }])
    }),
  )

  it.live("parses jj summary statuses without line counts", () =>
    Effect.gen(function* () {
      expect(parseJjSummary("M src/a.ts\nA src/b.ts\nD src/c.ts\n")).toEqual([
        { path: "src/a.ts", added: 0, removed: 0 },
        { path: "src/b.ts", added: 0, removed: 0 },
        { path: "src/c.ts", added: 0, removed: 0 },
      ])
    }),
  )

  it.live("lists a path once for each worktree that changed it", () =>
    Effect.gen(function* () {
      expect(
        overlapOf([
          { name: "alpha", files: [file("shared.ts"), file("only-alpha.ts")] },
          { name: "beta", files: [file("shared.ts"), file("only-beta.ts")] },
          { name: "gamma", files: [file("only-gamma.ts")] },
        ]),
      ).toEqual([{ path: "shared.ts", workspaces: ["alpha", "beta"] }])
    }),
  )

  it.live("reports no overlap when worktrees change different paths", () =>
    Effect.gen(function* () {
      expect(
        overlapOf([
          { name: "alpha", files: [file("only-alpha.ts")] },
          { name: "beta", files: [file("only-beta.ts")] },
        ]),
      ).toEqual([])
    }),
  )

  it.live("reads only the parent's pinned workspace children", () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        const layer = databaseLayer(tmp.path)
        yield* Effect.gen(function* () {
          const parentID = SessionSchema.ID.make("ses_review_parent")
          const stranger = SessionSchema.ID.make("ses_review_stranger")
          const children = [SessionSchema.ID.make("ses_review_a"), SessionSchema.ID.make("ses_review_b")]
          yield* setup([parentID, stranger])
          yield* setup(children, parentID)
          const database = yield* Database.Service
          const directories = children.map((child, index) =>
            AbsolutePath.make(path.join(tmp.path, "worktrees", `child-${index}`)),
          )
          yield* database.db
            .insert(SessionWorkspaceTable)
            .values(children.map((child, index) => ({ session_id: child, directory: directories[index]! })))
            .run()
            .pipe(Effect.orDie)
          yield* database.db
            .insert(SessionWorkspaceTable)
            .values({
              session_id: stranger,
              directory: AbsolutePath.make(path.join(tmp.path, "worktrees", "stranger")),
            })
            .run()
            .pipe(Effect.orDie)

          const rows = yield* childrenWithWorkspace(parentID, database)
          expect(rows.map((row) => row.name)).toEqual(["child-0", "child-1"])
          expect(rows.map((row) => row.directory)).toEqual(directories)
        }).pipe(Effect.provide(layer))
      }),
    ),
  )

  it.live("reports no workspace children without erroring", () =>
    Effect.gen(function* () {
      const report = yield* review({ enabled: true, children: [], changed: changedFiles })
      expect(report.workspaces).toEqual([])
      expect(report.overlapCandidates).toEqual([])
      expect(report.message).toContain("No workspace children")
    }),
  )

  it.live("refuses cleanly when the agent_workspaces flag is off", () =>
    Effect.gen(function* () {
      const error = yield* review({ enabled: false, children: [], changed: changedFiles }).pipe(Effect.flip)
      expect(error.message).toBe(disabledMessage)
      expect(disabledMessage).toContain("agent_workspaces")
    }),
  )

  it.live("finds an overlapping path across two real git worktrees", () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        const first = path.join(tmp.path, "first")
        const second = path.join(tmp.path, "second")
        makeRepo(first, { "shared.ts": "base\n" })
        makeRepo(second, { "shared.ts": "base\n" })
        yield* Effect.promise(async () => {
          await Bun.write(path.join(first, "shared.ts"), "first\n")
          await Bun.write(path.join(first, "only-first.ts"), "a\n")
          await Bun.write(path.join(second, "shared.ts"), "second\n")
          await Bun.write(path.join(second, "only-second.ts"), "b\n")
        })

        const children = [
          { name: "first", directory: AbsolutePath.make(first) },
          { name: "second", directory: AbsolutePath.make(second) },
        ]
        const report = yield* review({ enabled: true, children, changed: changedFiles })

        expect(report.overlapCandidates).toEqual([{ path: "shared.ts", workspaces: ["first", "second"] }])
        expect(report.workspaces.map((workspace) => workspace.name)).toEqual(["first", "second"])
        expect(report.workspaces[0]?.files.map((entry) => entry.path).sort()).toEqual(["only-first.ts", "shared.ts"])
        expect(report.workspaces[1]?.files.map((entry) => entry.path).sort()).toEqual(["only-second.ts", "shared.ts"])
        expect(report.message).toContain("Merging is the user's call")
      }),
    ),
  )
})

function makeRepo(directory: string, files: Record<string, string>) {
  mkdirSync(directory, { recursive: true })
  git(directory, ["init"])
  for (const [name, content] of Object.entries(files)) writeFileSync(path.join(directory, name), content)
  git(directory, ["add", "."])
  git(directory, ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "base"])
}

function git(directory: string, args: string[]) {
  const result = Bun.spawnSync(["git", ...args], {
    cwd: directory,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  })
  if (result.exitCode !== 0) throw new Error(result.stderr.toString() || `git ${args.join(" ")} failed`)
}

function databaseLayer(data: string) {
  return AppNodeBuilder.build(LayerNode.group([Database.node]), [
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
          slug: "integration-review-test",
          directory: "/project",
          version: "test",
        })),
      )
      .run()
      .pipe(Effect.orDie)
    return db
  })
}
