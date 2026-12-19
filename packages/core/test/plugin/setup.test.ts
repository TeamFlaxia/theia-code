import fs from "fs/promises"
import path from "path"
import { describe, expect, test } from "bun:test"
import { Bus } from "@opencode/core/bus"
import { Config } from "@opencode/core/config"
import { Credential } from "@opencode/core/credential"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Flag } from "@opencode/core/flag"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { Location } from "@opencode/core/location"
import { Model } from "@opencode/core/model"
import { Provider } from "@opencode/core/provider"
import { Session } from "@opencode/core/session"
import { SetupPlugin } from "@opencode/core/plugin/setup"
import { AbsolutePath } from "@opencode/core/schema"
import { WellKnown } from "@opencode/core/wellknown"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import type { CommandDefinition } from "@opencode/plugin/effect/command"
import { Effect, Layer, Option } from "effect"
import { emptyCredentialNode, emptyWellknownNode } from "../fixture/config-nodes"
import { location } from "../fixture/location"
import { withTempDir } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"
import { makePluginTestLayer, PluginTestLayer } from "./fixture"
import { host } from "./host"
import { withLiveFlags } from "./live-flags"

const models = [
  { providerID: "openai", id: "big", name: "Big", cost: 30 },
  { providerID: "openai", id: "small", name: "Small", cost: 1 },
  { providerID: "openai", id: "mid", name: "Mid", cost: 10 },
  { providerID: "anthropic", id: "other", name: "Other", cost: 5 },
]

const available = (input: Partial<SetupPlugin.Available> & { readonly id: string }): SetupPlugin.Available => ({
  providerID: "openai",
  name: input.id,
  ...input,
})

const chat = (input: Partial<SetupPlugin.Available> & { readonly id: string }): SetupPlugin.Available =>
  available({
    type: "chat",
    status: "active",
    cost: 10,
    capabilities: { tools: true, input: ["text"], output: ["text"] },
    ...input,
  })

const refOf = (entry: string | { providerID: string; model: string; variant?: string }) =>
  typeof entry === "string"
    ? entry
    : `${entry.providerID}/${entry.model}${entry.variant === undefined ? "" : `#${entry.variant}`}`

