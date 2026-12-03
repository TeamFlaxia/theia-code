import fs from "fs/promises"
import { describe, expect } from "bun:test"
import { Effect, Layer, Ref } from "effect"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { Environment } from "@opencode/core/environment/index"
import { FileAccess } from "@opencode/core/file-access"
import { FileMutation } from "@opencode/core/file-mutation"
import { Location } from "@opencode/core/location"
import { Permission } from "@opencode/core/permission"
import { AbsolutePath } from "@opencode/core/schema"
import type { Event } from "@opencode/schema/event"
import { transformEnvironmentFiles } from "./fixture/environment"
import { location } from "./fixture/location"
import { withTempDir } from "./fixture/tmpdir"
import { TestDatabase } from "./lib/database"
import { it } from "./lib/effect"
import { permissionLayer } from "./lib/permission"

type MutatedPayload = Event.Payload<typeof FileMutation.Mutated>

const isMutated = (event: Event.Payload): event is MutatedPayload => event.type === FileMutation.Mutated.type

/** Register a synchronous listener so assertions run after each mutation settles. */
const collect = Effect.gen(function* () {
  const bus = yield* Bus.Service
  const events = yield* Ref.make<ReadonlyArray<MutatedPayload>>([])
  yield* bus.listen((event) =>
    isMutated(event) ? Ref.update(events, (list) => [...list, event]) : Effect.void,
  )
  return events
})

function provide(directory: string) {
  const activeLocation = Layer.succeed(
    Location.Service,
    Location.Service.of(location({ directory: AbsolutePath.make(directory) })),
  )
  return Effect.provide(
    AppNodeBuilder.build(LayerNode.group([Database.node, Bus.node, FileAccess.node, FileMutation.node]), [
      Location.node.replace(activeLocation),
      Permission.node.replace(permissionLayer()),
      Environment.node.replace(transformEnvironmentFiles(() => ({}))),
      TestDatabase.replacement,
    ]),
  )
}

describe("FileMutation advisory events", () => {
  it.live("publishes one event for a settled write", () =>
    withTempDir(({ path: directory }) =>
      Effect.gen(function* () {
        const events = yield* collect
        const access = yield* FileAccess.Service
        const target = yield* access.resolve({ path: "hello.txt" })

        yield* (yield* FileMutation.Service).write({ target, content: "after", callID: "call_write" })

        expect((yield* Ref.get(events)).map((event) => event.data)).toEqual([
          { path: target.absolute, operation: "write", callID: "call_write" },
        ])
      }).pipe(provide(directory)),
    ),
  )

  it.live("reports appends as appends", () =>
    withTempDir(({ path: directory }) =>
      Effect.gen(function* () {
        const events = yield* collect
        const access = yield* FileAccess.Service
        const target = yield* access.resolve({ path: "log.txt" })

        yield* (yield* FileMutation.Service).append({ target, content: "one\n", callID: "call_append" })

        expect((yield* Ref.get(events)).map((event) => event.data)).toEqual([
          { path: target.absolute, operation: "append", callID: "call_append" },
        ])
      }).pipe(provide(directory)),
    ),
  )

  it.live("does not publish twice for the same call and path", () =>
    withTempDir(({ path: directory }) =>
      Effect.gen(function* () {
        const events = yield* collect
        const access = yield* FileAccess.Service
        const files = yield* FileMutation.Service
        const target = yield* access.resolve({ path: "retried.txt" })

        yield* files.write({ target, content: "first", callID: "call_retry" })
        yield* files.write({ target, content: "second", callID: "call_retry" })

        expect((yield* Ref.get(events)).length).toBe(1)
        expect(yield* Effect.promise(() => fs.readFile(target.absolute, "utf8"))).toBe("second")
      }).pipe(provide(directory)),
    ),
  )

  it.live("publishes once per path for one call touching two files", () =>
    withTempDir(({ path: directory }) =>
      Effect.gen(function* () {
        const events = yield* collect
        const access = yield* FileAccess.Service
        const files = yield* FileMutation.Service
        const first = yield* access.resolve({ path: "first.txt" })
        const second = yield* access.resolve({ path: "second.txt" })

        yield* files.write({ target: first, content: "a", callID: "call_multi" })
        yield* files.write({ target: second, content: "b", callID: "call_multi" })

        const data = (yield* Ref.get(events)).map((event) => event.data)
        expect(data).toEqual([
          { path: first.absolute, operation: "write", callID: "call_multi" },
          { path: second.absolute, operation: "write", callID: "call_multi" },
        ])
      }).pipe(provide(directory)),
    ),
  )

  it.live("publishes every call when no call identity is available", () =>
    withTempDir(({ path: directory }) =>
      Effect.gen(function* () {
        const events = yield* collect
        const access = yield* FileAccess.Service
        const files = yield* FileMutation.Service
        const target = yield* access.resolve({ path: "uncalled.txt" })

        yield* files.write({ target, content: "one" })
        yield* files.write({ target, content: "two" })

        const data = (yield* Ref.get(events)).map((event) => event.data)
        expect(data).toEqual([
          { path: target.absolute, operation: "write" },
          { path: target.absolute, operation: "write" },
        ])
      }).pipe(provide(directory)),
    ),
  )
})
