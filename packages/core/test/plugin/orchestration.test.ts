import { expect } from "bun:test"
import { Flag } from "@opencode/core/flag"
import { Plugin } from "@opencode/core/plugin"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { PluginHost } from "@opencode/core/plugin/host"
import { OrchestrationPlugin } from "@opencode/core/plugin/orchestration"
import { Session } from "@opencode/core/session"
import type { SessionHooks } from "@opencode/plugin/effect/session"
import { SessionMessage } from "@opencode/schema/session-message"
import { Effect } from "effect"
import { testEffect } from "../lib/effect"
import { PluginTestLayer } from "./fixture"

const it = testEffect(PluginTestLayer)

const prompt = (text: string): SessionHooks["prompt"] => ({
  sessionID: Session.ID.make("ses_orchestration"),
  messageID: SessionMessage.ID.make("msg_orchestration"),
  prompt: { text },
  delivery: "steer",
})

const setup = Effect.fnUntraced(function* (overrides: string) {
  const hooks = yield* PluginHooks.Service
  const plugins = yield* Plugin.Service
  yield* OrchestrationPlugin.Plugin.effect(yield* PluginHost.make(plugins, "test")).pipe(
    Effect.provide(Flag.testLayer([], { overrides })),
  )
  return hooks
})

it.effect("prepends the orchestration directive for a leading ultrawork keyword", () =>
  Effect.gen(function* () {
    const hooks = yield* setup("orchestration_keyword")
    const event = prompt("ultrawork fix the bug")
    yield* hooks.trigger("session", "prompt", event)
    expect(event.prompt.text.startsWith("<orchestration>")).toBe(true)
    expect(event.prompt.text).toContain("fix the bug")
    expect(event.prompt.text).not.toContain("ultrawork")
  }),
)

it.effect("prepends the orchestration directive for a leading ulw keyword", () =>
  Effect.gen(function* () {
    const hooks = yield* setup("orchestration_keyword")
    const event = prompt("ulw: do it")
    yield* hooks.trigger("session", "prompt", event)
    expect(event.prompt.text.startsWith("<orchestration>")).toBe(true)
    expect(event.prompt.text).toContain("do it")
    expect(event.prompt.text).not.toContain("ulw")
  }),
)

it.effect("recognizes the keyword case-insensitively", () =>
  Effect.gen(function* () {
    const hooks = yield* setup("orchestration_keyword")
    const event = prompt("UltraWork do it")
    yield* hooks.trigger("session", "prompt", event)
    expect(event.prompt.text.startsWith("<orchestration>")).toBe(true)
    expect(event.prompt.text).toContain("do it")
    expect(event.prompt.text).not.toContain("UltraWork")
  }),
)

it.effect("leaves a non-leading mention untouched", () =>
  Effect.gen(function* () {
    const hooks = yield* setup("orchestration_keyword")
    const event = prompt("explain ultrawork")
    yield* hooks.trigger("session", "prompt", event)
    expect(event.prompt.text).toBe("explain ultrawork")
  }),
)

it.effect("does nothing when orchestration_keyword is off", () =>
  Effect.gen(function* () {
    const hooks = yield* setup("-orchestration_keyword")
    const event = prompt("ultrawork fix the bug")
    yield* hooks.trigger("session", "prompt", event)
    expect(event.prompt.text).toBe("ultrawork fix the bug")
  }),
)
