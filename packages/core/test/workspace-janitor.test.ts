import { expect } from "bun:test"
import { Database } from "@opencode/core/database/database"
import { sqliteLayer } from "@opencode/core/database/sqlite.workerd"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { makeFiles, makeMemoryDriver } from "@opencode/core/environment/index"
import { KVTable } from "@opencode/core/kv/sql"
import { Identity } from "@opencode/core/machine/identity"
import { Workspace } from "@opencode/core/workspace"
import { WorkspaceDriver } from "@opencode/core/workspace/driver"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { eq } from "drizzle-orm"
import { Deferred, Effect, Fiber, Layer } from "effect"
import { TestClock } from "effect/testing"
import { makeDurableObjectStorage } from "./fixture/durable-object-storage"
import { testEffect } from "./lib/effect"

const memory = makeMemoryDriver()
const idleKey = (workspaceID: Workspace.ID) => `workspace.idle:${workspaceID}`

interface HarnessOptions {
  readonly rotateInterval?: Workspace.Options["rotateInterval"]
  readonly idleThreshold?: Workspace.Options["idleThreshold"]
  readonly keepWarm?: Workspace.Options["keepWarm"]
  readonly suspendForIdle?: WorkspaceDriver.Interface["suspendForIdle"]
}

const makeGate = Effect.fnUntraced(function* () {
  const started = yield* Deferred.make<void>()
  const release = yield* Deferred.make<void>()
  return { started, release }
})

const makeHarness = (
  options: HarnessOptions = {},
  sharedDb = Database.configuredClient(sqliteLayer({ storage: makeDurableObjectStorage() })),
) => {
  const state = {
    connects: 0,
    suspends: 0,
    bindings: [] as WorkspaceDriver.Binding[],
    savedBindings: [] as WorkspaceDriver.Binding[],
  }
  const driver = WorkspaceDriver.make({
    create: (input) => Effect.succeed({ binding: { workspaceID: input.workspaceID, generation: 0 } }),
    connect: () => Effect.sync(() => void (state.connects += 1)).pipe(Effect.as(memory)),
    suspendForIdle: (input) => {
      state.suspends += 1
      state.bindings.push(input.binding)
      if (options.suspendForIdle) return options.suspendForIdle(input)
      const saved = {
        ...input.binding,
        generation: Number(input.binding.generation ?? 0) + 1,
        snapshot: state.suspends,
      }
      state.savedBindings.push(saved)
      return input.saveBinding(saved)
    },
    destroy: () => Effect.void,
  })

  const build = () =>
    AppNodeBuilder.build(
      Workspace.configured({
        idleThreshold: options.idleThreshold ?? "5 minutes",
        keepWarm: options.keepWarm ?? 0,
        pollInterval: null,
        rotateInterval: options.rotateInterval,
      }),
      [
        Database.node.replace(sharedDb),
        Identity.node.replace(Identity.kvNode),
        WorkspaceDriver.node.replace(WorkspaceDriver.registryNode({ fake: driver })),
      ],
    )

  return {
    state,
    run: <A, E, R>(fn: (workspace: Workspace.Interface) => Effect.Effect<A, E, R>) =>
      Workspace.Service.use(fn).pipe(Effect.provide(build())),
  }
}

const bareIt = testEffect(Layer.empty)

