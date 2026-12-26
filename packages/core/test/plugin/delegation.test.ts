import { expect } from "bun:test"
import { SystemPart } from "@opencode/ai/effect"
import { Agent } from "@opencode/core/agent"
import { Config } from "@opencode/core/config"
import { Flag } from "@opencode/core/flag"
import { DelegationPlugin } from "@opencode/core/plugin/delegation"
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
import { withLiveFlags } from "./live-flags"

const it = testEffect(PluginTestLayer)

const context = (agent: string): SessionHooks["context"] => ({
  sessionID: Session.ID.make("ses_delegation"),
  agent: Agent.ID.make(agent),
  model: Model.Ref.make({ providerID: Provider.ID.make("test"), id: Model.ID.make("test") }),
  system: [SystemPart.make("Agent prompt")],
  messages: [],
  tools: {},
  options: {},
})

const setup = Effect.fnUntraced(function* (overrides: string) {
  const agents = yield* Agent.Service
  const hooks = yield* PluginHooks.Service
  const plugins = yield* Plugin.Service
  yield* agents.transform((editor) => {
    editor.update(Agent.ID.make("primary"), (agent) => {
      agent.mode = "primary"
    })
    editor.update(Agent.ID.make("explore"), (agent) => {
      agent.mode = "subagent"
    })
  })
  yield* DelegationPlugin.Plugin.effect(yield* PluginHost.make(plugins, "test")).pipe(
    Effect.provide(Flag.testLayer([], { overrides })),
  )
  return hooks
})

it.effect("injects the delegation policy for a primary agent", () =>
  Effect.gen(function* () {
    const hooks = yield* setup("agent_roster")
    const event = context("primary")
    yield* hooks.trigger("session", "context", event)
    expect(event.system.map((part) => part.text).filter((text) => text.includes("<delegation>"))).toHaveLength(1)
  }),
)

it.effect("does not inject the delegation policy for a subagent", () =>
  Effect.gen(function* () {
    const hooks = yield* setup("agent_roster")
    const event = context("explore")
    yield* hooks.trigger("session", "context", event)
    expect(event.system).toEqual([SystemPart.make("Agent prompt")])
  }),
)

it.effect("injects the base delegation policy when agent_roster is off", () =>
  Effect.gen(function* () {
    const hooks = yield* setup("-agent_roster")
    const event = context("primary")
    yield* hooks.trigger("session", "context", event)
    const policy = event.system.map((part) => part.text).join("\n")
    expect(policy).toContain("<delegation>")
    expect(policy).toContain("explore")
    expect(policy).toContain("librarian")
    expect(policy).toContain("Review your own changes critically before calling work done.")
    expect(policy).not.toContain("Always delegate review")
    for (const role of ["reviewer", "security", "designer", "observer", "translator"]) expect(policy).not.toContain(role)
  }),
)

it.effect("injects candidate models for a primary agent when all flags are off", () =>
  Effect.gen(function* () {
    const agents = yield* Agent.Service
    const hooks = yield* PluginHooks.Service
    const plugins = yield* Plugin.Service
    yield* agents.transform((editor) => {
      editor.update(Agent.ID.make("primary"), (agent) => {
        agent.mode = "primary"
      })
      editor.update(Agent.ID.make("explore"), (agent) => {
        agent.mode = "subagent"
        agent.models = [Model.Ref.make({ providerID: Provider.ID.make("openai"), id: Model.ID.make("gpt-5") })]
        agent.selection = "ordered"
      })
    })
    yield* DelegationPlugin.Plugin.effect(yield* PluginHost.make(plugins, "test")).pipe(
      Effect.provide(Flag.testLayer([], { overrides: "-agent_roster" })),
    )
    const event = context("primary")
    yield* hooks.trigger("session", "context", event)
    const policy = event.system.map((part) => part.text).join("\n")
    expect(policy).toContain("<delegation>")
    expect(policy).toContain("<model-candidates>")
    expect(policy).toContain("- explore: openai/gpt-5 (selection: ordered)")
  }),
)