describe("SetupPlugin.plan", () => {
  test("picks the cheapest available model for the small tier", () => {
    const plan = SetupPlugin.plan(models, "openai")
    expect(plan.small?.id).toBe("small")
    expect(plan.agents).toEqual({})
  })

  test("picks the priciest same-provider model for the strong tier", () => {
    const plan = SetupPlugin.plan(models, "openai")
    expect(plan.strong?.id).toBe("big")
    expect(plan.agents).toEqual({})
  })

  test("keeps the same concrete output when --pinned is asked", () => {
    const plan = SetupPlugin.plan(models, "openai", true)
    expect(plan.pinned).toBe(true)
    expect(plan.agents).toEqual({})
    expect(SetupPlugin.starterConfig(plan)).toEqual(
      SetupPlugin.starterConfig(SetupPlugin.plan(models, "openai")),
    )
  })

  test("prefers the session provider and falls back to all models", () => {
    expect(SetupPlugin.plan(models, "anthropic").small?.providerID).toBe("anthropic")
    expect(SetupPlugin.plan(models, "missing").small?.id).toBe("small")
  })

  test("falls back to another provider when the preferred provider only has unusable models", () => {
    const plan = SetupPlugin.plan(
      [
        chat({ providerID: "openai", id: "embed", type: "embedding", cost: 0 }),
        chat({ providerID: "anthropic", id: "mini", family: "claude-haiku", cost: 5 }),
        chat({ providerID: "anthropic", id: "opus", family: "claude-opus", cost: 30 }),
      ],
      "openai",
    )
    expect(plan.small?.providerID).toBe("anthropic")
    expect(plan.small?.id).toBe("mini")
    expect(plan.strong?.id).toBe("opus")
  })

  test("prefers tier families over input cost", () => {
    const plan = SetupPlugin.plan(
      [
        chat({ id: "cheap", cost: 1 }),
        chat({ id: "mini", family: "gpt-mini", cost: 20 }),
        chat({ id: "pro", family: "gpt-pro", cost: 30 }),
      ],
      "openai",
    )
    expect(plan.small?.id).toBe("mini")
    expect(plan.strong?.id).toBe("pro")
  })

  test("uses cost only when no preferred family matches and never treats a missing cost as free", () => {
    const plan = SetupPlugin.plan(
      [
        chat({ id: "unknown", cost: undefined }),
        chat({ id: "paid", cost: 10 }),
        chat({ id: "unknown-two", cost: undefined }),
      ],
      "openai",
    )
    expect(plan.small?.id).toBe("paid")
    expect(plan.strong?.id).toBe("unknown-two")
  })

  test("keeps small and strong distinct with equal costs", () => {
    const plan = SetupPlugin.plan(
      [chat({ id: "a", cost: 1 }), chat({ id: "b", cost: 1 }), chat({ id: "c", cost: 1 })],
      "openai",
    )
    expect(plan.small?.id).toBe("a")
    expect(plan.strong?.id).toBe("c")
    expect(plan.small?.id).not.toBe(plan.strong?.id)
  })

  test("handles a single usable model across every tier", () => {
    const plan = SetupPlugin.plan([chat({ id: "only", cost: 1 })], "openai")
    expect(plan.small?.id).toBe("only")
    expect(plan.medium?.id).toBe("only")
    expect(plan.strong?.id).toBe("only")
    expect(plan.agents).toEqual({})
  })

  test("filters non-chat, deprecated, tool-less, and non-text models", () => {
    const plan = SetupPlugin.plan(
      [
        chat({ id: "embed", type: "embedding", cost: 0 }),
        chat({ id: "image", type: "image", cost: 0 }),
        chat({ id: "old", status: "deprecated", cost: 0 }),
        chat({ id: "no-tools", capabilities: { tools: false, input: ["text"], output: ["text"] }, cost: 0 }),
        chat({ id: "no-text", capabilities: { tools: true, input: ["image"], output: ["image"] }, cost: 0 }),
        chat({ id: "mini", family: "gpt-mini", cost: 20 }),
        chat({ id: "pro", family: "gpt-pro", cost: 30 }),
      ],
      "openai",
    )
    expect(plan.small?.id).toBe("mini")
    expect(plan.strong?.id).toBe("pro")
  })

  test("prefers active models over alpha or beta when active models exist", () => {
    const plan = SetupPlugin.plan(
      [
        chat({ id: "beta", status: "beta", family: "gpt-mini", cost: 0 }),
        chat({ id: "active-cheap", cost: 10 }),
        chat({ id: "active-expensive", cost: 20 }),
      ],
      "openai",
    )
    expect(plan.small?.id).toBe("active-cheap")
    expect(plan.strong?.id).toBe("active-expensive")
  })

  test("picks small, medium, and strong models without generating agents, presets, or fallback", () => {
    const plan = SetupPlugin.plan(models, "openai")
    expect(plan.small?.id).toBe("small")
    expect(plan.medium?.id).toBe("mid")
    expect(plan.strong?.id).toBe("big")
    expect(plan.agents).toEqual({})
    expect(plan).not.toHaveProperty("presets")
    expect(plan).not.toHaveProperty("fallback")
    expect(plan).not.toHaveProperty("council")
    expect(plan).not.toHaveProperty("orchestration")
  })

  test("handles an installation with no models", () => {
    const plan = SetupPlugin.plan([], undefined)
    expect(plan.small).toBeUndefined()
    expect(plan.medium).toBeUndefined()
    expect(plan.strong).toBeUndefined()
    expect(plan.agents).toEqual({})
    expect(plan.candidateModels).toEqual([])
  })

  test("handles an installation with only unusable models", () => {
    const plan = SetupPlugin.plan([chat({ id: "embed", type: "embedding", cost: 0 })], "openai")
    expect(plan.small).toBeUndefined()
    expect(plan.strong).toBeUndefined()
  })
})