bareIt.effect("startup janitor removes idle deadlines that have no bound workspace and keeps live ones", () =>
  Effect.gen(function* () {
    const sharedDb = Database.configuredClient(sqliteLayer({ storage: makeDurableObjectStorage() }))
    const orphan = Workspace.ID.create()
    yield* Database.Service.use(({ db }) =>
      db
        .insert(KVTable)
        .values({ key: idleKey(orphan), value: 0 })
        .run(),
    ).pipe(
      Effect.provide(AppNodeBuilder.build(LayerNode.group([Database.node]), [Database.node.replace(sharedDb)])),
      Effect.orDie,
    )

    const harness = makeHarness({}, sharedDb)
    const deadlines = yield* harness.run((workspace) =>
      Effect.gen(function* () {
        const bound = yield* workspace.attach({ provider: "fake", binding: { name: "bound" } })
        yield* makeFiles(yield* workspace.connect(bound)).mkdir("/bound")

        const readDeadline = (workspaceID: Workspace.ID) =>
          Database.Service.use(({ db }) =>
            db
              .select({ value: KVTable.value })
              .from(KVTable)
              .where(eq(KVTable.key, idleKey(workspaceID)))
              .get(),
          ).pipe(
            Effect.map((row) => row?.value),
            Effect.orDie,
            Effect.provide(AppNodeBuilder.build(LayerNode.group([Database.node]), [Database.node.replace(sharedDb)])),
          )
        for (let attempt = 0; attempt < 50; attempt++) {
          if ((yield* readDeadline(orphan)) === undefined) break
          yield* Effect.yieldNow
        }
        return {
          orphan: yield* readDeadline(orphan),
          bound: yield* readDeadline(bound),
        }
      }),
    )

    expect(deadlines.orphan).toBeUndefined()
    expect(deadlines.bound).toBe(5 * 60 * 1000)
  }),
)

bareIt.effect("rotates a safety snapshot only after the injected ~23h interval", () =>
  Effect.gen(function* () {
    const harness = makeHarness({ rotateInterval: "23 hours", idleThreshold: "48 hours", keepWarm: "48 hours" })

    yield* harness.run((workspace) =>
      Effect.gen(function* () {
        const id = yield* workspace.attach({ provider: "fake", binding: { name: "rotate" } })
        yield* makeFiles(yield* workspace.connect(id)).mkdir("/rotate")

        yield* TestClock.adjust("22 hours")
        yield* TestClock.adjust("59 minutes")
        expect(harness.state.suspends).toBe(0)
        expect(yield* workspace.connected(id)).toBe(true)

        yield* TestClock.adjust("1 minute")
        expect(harness.state.suspends).toBe(1)
        expect(yield* workspace.connected(id)).toBe(false)
        expect(harness.state.savedBindings.at(-1)).toEqual({ name: "rotate", generation: 1, snapshot: 1 })
      }),
    )
  }),
)

bareIt.effect("interrupting a cold wake parked behind rotation leaves state usable and releases its wake pin", () =>
  Effect.gen(function* () {
    const gate = yield* makeGate()
    const harness = makeHarness({
      // Manual rotation keeps the daemon out of the way; the interval still gates the explicit pass.
      rotateInterval: null,
      idleThreshold: "48 hours",
      keepWarm: "48 hours",
      suspendForIdle: (input) =>
        Deferred.succeed(gate.started, undefined).pipe(
          Effect.andThen(Deferred.await(gate.release)),
          Effect.andThen(
            input.saveBinding({
              ...input.binding,
              generation: Number(input.binding.generation ?? 0) + 1,
              snapshot: 1,
            }),
          ),
        ),
    })

    yield* harness.run((workspace) =>
      Effect.gen(function* () {
        const id = yield* workspace.attach({ provider: "fake", binding: { name: "raced" } })
        const files = makeFiles(yield* workspace.connect(id))
        yield* files.mkdir("/before")

        yield* TestClock.adjust("23 hours")
        const rotating = yield* workspace.rotateSnapshots().pipe(Effect.forkScoped({ startImmediately: true }))
        yield* Deferred.await(gate.started)

        // Rotation holds the workspace lock; this wake must be interruptible instead of racing it.
        const wake = yield* files.mkdir("/during").pipe(Effect.forkScoped({ startImmediately: true }))
        yield* Effect.yieldNow
        expect(wake.pollUnsafe()).toBeUndefined()
        yield* Fiber.interrupt(wake)

        yield* Deferred.succeed(gate.release, undefined)
        expect(yield* Fiber.join(rotating)).toEqual([id])
        expect(yield* workspace.connected(id)).toBe(false)
        expect(harness.state.connects).toBe(1)

        // The interrupted wake must have released its pin, so a later rotation still fires.
        yield* files.mkdir("/after")
        expect(harness.state.connects).toBe(2)
        expect(yield* workspace.connected(id)).toBe(true)

        yield* TestClock.adjust("23 hours")
        expect(yield* workspace.rotateSnapshots()).toEqual([id])
        expect(harness.state.suspends).toBe(2)
      }),
    )
  }),
)