it.effect("enables the delegation policy after a config update without rebuilding the plugin", () =>
  withLiveFlags([], {}, ({ setEntries }) =>
    Effect.gen(function* () {
      const agents = yield* Agent.Service
      const hooks = yield* PluginHooks.Service
      const plugins = yield* Plugin.Service
      yield* agents.transform((editor) => {
        editor.update(Agent.ID.make("primary"), (agent) => {
          agent.mode = "primary"
        })
      })
      yield* DelegationPlugin.Plugin.effect(yield* PluginHost.make(plugins, "test"))
      const before = context("primary")
      yield* hooks.trigger("session", "context", before)
      const beforePolicy = before.system.map((part) => part.text).join("\n")
      expect(beforePolicy).toContain("<delegation>")
      expect(beforePolicy).toContain("explore")
      expect(beforePolicy).toContain("librarian")
      expect(beforePolicy).not.toContain("reviewer")
      expect(beforePolicy).toContain("Review your own changes critically before calling work done.")
      const document = Config.parseInline(JSON.stringify({ experimental: { agent_roster: true } }))
      yield* setEntries([Option.getOrThrow(document)])
      const after = context("primary")
      yield* hooks.trigger("session", "context", after)
      expect(after.system.map((part) => part.text).filter((text) => text.includes("<delegation>"))).toHaveLength(1)
      const afterPolicy = after.system.map((part) => part.text).join("\n")
      expect(afterPolicy).toContain("reviewer")
      expect(afterPolicy).toContain("Always delegate review. Do not grade work you wrote yourself.")
    }),
  ),
)

it.effect("states efficiency rules for subagents and tool use", () =>
  Effect.gen(function* () {
    const hooks = yield* setup("agent_roster")
    const event = context("primary")
    yield* hooks.trigger("session", "context", event)
    const policy = event.system.map((part) => part.text).join("\n")
    expect(policy).toContain("Prefer grep/glob/read tools over shell grep/cat/sed/find")
    expect(policy).toContain("Pass workdir instead of cd")
    expect(policy).toContain("Minimize steps and cost while keeping high efficiency and accuracy")
    expect(policy).toContain("No repeated exports or whole-repo checks; run narrow checks once to verify")
    expect(policy).toContain("whole-repo sweeps")
    expect(policy).toContain("Stop when the request is answered and return a concise report")
    expect(policy).toContain("Do not duplicate an active child or a task the scheduler already dispatches")
    expect(policy).toContain("Check the targeted diff or test once")
  }),
)

it.effect("states numeric thresholds for reading and tool calls", () =>
  Effect.gen(function* () {
    const hooks = yield* setup("agent_roster")
    const event = context("primary")
    yield* hooks.trigger("session", "context", event)
    const policy = event.system.map((part) => part.text).join("\n")
    expect(policy).toContain("<delegation>")
    expect(policy).toContain("3 or more files")
    expect(policy).toContain("more than 4 tool calls")
    expect(policy).toContain("DONE:")
    expect(policy).toContain("NEED MORE:")
    expect(policy).toContain("ESCALATE:")
  }),
)

it.effect("routes each task to the most specific subagent before general", () =>
  Effect.gen(function* () {
    const hooks = yield* setup("agent_roster")
    const event = context("primary")
    yield* hooks.trigger("session", "context", event)
    const policy = event.system.map((part) => part.text).join("\n")
    expect(policy).toContain("Choosing an agent:")
    expect(policy).toContain("most specific available subagent")
    expect(policy).toContain("Reserve general for multi-step implementation")
    expect(policy).toContain("Choose the agent first, then its model")
    expect(policy).toContain("Always delegate review. Do not grade work you wrote yourself.")
    for (const role of [
      "explore",
      "librarian",
      "reviewer",
      "security",
      "designer",
      "observer",
      "translator",
    ])
      expect(policy).toContain(role)
    expect(policy).not.toContain("architect")
  }),
)
