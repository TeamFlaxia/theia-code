import { describe, expect, test } from "bun:test"
import { Agent } from "@opencode/core/agent"
import { Model } from "@opencode/core/model"
import { Provider } from "@opencode/core/provider"
import { Session } from "@opencode/core/session"
import { SubagentRank } from "@opencode/core/session/subagent-rank"

const ref = (id: string, variant?: string) =>
  Model.Ref.make({
    id: Model.ID.make(id),
    providerID: Provider.ID.make("test"),
    ...(variant === undefined ? {} : { variant: Model.VariantID.make(variant) }),
  })

const modelA = ref("a")
const modelAHigh = ref("a", "high")
const modelB = ref("b")
const childParentID = Session.ID.make("ses_parent")
const agentID = Agent.ID.make("reviewer")

describe("SubagentRank", () => {
  test("maps tiers to ranks", () => {
    expect(SubagentRank.tierRank("small")).toBe(0)
    expect(SubagentRank.tierRank("medium")).toBe(1)
    expect(SubagentRank.tierRank("strong")).toBe(2)
    expect(SubagentRank.tierRank(undefined)).toBeUndefined()
    expect(SubagentRank.agentRank({ rank: 5, tier: "small" })).toBe(5)
    expect(SubagentRank.agentRank({ tier: "strong" })).toBe(2)
    expect(SubagentRank.agentRank(undefined)).toBeUndefined()
  })

  test("resolves target rank by precedence", () => {
    expect(
      SubagentRank.targetRank({
        profile: { rank: 5, tier: "small" },
        taskTier: "strong",
        agent: { rank: 1, tier: "small" },
        callerRank: 9,
      }),
    ).toBe(5)
    expect(
      SubagentRank.targetRank({
        profile: { tier: "medium" },
        taskTier: "strong",
        agent: { rank: 4 },
      }),
    ).toBe(2)
    expect(
      SubagentRank.targetRank({
        profile: { tier: "medium" },
        agent: { rank: 4 },
      }),
    ).toBe(1)
    expect(SubagentRank.targetRank({ agent: { rank: 4, tier: "strong" } })).toBe(4)
    expect(SubagentRank.targetRank({ agent: { tier: "small" } })).toBe(0)
    expect(
      SubagentRank.targetRank({ targetModel: modelAHigh, parentModel: modelA, callerRank: 3 }),
    ).toBe(3)
    expect(
      SubagentRank.targetRank({ targetModel: modelB, parentModel: modelA, callerRank: 3 }),
    ).toBeUndefined()
  })

  test("compares models by provider and id, ignoring variants", () => {
    expect(SubagentRank.sameModel(modelA, modelAHigh)).toBe(true)
    expect(SubagentRank.sameModel(modelA, modelB)).toBe(false)
    expect(SubagentRank.sameModel(modelA, undefined)).toBe(false)
    expect(SubagentRank.sameModel(undefined, modelA)).toBe(false)
    expect(SubagentRank.sameModel(undefined, undefined)).toBe(true)
  })

  test("reads and writes rank metadata without mutation", () => {
    expect(SubagentRank.read({ metadata: { [SubagentRank.RANK_KEY]: 0 } })).toBe(0)
    expect(SubagentRank.read({ metadata: { [SubagentRank.RANK_KEY]: 2 } })).toBe(2)
    expect(SubagentRank.read({ metadata: { [SubagentRank.RANK_KEY]: -1 } })).toBeUndefined()
    expect(SubagentRank.read({ metadata: { [SubagentRank.RANK_KEY]: 1.5 } })).toBeUndefined()
    expect(SubagentRank.read({ metadata: { [SubagentRank.RANK_KEY]: "2" } })).toBeUndefined()
    expect(SubagentRank.read({ metadata: {} })).toBeUndefined()
    expect(SubagentRank.read({})).toBeUndefined()

    const original = { keep: "yes", [SubagentRank.RANK_KEY]: 4 }
    expect(SubagentRank.withMetadata(original, 1)).toEqual({ keep: "yes", [SubagentRank.RANK_KEY]: 1 })
    expect(SubagentRank.withMetadata(original, undefined)).toEqual({ keep: "yes" })
    expect(original).toEqual({ keep: "yes", [SubagentRank.RANK_KEY]: 4 })
    expect(SubagentRank.withMetadata(undefined, 2)).toEqual({ [SubagentRank.RANK_KEY]: 2 })
    expect(SubagentRank.withMetadata(undefined, undefined)).toEqual({})
  })

  test("detects configured agent models", () => {
    const agent = { model: modelA, models: [ref("b", "fast")] }
    expect(SubagentRank.hasConfiguredModel(agent, modelAHigh)).toBe(true)
    expect(SubagentRank.hasConfiguredModel(agent, modelB)).toBe(false)
    expect(SubagentRank.hasConfiguredModel(agent, ref("b", "fast"))).toBe(true)
    expect(SubagentRank.hasConfiguredModel(agent, ref("b", "slow"))).toBe(false)
  })

  test("computes caller rank from metadata before agent config", () => {
    expect(SubagentRank.callerRank({ metadata: { [SubagentRank.RANK_KEY]: 1 } }, { rank: 4 })).toBe(1)
    expect(SubagentRank.callerRank({ metadata: {} }, { rank: 4, tier: "small" })).toBe(4)
    expect(SubagentRank.callerRank({ metadata: {} }, { tier: "medium" })).toBe(1)
    expect(SubagentRank.callerRank({ metadata: {} }, undefined)).toBeUndefined()
  })

  test("evaluates root, escalation, and unknown rank decisions", () => {
    const root = { model: modelA }
    expect(SubagentRank.evaluate({ caller: root, targetRank: 99, targetModel: modelB })).toEqual({
      ok: true,
      rank: 99,
    })
    expect(
      SubagentRank.evaluate({ caller: root, targetRank: undefined, targetModel: modelAHigh, callerRank: 5 }),
    ).toEqual({ ok: true, rank: 5 })

    const child = { parentID: childParentID, model: modelA }
    expect(SubagentRank.evaluate({ caller: child, callerRank: 2, targetRank: 1, targetModel: modelB })).toEqual({
      ok: true,
      rank: 1,
    })
    expect(SubagentRank.evaluate({ caller: child, callerRank: 2, targetRank: 2, targetModel: modelB })).toEqual({
      ok: true,
      rank: 2,
    })
    const escalation = SubagentRank.evaluate({
      caller: child,
      callerRank: 2,
      targetRank: 3,
      targetModel: modelB,
      targetLabel: "agent strong",
    })
    expect(escalation.ok).toBe(false)
    expect(escalation.code).toBe("escalation")
    expect(escalation.message).toContain("exceeds the caller's rank 2")
    expect(escalation.message).toContain("agent strong")

    const unknown = SubagentRank.evaluate({
      caller: child,
      callerRank: 2,
      targetRank: undefined,
      targetModel: modelB,
      targetLabel: "agent unknown",
    })
    expect(unknown.ok).toBe(false)
    expect(unknown.code).toBe("unknown-rank")
    expect(unknown.message).toContain('configure "rank"')

    expect(
      SubagentRank.evaluate({ caller: child, callerRank: 2, targetRank: undefined, targetModel: modelAHigh }),
    ).toEqual({ ok: true, rank: 2 })

    const unknownCaller = SubagentRank.evaluate({
      caller: child,
      callerRank: undefined,
      targetRank: 1,
      targetModel: modelB,
    })
    expect(unknownCaller.ok).toBe(false)
    expect(unknownCaller.code).toBe("unknown-caller-rank")
    expect(unknownCaller.message).toContain("caller's agent")

    expect(
      SubagentRank.evaluate({ caller: child, callerRank: undefined, targetRank: 1, targetModel: modelAHigh }),
    ).toEqual({ ok: true, rank: 1 })
    expect(
      SubagentRank.evaluate({ caller: child, callerRank: undefined, targetRank: undefined, targetModel: modelA }),
    ).toEqual({ ok: true, rank: undefined })
  })

  test("evaluates explicit model overrides for child callers", () => {
    const root = { model: modelA }
    const child = { parentID: childParentID, model: modelA }
    const agent = {
      id: agentID,
      model: modelB,
      models: [ref("c")],
    }

    expect(SubagentRank.evaluateOverride({ caller: root, override: ref("other"), agent })).toEqual({
      ok: true,
      rank: undefined,
    })
    expect(SubagentRank.evaluateOverride({ caller: child, agent })).toEqual({ ok: true, rank: undefined })
    expect(SubagentRank.evaluateOverride({ caller: child, override: modelAHigh, agent })).toEqual({
      ok: true,
      rank: undefined,
    })
    expect(SubagentRank.evaluateOverride({ caller: child, override: modelB, agent })).toEqual({
      ok: true,
      rank: undefined,
    })
    expect(SubagentRank.evaluateOverride({ caller: child, override: ref("c"), agent })).toEqual({
      ok: true,
      rank: undefined,
    })
    expect(
      SubagentRank.evaluateOverride({ caller: child, override: modelB, agent, configured: [modelB] }),
    ).toEqual({ ok: true, rank: undefined })
    const rejected = SubagentRank.evaluateOverride({
      caller: child,
      override: ref("other"),
      agent,
    })
    expect(rejected.ok).toBe(false)
    expect(rejected.code).toBe("unapproved-model")
    expect(rejected.message).toContain("not approved for this subagent")
  })
})
