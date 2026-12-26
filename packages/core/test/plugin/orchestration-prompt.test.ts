import { describe, expect, test } from "bun:test"
import { Agent } from "@opencode/core/agent"
import { Model } from "@opencode/core/model"
import { OrchestrationPrompt } from "@opencode/core/plugin/orchestration-prompt"
import { Provider } from "@opencode/core/provider"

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
    expect(text).toContain("explore for read-only codebase investigation")
    expect(text).toContain("librarian for external documentation and upstream sources")
    expect(text).toContain("general for implementation that edits files")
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

  test("leaves the shared efficiency rules to the system prompt in divide and directive", () => {
    for (const text of [OrchestrationPrompt.divide(base), OrchestrationPrompt.directive(base)]) {
      expect(text).not.toContain("Efficiency rules:")
      expect(text).not.toContain("Minimize steps and cost while keeping high efficiency and accuracy")
      expect(text).not.toContain("Prefer grep/glob/read tools over shell grep/cat/sed/find")
      expect(text).not.toContain("Pass workdir instead of cd")
      expect(text).not.toContain("No repeated exports or whole-repo checks; run narrow checks once to verify")
      expect(text).not.toContain("Stop when the request is answered and return a concise report")
    }
  })

  test("enforces one dispatch per task, targeted verification once and a hard stop", () => {
    for (const text of [OrchestrationPrompt.divide(base), OrchestrationPrompt.directive(base)]) {
      expect(text).toContain("Do not dispatch a task twice")
      expect(text).toContain("do not request whole-repo dumps or repeat research")
      expect(text).toContain("Verify each task once with its narrow verification command")
      expect(text).toContain("Reuse verification already obtained when the task has not changed")
      expect(text).toContain("do not repeat finished work, re-dispatch active tasks, or")
      expect(text).toContain("re-run passing checks")
    }
  })

  test("does not restate the delegation policy or the subagent tool description", () => {
    const text = OrchestrationPrompt.divide(all)
    expect(text).not.toContain("Do not grade work you wrote yourself")
    expect(text).not.toContain("background-result")
    expect(text).not.toContain("Do not sleep, poll")
  })

  test("routes dispatch through the scheduler and research through explore/librarian when the scheduler is on", () => {
    const text = OrchestrationPrompt.divide({ ...all, scheduler: true })
    expect(text).toContain("The task scheduler owns dispatching implementation tasks")
    expect(text).toContain("Do not duplicate those dispatches")
    expect(text).toContain("explore")
    expect(text).toContain("librarian")
    expect(text).toContain("Reuse the same child session")
    expect(text).not.toContain("send one subagent call each")
    const directive = OrchestrationPrompt.directive({ ...all, scheduler: true })
    expect(directive).toContain("The task scheduler owns dispatching implementation tasks")
    expect(directive).not.toContain("send one subagent call each")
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

describe("OrchestrationPrompt.candidateModels", () => {
  const ref = (provider: string, id: string) =>
    Model.Ref.make({ providerID: Provider.ID.make(provider), id: Model.ID.make(id) })

  test("omits agents without configured models and returns undefined when none are configured", () => {
    const plain = { ...Agent.Info.default(Agent.ID.make("general")), mode: "subagent" as const }
    expect(OrchestrationPrompt.candidateModels([plain])).toBeUndefined()
  })

  test("lists configured candidates with selection mode and modelReason guidance", () => {
    const agent = {
      ...Agent.Info.default(Agent.ID.make("general")),
      mode: "subagent" as const,
      selection: "ordered" as const,
      models: [ref("openai", "gpt-5"), ref("anthropic", "claude")],
    }
    const text = OrchestrationPrompt.candidateModels([agent])
    expect(text).toContain("- general: openai/gpt-5, anthropic/claude (selection: ordered)")
    expect(text).toContain("Choose the agent by task first")
    expect(text).toContain("subagents without a candidate list keep their own configured/default model")
    expect(text).toContain("`modelReason`")
    expect(text).toContain("Omit both to use the agent's default ordered candidate")
    expect(text).toContain("Models outside a listed agent's candidate list are rejected")
  })

  test("skips hidden and primary agents", () => {
    const hidden = {
      ...Agent.Info.default(Agent.ID.make("hidden")),
      mode: "subagent" as const,
      hidden: true,
      models: [ref("openai", "gpt-5")],
    }
    const primary = {
      ...Agent.Info.default(Agent.ID.make("build")),
      mode: "primary" as const,
      models: [ref("openai", "gpt-5")],
    }
    expect(OrchestrationPrompt.candidateModels([hidden, primary])).toBeUndefined()
  })
})