describe("SetupPlugin.plan candidate mode", () => {
  const ordered = ["openai/small", "openai/mid", "openai/big"]

  test("lists ordered candidates and selection modes for cheap and primary roles", () => {
    const plan = SetupPlugin.plan(models, "openai", false, true)
    expect(plan.candidates).toBe(true)
    expect(plan.candidateModels).toEqual(ordered)
    for (const role of ["explore", "librarian", "observer"])
      expect(plan.agents[role]).toEqual({ models: ordered, selection: "ordered" })
    for (const role of ["build", "plan", "reviewer", "designer", "security"])
      expect(plan.agents[role]).toEqual({ models: ordered, selection: "primary" })
    expect(plan.agents.explore).not.toHaveProperty("model")
    expect(plan.agents.explore).not.toHaveProperty("tier")
    expect(plan.small?.id).toBe("small")
    expect(plan.medium?.id).toBe("mid")
    expect(plan.strong?.id).toBe("big")
  })

  test("keeps candidate lists concrete and conflict-free when pinned", () => {
    const plan = SetupPlugin.plan(models, "openai", true, true)
    expect(plan.pinned).toBe(true)
    expect(plan.agents.explore).toEqual({ models: ordered, selection: "ordered" })
    expect(plan.agents.reviewer).toEqual({ models: ordered, selection: "primary" })
    const patch = SetupPlugin.starterConfig(plan)
    expect(patch.agents?.explore?.model).toBeUndefined()
    expect(patch.agents?.explore?.tier).toBeUndefined()
    expect(patch.agents?.explore?.models).toEqual(ordered)
    expect(patch.agents?.explore?.selection).toBe("ordered")
    expect(patch.agents?.reviewer?.selection).toBe("primary")
    expect(patch.orchestration?.tiers?.small).toBe("openai/small")
    expect(patch.orchestration?.tasks).toBeUndefined()
  })

  test("uses one candidate for a single usable model and omits agents with none", () => {
    const one = SetupPlugin.plan([chat({ id: "only", cost: 1 })], "openai", false, true)
    expect(one.candidateModels).toEqual(["openai/only"])
    expect(one.agents.explore).toEqual({ models: ["openai/only"], selection: "ordered" })
    expect(one.agents.build).toEqual({ models: ["openai/only"], selection: "primary" })

    const none = SetupPlugin.plan([], undefined, false, true)
    expect(none.candidateModels).toEqual([])
    expect(none.agents).toEqual({})
    expect(SetupPlugin.starterConfig(none).agents).toBeUndefined()
  })

  test("keeps the default plan unchanged when candidate mode is off", () => {
    const plan = SetupPlugin.plan(models, "openai")
    expect(plan.candidates).toBe(false)
    expect(plan.candidateModels).toEqual([])
    expect(plan.agents).toEqual({})
    expect(plan.small?.id).toBe("small")
    expect(plan.strong?.id).toBe("big")
  })
})

