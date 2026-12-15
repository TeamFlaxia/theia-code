import { describe, expect } from "bun:test"
import { Effect, Layer } from "effect"
import { Config } from "@opencode/core/config"
import { ConfigPluginSource } from "@opencode/core/config/plugin/source"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { Location } from "@opencode/core/location"
import { Document, Info, type Entry } from "@opencode/schema/config"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { tempLocationLayer } from "../fixture/location"
import { testEffect } from "../lib/effect"

const it = testEffect(Layer.empty)

const operations = (entries: readonly Entry[] = []) =>
  Effect.gen(function* () {
    const source = yield* ConfigPluginSource.Service
    return yield* source.operations()
  }).pipe(
    Effect.provide(
      AppNodeBuilder.build(LayerNode.group([ConfigPluginSource.node]), [
        Config.node.replace(Config.testLayer([...entries])),
        Watcher.node.replace(Watcher.testLayer),
        Location.node.replace(tempLocationLayer),
      ]),
    ),
  )

const document = (plugins: NonNullable<Info["plugins"]>) =>
  new Document({ type: "document", info: new Info({ plugins }) })

describe("ConfigPluginSource operations", () => {
  it.live("adds a plugin entry from a config document", () =>
    Effect.gen(function* () {
      expect(yield* operations([document(["pkg@1.0.0"])])).toEqual([
        { type: "add", target: "pkg@1.0.0", options: {} },
      ])
    }),
  )

  it.live("removes a plugin entry", () =>
    Effect.gen(function* () {
      expect(yield* operations([document(["-pkg"])])).toEqual([{ type: "remove", target: "pkg" }])
      expect(yield* operations([document(["-*"])])).toEqual([{ type: "remove", target: "*" }])
    }),
  )

  it.live("lets a later add re-enable a package removed earlier", () =>
    Effect.gen(function* () {
      expect(yield* operations([document(["-pkg", "pkg@2.0.0"])])).toEqual([
        { type: "remove", target: "pkg" },
        { type: "add", target: "pkg@2.0.0", options: {} },
      ])
    }),
  )
})
