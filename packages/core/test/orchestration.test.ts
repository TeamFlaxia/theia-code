import { describe, expect, test } from "bun:test"
import { Config } from "@opencode/core/config"
import { Orchestration } from "@opencode/core/orchestration"
import { AbsolutePath } from "@opencode/core/schema"
import { Agent } from "@opencode/schema/agent"
import type { Entry } from "@opencode/schema/config"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import { Effect, Option } from "effect"

const entry = (config: object, path = "/tmp/opencode.json"): Entry => {
  const document = Option.getOrThrow(Config.parseInline(JSON.stringify(config)))
  return { type: "document", path: AbsolutePath.make(path), info: document.info }
}

const model = (providerID: string, id: string, extra: Partial<Model.Info> = {}): Model.Info => ({
  ...Model.Info.default(Provider.ID.make(providerID), Model.ID.make(id)),
  ...extra,
})

const refText = (ref: Model.Ref | undefined) =>
  ref === undefined ? undefined : `${ref.providerID}/${ref.id}`

const agent = (id: string, extra: Partial<Agent.Info> = {}): Agent.Info => ({
  ...Agent.Info.default(Agent.ID.make(id)),
  ...extra,
})

describe("Orchestration.planPatch", () => {
  const models = [model("openai", "small"), model("openai", "mid"), model("openai", "big")]

  test("uses configured selections and heuristic picks for omitted tiers", () => {
    const result = Orchestration.planPatch({
      entries: [entry({})],
      models,
      providerID: "openai",
      selections: { small: "openai/big" },
    })
    expect(result.diagnostics).toEqual([])
    expect(result.tiers).toEqual([
      expect.objectContaining({ tier: "small", selection: "openai/big", source: "configured" }),
      expect.objectContaining({ tier: "medium", selection: "openai/mid", source: "heuristic" }),
      expect.objectContaining({ tier: "strong", selection: "openai/big", source: "heuristic" }),
    ])
    expect(result.patch.$schema).toBe(Orchestration.SCHEMA_URL)
    expect(result.patch.orchestration?.tiers).toBeDefined()
    expect(result.patch.experimental).toEqual(Orchestration.STARTER_FLAGS)
    expect(result.patch).not.toHaveProperty("agents")
    expect(result.summary).toContain("`small` → `openai/big`")
  })

  test("omits $schema when the configuration already sets one", () => {
    const result = Orchestration.planPatch({
      entries: [entry({ $schema: "https://example.com/schema.json" })],
      models,
      providerID: "openai",
    })
    expect(result.patch).not.toHaveProperty("$schema")
  })

  test("omits council from the default patch when fewer than two distinct models are available", () => {
    const result = Orchestration.planPatch({
      entries: [entry({})],
      models: [model("openai", "only")],
      providerID: "openai",
    })
    expect(result.diagnostics).toEqual([])
    expect(result.warnings).toEqual([
      expect.stringContaining("fewer than 2 distinct available models"),
    ])
    expect(result.patch.council).toBeUndefined()
    expect(result.patch.experimental).toEqual({
      agent_roster: true,
      completion_review: true,
      "task-graph": true,
      orchestration_agents: true,
    })
    expect(result.patch.experimental).not.toHaveProperty("council")
    expect(result.patch.experimental).not.toHaveProperty("agent_workspaces")
    expect(result.effective.council).toBeUndefined()
    expect(result.validation.ok).toBe(true)
  })

  test("auto-generates council from two or more distinct available models", () => {
    const result = Orchestration.planPatch({
      entries: [entry({})],
      models,
      providerID: "openai",
    })
    expect(result.warnings).toEqual([])
    expect(result.diagnostics).toEqual([])
    expect(result.patch.experimental?.council).toBe(true)
    expect(result.patch.council?.models).toEqual(["openai/small", "openai/mid", "openai/big"])
    expect(result.effective.council?.models).toEqual(["openai/small", "openai/mid", "openai/big"])
  })

  test("accepts explicit two-model council and synthesizer selections", () => {
    const result = Orchestration.planPatch({
      entries: [entry({})],
      models,
      providerID: "openai",
      council: ["openai/big", "openai/small"],
      councilSynthesizer: "openai/mid",
    })
    expect(result.diagnostics).toEqual([])
    expect(result.patch.council).toEqual({
      models: ["openai/big", "openai/small"],
      synthesizer: "openai/mid",
    })
    expect(result.effective.council).toEqual({
      models: ["openai/big", "openai/small"],
      synthesizer: "openai/mid",
    })
    expect(result.patch.experimental?.council).toBe(true)
    expect(result.validation.ok).toBe(true)
  })

  test("keeps the provider-relative heuristic and lets explicit selections cross providers", () => {
    const result = Orchestration.planPatch({
      entries: [entry({})],
      models: [...models, model("anthropic", "other")],
      providerID: "anthropic",
    })
    expect(result.patch.orchestration?.tiers).toEqual({
      small: "anthropic/other",
      medium: "anthropic/other",
      strong: "anthropic/other",
    })
    const selected = Orchestration.planPatch({
      entries: [entry({})],
      models: [...models, model("anthropic", "other")],
      providerID: "anthropic",
      selections: { small: "openai/small" },
    })
    expect(selected.patch.orchestration?.tiers?.small).toBe("openai/small")
    expect(selected.tiers.find((tier) => tier.tier === "small")).toMatchObject({
      selection: "openai/small",
      source: "configured",
    })
  })

  test("writes role and task profile selections from plain and structured inputs", () => {
    const result = Orchestration.planPatch({
      entries: [entry({})],
      models,
      providerID: "openai",
      roles: {
        reviewer: "openai/big",
        explore: "small",
        librarian: { model: "openai/mid" },
      },
      tasks: {
        review: { agent: "general", tier: "strong", verify: "off" },
        docs: { model: "openai/big" },
        custom: "reviewer",
      },
    })
    expect(result.diagnostics).toEqual([])
    expect(result.patch.agents).toEqual({
      reviewer: { model: "openai/big" },
      explore: { tier: "small" },
      librarian: { model: "openai/mid" },
    })
    expect(result.patch.orchestration?.tasks).toEqual({
      review: { agent: "general", tier: "strong", verify: "off" },
      docs: { model: "openai/big" },
      custom: { agent: "reviewer" },
    })
    expect(result.effective.agents).toMatchObject({
      reviewer: { model: "openai/big" },
      explore: { tier: "small" },
      librarian: { model: "openai/mid" },
    })
    expect(result.effective.tasks.review).toMatchObject({
      agent: "general",
      tier: "strong",
      verify: "off",
    })
    expect(result.effective.tasks.docs?.model).toBe("openai/big")
  })

  test("preserves existing configuration keys unless overwrite is set", () => {
    const entries = [
      entry({
        orchestration: {
          tiers: { small: "openai/big" },
          tasks: { review: { tier: "small", verify: "off" } },
        },
        agents: {
          reviewer: { model: "openai/small" },
          explore: { models: ["openai/mid"], selection: "ordered" },
        },
        presets: { cheap: { build: { model: "openai/small" } } },
        council: { models: ["openai/small", "openai/mid"], synthesizer: "openai/big" },
        fallback: ["openai/mid"],
        experimental: { agent_roster: true, council: true },
      }),
    ]
    const result = Orchestration.planPatch({
      entries,
      models,
      providerID: "openai",
      selections: { small: "openai/mid", medium: "openai/big", strong: "openai/small" },
      roles: { reviewer: "openai/big", explore: { tier: "strong" }, build: "small" },
      tasks: { review: { tier: "strong" }, docs: { agent: "general", verify: "off" } },
      council: ["openai/big", "openai/small"],
      councilSynthesizer: "openai/mid",
      fallback: ["openai/small"],
      candidates: true,
    })
    expect(result.patch.orchestration?.tiers).toEqual({
      medium: "openai/big",
      strong: "openai/small",
    })
    expect(result.patch.agents).toMatchObject({ build: { tier: "small" } })
    expect(result.patch.agents).not.toHaveProperty("reviewer")
    expect(result.patch.agents).not.toHaveProperty("explore")
    expect(result.patch.orchestration?.tasks).toEqual({
      docs: { agent: "general", verify: "off" },
    })
    expect(result.patch.council).toBeUndefined()
    expect(result.patch.fallback).toBeUndefined()
    expect(result.patch.presets).toBeUndefined()
    expect(result.keys.preserved).toContain("orchestration.tiers.small")
    expect(result.keys.preserved).toContain("orchestration.tasks.review.tier")
    expect(result.keys.preserved).toContain("orchestration.tasks.review.verify")
    expect(result.keys.preserved).toContain("agents.reviewer.model")
    expect(result.keys.preserved).toContain("agents.explore.models")
    expect(result.keys.preserved).toContain("agents.explore.selection")
    expect(result.keys.preserved).toContain("council.models")
    expect(result.keys.preserved).toContain("council.synthesizer")
    expect(result.keys.preserved).toContain("fallback")
    expect(result.keys.preserved).toContain("presets.cheap.build.model")
    expect(result.keys.added).toContain("orchestration.tiers.medium")
    expect(result.keys.added).toContain("orchestration.tiers.strong")
    expect(result.keys.added).toContain("agents.build.tier")
    expect(result.keys.added).toContain("orchestration.tasks.docs.agent")
    expect(result.keys.added).toContain("experimental.completion_review")
    expect(result.keys.added).toContain("experimental.task-graph")
    expect(result.keys.added).toContain("experimental.orchestration_agents")
    expect(result.effective.tiers).toEqual({
      small: "openai/big",
      medium: "openai/big",
      strong: "openai/small",
    })
    expect(result.effective.agents.reviewer).toEqual({ model: "openai/small" })
    expect(result.effective.agents.explore).toEqual({
      models: ["openai/mid"],
      selection: "ordered",
    })
    expect(result.effective.agents.build).toEqual({ tier: "small" })
    expect(result.effective.tasks.review).toMatchObject({ tier: "small", verify: "off" })
    expect(result.effective.tasks.docs).toMatchObject({ agent: "general", verify: "off" })
    expect(result.effective.council).toEqual({
      models: ["openai/small", "openai/mid"],
      synthesizer: "openai/big",
    })
    expect(result.effective.fallback).toEqual(["openai/mid"])
    expect(result.validation.ok).toBe(true)
  })

  test("replaces existing keys with --overwrite while preserving unselected presets", () => {
    const entries = [
      entry({
        orchestration: {
          tiers: { small: "openai/big" },
          tasks: { review: { tier: "small", verify: "off" } },
        },
        agents: {
          reviewer: { model: "openai/small" },
          explore: { models: ["openai/mid"], selection: "ordered" },
        },
        presets: { cheap: { build: { model: "openai/small" } } },
        council: { models: ["openai/small", "openai/mid"], synthesizer: "openai/big" },
        fallback: ["openai/mid"],
        experimental: { agent_roster: true, council: true },
      }),
    ]
    const result = Orchestration.planPatch({
      entries,
      models,
      providerID: "openai",
      overwrite: true,
      selections: { small: "openai/mid", medium: "openai/big", strong: "openai/small" },
      roles: { reviewer: "openai/big", explore: { tier: "strong" } },
      tasks: { review: { tier: "strong" } },
      council: ["openai/big", "openai/small"],
      councilSynthesizer: "openai/mid",
      fallback: ["openai/small"],
    })
    expect(result.patch.orchestration?.tiers).toEqual({
      small: "openai/mid",
      medium: "openai/big",
      strong: "openai/small",
    })
    expect(result.patch.agents).toEqual({
      reviewer: { model: "openai/big" },
      explore: {
        tier: "strong",
        models: null,
        selection: null,
      },
    })
    expect(result.patch.orchestration?.tasks).toEqual({
      review: { tier: "strong", verify: null },
    })
    expect(result.patch.council).toEqual({
      models: ["openai/big", "openai/small"],
      synthesizer: "openai/mid",
    })
    expect(result.patch.fallback).toEqual(["openai/small"])
    expect(result.patch.presets).toBeUndefined()
    expect(result.keys.changed).toContain("orchestration.tiers.small")
    expect(result.keys.changed).toContain("orchestration.tasks.review.tier")
    expect(result.keys.changed).toContain("orchestration.tasks.review.verify")
    expect(result.keys.changed).toContain("agents.reviewer.model")
    expect(result.keys.changed).toContain("agents.explore.models")
    expect(result.keys.changed).toContain("agents.explore.selection")
    expect(result.keys.changed).toContain("council.models")
    expect(result.keys.changed).toContain("council.synthesizer")
    expect(result.keys.changed).toContain("fallback")
    expect(result.keys.preserved).toContain("presets.cheap.build.model")
    expect(result.effective.tiers).toEqual({
      small: "openai/mid",
      medium: "openai/big",
      strong: "openai/small",
    })
    expect(result.effective.agents.reviewer).toEqual({ model: "openai/big" })
    expect(result.effective.agents.explore).toEqual({ tier: "strong" })
    expect(result.effective.tasks.review?.tier).toBe("strong")
    expect(result.effective.council).toEqual({
      models: ["openai/big", "openai/small"],
      synthesizer: "openai/mid",
    })
    expect(result.effective.fallback).toEqual(["openai/small"])
    expect(result.validation.ok).toBe(true)
  })

  test("reports invalid or unavailable selections without heuristic fallback", () => {
    const invalid = Orchestration.planPatch({
      entries: [entry({})],
      models,
      providerID: "openai",
      selections: { small: "not-a-ref" },
    })
    expect(invalid.diagnostics).toEqual([
      expect.objectContaining({ tier: "small", code: "invalid-selection" }),
    ])
    expect(invalid.patch.orchestration?.tiers?.small).toBeUndefined()
    expect(invalid.validation.ok).toBe(false)
    expect(invalid.validation.messages).toContain("small model selection is invalid.")

    const unavailable = Orchestration.planPatch({
      entries: [entry({})],
      models,
      providerID: "openai",
      selections: { small: "openai/missing", medium: "openai/big" },
      roles: { reviewer: "openai/missing" },
      tasks: { docs: { model: "openai/missing" } },
      council: ["openai/missing", "openai/big"],
      fallback: ["openai/missing", "openai/big"],
    })
    expect(unavailable.diagnostics).toEqual([
      expect.objectContaining({ tier: "small", code: "unavailable-selection" }),
      expect.objectContaining({ code: "unavailable-selection", message: expect.stringContaining("role reviewer") }),
      expect.objectContaining({ code: "unavailable-selection", message: expect.stringContaining("task docs") }),
      expect.objectContaining({ code: "unavailable-selection", message: expect.stringContaining("council.models[0]") }),
      expect.objectContaining({ code: "unavailable-selection", message: expect.stringContaining("fallback[0]") }),
    ])
    expect(unavailable.validation.ok).toBe(false)
  })

  test("uses the heuristic only when --fallback-heuristic is requested", () => {
    const result = Orchestration.planPatch({
      entries: [entry({})],
      models,
      providerID: "openai",
      fallbackHeuristic: true,
      selections: { small: "openai/missing" },
      roles: { reviewer: "openai/missing" },
      tasks: { docs: { model: "openai/missing", tier: "strong" } },
      council: ["openai/missing", "openai/big"],
      councilSynthesizer: "openai/missing",
      fallback: ["openai/missing"],
    })
    expect(result.diagnostics.length).toBeGreaterThanOrEqual(6)
    expect(result.patch.orchestration?.tiers?.small).toBe("openai/small")
    expect(result.tiers.find((tier) => tier.tier === "small")).toMatchObject({
      selection: "openai/small",
      source: "heuristic",
    })
    expect(result.patch.agents?.reviewer).toEqual({ model: "openai/big" })
    expect(result.patch.orchestration?.tasks?.docs?.model).toBe("openai/big")
    expect(result.patch.council?.models).toEqual(["openai/small", "openai/mid", "openai/big"])
    expect(result.patch.council?.synthesizer).toBe("openai/big")
    expect(result.patch.fallback).toEqual(["openai/small", "openai/mid", "openai/big"])
    expect(result.validation.ok).toBe(true)
    expect(result.validation.messages).toContain(
      `Resolved ${result.diagnostics.length} selection diagnostics with the heuristic.`,
    )
  })

  test("reports invalid or unavailable selections and falls back to the heuristic", () => {
    const result = Orchestration.planPatch({
      entries: [entry({})],
      models,
      providerID: "openai",
      selections: { small: "openai/missing", medium: "openai/big" },
      fallbackHeuristic: true,
    })
    expect(result.diagnostics).toEqual([
      expect.objectContaining({ tier: "small", code: "unavailable-selection" }),
    ])
    expect(result.tiers).toEqual([
      expect.objectContaining({ tier: "small", selection: "openai/small", source: "heuristic" }),
      expect.objectContaining({ tier: "medium", selection: "openai/big", source: "configured" }),
      expect.objectContaining({ tier: "strong", selection: "openai/big", source: "heuristic" }),
    ])
  })

  test("writes candidate agent lists using the resolved tier models", () => {
    const result = Orchestration.planPatch({
      entries: [entry({})],
      models,
      providerID: "openai",
      selections: { strong: "openai/mid" },
      candidates: true,
    })
    expect(result.diagnostics).toEqual([])
    expect(result.patch.agents?.explore).toBeDefined()
    expect(result.patch.agents?.build).toBeDefined()
    const agents = JSON.stringify(result.patch.agents)
    expect(agents).toContain("openai/mid")
    expect(agents).toContain("ordered")
    expect(agents).toContain("primary")
    expect(result.summary).toContain("Candidate model lists")
  })

  test("reports no usable models and leaves tier mappings empty", () => {
    const result = Orchestration.planPatch({
      entries: [entry({})],
      models: [],
      providerID: "openai",
    })
    expect(result.diagnostics).toEqual([
      expect.objectContaining({ code: "no-usable-model" }),
    ])
    expect(result.warnings).toEqual([
      expect.stringContaining("fewer than 2 distinct available models"),
    ])
    expect(result.tiers.every((tier) => tier.source === "unresolved" && tier.selection === undefined)).toBe(true)
    expect(result.patch).not.toHaveProperty("orchestration")
    expect(result.patch.experimental).toEqual({
      agent_roster: true,
      completion_review: true,
      "task-graph": true,
      orchestration_agents: true,
    })
    expect(result.patch.$schema).toBe(Orchestration.SCHEMA_URL)
  })

  test("accepts explicit selection objects", () => {
    const result = Orchestration.planPatch({
      entries: [entry({})],
      models,
      providerID: "openai",
      selections: { medium: { providerID: Provider.ID.make("openai"), model: Model.ID.make("big") } },
    })
    expect(result.diagnostics).toEqual([])
    expect(result.tiers.find((tier) => tier.tier === "medium")).toMatchObject({
      selection: "openai/big",
      source: "configured",
    })
  })
})

