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

  test("reports invalid or unavailable selections and falls back to the heuristic", () => {
    const result = Orchestration.planPatch({
      entries: [entry({})],
      models,
      providerID: "openai",
      selections: { small: "openai/missing", medium: "openai/big" },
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
    expect(result.tiers.every((tier) => tier.source === "unresolved" && tier.selection === undefined)).toBe(true)
    expect(result.patch).not.toHaveProperty("orchestration")
    expect(result.patch.experimental).toEqual(Orchestration.STARTER_FLAGS)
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
        flags: { presets: true, agent_roster: true, setup_command: true },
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
      setup_command: true,
      health_check: false,
      verify_command: false,
      council: false,
      presets: true,
      agent_roster: true,
      model_fallback: false,
      orchestration_keyword: false,
      task_scheduler: false,
      completion_review: false,
      "task-graph": false,
      agent_workspaces: false,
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
