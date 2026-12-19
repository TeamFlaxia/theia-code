import { expect } from "bun:test"
import { SystemPart } from "@opencode/ai/effect"
import { Agent } from "@opencode/core/agent"
import { Config } from "@opencode/core/config"
import { Flag } from "@opencode/core/flag"
import { KV } from "@opencode/core/kv"
import { Plugin } from "@opencode/core/plugin"
import { GoalPlugin } from "@opencode/core/plugin/goal"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { PluginHost } from "@opencode/core/plugin/host"
import { OrchestrationPlugin } from "@opencode/core/plugin/orchestration"
import { Provider } from "@opencode/core/provider"
import { Session } from "@opencode/core/session"
import { SessionContext } from "@opencode/core/session/context"
import type { SessionHooks } from "@opencode/plugin/effect/session"
import { Model } from "@opencode/schema/model"
import { SessionMessage } from "@opencode/schema/session-message"
import { Effect, Option } from "effect"
import { testEffect } from "../lib/effect"
import { PluginTestLayer } from "./fixture"
import { withLiveFlags } from "./live-flags"

const it = testEffect(PluginTestLayer)

const sessionID = Session.ID.make("ses_orchestration")

const prompt = (text: string): SessionHooks["prompt"] => ({
  sessionID,
  messageID: SessionMessage.ID.make("msg_orchestration"),
  prompt: { text },
  delivery: "steer",
})

const context = (): SessionHooks["context"] => ({
  sessionID,
  agent: Agent.ID.make("primary"),
  model: Model.Ref.make({ providerID: Provider.ID.make("test"), id: Model.ID.make("test") }),
  system: [SystemPart.make("Agent prompt")],
  messages: [],
  tools: {},
  options: {},
})

const idle = (): SessionHooks["experimental.idle"] => ({ sessionID, background: [] })

const setup = Effect.fnUntraced(function* (overrides: string) {
  const hooks = yield* PluginHooks.Service
  const plugins = yield* Plugin.Service
  yield* OrchestrationPlugin.Plugin.effect(yield* PluginHost.make(plugins, "test")).pipe(
    Effect.provide(Flag.testLayer([], { overrides })),
  )
  return hooks
})

const orchestrationParts = (event: SessionHooks["context"]) =>
  event.system.map((part) => part.text).filter((text) => text.includes("<orchestration>"))

it.effect("strips a leading ultrawork keyword without changing the system prompt", () =>
  Effect.gen(function* () {
    const hooks = yield* setup("orchestration_keyword")
    const event = prompt("ultrawork fix the bug")
    yield* hooks.trigger("session", "prompt", event)
    expect(event.prompt.text).toBe("fix the bug")
    const request = context()
    yield* hooks.trigger("session", "context", request)
    expect(orchestrationParts(request)).toHaveLength(0)
    expect(request.system).toEqual([SystemPart.make("Agent prompt")])
  }),
)

it.effect("strips a leading ulw keyword and injects the directive into context only", () =>
  Effect.gen(function* () {
    const hooks = yield* setup("orchestration_keyword")
    const event = prompt("ulw: do it")
    yield* hooks.trigger("session", "prompt", event)
    expect(event.prompt.text).toBe("do it")
    const request = context()
    yield* hooks.trigger("session", "context", request)
    expect(orchestrationParts(request)).toHaveLength(0)
  }),
)

it.effect("recognizes the keyword case-insensitively", () =>
  Effect.gen(function* () {
    const hooks = yield* setup("orchestration_keyword")
    const event = prompt("UltraWork do it")
    yield* hooks.trigger("session", "prompt", event)
    expect(event.prompt.text).toBe("do it")
    const request = context()
    yield* hooks.trigger("session", "context", request)
    expect(orchestrationParts(request)).toHaveLength(0)
  }),
)

it.effect("leaves a non-leading mention untouched and injects nothing", () =>
  Effect.gen(function* () {
    const hooks = yield* setup("orchestration_keyword")
    const event = prompt("explain ultrawork")
    yield* hooks.trigger("session", "prompt", event)
    expect(event.prompt.text).toBe("explain ultrawork")
    const request = context()
    yield* hooks.trigger("session", "context", request)
    expect(orchestrationParts(request)).toHaveLength(0)
  }),
)

it.effect("leaves a keyword-only prompt untouched and injects nothing", () =>
  Effect.gen(function* () {
    const hooks = yield* setup("orchestration_keyword")
    const event = prompt("ultrawork")
    yield* hooks.trigger("session", "prompt", event)
    expect(event.prompt.text).toBe("ultrawork")
    const request = context()
    yield* hooks.trigger("session", "context", request)
    expect(orchestrationParts(request)).toHaveLength(0)
  }),
)

it.effect("leaves the system prompt untouched after the session goes idle", () =>
  Effect.gen(function* () {
    const hooks = yield* setup("orchestration_keyword")
    const event = prompt("ultrawork fix the bug")
    yield* hooks.trigger("session", "prompt", event)
    yield* hooks.trigger("session", "experimental.idle", idle())
    const request = context()
    yield* hooks.trigger("session", "context", request)
    expect(request.system).toEqual([SystemPart.make("Agent prompt")])
  }),
)

it.effect("does nothing when orchestration_keyword is off", () =>
  Effect.gen(function* () {
    const hooks = yield* setup("-orchestration_keyword")
    const event = prompt("ultrawork fix the bug")
    yield* hooks.trigger("session", "prompt", event)
    expect(event.prompt.text).toBe("ultrawork fix the bug")
    const request = context()
    yield* hooks.trigger("session", "context", request)
    expect(request.system).toEqual([SystemPart.make("Agent prompt")])
  }),
)

it.effect("enables the keyword after a config update without rebuilding the plugin", () =>
  withLiveFlags([], {}, ({ setEntries }) =>
    Effect.gen(function* () {
      const hooks = yield* PluginHooks.Service
      const plugins = yield* Plugin.Service
      yield* OrchestrationPlugin.Plugin.effect(yield* PluginHost.make(plugins, "test"))
      const before = prompt("ultrawork fix the bug")
      yield* hooks.trigger("session", "prompt", before)
      expect(before.prompt.text).toBe("ultrawork fix the bug")
      const document = Config.parseInline(JSON.stringify({ experimental: { orchestration_keyword: true } }))
      yield* setEntries([Option.getOrThrow(document)])
      const after = prompt("ultrawork fix the bug")
      yield* hooks.trigger("session", "prompt", after)
      expect(after.prompt.text).toBe("fix the bug")
      const request = context()
      yield* hooks.trigger("session", "context", request)
      expect(orchestrationParts(request)).toHaveLength(0)
      expect(request.system).toEqual([SystemPart.make("Agent prompt")])
    }),
  ),
)

it.effect("does not arm an orchestration goal when orchestration_keyword is off", () =>
  Effect.gen(function* () {
    const hooks = yield* PluginHooks.Service
    const plugins = yield* Plugin.Service
    yield* GoalPlugin.Plugin.effect(yield* PluginHost.make(plugins, GoalPlugin.Plugin.id)).pipe(
      Effect.provide(Flag.testLayer([], { overrides: "-orchestration_keyword" })),
      Effect.provideService(SessionContext.Service, { replay: () => Effect.succeed([]) } as never),
    )
    const event = prompt("ultrawork fix the bug")
    yield* hooks.trigger("session", "prompt", event)
    const storage = PluginHost.storage(yield* KV.Service, GoalPlugin.Plugin.id)
    expect(yield* storage.get(`session:${sessionID}`)).toBeUndefined()
    expect(yield* storage.get(`taskrun:${sessionID}`)).toBeUndefined()
  }),
)
