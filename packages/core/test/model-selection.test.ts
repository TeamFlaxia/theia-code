import { describe, expect, test } from "bun:test"
import { Model } from "@opencode/core/model"
import { ModelSelection } from "@opencode/core/model-selection"
import { Provider } from "@opencode/core/provider"

const ref = (value: string) => Model.Ref.parse(value)

const unavailable = (reasons: Readonly<Record<string, string>>): ModelSelection.UsabilityCheck => (model) => {
  const reason = reasons[ModelSelection.refKey(model)]
  return reason === undefined ? { ok: true } : { ok: false, reason }
}

describe("ModelSelection candidates", () => {
  test("normalizes, deduplicates and preserves candidate order", () => {
    const parsed = ModelSelection.candidates({
      models: [
        " openai/gpt-5 ",
        "openai/gpt-5#default",
        "anthropic/claude#high",
        "openai/gpt-5",
        "invalid",
        "bad/x#a#b",
        ref("anthropic/claude#high"),
      ],
    })
    expect(parsed.map(ModelSelection.refKey)).toEqual(["openai/gpt-5", "anthropic/claude#high"])
  })

  test("matches exact provider, model and normalized variant", () => {
    const list = ["openai/gpt-5", "anthropic/claude#high"]
    expect(ModelSelection.isCandidate(list, "openai/gpt-5#default")).toBe(true)
    expect(ModelSelection.findCandidate(list, ref("anthropic/claude#high"))).toEqual(ref("anthropic/claude#high"))
    expect(ModelSelection.isCandidate(list, "anthropic/claude#low")).toBe(false)
    expect(ModelSelection.isCandidate(list, "openai/gpt-5.5")).toBe(false)
    expect(ModelSelection.isCandidate(list, "other/gpt-5")).toBe(false)
    expect(ModelSelection.describeCandidates(list)).toBe("openai/gpt-5, anthropic/claude#high")
    expect(ModelSelection.describeCandidates([])).toBe("none")
  })
})

describe("ModelSelection decide", () => {
  test("ordered picks the first usable candidate and records skipped reasons", () => {
    const decision = ModelSelection.decide({
      agent: { models: ["one/a", "two/b", "three/c"] },
      usable: unavailable({ "one/a": "rate limited", "two/b": "no text capability" }),
    })
    expect(decision).toEqual({
      ok: true,
      model: ref("three/c"),
      source: "ordered",
      candidates: [ref("one/a"), ref("two/b"), ref("three/c")],
      rejected: [
        { model: ref("one/a"), reason: "rate limited" },
        { model: ref("two/b"), reason: "no text capability" },
      ],
    })
  })

  test("ordered reports every unavailable candidate when none is usable", () => {
    const decision = ModelSelection.decide({
      agent: { models: ["one/a", "two/b"] },
      usable: unavailable({ "one/a": "missing", "two/b": "missing" }),
    })
    expect(decision.ok).toBe(false)
    if (decision.ok) return
    expect(decision.code).toBe("unavailable")
    expect(decision.candidates.map(ModelSelection.refKey)).toEqual(["one/a", "two/b"])
    expect(decision.rejected).toEqual([
      { model: ref("one/a"), reason: "missing" },
      { model: ref("two/b"), reason: "missing" },
    ])
  })

  test("ordered skips excluded candidates", () => {
    const decision = ModelSelection.decide({
      agent: { models: ["one/a", "two/b"], selection: "ordered" },
      excluded: ["one/a"],
    })
    expect(decision.ok && decision.model).toEqual(ref("two/b"))
    if (!decision.ok) return
    expect(decision.rejected).toEqual([{ model: ref("one/a"), reason: "excluded" }])
  })

  test("primary accepts an explicit configured candidate with source primary", () => {
    const decision = ModelSelection.decide({
      agent: { models: ["one/a", "two/b"], selection: "primary" },
      requested: "two/b",
    })
    expect(decision).toMatchObject({ ok: true, model: ref("two/b"), source: "primary" })
  })

  test("primary rejects an explicit candidate outside the list with the allowed candidates", () => {
    const decision = ModelSelection.decide({
      agent: { models: ["one/a", "two/b"], selection: "primary" },
      requested: "three/c",
    })
    expect(decision.ok).toBe(false)
    if (decision.ok) return
    expect(decision.code).toBe("not-candidate")
    expect(decision.candidates).toEqual([ref("one/a"), ref("two/b")])
    expect(decision.reason).toContain("one/a, two/b")
    expect(decision.rejected).toEqual([{ model: ref("three/c"), reason: "not a configured candidate" }])
  })

  test("primary without a candidate falls back to ordered selection", () => {
    const decision = ModelSelection.decide({
      agent: { models: ["one/a", "two/b"], selection: "primary" },
      usable: unavailable({ "one/a": "missing" }),
    })
    expect(decision).toMatchObject({ ok: true, model: ref("two/b"), source: "ordered" })
    if (!decision.ok) return
    expect(decision.reason).toContain("primary candidate")
    expect(decision.rejected).toEqual([{ model: ref("one/a"), reason: "missing" }])
  })

  test("ordered accepts an explicit configured candidate with source explicit", () => {
    const decision = ModelSelection.decide({
      agent: { models: ["one/a", "two/b"], selection: "ordered" },
      requested: "two/b#default",
    })
    expect(decision).toMatchObject({ ok: true, model: ref("two/b"), source: "explicit" })
  })

  test("hard-pinned model wins over candidate models", () => {
    const decision = ModelSelection.decide({
      agent: { model: ref("pin/model"), models: ["one/a", "two/b"] },
    })
    expect(decision).toMatchObject({ ok: true, model: ref("pin/model"), source: "explicit" })
  })

  test("agent without a concrete model defers to tier resolution", () => {
    const decision = ModelSelection.decide({ agent: { tier: "small" } })
    expect(decision).toMatchObject({ ok: false, code: "defer", tier: "small" })
  })

  test("rejects an invalid explicit reference", () => {
    const decision = ModelSelection.decide({
      agent: { models: ["one/a"] },
      requested: "not-a-reference",
    })
    expect(decision).toMatchObject({ ok: false, code: "invalid-request" })
  })
})