describe("SetupPlugin.starterConfig", () => {
  test("produces a minimal patch with concrete tier mappings", () => {
    const patch = SetupPlugin.starterConfig(SetupPlugin.plan(models, "openai"))
    expect(patch.$schema).toBe("https://opencode.ai/config.json")
    expect(patch.orchestration?.tiers).toEqual({
      small: "openai/small",
      medium: "openai/mid",
      strong: "openai/big",
    })
    expect(patch.agents).toBeUndefined()
    expect(patch.presets).toBeUndefined()
    expect(patch.council).toBeUndefined()
    expect(patch.fallback).toBeUndefined()
    expect(patch.orchestration?.tasks).toBeUndefined()
    expect(patch.orchestration?.scheduler).toBeUndefined()
  })

  test("enables the ten starter flags and leaves agent_workspaces opt-in", () => {
    const patch = SetupPlugin.starterConfig(SetupPlugin.plan(models, "openai"))
    expect(patch.experimental).toEqual({
      agent_roster: true,
      presets: true,
      council: true,
      model_fallback: true,
      orchestration_keyword: true,
      verify_command: true,
      health_check: true,
      task_scheduler: true,
      completion_review: true,
      "task-graph": true,
    })
    expect(patch.experimental).not.toHaveProperty("agent_workspaces")
  })

  test("omits $schema when the caller preserves an existing document's schema", () => {
    const patch = SetupPlugin.starterConfig(SetupPlugin.plan(models, "openai"), null)
    expect(patch.$schema).toBeUndefined()
  })

  test("keeps concrete tier mappings when pinned", () => {
    const patch = SetupPlugin.starterConfig(SetupPlugin.plan(models, "openai", true))
    expect(patch.orchestration?.tiers).toEqual({
      small: "openai/small",
      medium: "openai/mid",
      strong: "openai/big",
    })
    expect(patch.agents).toBeUndefined()
  })

  test("omits orchestration when no models are available", () => {
    const patch = SetupPlugin.starterConfig(SetupPlugin.plan([], undefined, true))
    expect(patch.orchestration).toBeUndefined()
    expect(patch.agents).toBeUndefined()
    expect(patch.experimental?.task_scheduler).toBe(true)
  })

  test("generated configuration resolves through Config decoding", () => {
    const patch = SetupPlugin.starterConfig(SetupPlugin.plan(models, "openai"))
    const document = Config.parseInline(JSON.stringify({
      orchestration: patch.orchestration,
      experimental: patch.experimental,
    }))
    expect(Option.isSome(document)).toBe(true)
    const entries = [Option.getOrThrow(document)]
    const orchestration = Config.latest(entries, "orchestration")
    expect(orchestration?.tiers?.small && refOf(orchestration.tiers.small)).toBe("openai/small")
    expect(orchestration?.tiers?.medium && refOf(orchestration.tiers.medium)).toBe("openai/mid")
    expect(orchestration?.tiers?.strong && refOf(orchestration.tiers.strong)).toBe("openai/big")
    expect(orchestration?.tasks).toBeUndefined()
    expect(orchestration?.scheduler).toBeUndefined()
  })

  test("pinned configuration resolves the same concrete tier refs", () => {
    const patch = SetupPlugin.starterConfig(SetupPlugin.plan(models, "openai", true))
    const document = Config.parseInline(JSON.stringify({ orchestration: patch.orchestration }))
    expect(Option.isSome(document)).toBe(true)
    const orchestration = Config.latest([Option.getOrThrow(document)], "orchestration")
    expect(orchestration?.tiers?.small && refOf(orchestration.tiers.small)).toBe("openai/small")
    expect(orchestration?.tiers?.strong && refOf(orchestration.tiers.strong)).toBe("openai/big")
    expect(orchestration?.tasks).toBeUndefined()
    expect(orchestration?.scheduler).toBeUndefined()
  })

  test("candidate configuration decodes models and selection through Config decoding", () => {
    const patch = SetupPlugin.starterConfig(SetupPlugin.plan(models, "openai", false, true))
    const document = Config.parseInline(
      JSON.stringify({
        agents: patch.agents,
        orchestration: patch.orchestration,
        experimental: patch.experimental,
      }),
    )
    expect(Option.isSome(document)).toBe(true)
    const info = Option.getOrThrow(document).info
    const agents = info.agents
    expect(agents?.explore?.models).toEqual(["openai/small", "openai/mid", "openai/big"])
    expect(agents?.explore?.selection).toBe("ordered")
    expect(agents?.reviewer?.selection).toBe("primary")
    expect(agents?.reviewer?.models).toEqual(["openai/small", "openai/mid", "openai/big"])
    expect(agents?.explore?.model).toBeUndefined()
    expect(agents?.explore?.tier).toBeUndefined()
    expect(info.orchestration?.tiers?.small && refOf(info.orchestration.tiers.small)).toBe("openai/small")
  })
})

function configUpdateLayer(directory: string, globalDirectory: string) {
  const locationLayer = Layer.succeed(
    Location.Service,
    Location.Service.of(
      location(
        { directory: AbsolutePath.make(directory) },
        { projectDirectory: AbsolutePath.make(directory) },
      ),
    ),
  )
  const built = AppNodeBuilder.build(LayerNode.group([Config.node, Bus.node]), [
    Config.node.replace(Config.configured({ system: false })),
    Location.node.replace(locationLayer),
    Global.node.replace(Global.layerWith({ config: globalDirectory, home: path.join(globalDirectory, "home") })),
    Credential.node.replace(emptyCredentialNode),
    WellKnown.node.replace(emptyWellknownNode),
    Watcher.node.replace(Watcher.testLayer),
  ])
  return Layer.mergeAll(built, Watcher.testLayer)
}

