import { describe, expect } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { Effect, Layer } from "effect"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Checkpoint } from "@opencode/core/checkpoint"
import { CheckpointTable } from "@opencode/core/checkpoint/sql"
import { Database } from "@opencode/core/database/database"
import { Flag } from "@opencode/core/flag"
import { Location } from "@opencode/core/location"
import { upsertProject } from "@opencode/core/project/sql"
import { Snapshot } from "@opencode/core/snapshot"
import { AbsolutePath } from "@opencode/core/schema"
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
        const layer = yield* checkpointLayer(tmp.path, project, true)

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
        const layer = yield* checkpointLayer(tmp.path, project, true)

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

  it.live("fails cleanly when the checkpoint flag is disabled", () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        const project = path.join(tmp.path, "project")
        yield* Effect.promise(async () => {
          await fs.mkdir(project)
          await fs.writeFile(path.join(project, "tracked.txt"), "one\n")
          await initGit(project)
        })
        const layer = yield* checkpointLayer(tmp.path, project, false)

        yield* Effect.gen(function* () {
          const checkpoint = yield* Checkpoint.Service
          const error = yield* checkpoint.create({ name: "blocked" }).pipe(Effect.flip)
          expect(error.operation).toBe("create")
          expect(error.message).toBe("Checkpoints are disabled")
        }).pipe(Effect.provide(layer))
      }),
    ),
  )
})

function checkpointLayer(data: string, directory: string, enabled: boolean) {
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
        Flag.node.replace(
          Layer.mock(Flag.Service, {
            enabled: () => Effect.succeed(enabled),
            current: () => Flag.resolve({ entries: [], channel: "release" }),
          }),
        ),
      ],
    )
  })
}
