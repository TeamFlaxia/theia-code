import { describe, expect, test } from "bun:test"
import { Model } from "@opencode/core/model"
import { Provider } from "@opencode/core/provider"
import { Money } from "@opencode/schema/money"

describe("Model.parse", () => {
  test.each([
    ["vendor/model", "vendor", "model"],
    ["vendor/team/model", "vendor", "team/model"],
    ["vendor", "vendor", ""],
  ])("parses %j at the first slash", (input, providerID, modelID) => {
    expect(Model.parse(input)).toEqual({
      providerID: Provider.ID.make(providerID),
      modelID: Model.ID.make(modelID),
    })
  })
})

describe("Model.pickTier", () => {
  const providerID = Provider.ID.make("test")
  const zero = Money.USDPerMillionTokens.zero
  const cost = (input: number) => ({
    input: Money.USDPerMillionTokens.make(input),
    output: zero,
    cache: { read: zero, write: zero },
  })
  const model = (family: string, input = 0): Model.Info => ({
    ...Model.Info.default(providerID, Model.ID.make(family)),
    family: Model.Family.make(family),
    cost: [cost(input)],
  })
  const picked = (models: readonly Model.Info[], tier: Model.Tier) => Model.pickTier(models, tier)?.family?.toString()

  test("small prefers deepseek-flash over deepseek-pro", () => {
    expect(picked([model("deepseek-pro"), model("deepseek-flash")], "small")).toBe("deepseek-flash")
  })

  test("small prefers glm-flash over glm", () => {
    expect(picked([model("glm"), model("glm-flash")], "small")).toBe("glm-flash")
  })

  test("small prefers kimi-free over kimi-pro", () => {
    expect(picked([model("kimi-pro"), model("kimi-free")], "small")).toBe("kimi-free")
  })

  test("strong prefers claude-opus over claude-sonnet and claude-haiku", () => {
    const models = [model("claude-haiku"), model("claude-sonnet"), model("claude-opus")]
    expect(picked(models, "strong")).toBe("claude-opus")
  })

  test("strong prefers qwen-max over qwen-plus and qwen-flash", () => {
    expect(picked([model("qwen-plus"), model("qwen-flash"), model("qwen-max")], "strong")).toBe("qwen-max")
  })

  test("medium prefers claude-sonnet in a Claude set", () => {
    const models = [model("claude-opus"), model("claude-sonnet"), model("claude-haiku")]
    expect(picked(models, "medium")).toBe("claude-sonnet")
  })

  test("falls back to cost order for unknown families", () => {
    const models = [model("unknown-b", 10), model("unknown-a", 1)]
    expect(picked(models, "small")).toBe("unknown-a")
    expect(picked(models, "medium")).toBe("unknown-a")
    expect(picked(models, "strong")).toBe("unknown-b")
  })

  test("returns undefined for an empty list", () => {
    expect(Model.pickTier([], "small")).toBeUndefined()
    expect(Model.pickTier([], "medium")).toBeUndefined()
    expect(Model.pickTier([], "strong")).toBeUndefined()
  })
})
