import { expect } from "bun:test"
import { Agent } from "@opencode/core/agent"
import { Config } from "@opencode/core/config"
import { Flag } from "@opencode/core/flag"
import { FallbackPlugin } from "@opencode/core/plugin/fallback"
import { Plugin } from "@opencode/core/plugin"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { PluginHost } from "@opencode/core/plugin/host"
import { SetupPlugin } from "@opencode/core/plugin/setup"
import { Provider } from "@opencode/core/provider"
import { Session } from "@opencode/core/session"
import type { SessionHooks } from "@opencode/plugin/effect/session"
import { Model } from "@opencode/schema/model"
import { Effect, Option } from "effect"
import { testEffect } from "../lib/effect"
import { PluginTestLayer } from "./fixture"

const it = testEffect(PluginTestLayer)

const model = (id: string) => Model.Ref.make({ providerID: Provider.ID.make("test"), id: Model.ID.make(id) })

const sessionID = (id: string) => Session.ID.make(`ses_fallback_${id}`)

const retry = (input: {
  sessionID: Session.ID
  agent?: string
  attempt?: number
  id?: string
}): SessionHooks["retry"] => ({
  sessionID: input.sessionID,
  agent: Agent.ID.make(input.agent ?? "build"),
  model: model(input.id ?? "a"),
  error: { type: "api", message: "provider failed" },
  attempt: input.attempt ?? 2,
  decision: { retry: true, delay: 1000 },
})

const resolve = (input: {
  sessionID: Session.ID
  kind?: SessionHooks["experimental.model.resolve"]["kind"]
  id?: string
}): SessionHooks["experimental.model.resolve"] => ({
  sessionID: input.sessionID,
  agent: Agent.ID.make("build"),
  kind: input.kind ?? "primary",
  model: model(input.id ?? "a"),
})

const setup = Effect.fnUntraced(function* (overrides: string, chain?: readonly string[]) {
  const agents = yield* Agent.Service
  const hooks = yield* PluginHooks.Service
  const plugins = yield* Plugin.Service
  yield* agents.transform((editor) => {
    editor.update(Agent.ID.make("build"), (agent) => {
      agent.mode = "primary"
    })
    // The title agent is the auxiliary work the fallback must leave alone.
    editor.update(Agent.ID.make("title"), (agent) => {
      agent.mode = "primary"
      agent.hidden = true
    })
  })
  const document = chain === undefined ? undefined : Config.parseInline(JSON.stringify({ fallback: chain }))
  const entries = document === undefined ? [] : [Option.getOrThrow(document)]
  const ctx = yield* PluginHost.make(plugins, "test")
  yield* FallbackPlugin.Plugin.effect(ctx).pipe(Effect.provide(Flag.testLayer(entries, { overrides })))
  return { hooks }
})

it.effect("does not register the fallback hooks when model_fallback is off", () =>
  Effect.gen(function* () {
    const { hooks } = yield* setup("-model_fallback", ["test/b"])
    expect(yield* hooks.has("session", "retry")).toBe(false)
    expect(yield* hooks.has("session", "experimental.model.resolve")).toBe(false)
    expect(yield* hooks.has("session", "experimental.idle")).toBe(false)
  }),
)

it.effect("does not register the fallback hooks for an undefined or empty chain", () =>
  Effect.gen(function* () {
    for (const chain of [undefined, []]) {
      const { hooks } = yield* setup("model_fallback", chain)
      expect(yield* hooks.has("session", "retry")).toBe(false)
      expect(yield* hooks.has("session", "experimental.model.resolve")).toBe(false)
      expect(yield* hooks.has("session", "experimental.idle")).toBe(false)
    }
  }),
)

it.effect("ignores a retry on a hidden agent", () =>
  Effect.gen(function* () {
    const { hooks } = yield* setup("model_fallback", ["test/b"])
    const id = sessionID("hidden")
    yield* hooks.trigger("session", "retry", retry({ sessionID: id, agent: "title" }))
    const event = resolve({ sessionID: id })
    yield* hooks.trigger("session", "experimental.model.resolve", event)
    expect(event.model).toEqual(model("a"))
  }),
)

it.effect("escalates the next primary resolve after a repeated retry", () =>
  Effect.gen(function* () {
    const { hooks } = yield* setup("model_fallback", ["test/b"])
    const id = sessionID("escalate")
    const first = retry({ sessionID: id, attempt: 1 })
    yield* hooks.trigger("session", "retry", first)
    const unchanged = resolve({ sessionID: id })
    yield* hooks.trigger("session", "experimental.model.resolve", unchanged)
    expect(unchanged.model).toEqual(model("a"))
    expect(first.decision).toEqual({ retry: true, delay: 1000 })

    const second = retry({ sessionID: id, attempt: 2 })
    yield* hooks.trigger("session", "retry", second)
    const changed = resolve({ sessionID: id })
    yield* hooks.trigger("session", "experimental.model.resolve", changed)
    expect(changed.model).toEqual(model("b"))
    expect(second.decision).toEqual({ retry: true, delay: 1000 })
  }),
)

