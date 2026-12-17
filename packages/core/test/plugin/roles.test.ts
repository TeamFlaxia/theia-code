import { expect, test } from "bun:test"
import { Agent } from "@opencode/core/agent"
import { Config } from "@opencode/core/config"
import { Flag } from "@opencode/core/flag"
import { Model } from "@opencode/core/model"
import { Plugin } from "@opencode/core/plugin"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { PluginHost } from "@opencode/core/plugin/host"
import { RolesPlugin } from "@opencode/core/plugin/roles"
import { Provider } from "@opencode/core/provider"
import type { SessionHooks } from "@opencode/plugin/effect/session"
import { Effect, Option } from "effect"
import { testEffect } from "../lib/effect"
import { PluginTestLayer } from "./fixture"

const it = testEffect(PluginTestLayer)

const selected = Model.Ref.make({ providerID: Provider.ID.make("test"), id: Model.ID.make("selected") })
const small = Model.Ref.make({ providerID: Provider.ID.make("test"), id: Model.ID.make("small") })
const strong = Model.Ref.make({ providerID: Provider.ID.make("test"), id: Model.ID.make("strong") })

const modelService = (info: Model.Info | undefined): Model.Interface => ({
  get: () => Effect.die("unused model.get"),
  all: () => Effect.die("unused model.all"),
  available: () => Effect.die("unused model.available"),
  default: () => Effect.die("unused model.default"),
  tier: () => Effect.succeed(info),
  small: () => Effect.succeed(info),
  transform: () => Effect.die("unused model.transform"),
  reload: () => Effect.die("unused model.reload"),
})

const info = (id: string) => Model.Info.default(Provider.ID.make("test"), Model.ID.make(id))

const setup = Effect.fnUntraced(function* (input: {
  overrides: string
  config?: Record<string, unknown>
  tierInfo?: Model.Info
  commands?: unknown[]
  synthetic?: string[]
}) {
  const agents = yield* Agent.Service
  const hooks = yield* PluginHooks.Service
  const plugins = yield* Plugin.Service
  yield* agents.transform((editor) => {
    editor.update(Agent.ID.make("explore"), (agent) => {
      agent.mode = "primary"
      agent.tier = "small"
    })
    editor.update(Agent.ID.make("reviewer"), (agent) => {
      agent.mode = "primary"
    })
    editor.update(Agent.ID.make("build"), (agent) => {
      agent.mode = "primary"
    })
  })
  const document = input.config === undefined ? undefined : Config.parseInline(JSON.stringify(input.config))
  const entries = document === undefined ? [] : [Option.getOrThrow(document)]
  const ctx = yield* PluginHost.make(plugins, "test")
  const hub = {
    command: {
      list: () => Effect.die("unused command.list"),
      transform: (callback: (editor: { add: (definition: unknown) => void }) => void) => {
        callback({ add: (definition) => void input.commands?.push(definition) })
        return Effect.succeed({ dispose: Effect.void })
      },
      reload: () => Effect.die("unused command.reload"),
    },
    session: {
      synthetic: (synth: { text: string }) =>
        Effect.sync(() => {
          input.synthetic?.push(synth.text)
          return {} as never
        }),
    },
  }
  yield* RolesPlugin.Plugin.effect(hostOf(ctx, hub)).pipe(
    Effect.provide(Flag.testLayer(entries, { overrides: input.overrides })),
    Effect.provideService(Model.Service, modelService(input.tierInfo)),
  )
  return { hooks }
})

type Context = Parameters<typeof RolesPlugin.Plugin.effect>[0]

// PluginHost gives a Context; replace the two domains this plugin touches with the recording stubs.
function hostOf(ctx: Context, hub: { command: unknown; session: { synthetic: unknown } }): Context {
  return {
    ...ctx,
    command: hub.command as Context["command"],
    session: { ...ctx.session, ...hub.session } as Context["session"],
  }
}

const resolve = (agent: string, kind: SessionHooks["experimental.model.resolve"]["kind"] = "primary") => ({
  sessionID: "ses_roles" as never,
  agent: Agent.ID.make(agent),
  kind,
  model: selected,
})