describe("ModelSelection fallback", () => {
  test("picks the next usable candidate and skips previous and excluded", () => {
    const result = ModelSelection.fallback({
      candidates: ["one/a", "two/b", "three/c", "four/d"],
      previous: "two/b",
      excluded: ["three/c"],
      usable: unavailable({ "four/d": "missing" }),
    })
    expect(result).toMatchObject({
      ok: true,
      model: ref("one/a"),
      source: "fallback",
      fallbackFrom: ref("two/b"),
    })
    if (!result.ok) return
    expect(result.rejected).toEqual([{ model: ref("four/d"), reason: "missing" }])
  })

  test("falls back to the next candidate without wrapping when a later one is usable", () => {
    const result = ModelSelection.fallback({
      candidates: ["one/a", "two/b", "three/c"],
      previous: "one/a",
    })
    expect(result).toMatchObject({ ok: true, model: ref("two/b"), fallbackFrom: ref("one/a") })
  })

  test("reports exhaustion when no usable fallback remains", () => {
    const result = ModelSelection.fallback({
      candidates: ["one/a", "two/b"],
      previous: "one/a",
      usable: unavailable({ "two/b": "down" }),
    })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.code).toBe("exhausted")
    expect(result.fallbackFrom).toEqual(ref("one/a"))
    expect(result.rejected).toEqual([{ model: ref("two/b"), reason: "down" }])
  })
})

describe("ModelSelection fromAvailable", () => {
  test("reports missing models, missing variants, and text capability failures", () => {
    const providerID = Provider.ID.make("test")
    const model = Model.Info.default(providerID, Model.ID.make("plain"))
    const check = ModelSelection.fromAvailable([model], { requiresText: true })
    expect(check(ref("test/plain"))).toEqual({ ok: true })
    expect(check(ref("test/missing"))).toEqual({ ok: false, reason: "model is not available" })
    expect(check(ref("test/plain#high"))).toEqual({
      ok: false,
      reason: "variant high is not available for test/plain",
    })
    const nonText = { ...model, capabilities: { ...model.capabilities, input: ["image"] as typeof model.capabilities.input } }
    expect(ModelSelection.fromAvailable([nonText], { requiresText: true })(ref("test/plain"))).toEqual({
      ok: false,
      reason: "model does not support text",
    })
  })
})
