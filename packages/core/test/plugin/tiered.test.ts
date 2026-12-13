import { expect } from "bun:test"
import { Agent } from "@opencode/core/agent"
import { Flag } from "@opencode/core/flag"
import { Model } from "@opencode/core/model"
import { Plugin } from "@opencode/core/plugin"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { PluginHost } from "@opencode/core/plugin/host"
import { TieredPlugin } from "@opencode/core/plugin/tiered"
import { Provider } from "@opencode/core/provider"
import { Session } from "@opencode/core/session"
import type { SessionHooks } from "@opencode/plugin/effect/session"
import { Effect, Layer } from "effect"
import { testEffect } from "../lib/effect"
import { makePluginTestLayer } from "./fixture"

const providerID = Provider.ID.make("test")

const sessionID = Session.ID.make("ses_tiered")

const model = (id: string) => Model.Ref.make({ providerID, id: Model.ID.make(id) })

/** Replaces the catalog with a fixed small model, so the plugin's choice is all the test observes. */
const tieredLayer = (small: Model.Interface["small"]) =>
  makePluginTestLayer(undefined, undefined, [
    Model.node.replace(
      Layer.succeed(
        Model.Service,
        Model.Service.of({
          get: () => Effect.die("unused model.get"),
          all: () => Effect.die("unused model.all"),
          available: () => Effect.die("unused model.available"),
          default: () => Effect.die("unused model.default"),
          small,
          transform: () => Effect.die("unused model.transform"),
          reload: () => Effect.die("unused model.reload"),
        }),
      ),
    ),
  ])

const it = testEffect(tieredLayer((id) => Effect.succeed(Model.Info.default(id, Model.ID.make("small")))))
const itWithoutSmall = testEffect(tieredLayer(() => Effect.succeed(undefined)))
// A cheap agent must never reach the catalog on these paths, so asking dies.
const itUnconsulted = testEffect(tieredLayer(() => Effect.die("unexpected model.small")))

const setup = Effect.fnUntraced(function* (overrides: string) {
  const agents = yield* Agent.Service
  const hooks = yield* PluginHooks.Service
  const plugins = yield* Plugin.Service
  yield* agents.transform((editor) => {
    for (const id of ["build", "general", "explore", "librarian", "observer"]) {
      editor.update(Agent.ID.make(id), (agent) => {
        agent.mode = id === "explore" || id === "librarian" || id === "observer" ? "subagent" : "primary"
      })
    }
  })
  yield* TieredPlugin.Plugin.effect(yield* PluginHost.make(plugins, "test")).pipe(
    Effect.provide(Flag.testLayer([], { overrides })),
  )
  const resolve = (input: {
    readonly kind?: SessionHooks["experimental.model.resolve"]["kind"]
    readonly agent?: string
  }) =>
    Effect.gen(function* () {
      const event: SessionHooks["experimental.model.resolve"] = {
        sessionID,
        agent: Agent.ID.make(input.agent ?? "build"),
        kind: input.kind ?? "primary",
        model: model("a"),
      }
      yield* hooks.trigger("session", "experimental.model.resolve", event)
      return event.model
    })
  return { agents, hooks, resolve }
})

it.effect("registers no resolve hook when agent_roster is off", () =>
  Effect.gen(function* () {
    const { hooks } = yield* setup("-agent_roster")
    expect(yield* hooks.has("session", "experimental.model.resolve")).toBe(false)
  }),
)

it.effect("uses the session provider's small model for explore", () =>
  Effect.gen(function* () {
    const { resolve } = yield* setup("agent_roster")
    expect(yield* resolve({ agent: "explore" })).toEqual(model("small"))
  }),
)

it.effect("uses the session provider's small model for librarian and observer", () =>
  Effect.gen(function* () {
    const { resolve } = yield* setup("agent_roster")
    expect(yield* resolve({ agent: "librarian" })).toEqual(model("small"))
    expect(yield* resolve({ agent: "observer" })).toEqual(model("small"))
  }),
)

itUnconsulted.effect("leaves general and build on their own model", () =>
  Effect.gen(function* () {
    const { resolve } = yield* setup("agent_roster")
    expect(yield* resolve({ agent: "general" })).toEqual(model("a"))
    expect(yield* resolve({ agent: "build" })).toEqual(model("a"))
  }),
)

itUnconsulted.effect("leaves an agent that names its own model alone", () =>
  Effect.gen(function* () {
    const { agents, resolve } = yield* setup("agent_roster")
    yield* agents.transform((editor) => {
      editor.update(Agent.ID.make("explore"), (agent) => {
        agent.model = model("pinned")
      })
    })
    expect(yield* resolve({ agent: "explore" })).toEqual(model("a"))
  }),
)

itWithoutSmall.effect("keeps the selected model when the provider has no small model", () =>
  Effect.gen(function* () {
    const { resolve } = yield* setup("agent_roster")
    expect(yield* resolve({ agent: "explore" })).toEqual(model("a"))
  }),
)