it.effect("applies the agent's tier against the selected model's provider", () =>
  Effect.gen(function* () {
    const { hooks } = yield* setup({ overrides: "agent_roster", tierInfo: info("small") })
    const event = resolve("explore")
    yield* hooks.trigger("session", "experimental.model.resolve", event)
    expect(event.model).toEqual(small)
  }),
)

it.effect("leaves auxiliary work and agents without a tier alone", () =>
  Effect.gen(function* () {
    const { hooks } = yield* setup({ overrides: "agent_roster", tierInfo: info("small") })
    const auxiliary = resolve("explore", "title")
    yield* hooks.trigger("session", "experimental.model.resolve", auxiliary)
    expect(auxiliary.model).toEqual(selected)

    const build = resolve("build")
    yield* hooks.trigger("session", "experimental.model.resolve", build)
    expect(build.model).toEqual(selected)
  }),
)

it.effect("a preset tier wins over the agent tier", () =>
  Effect.gen(function* () {
    const { hooks } = yield* setup({
      overrides: "agent_roster,presets",
      config: { presets: { deep: { explore: { tier: "strong" } } } },
      tierInfo: info("strong"),
    })
    const event = resolve("explore")
    yield* hooks.trigger("session", "experimental.model.resolve", event)
    expect(event.model).toEqual(strong)
  }),
)

it.effect("a per-call override is respected", () =>
  Effect.gen(function* () {
    const { hooks } = yield* setup({ overrides: "agent_roster", tierInfo: info("small") })
    // The runner resolved a model that differs from the agent's configured one, so the request keeps it.
    const agents = yield* Agent.Service
    yield* agents.transform((editor) => {
      editor.update(Agent.ID.make("reviewer"), (agent) => {
        agent.tier = "small"
        agent.model = Model.Ref.make({ providerID: Provider.ID.make("test"), id: Model.ID.make("pinned") })
      })
    })
    const event = resolve("reviewer")
    yield* hooks.trigger("session", "experimental.model.resolve", event)
    expect(event.model).toEqual(selected)
  }),
)

it.effect("uses ordered candidate models in configured order", () =>
  Effect.gen(function* () {
    const { hooks } = yield* setup({ overrides: "agent_roster", tierInfo: info("small") })
    const agents = yield* Agent.Service
    yield* agents.transform((editor) => {
      editor.update(Agent.ID.make("reviewer"), (agent) => {
        agent.models = [
          Model.Ref.make({ providerID: Provider.ID.make("test"), id: Model.ID.make("first") }),
          Model.Ref.make({ providerID: Provider.ID.make("test"), id: Model.ID.make("second") }),
        ]
      })
    })
    const event = resolve("reviewer")
    yield* hooks.trigger("session", "experimental.model.resolve", event)
    expect(event.model).toEqual(Model.Ref.make({ providerID: Provider.ID.make("test"), id: Model.ID.make("first") }))
  }),
)

it.effect("accepts an explicit candidate for ordered and primary agents", () =>
  Effect.gen(function* () {
    for (const selection of ["ordered", "primary"] as const) {
      const { hooks } = yield* setup({ overrides: "agent_roster", tierInfo: info("small") })
      const agents = yield* Agent.Service
      yield* agents.transform((editor) => {
        editor.update(Agent.ID.make("reviewer"), (agent) => {
          agent.selection = selection
          agent.models = [
            Model.Ref.make({ providerID: Provider.ID.make("test"), id: Model.ID.make("first") }),
            Model.Ref.make({ providerID: Provider.ID.make("test"), id: Model.ID.make("second") }),
          ]
        })
      })
      const event = resolve("reviewer")
      event.model = Model.Ref.make({ providerID: Provider.ID.make("test"), id: Model.ID.make("second") })
      yield* hooks.trigger("session", "experimental.model.resolve", event)
      expect(event.model).toEqual(
        Model.Ref.make({ providerID: Provider.ID.make("test"), id: Model.ID.make("second") }),
      )
    }
  }),
)

