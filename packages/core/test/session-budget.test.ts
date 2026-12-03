import { describe, expect, test } from "bun:test"
import { SessionRunnerBudget } from "@opencode/core/session/runner/budget"

describe("SessionRunnerBudget.evaluate", () => {
  test("treats a missing budget as unlimited and defaults to ask", () => {
    expect(SessionRunnerBudget.evaluate({ tokens: 1_000_000, costMicrocents: 5_000 }, {})).toEqual({
      exceeded: false,
      onExceed: "ask",
    })
  })

  test("stays under the token budget below the threshold", () => {
    expect(SessionRunnerBudget.evaluate({ tokens: 99, costMicrocents: 0 }, { tokens: 100, on_exceed: "deny" })).toEqual(
      { exceeded: false, onExceed: "deny" },
    )
  })

  test("trips on the token budget once usage reaches it", () => {
    expect(SessionRunnerBudget.evaluate({ tokens: 100, costMicrocents: 0 }, { tokens: 100 })).toEqual({
      exceeded: true,
      kind: "tokens",
      onExceed: "ask",
    })
  })

  test("trips on the cost budget in microcents", () => {
    expect(
      SessionRunnerBudget.evaluate({ tokens: 1, costMicrocents: 250_000_000 }, { cost_microcents: 250_000_000 }),
    ).toEqual({ exceeded: true, kind: "cost", onExceed: "ask" })
  })

  test("reports the token budget first when both are exhausted", () => {
    expect(
      SessionRunnerBudget.evaluate(
        { tokens: 10, costMicrocents: 10 },
        { tokens: 10, cost_microcents: 10, on_exceed: "deny" },
      ),
    ).toEqual({ exceeded: true, kind: "tokens", onExceed: "deny" })
  })
})

describe("SessionRunnerBudget.usageOf", () => {
  test("sums every token column and converts US dollars to microcents", () => {
    expect(
      SessionRunnerBudget.usageOf({
        cost: 0.0002926,
        input: 80,
        output: 10,
        reasoning: 2,
        cacheRead: 20,
        cacheWrite: 1,
      }),
    ).toEqual({ tokens: 113, costMicrocents: 29_260 })
  })
})