describe("SetupPlugin Config.update", () => {
  const it = testEffect(Layer.empty)

  it.live("writes candidate agents that round-trip through config parsing", () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        const global = path.join(tmp.path, "global")
        const project = path.join(tmp.path, "project")
        const file = path.join(global, "opencode.json")
        yield* Effect.promise(async () => {
          await fs.mkdir(global, { recursive: true })
          await fs.mkdir(project, { recursive: true })
          await fs.writeFile(file, '{\n  // keep this comment\n  "shell": "bash"\n}\n')
        })
        const layer = configUpdateLayer(project, global)
        yield* Effect.gen(function* () {
          const config = yield* Config.Service
          const update = config.update
          if (!update) return yield* Effect.die(new Error("Config updates are unavailable"))
          const patch = SetupPlugin.starterConfig(SetupPlugin.plan(models, "openai", false, true))
          yield* update(patch)
          const text = yield* Effect.promise(() => Bun.file(file).text())
          expect(text).toContain("// keep this comment")
          const document = Config.parseInline(text)
          expect(Option.isSome(document)).toBe(true)
          const info = Option.getOrThrow(document).info
          expect(info.$schema).toBe("https://opencode.ai/config.json")
          expect(info.agents?.explore?.models).toEqual(["openai/small", "openai/mid", "openai/big"])
          expect(info.agents?.explore?.selection).toBe("ordered")
          expect(info.agents?.reviewer?.selection).toBe("primary")
          expect(info.agents?.explore?.model).toBeUndefined()
          expect(info.agents?.explore?.tier).toBeUndefined()
          expect(info.shell).toBe("bash")
        }).pipe(Effect.provide(layer))
      }),
    ),
  )
})

describe("SetupPlugin.render", () => {
  const preview = { kind: "preview" } as const

  test("previews concrete tier mappings and points at the apply command", () => {
    const text = SetupPlugin.render(SetupPlugin.plan(models, "openai"), models, preview)
    expect(text).toContain("Preview only")
    expect(text).toContain("Tier mappings")
    expect(text).toContain("`small` → `openai/small`")
    expect(text).toContain("`medium` → `openai/mid`")
    expect(text).toContain("`strong` → `openai/big`")
    expect(text).not.toContain("read-heavy roles")
    expect(text).toContain('"$schema": "https://opencode.ai/config.json"')
    expect(text).toContain('"orchestration"')
    expect(text).toContain('"tiers"')
    expect(text).not.toContain('"implement"')
    expect(text).not.toContain('"max_concurrent"')
    expect(text).not.toContain('"isolation": "none"')
    expect(text).toContain('"task_scheduler": true')
    expect(text).toContain('"task-graph": true')
    expect(text).toContain("Workspace isolation is opt-in")
    expect(text).toContain("agent_workspaces")
    expect(text).toContain("workspace_setup")
  })

  test("renders the same tier mapping when pinned", () => {
    const text = SetupPlugin.render(SetupPlugin.plan(models, "openai", true), models, preview)
    expect(text).toContain("Tier mappings")
    expect(text).toContain("`small` → `openai/small`")
    expect(text).toContain("`medium` → `openai/mid`")
    expect(text).toContain("`strong` → `openai/big`")
  })

  test("says which document an applied run wrote", () => {
    const text = SetupPlugin.render(SetupPlugin.plan(models, "openai"), models, {
      kind: "applied",
      scope: "project",
    })
    expect(text).toContain("Merged into the project configuration document")
    expect(text).not.toContain("Restart theiacode")
  })

  test("omits $schema from the rendered patch when preserving an existing schema", () => {
    const text = SetupPlugin.render(SetupPlugin.plan(models, "openai"), models, {
      kind: "applied",
      scope: "global",
      schema: null,
    })
    expect(text).not.toContain('"$schema"')
  })

  test("notes a restart for newly enabled construction-time flags", () => {
    const text = SetupPlugin.render(SetupPlugin.plan(models, "openai"), models, {
      kind: "applied",
      scope: "global",
      restart: ["task_scheduler", "agent_roster"],
    })
    expect(text).toContain(
      "Restart theiacode to activate the task scheduler/agent roster for newly enabled flags: task_scheduler, agent_roster.",
    )
  })

  test("only notes restart for construction-time flags", () => {
    const text = SetupPlugin.render(SetupPlugin.plan(models, "openai"), models, {
      kind: "applied",
      scope: "global",
      restart: ["task_scheduler"],
    })
    expect(text).toContain("Restart theiacode to activate the task scheduler for newly enabled flags: task_scheduler.")
    expect(text).not.toContain("agent roster")
  })

  test("reports nothing applied when no usable model was found", () => {
    const text = SetupPlugin.render(SetupPlugin.plan([], undefined), [], {
      kind: "failed",
      reason: "no_usable_model",
    })
    expect(text).toContain("Nothing was applied because no usable model was found.")
    expect(text).not.toContain("Preview only")
    expect(text).not.toContain("Merged into")
    expect(text).toContain("theiacode auth login")
  })

  test("reports unavailable configuration updates as a failure", () => {
    const text = SetupPlugin.render(SetupPlugin.plan(models, "openai"), models, {
      kind: "failed",
      reason: "update_unavailable",
    })
    expect(text).toContain("configuration could not be updated because configuration updates are unavailable")
    expect(text).not.toContain("Preview only")
    expect(text).not.toContain("Merged into")
  })

  test("tells the user to connect a provider when nothing is available", () => {
    const text = SetupPlugin.render(SetupPlugin.plan([], undefined), [], preview)
    expect(text).toContain("theiacode auth login")
  })

  test("previews candidate model lists and selection modes", () => {
    const text = SetupPlugin.render(SetupPlugin.plan(models, "openai", false, true), models, preview)
    expect(text).toContain("Candidate model lists")
    expect(text).toContain("openai/small")
    expect(text).toContain("`ordered`")
    expect(text).toContain("`primary`")
    expect(text).toContain('"models"')
    expect(text).toContain('"selection": "ordered"')
    expect(text).toContain('"selection": "primary"')
    expect(text).toContain("--candidates")
  })
})

