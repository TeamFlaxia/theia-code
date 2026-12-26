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
import { Orchestration } from "@opencode/core/orchestration"
import { Provider } from "@opencode/core/provider"
import { Session } from "@opencode/core/session"
import { SetupPlugin } from "@opencode/core/plugin/setup"
import { AbsolutePath } from "@opencode/core/schema"
import { WellKnown } from "@opencode/core/wellknown"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import type { CommandDefinition } from "@opencode/plugin/effect/command"
import { Effect, Layer, Option, Stream } from "effect"
import { emptyCredentialNode, emptyWellknownNode } from "../fixture/config-nodes"
import { location } from "../fixture/location"
import { withTempDir } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"
import { makePluginTestLayer, PluginTestLayer } from "./fixture"
import { host } from "./host"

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

describe("SetupPlugin.parseArguments", () => {
  test("defaults to preview and the global scope with no options", () => {
    expect(SetupPlugin.parseArguments("")).toEqual({
      mode: "preview",
      scope: "global",
      candidates: false,
      pinned: false,
      overwrite: false,
      fallbackHeuristic: false,
      roles: {},
      tasks: {},
    })
  })

  test("parses structured options and inline values", () => {
    expect(
      SetupPlugin.parseArguments(
        "apply --project --overwrite --candidates --pinned --fallback-heuristic --provider anthropic --small anthropic/claude-haiku --medium=anthropic/claude-sonnet#high --strong anthropic/claude-opus --role reviewer=anthropic/claude-opus#high --role explore=small --role planner=@medium --task implement=general --task review=strong --task docs=anthropic/claude#high:verify=off --council anthropic/claude-sonnet,openai/gpt-5 --council-synthesizer anthropic/claude-opus --fallback anthropic/claude-sonnet,openai/gpt-5",
      ),
    ).toEqual({
      mode: "apply",
      scope: "project",
      candidates: true,
      pinned: true,
      overwrite: true,
      fallbackHeuristic: true,
      provider: "anthropic",
      small: "anthropic/claude-haiku",
      medium: "anthropic/claude-sonnet#high",
      strong: "anthropic/claude-opus",
      roles: {
        reviewer: { model: "anthropic/claude-opus#high" },
        explore: { tier: "small" },
        planner: { tier: "medium" },
      },
      tasks: {
        implement: { agent: "general" },
        review: { tier: "strong" },
        docs: { model: "anthropic/claude#high", verify: "off" },
      },
      council: ["anthropic/claude-sonnet", "openai/gpt-5"],
      councilSynthesizer: "anthropic/claude-opus",
      fallback: ["anthropic/claude-sonnet", "openai/gpt-5"],
    })
  })

  test("parses explicit task field segments and accepts equivalent repeated values", () => {
    const parsed = SetupPlugin.parseArguments(
      "--task a=ref=openai/big:verify=typecheck --task b=tier=medium:agent=general --task c=model=openai/small --task docs=general:verify=off --task docs=verify=off:general",
    )
    expect(parsed.tasks).toEqual({
      a: { model: "openai/big", verify: "typecheck" },
      b: { tier: "medium", agent: "general" },
      c: { model: "openai/small" },
      docs: { agent: "general", verify: "off" },
    })
  })

  test("accepts legacy apply, project, candidates, and pinned words", () => {
    expect(SetupPlugin.parseArguments("apply project candidates")).toMatchObject({
      mode: "apply",
      scope: "project",
      candidates: true,
    })
    expect(SetupPlugin.parseArguments("candidates pinned --pinned --candidates")).toMatchObject({
      mode: "preview",
      scope: "global",
      candidates: true,
      pinned: true,
    })
    expect(SetupPlugin.parseArguments("preview --global")).toMatchObject({
      mode: "preview",
      scope: "global",
    })
  })

  test("rejects unknown options, unknown arguments, and missing values", () => {
    const error = (text: string) =>
      expect(() => SetupPlugin.parseArguments(text)).toThrow(/Usage: \/setup/)
    error("--unknown")
    error("bogus")
    error("--small")
    error("--role reviewer")
    error("--task review")
    error("--candidates=yes")
    error("--overwrite=true")

    expect(() => SetupPlugin.parseArguments("--provider")).toThrow(/Missing value for --provider/)
    expect(() => SetupPlugin.parseArguments("--provider=")).toThrow(/Missing value for --provider/)
    expect(() => SetupPlugin.parseArguments("--council a,,b")).toThrow(/Invalid value for --council/)
    expect(() => SetupPlugin.parseArguments("--fallback a,")).toThrow(/Invalid value for --fallback/)
  })

  test("rejects conflicting and malformed option values", () => {
    expect(() => SetupPlugin.parseArguments("--global --project")).toThrow(
      /--global and --project cannot be combined/,
    )
    expect(() => SetupPlugin.parseArguments("apply preview")).toThrow(/Conflicting modes/)
    expect(() => SetupPlugin.parseArguments("--provider openai --provider anthropic")).toThrow(
      /Conflicting values for --provider/,
    )
    expect(() => SetupPlugin.parseArguments("--small a/b --small c/d")).toThrow(
      /Conflicting values for --small/,
    )
    expect(() =>
      SetupPlugin.parseArguments("--council a/b,c/d --council e/f,g/h"),
    ).toThrow(/Conflicting values for --council/)
    expect(() => SetupPlugin.parseArguments("--role reviewer")).toThrow(/Invalid --role value/)
    expect(() => SetupPlugin.parseArguments("--role reviewer=a/b --role reviewer=c/d")).toThrow(
      /Conflicting --role values/,
    )
    expect(() => SetupPlugin.parseArguments("--task review")).toThrow(/Invalid --task value/)
    expect(() => SetupPlugin.parseArguments("--task review=verify=bogus")).toThrow(
      /Invalid --task verification/,
    )
    expect(() => SetupPlugin.parseArguments("--task review=strong --task review=small")).toThrow(
      /Conflicting --task values/,
    )
    expect(() =>
      SetupPlugin.parseArguments("--task docs=general:verify=off --task docs=verify=typecheck:general"),
    ).toThrow(/Conflicting --task values/)
    expect(() => SetupPlugin.parseArguments("--role reviewer=a/b --role reviewer=small")).toThrow(
      /Conflicting --role values/,
    )
  })
})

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

  test("enables the five starter flags and leaves agent_workspaces opt-in", () => {
    const patch = SetupPlugin.starterConfig(SetupPlugin.plan(models, "openai"))
    expect(patch.experimental).toEqual({
      agent_roster: true,
      council: true,
      completion_review: true,
      "task-graph": true,
      orchestration_agents: true,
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
    expect(patch.experimental?.["task-graph"]).toBe(true)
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
      restart: ["agent_roster"],
    })
    expect(text).toContain(
      "Restart theiacode to activate the agent roster for newly enabled flags: agent_roster.",
    )
  })

  test("only notes a restart for newly enabled agent_roster", () => {
    const text = SetupPlugin.render(SetupPlugin.plan(models, "openai"), models, {
      kind: "applied",
      scope: "global",
      restart: ["council"],
    })
    expect(text).toContain("Merged into the global configuration document.")
    expect(text).not.toContain("Restart theiacode")
    expect(text).not.toContain("agent roster")
  })

  test("filters restart notes to agent_roster", () => {
    const text = SetupPlugin.render(SetupPlugin.plan(models, "openai"), models, {
      kind: "applied",
      scope: "global",
      restart: ["agent_roster", "council"],
    })
    expect(text).toContain(
      "Restart theiacode to activate the agent roster for newly enabled flags: agent_roster.",
    )
    expect(text).not.toContain("flags: agent_roster, council")
  })

  test("omits the council flag and warns when fewer than two distinct models are available", () => {
    const plan = SetupPlugin.plan([chat({ id: "only", cost: 1 })], "openai")
    const patch = SetupPlugin.starterConfig(plan)
    expect(patch.experimental?.council).toBeUndefined()
    expect(patch.experimental?.agent_roster).toBe(true)
    expect(patch.experimental?.completion_review).toBe(true)
    expect(patch.experimental?.["task-graph"]).toBe(true)
    expect(patch.experimental?.orchestration_agents).toBe(true)
    const text = SetupPlugin.render(plan, [chat({ id: "only", cost: 1 })], preview)
    expect(text).toContain("Skipped council configuration")
    expect(text).not.toContain('"council": true')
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

  test("renders target path, key diff, effective maps, validation, and next steps", () => {
    const planModels = [
      Model.Info.default(Provider.ID.make("openai"), Model.ID.make("small")),
      Model.Info.default(Provider.ID.make("openai"), Model.ID.make("mid")),
      Model.Info.default(Provider.ID.make("openai"), Model.ID.make("big")),
    ]
    const result = Orchestration.planPatch({
      entries: [],
      models: planModels,
      providerID: "openai",
      roles: { reviewer: "openai/big" },
      tasks: { docs: { agent: "general", verify: "off" } },
      council: ["openai/small", "openai/mid"],
      councilSynthesizer: "openai/big",
      fallback: ["openai/mid"],
    })
    const text = SetupPlugin.render(SetupPlugin.plan(models, "openai"), models, {
      kind: "preview",
      report: { scope: "project", path: "/tmp/project/theiacode.jsonc", result },
    })
    expect(text).toContain("Target scope: project")
    expect(text).toContain("Configuration file: /tmp/project/theiacode.jsonc")
    expect(text).toContain("Added keys:")
    expect(text).toContain("agents.reviewer.model")
    expect(text).toContain("orchestration.tasks.docs.verify")
    expect(text).toContain("council.models")
    expect(text).toContain("council.synthesizer")
    expect(text).toContain("fallback")
    expect(text).toContain("experimental.agent_roster")
    expect(text).toContain("Changed keys: (none)")
    expect(text).toContain("Preserved keys: (none)")
    expect(text).toContain("Effective tiers:")
    expect(text).toContain("`small` → `openai/small`")
    expect(text).toContain("Effective agents:")
    expect(text).toContain("`reviewer`: model `openai/big`")
    expect(text).toContain("Effective task profiles:")
    expect(text).toContain("`docs`: agent `general`")
    expect(text).toContain("verify `off`")
    expect(text).toContain("Effective council:")
    expect(text).toContain("models: `openai/small`, `openai/mid`")
    expect(text).toContain("synthesizer: `openai/big`")
    expect(text).toContain("Effective fallback:")
    expect(text).toContain("- `openai/mid`")
    expect(text).toContain("Validation: passed")
    expect(text).toContain("All configured selections are valid and available.")
    expect(text).toContain("Next steps:")
    expect(text).toContain("Run `/check`")
    expect(text).toContain("--live` to probe each configured model once")
    expect(text).not.toContain("Run `/check --live`")
    expect(text).toContain("Run `/ulw <instruction>`")
    expect(text).toContain("Run `/orchestration`")
    expect(text).toContain("Preview only.")
    expect(text).not.toContain("Restart theiacode")
    expect(text).not.toContain('"setup_command": true')
  })

  test("renders preserved and changed keys from an existing document", () => {
    const planModels = [
      Model.Info.default(Provider.ID.make("openai"), Model.ID.make("small")),
      Model.Info.default(Provider.ID.make("openai"), Model.ID.make("mid")),
      Model.Info.default(Provider.ID.make("openai"), Model.ID.make("big")),
    ]
    const document = Option.getOrThrow(
      Config.parseInline(JSON.stringify({ orchestration: { tiers: { small: "openai/big" } }, presets: { cheap: { build: { model: "openai/small" } } } })),
    )
    const result = Orchestration.planPatch({
      entries: [{ type: "document", path: AbsolutePath.make("/tmp/opencode.json"), info: document.info }],
      models: planModels,
      providerID: "openai",
      overwrite: true,
      selections: { small: "openai/mid" },
    })
    const text = SetupPlugin.render(SetupPlugin.plan(models, "openai"), models, {
      kind: "applied",
      scope: "global",
      path: "/tmp/opencode.json",
      restart: [],
      report: { scope: "global", path: "/tmp/opencode.json", result },
    })
    expect(text).toContain("Merged into the global configuration document at /tmp/opencode.json.")
    expect(text).toContain("Changed keys: orchestration.tiers.small")
    expect(text).toContain("Preserved keys:")
    expect(text).toContain("presets.cheap.build.model")
    expect(text).toContain("Validation: passed")
    expect(text).not.toContain("Restart theiacode")
  })

  test("renders council warnings and validation failures from the plan result", () => {
    const oneModel = [Model.Info.default(Provider.ID.make("openai"), Model.ID.make("only"))]
    const warningResult = Orchestration.planPatch({ entries: [], models: oneModel, providerID: "openai" })
    const warningText = SetupPlugin.render(SetupPlugin.plan([chat({ id: "only", cost: 1 })], "openai"), [
      chat({ id: "only", cost: 1 }),
    ], {
      kind: "preview",
      report: { scope: "global", path: "/tmp/global/theiacode.jsonc", result: warningResult },
    })
    expect(warningText).toContain("Warnings:")
    expect(warningText).toContain("Skipped council configuration")
    expect(warningText).toContain("Effective council:")
    expect(warningText).toContain("- not configured")
    expect(warningText).not.toContain('"council": true')

    const planModels = [
      Model.Info.default(Provider.ID.make("openai"), Model.ID.make("small")),
      Model.Info.default(Provider.ID.make("openai"), Model.ID.make("mid")),
      Model.Info.default(Provider.ID.make("openai"), Model.ID.make("big")),
    ]
    const failedResult = Orchestration.planPatch({
      entries: [],
      models: planModels,
      providerID: "openai",
      selections: { small: "openai/missing" },
    })
    const failedText = SetupPlugin.render(SetupPlugin.plan(models, "openai"), models, {
      kind: "failed",
      reason: "validation",
      message: "Setup was not applied because validation failed: small model is unavailable.",
      diagnostics: failedResult.diagnostics,
      report: { scope: "global", path: "/tmp/global/theiacode.jsonc", result: failedResult },
    })
    expect(failedText).toContain("Setup was not applied because validation failed")
    expect(failedText).toContain("Diagnostics:")
    expect(failedText).toContain("small model")
    expect(failedText).toContain("Validation: failed")
    expect(failedText).not.toContain("Preview only")
    expect(failedText).not.toContain("Merged into")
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

  it.effect("registers /setup without a feature flag gate", () =>
    Effect.gen(function* () {
      const { definitions, synthetic, run } = yield* mount
      expect(definitions.map((definition) => definition.name)).toEqual(["setup"])
      yield* run()
      expect(synthetic.at(-1)).toContain("## Setup")
    }),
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
    }).pipe(Effect.provide(Flag.testLayer([])))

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

describe("SetupPlugin command preview and apply", () => {
  const it = testEffect(Layer.empty)
  const tierModels = [
    Model.Info.default(Provider.ID.make("openai"), Model.ID.make("small")),
    Model.Info.default(Provider.ID.make("openai"), Model.ID.make("mid")),
    Model.Info.default(Provider.ID.make("openai"), Model.ID.make("big")),
  ]
  const flagLayer = (overrides = "-agent_roster") => {
    const states = Flag.resolve({ entries: [], channel: "local", overrides })
    return Layer.succeed(
      Flag.Service,
      Flag.Service.of({
        current: () => states,
        changes: () => Stream.empty,
        all: Effect.succeed(states),
        enabled: (key) => Effect.succeed(states[key].enabled),
      }),
    )
  }
  const commandLayer = (project: string, global: string, overrides?: string) =>
    Layer.mergeAll(
      configUpdateLayer(project, global),
      Layer.succeed(
        Location.Service,
        Location.Service.of(
          location(
            { directory: AbsolutePath.make(project) },
            { projectDirectory: AbsolutePath.make(project) },
          ),
        ),
      ),
      Global.layerWith({ config: global, home: path.join(global, "home") }),
      flagLayer(overrides),
      Layer.mock(Model.Service, { available: () => Effect.succeed(tierModels) }),
    )

  it.live("previews by default and applies the project document while preserving existing keys", () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        const global = path.join(tmp.path, "global")
        const project = path.join(tmp.path, "project")
        const globalFile = path.join(global, "opencode.json")
        const projectFile = path.join(project, "theiacode.jsonc")
        yield* Effect.promise(async () => {
          await fs.mkdir(global, { recursive: true })
          await fs.mkdir(project, { recursive: true })
          await fs.writeFile(
            globalFile,
            `${JSON.stringify({
              orchestration: { tiers: { small: "openai/big" } },
              presets: { cheap: { build: { model: "openai/small" } } },
            }, null, 2)}\n`,
          )
        })
        const layer = commandLayer(project, global)
        yield* Effect.gen(function* () {
          const { synthetic, run } = yield* mount
          yield* run("--project")
          const previewText = synthetic.at(-1) ?? ""
          expect(previewText).toContain("Preview only.")
          expect(previewText).toContain("Target scope: project")
          expect(previewText).toContain(`Configuration file: ${projectFile}`)
          expect(previewText).toContain("Preserved keys:")
          expect(previewText).toContain("orchestration.tiers.small")
          expect(previewText).toContain("presets.cheap.build.model")
          expect(previewText).toContain("Added keys:")
          expect(previewText).toContain("orchestration.tiers.medium")
          expect(previewText).toContain("Validation: passed")
          expect(previewText).toContain("Next steps:")
          expect(previewText).toContain("--live` to probe each configured model once")
          expect(previewText).not.toContain("Run `/check --live`")
          expect(previewText).toContain("/ulw")
          expect(previewText).toContain("/orchestration")
          expect(previewText).not.toContain("Restart theiacode")
          expect(yield* Effect.promise(() => Bun.file(projectFile).exists())).toBe(false)

          yield* run("apply --project --small openai/mid")
          const appliedText = synthetic.at(-1) ?? ""
          expect(appliedText).toContain(`Merged into the project configuration document at ${projectFile}.`)
          expect(appliedText).toContain(`Configuration file: ${projectFile}`)
          expect(appliedText).toContain("Validation: passed")
          expect(appliedText).toContain("Restart theiacode to activate the agent roster for newly enabled flags: agent_roster.")
          expect(appliedText).not.toContain("Preview only.")
          expect(yield* Effect.promise(() => Bun.file(projectFile).exists())).toBe(true)
          const document = Config.parseInline(yield* Effect.promise(() => Bun.file(projectFile).text()))
          expect(Option.isSome(document)).toBe(true)
          const info = Option.getOrThrow(document).info
          expect(info.orchestration?.tiers?.small).toBeUndefined()
          expect(info.orchestration?.tiers?.medium && refOf(info.orchestration.tiers.medium)).toBe("openai/mid")
          expect(info.orchestration?.tiers?.strong && refOf(info.orchestration.tiers.strong)).toBe("openai/big")
          expect(info.experimental).toEqual({
            agent_roster: true,
            council: true,
            completion_review: true,
            "task-graph": true,
            orchestration_agents: true,
          })
        }).pipe(Effect.provide(layer))
      }),
    ),
  )

  it.live("overwrites existing keys with --overwrite and preserves unrelated presets", () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        const global = path.join(tmp.path, "global")
        const project = path.join(tmp.path, "project")
        const globalFile = path.join(global, "opencode.json")
        const projectFile = path.join(project, "theiacode.jsonc")
        yield* Effect.promise(async () => {
          await fs.mkdir(global, { recursive: true })
          await fs.mkdir(project, { recursive: true })
          await fs.writeFile(
            globalFile,
            `${JSON.stringify({
              orchestration: { tiers: { small: "openai/big" } },
              presets: { cheap: { build: { model: "openai/small" } } },
            }, null, 2)}\n`,
          )
        })
        const layer = commandLayer(project, global)
        yield* Effect.gen(function* () {
          const { synthetic, run } = yield* mount
          yield* run("apply --overwrite --small openai/mid")
          const text = synthetic.at(-1) ?? ""
          expect(text).toContain(`Merged into the global configuration document at ${globalFile}.`)
          expect(text).toContain("Changed keys:")
          expect(text).toContain("orchestration.tiers.small")
          expect(text).toContain("Preserved keys:")
          expect(text).toContain("presets.cheap.build.model")
          expect(text).toContain("Restart theiacode to activate the agent roster")
          const document = Config.parseInline(yield* Effect.promise(() => Bun.file(globalFile).text()))
          expect(Option.isSome(document)).toBe(true)
          const info = Option.getOrThrow(document).info
          expect(info.orchestration?.tiers?.small && refOf(info.orchestration.tiers.small)).toBe("openai/mid")
          expect(info.orchestration?.tiers?.medium && refOf(info.orchestration.tiers.medium)).toBe("openai/mid")
          expect(info.orchestration?.tiers?.strong && refOf(info.orchestration.tiers.strong)).toBe("openai/big")
          expect(info.presets?.cheap?.build?.model && refOf(info.presets.cheap.build.model)).toBe("openai/small")

          yield* run("apply project --overwrite --medium openai/big")
          const projectText = yield* Effect.promise(() => Bun.file(projectFile).text())
          const projectDocument = Config.parseInline(projectText)
          expect(Option.isSome(projectDocument)).toBe(true)
          const projectInfo = Option.getOrThrow(projectDocument).info
          expect(projectInfo.orchestration?.tiers?.small && refOf(projectInfo.orchestration.tiers.small)).toBe("openai/small")
          expect(projectInfo.orchestration?.tiers?.medium && refOf(projectInfo.orchestration.tiers.medium)).toBe("openai/big")
          expect(projectInfo.orchestration?.tiers?.strong && refOf(projectInfo.orchestration.tiers.strong)).toBe("openai/big")
        }).pipe(Effect.provide(layer))
      }),
    ),
  )

  it.live("does not request a restart when agent_roster is already enabled", () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        const global = path.join(tmp.path, "global")
        const project = path.join(tmp.path, "project")
        const globalFile = path.join(global, "opencode.json")
        yield* Effect.promise(async () => {
          await fs.mkdir(global, { recursive: true })
          await fs.mkdir(project, { recursive: true })
          await fs.writeFile(globalFile, `${JSON.stringify({ experimental: { agent_roster: true } })}\n`)
        })
        yield* Effect.gen(function* () {
          const { synthetic, run } = yield* mount
          yield* run("apply")
          const text = synthetic.at(-1) ?? ""
          expect(text).toContain("Validation: passed")
          expect(text).not.toContain("Restart theiacode")
        }).pipe(Effect.provide(commandLayer(project, global, "-agent_roster")))
      }),
    ),
  )
})
