import { describe, expect, test } from "bun:test"
import { OrchestrationPrompt } from "@opencode/core/plugin/orchestration-prompt"

const base = { taskGraph: true, workspaces: false, verify: false }
const all = { taskGraph: true, workspaces: true, verify: true }

describe("OrchestrationPrompt.divide", () => {
  test("asks for a task graph and explains how to shape it for parallelism", () => {
    const text = OrchestrationPrompt.divide(base)
    expect(text).toContain("Record the work with taskwrite")
    expect(text).toContain("one task is one independently verifiable unit")
    expect(text).toContain("Unrelated tasks share")
    expect(text).toContain("Do not invent a design, implement, test chain")
  })

  test("states the dispatch order and the same-file rule", () => {
    const text = OrchestrationPrompt.divide(base)
    expect(text).toContain("Execute in dependency order")
    expect(text).toContain("send one subagent call each")
    expect(text).toContain("Never run two children that edit the same files")
  })

  test("states the evidence and failure rules", () => {
    const text = OrchestrationPrompt.divide(base)
    expect(text).toContain("Done means verified, not reported")
    expect(text).toContain("A child saying it finished is a claim")
    expect(text).toContain("NEED MORE:")
    expect(text).toContain("ESCALATE:")
    expect(text).toContain("After two failures, do it yourself")
  })

  test("mentions worktrees and /verify only when those flags are on", () => {
    const quiet = OrchestrationPrompt.divide(base)
    expect(quiet).not.toContain("workspace: { taskID }")
    expect(quiet).not.toContain("/verify")

    const loud = OrchestrationPrompt.divide(all)
    expect(loud).toContain("workspace: { taskID }")
    expect(loud).toContain("/verify")
  })

  test("defers taskwrite's own field rules instead of restating them", () => {
    const text = OrchestrationPrompt.divide(all)
    // These live in the taskwrite tool description (replacement, ids, statuses, jj bookmarks).
    expect(text).not.toContain('"tasks"')
    expect(text).not.toContain("acyclic")
    expect(text).not.toContain("bookmark task/<id>")
  })

  test("does not restate the delegation policy or the subagent tool description", () => {
    const text = OrchestrationPrompt.divide(all)
    expect(text).not.toContain("Do not grade work you wrote yourself")
    expect(text).not.toContain("background-result")
    expect(text).not.toContain("Do not sleep, poll")
  })

  test("falls back to a plain plan when the task-graph flag is off", () => {
    const text = OrchestrationPrompt.divide({ taskGraph: false, workspaces: false, verify: false })
    expect(text).not.toContain("taskwrite")
    expect(text).toContain("Plan first, in a few lines")
  })
})

describe("OrchestrationPrompt.directive", () => {
  test("wraps the same contract in an orchestration tag", () => {
    const text = OrchestrationPrompt.directive(base)
    expect(text.startsWith("<orchestration>")).toBe(true)
    expect(text.endsWith("</orchestration>")).toBe(true)
    expect(text).toContain("Record the work with taskwrite")
    expect(text).toContain("Done means verified, not reported")
  })

  test("follows the same flag gating as the divide contract", () => {
    expect(OrchestrationPrompt.directive(base)).not.toContain("workspace: { taskID }")
    expect(OrchestrationPrompt.directive(base)).not.toContain("/verify")
    expect(OrchestrationPrompt.directive(all)).toContain("workspace: { taskID }")
    expect(OrchestrationPrompt.directive(all)).toContain("/verify")
  })
})
