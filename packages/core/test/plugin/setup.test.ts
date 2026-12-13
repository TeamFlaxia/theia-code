import { describe, expect, test } from "bun:test"
import { SetupPlugin } from "@opencode/core/plugin/setup"

const models = [
  { providerID: "openai", id: "big", name: "Big", cost: 30 },
  { providerID: "openai", id: "small", name: "Small", cost: 1 },
  { providerID: "openai", id: "mid", name: "Mid", cost: 10 },
  { providerID: "anthropic", id: "other", name: "Other", cost: 5 },
]

describe("SetupPlugin.plan", () => {
  test("picks the cheapest available model for read-heavy roles", () => {
    const plan = SetupPlugin.plan(models, "openai")
    expect(plan.small?.id).toBe("small")
    for (const role of ["explore", "librarian", "observer"])
      expect(plan.agents[role]).toEqual({ model: { providerID: "openai", model: "small" } })
  })

  test("picks the priciest same-provider model for the strong roles", () => {
    const plan = SetupPlugin.plan(models, "openai")
    expect(plan.strong?.id).toBe("big")
    for (const role of ["build", "plan", "reviewer", "architect", "designer"])
      expect(plan.agents[role]).toEqual({ model: { providerID: "openai", model: "big" } })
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
    expect(patch.agents?.explore?.model && `${patch.agents.explore.model.providerID}/${patch.agents.explore.model.model}`).toBe(
      "openai/small",
    )
    expect(patch.presets?.cheap?.explore && `${patch.presets.cheap.explore.providerID}/${patch.presets.cheap.explore.model}`).toBe(
      "openai/small",
    )
    expect(patch.council?.models?.map((entry) => `${entry.providerID}/${entry.model}`)).toEqual([
      "openai/big",
      "openai/small",
    ])
    expect(patch.fallback?.map((entry) => `${entry.providerID}/${entry.model}`)).toEqual([
      "openai/big",
      "openai/mid",
    ])
  })
})

describe("SetupPlugin.render", () => {
  test("previews without applying and points at the apply command", () => {
    const text = SetupPlugin.render(SetupPlugin.plan(models, "openai"), models, undefined)
    expect(text).toContain("Preview only")
    expect(text).toContain("openai/small")
    expect(text).toContain("openai/big")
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
