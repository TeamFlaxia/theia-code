import { describe, expect, test } from "bun:test"
import { SetupPlugin } from "@opencode/core/plugin/setup"

const models = [
  { providerID: "openai", id: "big", name: "Big", cost: 30 },
  { providerID: "openai", id: "small", name: "Small", cost: 1 },
  { providerID: "openai", id: "mid", name: "Mid", cost: 10 },
  { providerID: "anthropic", id: "other", name: "Other", cost: 5 },
]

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

  test("builds a fallback chain from the same provider without the small model and a council pair", () => {
    const plan = SetupPlugin.plan(models, "openai")
    expect(plan.fallback).toEqual(["openai/big", "openai/mid"])
    expect(plan.council).toEqual({ models: ["openai/big", "openai/small"] })
  })

  test("handles an installation with no models", () => {
    const plan = SetupPlugin.plan([], undefined)
    expect(plan.small).toBeUndefined()
    expect(plan.agents).toEqual({})
    expect(plan.fallback).toEqual([])
    expect(plan.council).toBeUndefined()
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
  })

  test("decodes pinned ids into model choices", () => {
    const patch = SetupPlugin.starterConfig(SetupPlugin.plan(models, "openai", true))
    expect(patch.agents?.explore?.model && refOf(patch.agents.explore.model)).toBe("openai/small")
    expect(patch.presets?.cheap?.explore?.model && refOf(patch.presets.cheap.explore.model)).toBe("openai/small")
  })
})

describe("SetupPlugin.render", () => {
  test("previews tiers and points at the apply command", () => {
    const text = SetupPlugin.render(SetupPlugin.plan(models, "openai"), models, undefined)
    expect(text).toContain("Preview only")
    expect(text).toContain("@small")
    expect(text).toContain("@strong")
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