describe("Orchestration.snapshot", () => {
  test("resolves tiers, agents, presets, tasks, scheduler, flags, and config paths", async () => {
    const models = [model("openai", "small"), model("openai", "mid"), model("openai", "big")]
    const agents = [
      agent("plan"),
      agent("explore"),
      agent("build", {
        model: Model.Ref.make({ providerID: Provider.ID.make("openai"), id: Model.ID.make("big") }),
      }),
      agent("reviewer", {
        models: [
          Model.Ref.make({ providerID: Provider.ID.make("openai"), id: Model.ID.make("mid") }),
          Model.Ref.make({ providerID: Provider.ID.make("openai"), id: Model.ID.make("small") }),
        ],
        selection: "primary",
      }),
      agent("general", { tier: "strong" }),
      agent("librarian"),
    ]
    const state = await Effect.runPromise(
      Orchestration.snapshot({
        entries: [
          entry({
            model: "openai/mid",
            preset: "cheap",
            presets: { cheap: { explore: { model: "openai/small" } } },
            orchestration: {
              tiers: { small: "openai/big", strong: "anthropic/missing" },
              tasks: { review: { tier: "small" }, custom: { agent: "build" } },
              scheduler: { max_concurrent: 5, isolation: "jj" },
            },
            fallback: ["openai/small"],
            council: { models: ["openai/mid"], synthesizer: "openai/big" },
          }),
        ],
        models,
        agents,
        flags: { agent_roster: true },
      }),
    )

    expect(state.sessionModel.source).toBe("config")
    expect(refText(state.sessionModel.model)).toBe("openai/mid")
    expect(state.tiers.small).toMatchObject({ configured: "openai/big", source: "tiers" })
    expect(refText(state.tiers.small.resolved)).toBe("openai/big")
    expect(state.tiers.medium).toMatchObject({ source: "heuristic" })
    expect(refText(state.tiers.medium.resolved)).toBe("openai/mid")
    expect(state.tiers.strong).toMatchObject({ configured: "anthropic/missing", source: "heuristic" })
    expect(refText(state.tiers.strong.resolved)).toBe("openai/big")

    expect(state.agents.map((item) => item.id)).toEqual([
      "build",
      "explore",
      "general",
      "librarian",
      "plan",
      "reviewer",
    ])
    const byID = Object.fromEntries(state.agents.map((item) => [item.id, item]))
    expect(byID.build?.source).toBe("agent-model")
    expect(refText(byID.build?.resolved)).toBe("openai/big")
    expect(byID.explore?.source).toBe("preset")
    expect(byID.explore?.preset).toBe("cheap")
    expect(refText(byID.explore?.resolved)).toBe("openai/small")
    expect(byID.reviewer?.source).toBe("agent-candidates")
    expect(byID.reviewer?.selection).toBe("primary")
    expect(refText(byID.reviewer?.resolved)).toBe("openai/mid")
    expect(byID.general?.source).toBe("agent-tier")
    expect(refText(byID.general?.resolved)).toBe("openai/big")
    expect(byID.librarian?.source).toBe("cheap-small")
    expect(refText(byID.librarian?.resolved)).toBe("openai/big")
    expect(byID.librarian?.explanation).toContain("configured orchestration.tiers")
    expect(byID.plan?.source).toBe("session-model")
    expect(refText(byID.plan?.resolved)).toBe("openai/mid")

    expect(state.activePreset).toBe("cheap")
    expect(state.presets).toEqual([
      { name: "cheap", choices: [{ agent: "explore", model: "openai/small" }] },
    ])
    expect(state.tasks.map((task) => [task.name, task.source])).toEqual([
      ["custom", "custom"],
      ["docs", "builtin"],
      ["implement", "builtin"],
      ["research", "builtin"],
      ["review", "overridden"],
    ])
    expect(state.scheduler).toMatchObject({
      max_concurrent: 5,
      max_per_provider: 2,
      max_attempts: 3,
      isolation: "jj",
      verification: "task",
    })
    expect(state.fallback).toEqual(["openai/small"])
    expect(state.council).toEqual({ models: ["openai/mid"], synthesizer: "openai/big" })
    expect(state.orchestration).toEqual({ tiers: { small: "openai/big", strong: "anthropic/missing" } })
    expect(state.flags).toEqual({
      council: false,
      agent_roster: true,
      completion_review: false,
      "task-graph": false,
      agent_workspaces: false,
      orchestration_agents: false,
    })
    expect(state.configPaths).toEqual(["/tmp/opencode.json"])
  })

  test("handles no available models gracefully", async () => {
    const state = await Effect.runPromise(
      Orchestration.snapshot({
        entries: [entry({})],
        models: [],
        agents: [agent("general", { tier: "strong" })],
        flags: {},
      }),
    )
    expect(state.sessionModel.source).toBe("unresolved")
    expect(state.sessionModel.model).toBeUndefined()
    expect(state.tiers.small.source).toBe("unresolved")
    expect(state.tiers.medium.source).toBe("unresolved")
    expect(state.tiers.strong.source).toBe("unresolved")
    expect(state.agents[0]?.id).toBe("general")
    expect(state.agents[0]?.source).toBe("unresolved")
  })
})
