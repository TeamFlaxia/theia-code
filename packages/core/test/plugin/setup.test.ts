import { describe, expect, test } from "bun:test"
import { Config } from "@opencode/core/config"
import { SetupPlugin } from "@opencode/core/plugin/setup"
import { Option } from "effect"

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
  test("picks the cheapest available model for read-heavy roles", () => {
    const plan = SetupPlugin.plan(models, "openai")
    expect(plan.small?.id).toBe("small")
    for (const role of ["explore", "librarian", "observer"]) expect(plan.agents[role]).toEqual({ tier: "small" })
  })

  test("picks the priciest same-provider model for the strong roles", () => {
    const plan = SetupPlugin.plan(models, "openai")
    expect(plan.strong?.id).toBe("big")
    for (const role of ["build", "plan", "reviewer", "architect", "designer"])
      expect(plan.agents[role]).toEqual({ tier: "strong" })
  })

  test("pins concrete ids when asked", () => {
    const plan = SetupPlugin.plan(models, "openai", true)
    expect(plan.agents.explore).toEqual({ model: { providerID: "openai", model: "small" } })
    expect(plan.agents.reviewer).toEqual({ model: { providerID: "openai", model: "big" } })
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

  test("handles a single usable model without duplicating the council pair", () => {
    const plan = SetupPlugin.plan([chat({ id: "only", cost: 1 })], "openai")
    expect(plan.small?.id).toBe("only")
    expect(plan.strong?.id).toBe("only")
    expect(plan.council).toBeUndefined()
    expect(plan.fallback).toEqual([])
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
    expect(plan.fallback).toEqual(["openai/pro"])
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

  test("builds a fallback chain from the same usable provider pool without the small model and a council pair", () => {
    const plan = SetupPlugin.plan(models, "openai")
    expect(plan.fallback).toEqual(["openai/big", "openai/mid"])
    expect(plan.council).toEqual({ models: ["openai/big", "openai/small"] })
  })

  test("includes scheduler defaults and task profiles using provider-relative tiers", () => {
    const plan = SetupPlugin.plan(models, "openai")
    expect(plan.orchestration.scheduler).toEqual({
      max_concurrent: 3,
      max_per_provider: 2,
      task_timeout_minutes: 10,
      max_attempts: 3,
      verification: "task",
      max_parallel_verifications: 1,
      allow_parallel_without_paths: true,
      isolation: "none",
      workspace_ttl_minutes: 60,
      keep_failed_workspaces: true,
    })
    expect(plan.orchestration.scheduler).not.toHaveProperty("max_cost_per_task")
    expect(plan.orchestration.scheduler).not.toHaveProperty("workspace_root")
    expect(plan.orchestration.scheduler).not.toHaveProperty("workspace_setup")
    expect(plan.orchestration.tasks).toEqual({
      research: { agent: "explore", tier: "small" },
      implement: { agent: "general", tier: "medium", verify: "task" },
      review: { agent: "reviewer", tier: "strong", verify: "typecheck" },
      docs: { agent: "general", tier: "small", verify: "off" },
    })
  })

  test("uses concrete task profile models when pinned", () => {
    const plan = SetupPlugin.plan(models, "openai", true)
    expect(plan.orchestration.tasks).toEqual({
      research: { agent: "explore", model: "openai/small" },
      implement: { agent: "general", model: "openai/mid", verify: "task" },
      review: { agent: "reviewer", model: "openai/big", verify: "typecheck" },
      docs: { agent: "general", model: "openai/small", verify: "off" },
    })
  })

  test("limits the fallback chain to three models and omits the small model", () => {
    const plan = SetupPlugin.plan(
      [
        chat({ id: "small", cost: 1 }),
        chat({ id: "m1", cost: 2 }),
        chat({ id: "m2", cost: 3 }),
        chat({ id: "m3", cost: 4 }),
        chat({ id: "m4", cost: 5 }),
      ],
      "openai",
    )
    expect(plan.small?.id).toBe("small")
    expect(plan.fallback).toEqual(["openai/m1", "openai/m2", "openai/m3"])
  })

  test("handles an installation with no models", () => {
    const plan = SetupPlugin.plan([], undefined)
    expect(plan.small).toBeUndefined()
    expect(plan.medium).toBeUndefined()
    expect(plan.agents).toEqual({})
    expect(plan.fallback).toEqual([])
    expect(plan.council).toBeUndefined()
    expect(plan.orchestration.scheduler.max_concurrent).toBe(3)
    expect(plan.orchestration.scheduler.isolation).toBe("none")
    expect(plan.orchestration.scheduler.workspace_ttl_minutes).toBe(60)
    expect(plan.orchestration.scheduler.keep_failed_workspaces).toBe(true)
    expect(plan.orchestration.tasks).toEqual({
      research: { agent: "explore" },
      implement: { agent: "general", verify: "task" },
      review: { agent: "reviewer", verify: "typecheck" },
      docs: { agent: "general", verify: "off" },
    })
  })

  test("handles an installation with only unusable models", () => {
    const plan = SetupPlugin.plan([chat({ id: "embed", type: "embedding", cost: 0 })], "openai")
    expect(plan.small).toBeUndefined()
    expect(plan.strong).toBeUndefined()
    expect(plan.fallback).toEqual([])
  })
})

describe("SetupPlugin.starterConfig", () => {
  test("produces a patch that decodes as Config.Patch", () => {
    const patch = SetupPlugin.starterConfig(SetupPlugin.plan(models, "openai"))
    expect(patch.agents?.explore?.tier).toBe("small")
    expect(patch.agents?.reviewer?.tier).toBe("strong")
    expect(patch.presets?.cheap?.explore).toEqual({ tier: "small" })
    expect(patch.presets?.strong?.reviewer).toEqual({ tier: "strong" })
    expect(patch.council?.models?.map(refOf)).toEqual(["openai/big", "openai/small"])
    expect(patch.fallback?.map(refOf)).toEqual(["openai/big", "openai/mid"])
    expect(patch.orchestration?.scheduler?.max_concurrent).toBe(3)
    expect(patch.orchestration?.scheduler?.isolation).toBe("none")
    expect(patch.orchestration?.scheduler?.workspace_ttl_minutes).toBe(60)
    expect(patch.orchestration?.scheduler?.keep_failed_workspaces).toBe(true)
    expect(patch.orchestration?.scheduler?.workspace_root).toBeUndefined()
    expect(patch.orchestration?.scheduler?.workspace_setup).toBeUndefined()
    expect(patch.orchestration?.tasks?.research?.agent).toBe("explore")
  })

  test("decodes pinned ids into model choices", () => {
    const patch = SetupPlugin.starterConfig(SetupPlugin.plan(models, "openai", true))
    expect(patch.agents?.explore?.model && refOf(patch.agents.explore.model)).toBe("openai/small")
    expect(patch.presets?.cheap?.explore?.model && refOf(patch.presets.cheap.explore.model)).toBe("openai/small")
    expect(patch.orchestration?.tasks?.implement?.model).toBe("openai/mid")
    expect(patch.orchestration?.tasks?.review?.model).toBe("openai/big")
  })

  test("omits orchestration model fields when no models are available", () => {
    const patch = SetupPlugin.starterConfig(SetupPlugin.plan([], undefined, true))
    expect(patch.orchestration?.tasks?.research?.tier).toBeUndefined()
    expect(patch.orchestration?.tasks?.research?.model).toBeUndefined()
    expect(patch.orchestration?.tasks?.implement?.verify).toBe("task")
  })

  test("generated configuration resolves through Config decoding", () => {
    const patch = SetupPlugin.starterConfig(SetupPlugin.plan(models, "openai"))
    const document = Config.parseInline(JSON.stringify({
      agents: patch.agents,
      presets: patch.presets,
      fallback: patch.fallback,
      council: patch.council,
      orchestration: patch.orchestration,
      experimental: patch.experimental,
    }))
    expect(Option.isSome(document)).toBe(true)
    const entries = [Option.getOrThrow(document)]
    const fallback = Config.latest(entries, "fallback")
    expect(fallback?.map((entry) => `${entry.providerID}/${entry.model}`)).toEqual(["openai/big", "openai/mid"])
    const orchestration = Config.latest(entries, "orchestration")
    expect(orchestration?.scheduler?.max_attempts).toBe(3)
    expect(orchestration?.scheduler?.isolation).toBe("none")
    expect(orchestration?.scheduler?.workspace_ttl_minutes).toBe(60)
    expect(orchestration?.scheduler?.keep_failed_workspaces).toBe(true)
    expect(orchestration?.tasks?.implement?.tier).toBe("medium")
    expect(orchestration?.tasks?.implement?.verify).toBe("task")
    expect(orchestration?.tasks?.review?.verify).toBe("typecheck")
  })

  test("pinned configuration resolves concrete orchestration model refs", () => {
    const patch = SetupPlugin.starterConfig(SetupPlugin.plan(models, "openai", true))
    const document = Config.parseInline(JSON.stringify({ orchestration: patch.orchestration }))
    expect(Option.isSome(document)).toBe(true)
    const orchestration = Config.latest([Option.getOrThrow(document)], "orchestration")
    expect(orchestration?.tasks?.implement?.model).toBe("openai/mid")
    expect(orchestration?.tasks?.review?.model).toBe("openai/big")
    expect(orchestration?.scheduler?.isolation).toBe("none")
    expect(orchestration?.scheduler?.workspace_ttl_minutes).toBe(60)
    expect(orchestration?.scheduler?.keep_failed_workspaces).toBe(true)
  })
})

describe("SetupPlugin.render", () => {
  test("previews tiers and points at the apply command", () => {
    const text = SetupPlugin.render(SetupPlugin.plan(models, "openai"), models, undefined)
    expect(text).toContain("Preview only")
    expect(text).toContain("@small")
    expect(text).toContain("@strong")
    expect(text).toContain('"orchestration"')
    expect(text).toContain('"implement"')
    expect(text).toContain('"max_concurrent": 3')
    expect(text).toContain('"isolation": "none"')
    expect(text).toContain('"workspace_ttl_minutes": 60')
    expect(text).toContain('"keep_failed_workspaces": true')
    expect(text).toContain("Workspace isolation is opt-in")
    expect(text).toContain("agent_workspaces")
    expect(text).toContain("workspace_setup")
  })

  test("explains a pinned configuration", () => {
    const text = SetupPlugin.render(SetupPlugin.plan(models, "openai", true), models, undefined)
    expect(text).toContain("Pinned")
    expect(text).toContain("openai/small")
  })

  test("says which document an applied run wrote", () => {
    const text = SetupPlugin.render(SetupPlugin.plan(models, "openai"), models, "project")
    expect(text).toContain("Merged into the project configuration document")
  })

  test("tells the user to connect a provider when nothing is available", () => {
    const text = SetupPlugin.render(SetupPlugin.plan([], undefined), [], undefined)
    expect(text).toContain("theiacode auth login")
  })
})
