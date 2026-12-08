import { describe, expect } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { Effect, Layer } from "effect"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Checkpoint } from "@opencode/core/checkpoint"
import { CheckpointTable } from "@opencode/core/checkpoint/sql"
import { Database } from "@opencode/core/database/database"
import { Location } from "@opencode/core/location"
import { upsertProject } from "@opencode/core/project/sql"
import { Snapshot } from "@opencode/core/snapshot"
import { AbsolutePath, RelativePath } from "@opencode/core/schema"
import { Global } from "@opencode/util/global"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { initGit } from "./fixture/git"
import { withTempDir } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"

const it = testEffect(Layer.empty)

describe("Checkpoint", () => {
  it.live("creates and lists checkpoints scoped to the location", () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        const project = path.join(tmp.path, "project")
        yield* Effect.promise(async () => {
          await fs.mkdir(project)
          await fs.writeFile(path.join(project, "tracked.txt"), "one\n")
          await initGit(project)
        })
        const layer = yield* checkpointLayer(tmp.path, project)

        yield* Effect.gen(function* () {
          const checkpoint = yield* Checkpoint.Service
          const location = yield* Location.Service
          const database = yield* Database.Service
          yield* upsertProject(database.db, {
            id: location.project.id,
            canonical: AbsolutePath.make(project),
          })

          const created = yield* checkpoint.create({ name: "first" })

          expect(created.id).toStartWith("chk_")
          expect(created.name).toBe("first")
          expect(created.startTree).toBeDefined()
          expect(yield* checkpoint.get(created.id)).toEqual(created)
          expect((yield* checkpoint.list()).map((item) => item.id)).toEqual([created.id])

          yield* database.db
            .insert(CheckpointTable)
            .values({
              id: Checkpoint.ID.create(),
              project_id: location.project.id,
              directory: AbsolutePath.make(path.join(tmp.path, "elsewhere")),
              name: "elsewhere",
              start_tree: Snapshot.ID.make("0000000000000000000000000000000000000000"),
            })
            .run()

          expect((yield* checkpoint.list()).map((item) => item.name)).toEqual(["first"])
        }).pipe(Effect.provide(layer))
      }),
    ),
  )

  it.live("diffs the captured trees of two checkpoints", () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        const project = path.join(tmp.path, "project")
        yield* Effect.promise(async () => {
          await fs.mkdir(project)
          await fs.writeFile(path.join(project, "tracked.txt"), "one\n")
          await initGit(project)
        })
        const layer = yield* checkpointLayer(tmp.path, project)

        yield* Effect.gen(function* () {
          const checkpoint = yield* Checkpoint.Service
          const location = yield* Location.Service
          const database = yield* Database.Service
          yield* upsertProject(database.db, {
            id: location.project.id,
            canonical: AbsolutePath.make(project),
          })

          const first = yield* checkpoint.create({ name: "before" })
          yield* Effect.promise(() => fs.writeFile(path.join(project, "tracked.txt"), "two\n"))
          const second = yield* checkpoint.create({ name: "after" })

          const diffs = yield* checkpoint.diff({ from: first.id, to: second.id })
          expect(diffs.map((diff) => ({ file: diff.file, status: diff.status }))).toEqual([
            { file: "tracked.txt", status: "modified" },
          ])
          expect(yield* checkpoint.diff({ from: first.id, to: second.id, paths: [] })).toEqual([])
        }).pipe(Effect.provide(layer))
      }),
    ),
  )

  it.live("restores explicitly selected paths from a checkpoint", () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        const project = path.join(tmp.path, "project")
        yield* Effect.promise(async () => {
          await fs.mkdir(project)
          await fs.writeFile(path.join(project, "tracked.txt"), "one\n")
          await initGit(project)
        })
        const layer = yield* checkpointLayer(tmp.path, project)

        yield* Effect.gen(function* () {
          const checkpoint = yield* Checkpoint.Service
          const location = yield* Location.Service
          const database = yield* Database.Service
          yield* upsertProject(database.db, {
            id: location.project.id,
            canonical: AbsolutePath.make(project),
          })

          const base = yield* checkpoint.create({ name: "base" })
          yield* Effect.promise(() => fs.writeFile(path.join(project, "tracked.txt"), "two\n"))

          const empty = yield* checkpoint.restore({ id: base.id, paths: [] }).pipe(Effect.flip)
          expect(empty.message).toBe("Select at least one path to restore")

          const restored = yield* checkpoint.restore({
            id: base.id,
            paths: [RelativePath.make("tracked.txt")],
          })
          expect(restored.paths).toEqual([RelativePath.make("tracked.txt")])
          expect(restored.preRestore.name).toBe("pre-restore of base")
          expect(restored.preRestore.startTree).toBeDefined()
          expect(yield* Effect.promise(() => fs.readFile(path.join(project, "tracked.txt"), "utf8"))).toBe(
            "one\n",
          )
          expect((yield* checkpoint.list()).map((item) => item.id)).toContain(restored.preRestore.id)
        }).pipe(Effect.provide(layer))
      }),
    ),
  )

  it.live("leaves unselected and ignored files untouched", () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        const project = path.join(tmp.path, "project")
        yield* Effect.promise(async () => {
          await fs.mkdir(project)
          await fs.writeFile(path.join(project, "tracked.txt"), "one\n")
          await fs.writeFile(path.join(project, "other.txt"), "alpha\n")
          await fs.writeFile(path.join(project, ".gitignore"), "ignored.txt\n")
          await initGit(project)
        })
        const layer = yield* checkpointLayer(tmp.path, project)

        yield* Effect.gen(function* () {
          const checkpoint = yield* Checkpoint.Service
          const location = yield* Location.Service
          const database = yield* Database.Service
          yield* upsertProject(database.db, {
            id: location.project.id,
            canonical: AbsolutePath.make(project),
          })

          const base = yield* checkpoint.create({ name: "base" })
          yield* Effect.promise(async () => {
            await fs.writeFile(path.join(project, "tracked.txt"), "two\n")
            await fs.writeFile(path.join(project, "other.txt"), "beta\n")
            await fs.writeFile(path.join(project, "ignored.txt"), "ignore-me\n")
          })

          yield* checkpoint.restore({ id: base.id, paths: [RelativePath.make("tracked.txt")] })

          expect(yield* Effect.promise(() => fs.readFile(path.join(project, "tracked.txt"), "utf8"))).toBe(
            "one\n",
          )
          expect(yield* Effect.promise(() => fs.readFile(path.join(project, "other.txt"), "utf8"))).toBe(
            "beta\n",
          )
          expect(yield* Effect.promise(() => fs.readFile(path.join(project, "ignored.txt"), "utf8"))).toBe(
            "ignore-me\n",
          )
        }).pipe(Effect.provide(layer))
      }),
    ),
  )

  it.live("removes selected paths that are absent from the checkpoint tree", () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        const project = path.join(tmp.path, "project")
        yield* Effect.promise(async () => {
          await fs.mkdir(project)
          await fs.writeFile(path.join(project, "tracked.txt"), "one\n")
          await initGit(project)
        })
        const layer = yield* checkpointLayer(tmp.path, project)

        yield* Effect.gen(function* () {
          const checkpoint = yield* Checkpoint.Service
          const location = yield* Location.Service
          const database = yield* Database.Service
          yield* upsertProject(database.db, {
            id: location.project.id,
            canonical: AbsolutePath.make(project),
          })

          const base = yield* checkpoint.create({ name: "base" })
          yield* Effect.promise(() => fs.writeFile(path.join(project, "new.txt"), "new\n"))

          yield* checkpoint.restore({ id: base.id, paths: [RelativePath.make("new.txt")] })

          const exists = yield* Effect.promise(() =>
            fs.access(path.join(project, "new.txt")).then(
              () => true,
              () => false,
            ),
          )
          expect(exists).toBe(false)
        }).pipe(Effect.provide(layer))
      }),
    ),
  )

  it.live("captures the pre-restore state so the restore can be undone", () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        const project = path.join(tmp.path, "project")
        yield* Effect.promise(async () => {
          await fs.mkdir(project)
          await fs.writeFile(path.join(project, "tracked.txt"), "one\n")
          await initGit(project)
        })
        const layer = yield* checkpointLayer(tmp.path, project)

        yield* Effect.gen(function* () {
          const checkpoint = yield* Checkpoint.Service
          const location = yield* Location.Service
          const database = yield* Database.Service
          yield* upsertProject(database.db, {
            id: location.project.id,
            canonical: AbsolutePath.make(project),
          })

          const base = yield* checkpoint.create({ name: "base" })
          yield* Effect.promise(() => fs.writeFile(path.join(project, "tracked.txt"), "two\n"))

          const restored = yield* checkpoint.restore({
            id: base.id,
            paths: [RelativePath.make("tracked.txt")],
          })
          expect((yield* checkpoint.list()).map((item) => item.id)).toContain(restored.preRestore.id)

          // The auto-capture holds the pre-restore content, so restoring it undoes the first restore.
          const undone = yield* checkpoint.restore({
            id: restored.preRestore.id,
            paths: [RelativePath.make("tracked.txt")],
          })
          expect(undone.preRestore.name).toBe("pre-restore of pre-restore of base")
          expect(yield* Effect.promise(() => fs.readFile(path.join(project, "tracked.txt"), "utf8"))).toBe(
            "two\n",
          )
        }).pipe(Effect.provide(layer))
      }),
    ),
  )

  it.live("restores the paths and returns a distinct pre-restore checkpoint covering a deleted file", () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        const project = path.join(tmp.path, "project")
        yield* Effect.promise(async () => {
          await fs.mkdir(project)
          await fs.writeFile(path.join(project, "tracked.txt"), "one\n")
          await fs.writeFile(path.join(project, "removed.txt"), "gone\n")
          await initGit(project)
        })
        const layer = yield* checkpointLayer(tmp.path, project)

        // Only the happy path is reachable here: the mismatch branch needs git to silently drop a
        // restore, which cannot be triggered without mocking git, so it is compile-verified only.

        yield* Effect.gen(function* () {
          const checkpoint = yield* Checkpoint.Service
          const location = yield* Location.Service
          const database = yield* Database.Service
          yield* upsertProject(database.db, {
            id: location.project.id,
            canonical: AbsolutePath.make(project),
          })

          const base = yield* checkpoint.create({ name: "base" })
          yield* Effect.promise(async () => {
            await fs.writeFile(path.join(project, "tracked.txt"), "two\n")
            await fs.rm(path.join(project, "removed.txt"))
          })

          const restored = yield* checkpoint.restore({
            id: base.id,
            paths: [RelativePath.make("tracked.txt"), RelativePath.make("removed.txt")],
          })

          // Verification passed: the working tree matches the checkpoint for both an updated and a removed path.
          expect(yield* Effect.promise(() => fs.readFile(path.join(project, "tracked.txt"), "utf8"))).toBe(
            "one\n",
          )
          expect(yield* Effect.promise(() => fs.readFile(path.join(project, "removed.txt"), "utf8"))).toBe(
            "gone\n",
          )
          expect(restored.preRestore.name).toBe("pre-restore of base")
          expect(restored.preRestore.startTree).toBeDefined()
          expect((yield* checkpoint.list()).map((item) => item.id)).toContain(restored.preRestore.id)

          // The pre-restore checkpoint still holds the state from just before this restore.
          yield* checkpoint.restore({
            id: restored.preRestore.id,
            paths: [RelativePath.make("tracked.txt")],
          })
          expect(yield* Effect.promise(() => fs.readFile(path.join(project, "tracked.txt"), "utf8"))).toBe(
            "two\n",
          )
        }).pipe(Effect.provide(layer))
      }),
    ),
  )

})

function checkpointLayer(data: string, directory: string) {
  return Effect.gen(function* () {
    const location = yield* Location.Service.pipe(
      Effect.provide(
        AppNodeBuilder.build(Location.boundNode(Location.Ref.make({ directory: AbsolutePath.make(directory) }))),
      ),
    )
    return AppNodeBuilder.build(
      LayerNode.group([Checkpoint.node, Database.node, Location.node]),
      [
        Location.node.replace(Layer.succeed(Location.Service, location)),
        Global.node.replace(Global.layerWith({ data, config: path.join(data, "config") })),
      ],
    )
  })
}
