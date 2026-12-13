import { expect, test } from "bun:test"
import { Agent } from "@opencode/core/agent"
import { Config } from "@opencode/core/config"
import { Flag } from "@opencode/core/flag"
import { FallbackPlugin } from "@opencode/core/plugin/fallback"
import { Plugin } from "@opencode/core/plugin"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { PluginHost } from "@opencode/core/plugin/host"
import { Provider } from "@opencode/core/provider"
import { Session } from "@opencode/core/session"
import type { SessionHooks } from "@opencode/plugin/effect/session"
import { Model } from "@opencode/schema/model"
import { Effect, Option } from "effect"
import { testEffect } from "../lib/effect"
import { PluginTestLayer } from "./fixture"

const it = testEffect(PluginTestLayer)

const model = (id: string) =>
  Model.Ref.make({ providerID: Provider.ID.make("test"), id: Model.ID.make(id) })

const retry = (input: { sessionID: Session.ID; id: string }): SessionHooks["retry"] => ({
  sessionID: input.sessionID,
  agent: Agent.ID.make("build"),
  model: model(input.id),
  error: { type: "api", message: "provider failed" },
  attempt: 2,
  decision: { retry: true, delay: 1000 },
})

const setup = Effect.fnUntraced(function* (overrides: string, chain?: readonly string[]) {
  const hooks = yield* PluginHooks.Service
  const plugins = yield* Plugin.Service
  const document = chain === undefined ? undefined : Config.parseInline(JSON.stringify({ fallback: chain }))
  const entries = document === undefined ? [] : [Option.getOrThrow(document)]
  const ctx = yield* PluginHost.make(plugins, "test")
  yield* FallbackPlugin.Plugin.effect(ctx).pipe(Effect.provide(Flag.testLayer(entries, { overrides })))
  return { hooks, ctx }
})

it.effect("does not register the retry hook when model_fallback is off", () =>
  Effect.gen(function* () {
    const { hooks } = yield* setup("-model_fallback", ["test/a", "test/b"])
    expect(yield* hooks.has("session", "retry")).toBe(false)
  }),
)

it.effect("switches to the next model in the chain on a repeated retry", () =>
  Effect.gen(function* () {
    const { hooks, ctx } = yield* setup("model_fallback", ["test/a", "test/b"])
    const session = yield* ctx.session.create({ agent: Agent.ID.make("build"), model: model("a") })
    const event = retry({ sessionID: session.id, id: "a" })
    yield* hooks.trigger("session", "retry", event)
    expect((yield* ctx.session.get({ sessionID: session.id }))?.model).toMatchObject(model("b"))
    expect(event.decision).toEqual({ retry: true, delay: 1000 })
  }),
)

it.effect("stays on the last model in the chain", () =>
  Effect.gen(function* () {
    const { hooks, ctx } = yield* setup("model_fallback", ["test/a", "test/b"])
    const session = yield* ctx.session.create({ agent: Agent.ID.make("build"), model: model("b") })
    const event = retry({ sessionID: session.id, id: "b" })
    yield* hooks.trigger("session", "retry", event)
    expect((yield* ctx.session.get({ sessionID: session.id }))?.model).toMatchObject(model("b"))
  }),
)

test("next picks the first entry for a model that is not in the chain", () => {
  const chain = [
    { providerID: Provider.ID.make("test"), model: Model.ID.make("a") },
    { providerID: Provider.ID.make("test"), model: Model.ID.make("b") },
  ]
  expect(FallbackPlugin.next(chain, model("unlisted"))).toEqual(model("a"))
})

test("next returns undefined for the last entry", () => {
  const chain = [{ providerID: Provider.ID.make("test"), model: Model.ID.make("a") }]
  expect(FallbackPlugin.next(chain, model("a"))).toBeUndefined()
})