it.effect("primary falls back to the first ordered candidate when no candidate was requested", () =>
  Effect.gen(function* () {
    const { hooks } = yield* setup({ overrides: "agent_roster", tierInfo: info("small") })
    const agents = yield* Agent.Service
    yield* agents.transform((editor) => {
      editor.update(Agent.ID.make("reviewer"), (agent) => {
        agent.selection = "primary"
        agent.models = [
          Model.Ref.make({ providerID: Provider.ID.make("test"), id: Model.ID.make("first") }),
          Model.Ref.make({ providerID: Provider.ID.make("test"), id: Model.ID.make("second") }),
        ]
      })
    })
    const event = resolve("reviewer")
    yield* hooks.trigger("session", "experimental.model.resolve", event)
    expect(event.model).toEqual(Model.Ref.make({ providerID: Provider.ID.make("test"), id: Model.ID.make("first") }))
  }),
)

it.effect("a preset model wins over configured candidate models", () =>
  Effect.gen(function* () {
    const commands: { name: string; execute: (input: unknown) => Effect.Effect<void> }[] = []
    const synthetic: string[] = []
    const { hooks } = yield* setup({
      overrides: "agent_roster,presets",
      config: { presets: { deep: { reviewer: { model: { providerID: "test", model: "preset" } } } } },
      tierInfo: info("small"),
      commands,
      synthetic,
    })
    const agents = yield* Agent.Service
    yield* agents.transform((editor) => {
      editor.update(Agent.ID.make("reviewer"), (agent) => {
        agent.models = [Model.Ref.make({ providerID: Provider.ID.make("test"), id: Model.ID.make("first") })]
      })
    })
    const command = commands[0]
    if (!command) return yield* Effect.die("preset command was not registered")
    yield* command.execute({ sessionID: "ses_roles", prompt: { text: "deep" }, delivery: "steer" })
    expect(synthetic.at(-1)).toContain("active: deep")
    const event = resolve("reviewer")
    yield* hooks.trigger("session", "experimental.model.resolve", event)
    expect(event.model).toEqual(Model.Ref.make({ providerID: Provider.ID.make("test"), id: Model.ID.make("preset") }))
  }),
)

test("choose rejects an explicit candidate outside the list and keeps hard pins first", () => {
  const decision = RolesPlugin.choose({
    pinned: false,
    agentModel: undefined,
    agentTier: "small",
    agentModels: [small, strong],
    agentSelection: "primary",
    requested: selected,
    preset: undefined,
    cheap: true,
  })
  expect(decision).toMatchObject({
    rejected: {
      ok: false,
      code: "not-candidate",
      candidates: [small, strong],
    },
  })
  const pinned = RolesPlugin.choose({
    pinned: false,
    agentModel: selected,
    agentTier: "small",
    agentModels: [small, strong],
    agentSelection: "primary",
    preset: undefined,
    cheap: true,
  })
  expect(pinned).toBeUndefined()
})

it.effect("registers /preset only when the presets flag is on", () =>
  Effect.gen(function* () {
    const off = { commands: [] as unknown[] }
    yield* setup({ overrides: "agent_roster", commands: off.commands })
    expect(off.commands).toHaveLength(0)

    const on = { commands: [] as unknown[] }
    yield* setup({ overrides: "presets", config: { presets: {} }, commands: on.commands })
    expect(on.commands).toHaveLength(1)
  }),
)

it.effect("the preset command lists, applies and clears", () =>
  Effect.gen(function* () {
    const commands: { name: string; execute: (input: unknown) => Effect.Effect<void> }[] = []
    const synthetic: string[] = []
    yield* setup({
      overrides: "presets",
      config: { presets: { cheap: { explore: { tier: "small" } } } },
      commands,
      synthetic,
    })
    const command = commands[0]
    if (!command) return yield* Effect.die("preset command was not registered")
    const run = (text: string) => command.execute({ sessionID: "ses_roles", prompt: { text }, delivery: "steer" })

    yield* run("")
    expect(synthetic.at(-1)).toContain("cheap")
    yield* run("nope")
    expect(synthetic.at(-1)).toContain("No preset named")
    yield* run("cheap")
    expect(synthetic.at(-1)).toContain("active: cheap")
    expect(synthetic.at(-1)).toContain("@small")
    yield* run("off")
    expect(synthetic.at(-1)).toContain("Cleared")
  }),
)
