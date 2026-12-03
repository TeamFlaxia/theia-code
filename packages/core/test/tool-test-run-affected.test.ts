import { describe, expect } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { DateTime, Effect, Layer } from "effect"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Checkpoint } from "@opencode/core/checkpoint"
import { Flag } from "@opencode/core/flag"
import { Session } from "@opencode/core/session"
import { Snapshot } from "@opencode/core/snapshot"
import { Tool } from "@opencode/core/tool"
import { TestRunAffectedTool } from "@opencode/core/tool/plugin/test-run-affected"
import { Document, Info, type Entry } from "@opencode/schema/config"
import { ConfigExperimental } from "@opencode/schema/config/experimental"
import { initRepo } from "./fixture/git"
import { withTempDir } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"
import { permissionLayer } from "./lib/permission"
import { executeTool, registerToolPlugin, toolDefinitions, toolIdentity, toolNodeReplacements } from "./lib/tool"

const sessionID = Session.ID.make("ses_test_run_affected")
const enabled = new ConfigExperimental.Info({ test_loop: true })

const it = testEffect(AppNodeBuilder.build(Tool.node, toolNodeReplacements()))

type CreateInput = Parameters<Checkpoint.Interface["create"]>[0]

const checkpointLayer = (calls: CreateInput[]) =>
  Layer.succeed(
    Checkpoint.Service,
    Checkpoint.Service.of({
      create: (input) =>
        Effect.sync(() => {
          calls.push(input)
          return {
            id: Checkpoint.ID.create(),
            name: input.name,
            startTree: Snapshot.ID.make("snap_test"),
            ...(input.sessionID === undefined ? {} : { sessionID: input.sessionID }),
            createdAt: DateTime.makeUnsafe(0),
          }
        }),
      list: () => Effect.succeed([]),
      get: () => Effect.die("unused"),
      diff: () => Effect.succeed([]),
      restore: () => Effect.die("unused"),
    }),
  )

const setup = (calls: CreateInput[], experimental: ConfigExperimental.Info | undefined) =>
  Effect.gen(function* () {
    yield* registerToolPlugin(TestRunAffectedTool.Plugin).pipe(
      Effect.provide(Flag.testLayer([document(experimental)])),
      Effect.provide(permissionLayer({ assert: () => Effect.void })),
      Effect.provide(checkpointLayer(calls)),
    )
    return yield* Tool.Service
  })

const names = (registry: Tool.Interface) =>
  toolDefinitions(registry).pipe(Effect.map((definitions) => definitions.map((definition) => definition.name)))

const execute = (registry: Tool.Interface, workdir: string) =>
  executeTool(registry, {
    sessionID,
    ...toolIdentity,
    call: { type: "tool-call", id: "call-runaffectedtests", name: TestRunAffectedTool.name, input: { workdir } },
  })

const git = async (cwd: string, args: string[]) => {
  const child = Bun.spawn(["git", ...args], { cwd, stdout: "ignore", stderr: "ignore" })
  const code = await child.exited
  if (code !== 0) throw new Error(`git ${args.join(" ")} failed with ${code}`)
}

const passing = `import { expect, test } from "bun:test"\ntest("adds", () => { expect(1 + 1).toBe(2) })\n`
const passingChanged = `import { expect, test } from "bun:test"\ntest("adds", () => { expect(2 + 2).toBe(4) })\n`
const failing = `import { expect, test } from "bun:test"\ntest("adds", () => { expect(1 + 1).toBe(3) })\n`

// A tiny bun package with one committed test file whose working copy is changed afterwards, so `bun test --changed`
// selects it without running the repository's own suite.
const fixture = async (root: string, committed: string, changed: string) => {
  const directory = path.join(root, "project")
  await fs.mkdir(directory)
  await fs.writeFile(path.join(directory, "package.json"), JSON.stringify({ name: "test-loop-fixture" }))
  await fs.writeFile(path.join(directory, "fixture.test.ts"), committed)
  await initRepo(directory)
  await git(directory, ["add", "-A"])
  await git(directory, ["commit", "-m", "base"])
  await fs.writeFile(path.join(directory, "fixture.test.ts"), changed)
  return directory
}

describe("TestRunAffectedTool", () => {
  it.effect("is absent unless experimental.test_loop is enabled", () =>
    Effect.gen(function* () {
      const calls: CreateInput[] = []
      expect(yield* names(yield* setup(calls, undefined))).not.toContain(TestRunAffectedTool.name)
      expect(yield* names(yield* setup(calls, new ConfigExperimental.Info({ test_loop: false })))).not.toContain(
        TestRunAffectedTool.name,
      )
    }),
  )

  it.live("runs passing affected tests without creating a checkpoint", () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        const calls: CreateInput[] = []
        const directory = yield* Effect.promise(() => fixture(tmp.path, passing, passingChanged))
        const registry = yield* setup(calls, enabled)

        const result = yield* execute(registry, directory)
        expect(result.status).toBe("completed")
        expect(result.output?.status).toBe("passed")
        expect(result.output?.checkpointID).toBeUndefined()
        expect(calls).toEqual([])
      }),
    ),
  )

  it.live("reports failing tests and captures a checkpoint at the failure point", () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        const calls: CreateInput[] = []
        const directory = yield* Effect.promise(() => fixture(tmp.path, passing, failing))
        const registry = yield* setup(calls, enabled)

        const result = yield* execute(registry, directory)
        expect(result.status).toBe("completed")
        expect(result.output?.status).toBe("failed")
        expect(result.output?.failingTests.join("\n")).toContain("adds")
        expect(calls).toHaveLength(1)
        expect(calls[0]?.sessionID).toBe(sessionID)
        expect(result.output?.checkpointID).toBeDefined()
      }),
    ),
  )
})

function document(experimental: ConfigExperimental.Info | undefined): Entry {
  return new Document({ type: "document", info: new Info(experimental ? { experimental } : {}) })
}
