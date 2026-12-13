import { describe, expect, test } from "bun:test"
import { Agent } from "@opencode/core/agent"
import { Config } from "@opencode/core/config"
import { Flag } from "@opencode/core/flag"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { PresetsPlugin } from "@opencode/core/plugin/presets"
import { Provider } from "@opencode/core/provider"
import { Session } from "@opencode/core/session"
import type { CommandDefinition } from "@opencode/plugin/effect/command"
import type { SessionHooks } from "@opencode/plugin/effect/session"
import { Model } from "@opencode/schema/model"
import { SessionInbox } from "@opencode/schema/session-inbox"
import { SessionMessage } from "@opencode/schema/session-message"
import { DateTime, Effect, Option } from "effect"
import { testEffect } from "../lib/effect"
import { PluginTestLayer } from "./fixture"
import { host } from "./host"

const it = testEffect(PluginTestLayer)

const sessionID = Session.ID.make("ses_presets")

const model = (id: string) => Model.Ref.make({ providerID: Provider.ID.make("test"), id: Model.ID.make(id) })

/** Decodes presets through the real config schema, so `apply` sees exactly what production reads. */
const decodePresets = (presets: Record<string, Record<string, string>>) => {
  const document = Option.getOrThrow(Config.parseInline(JSON.stringify({ presets })))
  const latest = Config.latest([document], "presets") ?? {}
  return latest
}

const setup = (options: { readonly overrides: string; readonly presets?: Record<string, Record<string, string>> }) =>
  Effect.gen(function* () {
    const definitions: CommandDefinition[] = []
    const synthetic: string[] = []
    const hooks = yield* PluginHooks.Service
    const document =
      options.presets === undefined
        ? undefined
        : Config.parseInline(JSON.stringify({ presets: options.presets }))
    const entries = document === undefined ? [] : [Option.getOrThrow(document)]
    const layer = Flag.testLayer(entries, { overrides: options.overrides })
    yield* PresetsPlugin.Plugin.effect(
      host({
        command: {
          list: () => Effect.die("unused command.list"),
          transform: (callback) => {
            callback({ add: (definition) => void definitions.push(definition) })
            return Effect.succeed({ dispose: Effect.void })
          },
          reload: () => Effect.die("unused command.reload"),
        },
        session: {
          hook: (name, callback) => hooks.register("session", name, callback),
          synthetic: (input) => {
            synthetic.push(input.text)
            return Effect.succeed(
              SessionInbox.Synthetic.make({
                id: input.id ?? SessionMessage.ID.make("msg_preset_stub"),
                sessionID: input.sessionID,
                time: { created: DateTime.makeUnsafe(Date.now()) },
                type: "synthetic",
                payload: {
                  text: input.text,
                  ...(input.description === undefined ? {} : { description: input.description }),
                },
                delivery: input.delivery ?? "steer",
              }),
            )
          },
        },
      }),
    ).pipe(Effect.provide(layer))
    const run = (argument: string) => {
      const definition = definitions.find((value) => value.name === "preset")
      if (definition === undefined) return Effect.die("preset command was not registered")
      return definition
        .execute({ sessionID, prompt: { text: argument }, delivery: "steer" })
        .pipe(Effect.provide(layer))
    }
    const resolve = (input: {
      readonly kind?: SessionHooks["experimental.model.resolve"]["kind"]
      readonly agent?: string
      readonly id?: string
    }) =>
      Effect.gen(function* () {
        const event: SessionHooks["experimental.model.resolve"] = {
          sessionID,
          agent: Agent.ID.make(input.agent ?? "build"),
          kind: input.kind ?? "primary",
          model: model(input.id ?? "a"),
        }
        yield* hooks.trigger("session", "experimental.model.resolve", event)
        return event.model
      })
    return { definitions, synthetic, hooks, run, resolve }
  })

describe("presets plugin", () => {
  it.effect("registers neither the resolve hook nor /preset when presets is off", () =>
    Effect.gen(function* () {
      const { definitions, hooks } = yield* setup({ overrides: "-presets", presets: { cheap: { build: "test/b" } } })
      expect(definitions).toEqual([])
      expect(yield* hooks.has("session", "experimental.model.resolve")).toBe(false)
    }),
  )

  it.effect("overrides a primary resolve for an agent named in the active preset", () =>
    Effect.gen(function* () {
      const { run, resolve } = yield* setup({ overrides: "presets", presets: { cheap: { build: "test/b" } } })
      yield* run("cheap")
      expect(yield* resolve({})).toEqual(model("b"))
      // Auxiliary work keeps the selected model.
      expect(yield* resolve({ kind: "title" })).toEqual(model("a"))
      // An agent the preset does not name keeps its configured model.
      expect(yield* resolve({ agent: "plan" })).toEqual(model("a"))
    }),
  )

  it.effect("lists the presets, rejects an unknown name and clears with off", () =>
    Effect.gen(function* () {
      const { run, resolve, synthetic } = yield* setup({
        overrides: "presets",
        presets: { cheap: { build: "test/b" }, strong: { build: "test/c" } },
      })
      yield* run("")
      expect(synthetic.at(-1)).toContain("active: none")
      expect(synthetic.at(-1)).toContain("`cheap`")
      expect(synthetic.at(-1)).toContain("`strong`")

      yield* run("cheap")
      expect(synthetic.at(-1)).toContain("active: cheap")
      expect(synthetic.at(-1)).toContain("`build` → `test/b`")
      expect(yield* resolve({})).toEqual(model("b"))

      // An unknown name reports the available ones and leaves the active preset alone.
      yield* run("missing")
      expect(synthetic.at(-1)).toContain("No preset named `missing`")
      expect(synthetic.at(-1)).toContain("`cheap`, `strong`")
      expect(yield* resolve({})).toEqual(model("b"))

      yield* run("off")
      expect(synthetic.at(-1)).toContain("Cleared")
      expect(yield* resolve({})).toEqual(model("a"))
    }),
  )
})

describe("preset apply", () => {
  test("returns the preset model for a listed agent and undefined for an unlisted one", () => {
    const presets = decodePresets({ cheap: { build: "test/b", explore: "test/c#low" } })
    expect(PresetsPlugin.apply(presets["cheap"], Agent.ID.make("build"), model("a"))).toEqual(model("b"))
    expect(PresetsPlugin.apply(presets["cheap"], Agent.ID.make("explore"), model("a"))).toEqual(
      Model.Ref.make({
        providerID: Provider.ID.make("test"),
        id: Model.ID.make("c"),
        variant: Model.VariantID.make("low"),
      }),
    )
    expect(PresetsPlugin.apply(presets["cheap"], Agent.ID.make("plan"), model("a"))).toBeUndefined()
    expect(PresetsPlugin.apply(undefined, Agent.ID.make("build"), model("a"))).toBeUndefined()
  })

  test("leaves a request that already uses the preset model alone", () => {
    const presets = decodePresets({ cheap: { build: "test/b" } })
    expect(PresetsPlugin.apply(presets["cheap"], Agent.ID.make("build"), model("b"))).toBeUndefined()
  })
})