it.effect("keeps a single-entry chain at its only candidate even on further retries", () =>
  Effect.gen(function* () {
    const { hooks } = yield* setup("model_fallback", ["test/b"])
    const id = sessionID("single")
    const nextModel = Effect.fnUntraced(function* () {
      const event = resolve({ sessionID: id })
      yield* hooks.trigger("session", "experimental.model.resolve", event)
      return event.model
    })

    yield* hooks.trigger("session", "retry", retry({ sessionID: id, attempt: 2 }))
    expect(yield* nextModel()).toEqual(model("b"))
    yield* hooks.trigger("session", "retry", retry({ sessionID: id, attempt: 2 }))
    expect(yield* nextModel()).toEqual(model("b"))
  }),
)

it.effect("walks a three-entry chain on successive repeated retries", () =>
  Effect.gen(function* () {
    const { hooks } = yield* setup("model_fallback", ["test/b", "test/c", "test/d"])
    const id = sessionID("three")
    const escalate = (attempt: number) => hooks.trigger("session", "retry", retry({ sessionID: id, attempt }))
    const nextModel = Effect.fnUntraced(function* () {
      const event = resolve({ sessionID: id })
      yield* hooks.trigger("session", "experimental.model.resolve", event)
      return event.model
    })

    yield* escalate(2)
    expect(yield* nextModel()).toEqual(model("b"))
    // The runner passes the Session's model, not the previous fallback, so the chain must be indexed, not stepped.
    yield* escalate(2)
    expect(yield* nextModel()).toEqual(model("c"))
    yield* escalate(2)
    expect(yield* nextModel()).toEqual(model("d"))
    yield* escalate(2)
    expect(yield* nextModel()).toEqual(model("d"))
  }),
)

it.effect("skips entries matching the current model and removes duplicate candidates", () =>
  Effect.gen(function* () {
    const { hooks } = yield* setup("model_fallback", ["test/a", "test/b", "test/b", "test/c"])
    const id = sessionID("dedupe")
    const nextModel = Effect.fnUntraced(function* () {
      const event = resolve({ sessionID: id, id: "a" })
      yield* hooks.trigger("session", "experimental.model.resolve", event)
      return event.model
    })

    yield* hooks.trigger("session", "retry", retry({ sessionID: id, attempt: 2 }))
    expect(yield* nextModel()).toEqual(model("b"))
    yield* hooks.trigger("session", "retry", retry({ sessionID: id, attempt: 2 }))
    expect(yield* nextModel()).toEqual(model("c"))
    yield* hooks.trigger("session", "retry", retry({ sessionID: id, attempt: 2 }))
    expect(yield* nextModel()).toEqual(model("c"))
  }),
)

it.effect("leaves the current model alone when the only candidate repeats it", () =>
  Effect.gen(function* () {
    const { hooks } = yield* setup("model_fallback", ["test/a"])
    const id = sessionID("same")
    yield* hooks.trigger("session", "retry", retry({ sessionID: id, attempt: 2 }))
    const event = resolve({ sessionID: id, id: "a" })
    yield* hooks.trigger("session", "experimental.model.resolve", event)
    expect(event.model).toEqual(model("a"))
  }),
)

it.effect("never changes an auxiliary resolve and keeps the escalation for the next primary one", () =>
  Effect.gen(function* () {
    const { hooks } = yield* setup("model_fallback", ["test/b"])
    const id = sessionID("auxiliary")
    yield* hooks.trigger("session", "retry", retry({ sessionID: id }))
    const auxiliary = resolve({ sessionID: id, kind: "title" })
    yield* hooks.trigger("session", "experimental.model.resolve", auxiliary)
    expect(auxiliary.model).toEqual(model("a"))

    const primary = resolve({ sessionID: id })
    yield* hooks.trigger("session", "experimental.model.resolve", primary)
    expect(primary.model).toEqual(model("b"))
  }),
)

it.effect("resets the escalation when the session goes idle", () =>
  Effect.gen(function* () {
    const { hooks } = yield* setup("model_fallback", ["test/b"])
    const id = sessionID("idle")
    yield* hooks.trigger("session", "retry", retry({ sessionID: id }))
    yield* hooks.trigger("session", "experimental.idle", { sessionID: id, background: [] })
    const event = resolve({ sessionID: id })
    yield* hooks.trigger("session", "experimental.model.resolve", event)
    expect(event.model).toEqual(model("a"))
  }),
)

it.effect("resolves the fallback chain generated by setup", () =>
  Effect.gen(function* () {
    const plan = SetupPlugin.plan(
      [
        { providerID: "test", id: "small", name: "Small", cost: 1 },
        { providerID: "test", id: "big", name: "Big", cost: 30 },
        { providerID: "test", id: "mid", name: "Mid", cost: 10 },
      ],
      "test",
    )
    expect(plan.fallback).toEqual(["test/big", "test/mid"])
    const { hooks } = yield* setup("model_fallback", plan.fallback)
    const id = sessionID("setup")
    yield* hooks.trigger("session", "retry", retry({ sessionID: id, attempt: 2 }))
    const event = resolve({ sessionID: id, id: "small" })
    yield* hooks.trigger("session", "experimental.model.resolve", event)
    expect(event.model).toEqual(model("big"))
  }),
)