const mount = Effect.gen(function* () {
  const definitions: CommandDefinition[] = []
  const synthetic: string[] = []
  yield* SetupPlugin.Plugin.effect(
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
        synthetic: (input) => {
          synthetic.push(input.text)
          return Effect.succeed({} as never)
        },
      },
    }),
  )
  const run = (text = "") => {
    const definition = definitions[0]
    if (definition === undefined) return Effect.die("setup command was not registered")
    return definition.execute({
      sessionID: Session.ID.make("ses_setup"),
      prompt: { text },
      delivery: "steer",
    })
  }
  return { definitions, synthetic, run }
})

describe("SetupPlugin command", () => {
  const it = testEffect(PluginTestLayer)

  it.effect("registers /setup and posts guidance when setup_command is off", () =>
    Effect.gen(function* () {
      const { definitions, synthetic, run } = yield* mount.pipe(
        Effect.provide(Flag.testLayer([], { overrides: "-setup_command" })),
      )
      expect(definitions.map((definition) => definition.name)).toEqual(["setup"])
      yield* run()
      expect(synthetic.at(-1)).toContain("setup_command")
      expect(synthetic.at(-1)).toContain("experimental.setup_command: true")
      expect(synthetic.at(-1)).toContain("OPENCODE_FLAGS=setup_command")
    }),
  )

  it.effect("enables /setup after a config update without rebuilding the plugin", () =>
    withLiveFlags([], {}, ({ setEntries }) =>
      Effect.gen(function* () {
        const { definitions, synthetic, run } = yield* mount
        expect(definitions.map((definition) => definition.name)).toEqual(["setup"])
        yield* run()
        expect(synthetic.at(-1)).toContain("setup_command")
        const document = Config.parseInline(JSON.stringify({ experimental: { setup_command: true } }))
        yield* setEntries([Option.getOrThrow(document)])
        yield* run()
        expect(synthetic.at(-1)).toContain("## Setup")
      }),
    ),
  )
})

describe("SetupPlugin command apply outcomes", () => {
  const modelLayer = (available: readonly Model.Info[]) =>
    makePluginTestLayer(undefined, undefined, [
      Model.node.replace(Layer.mock(Model.Service, { available: () => Effect.succeed(available) })),
    ])

  const apply = () =>
    Effect.gen(function* () {
      const { synthetic, run } = yield* mount
      yield* run("apply")
      return synthetic.at(-1) ?? ""
    }).pipe(Effect.provide(Flag.testLayer([], { overrides: "setup_command" })))

  const withoutModels = testEffect(modelLayer([]))
  withoutModels.effect("reports an explicit failure when apply finds no usable model", () =>
    Effect.gen(function* () {
      const text = yield* apply()
      expect(text).toContain("Nothing was applied because no usable model was found.")
      expect(text).toContain("theiacode auth login")
      expect(text).not.toContain("Preview only")
      expect(text).not.toContain("Merged into")
    }),
  )

  const withModel = testEffect(modelLayer([Model.Info.default(Provider.ID.make("openai"), Model.ID.make("only"))]))
  withModel.effect("reports unavailable configuration updates as a failure", () =>
    Effect.gen(function* () {
      const text = yield* apply()
      expect(text).toContain("configuration could not be updated because configuration updates are unavailable")
      expect(text).not.toContain("Preview only")
      expect(text).not.toContain("Merged into")
    }),
  )
})
