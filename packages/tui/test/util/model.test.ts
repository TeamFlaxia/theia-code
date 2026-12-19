import { describe, expect, test } from "bun:test"
import { formatRef, modelLabel, parse, switchLabel } from "../../src/util/model"

describe("util.model", () => {
  test("splits provider from a nested model identifier", () => {
    expect(parse("provider/org/model")).toEqual({ providerID: "provider", modelID: "org/model" })
    expect(parse("invalid")).toEqual({ providerID: "invalid", modelID: "" })
  })

  test("includes the selected variant in model refs", () => {
    expect(formatRef({ providerID: "anthropic", id: "sonnet", variant: "thinking" })).toBe("anthropic/sonnet/thinking")
    expect(formatRef({ providerID: "anthropic", id: "sonnet" })).toBe("anthropic/sonnet")
  })

  test("formats model labels with catalog names and variants", () => {
    const models = [
      { providerID: "anthropic", id: "claude-opus-4-1", name: "Claude Opus 4.1" },
      { providerID: "commandcode", id: "meta/muse-ember-1.1", name: "Muse Ember 1.1" },
    ]
    expect(modelLabel(undefined, models)).toBeUndefined()
    expect(modelLabel({ providerID: "anthropic", id: "claude-opus-4-1", variant: "high" }, models)).toBe(
      "Claude Opus 4.1 (high)",
    )
    expect(modelLabel({ providerID: "commandcode", id: "meta/muse-ember-1.1" }, models)).toBe("Muse Ember 1.1")
    expect(modelLabel({ providerID: "anthropic", id: "claude-opus-4-1", variant: "default" }, models)).toBe(
      "Claude Opus 4.1",
    )
    expect(modelLabel({ providerID: "custom", id: "reviewer", variant: "max" }, models)).toBe("custom/reviewer (max)")
  })

  test("includes the selected variant in model switch notices", () => {
    expect(switchLabel({ providerID: "anthropic", id: "sonnet", variant: "thinking" })).toBe(
      "Switched model to anthropic/sonnet/thinking",
    )
  })

  test("uses the catalog display name in model switch notices", () => {
    const models = [
      { providerID: "openai", id: "gpt-5.5-fast", name: "GPT-5.5 Fast" },
      { providerID: "anthropic", id: "sonnet", name: "Claude Sonnet" },
    ]
    expect(switchLabel({ providerID: "openai", id: "gpt-5.5-fast", variant: "high" }, models)).toBe(
      "Switched model to GPT-5.5 Fast (high)",
    )
    expect(switchLabel({ providerID: "anthropic", id: "sonnet" }, models)).toBe("Switched model to Claude Sonnet")
    expect(switchLabel({ providerID: "anthropic", id: "sonnet", variant: "default" }, models)).toBe(
      "Switched model to Claude Sonnet",
    )
    expect(switchLabel({ providerID: "removed", id: "gone", variant: "high" }, models)).toBe(
      "Switched model to removed/gone/high",
    )
  })

  test("distinguishes variant-only switches from model switches", () => {
    const previous = { providerID: "openai", id: "gpt-5.5", variant: "medium" }

    expect(switchLabel({ ...previous, variant: "high" }, undefined, previous)).toBe("Switched variant to high")
    expect(switchLabel({ providerID: "openai", id: "gpt-5.5" }, undefined, previous)).toBe(
      "Switched variant to default",
    )
    expect(switchLabel({ providerID: "anthropic", id: "sonnet", variant: "high" }, undefined, previous)).toBe(
      "Switched model to anthropic/sonnet/high",
    )
  })
})
