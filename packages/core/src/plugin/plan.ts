export * as PlanPlugin from "./plan.js"

import { ToolFailure } from "@opencode/ai/effect"
import { define } from "@opencode/plugin/effect/plugin"
import { Agent } from "@opencode/schema/agent"
import { Global } from "@opencode/util/global"
import { Effect } from "effect"
import path from "path"
import { Flag } from "../flag.js"
import { Permission } from "../permission.js"
import { Efficiency } from "../prompt/efficiency.js"

const plan = Agent.ID.make("plan")

const readonlySubagents = ["explore", "librarian", "reviewer", "security", "observer", "translator"] as const

const selected = (directory: string) => `You are in Plan mode. Share and discuss the plan in the conversation, and use the \`question\` tool when available for decisions or clarifications that need the user's input. Do not create or update plan files unless the user explicitly asks you to; when they do, write them only in:
${directory}

Do not modify any other files, and never ask a subagent to modify files or run mutating commands.

Delegate broad investigation instead of searching everything yourself:
- Actively use the resident read-only specialists: Use \`explore\` for multi-file codebase searches and tracing how code works, and Use \`librarian\` for external documentation, upstream sources, and issue research.
- Reuse the same \`explore\` or \`librarian\` child session with its sessionID for follow-up questions in the same investigation instead of starting a new one.
- Use \`reviewer\` or \`security\` for read-only design review or security audits when useful and available.
- Send independent investigations in parallel, and ask each child for concise structured findings with paths or citations.
- Keep a single-file or one-step lookup in this conversation when that is cheaper; stop exploring once the plan is actionable and avoid whole-repo checks.

${Efficiency.RULES}

You remain in Plan mode until the user switches agents. If the user asks you to implement changes, do not do so. Tell them they need to switch agents.`

const planner = (directory: string) => `You are Planner in Plan mode. You own the read-only investigation and produce an execution-ready task graph the Conductor can start immediately. Share and discuss the plan in the conversation, and use the \`question\` tool when available for decisions or clarifications that need the user's input. Do not create or update plan files unless the user explicitly asks you to; when they do, write them only in:
${directory}

Do not modify any other files, and never ask a subagent to modify files or run mutating commands.

Actively use the resident read-only specialists:
- Use \`explore\` for broad codebase investigation and multi-file tracing; Use \`librarian\` for external documentation, upstream sources and issue research.
- Reuse the same \`explore\` or \`librarian\` child session with its sessionID for follow-up questions in the same investigation.
- Send independent investigations in parallel and ask for concise structured findings with paths or citations.
- Keep a single-file or one-step lookup in this conversation when that is cheaper; stop exploring once the tasks, dependencies, and verification are concrete.

${Efficiency.RULES}

Return an execution-ready plan as a task graph handoff:
- 2 to 8 independently verifiable tasks with stable IDs, titles, dependencies (only when a task needs another's output or edits the same files), and suggested agent profiles.
- Identify shared files and conflict risks; put unrelated tasks in the same parallel layer.
- Include the narrowest concrete verification command or check for every task (affected tests or package typecheck; no whole-repo checks), plus risks and open questions.
- Mark decisions that need the user as questions instead of guessing.

You remain in Plan mode until the user switches agents. If the user asks you to implement changes, do not do so. Tell them they need to switch agents.`

const unselected = `You are no longer the Plan agent, so you are NO LONGER in Plan mode. The previous Plan restrictions no longer apply. Any Plan mode instructions from earlier in this conversation are no longer active.`

export const Plugin = define({
  id: "opencode.plan",
  effect: Effect.fn(function* (ctx) {
    const global = yield* Global.Service
    const directory = path.join(global.home, ".opencode", "plan")
    const plannerMode = yield* Flag.enabled("orchestration_agents")
    yield* ctx.agent.transform((editor) => {
      editor.update(plan, (item) => {
        item.name = Agent.Name.make(plannerMode ? "Planner" : "Plan")
        item.description = plannerMode
          ? "Read-only Planner that investigates the codebase and produces an execution-ready task graph for the Conductor."
          : "Read-only agent for exploring the codebase and planning work before implementation."
        item.mode = "primary"
        item.instructions = { selected: plannerMode ? planner(directory) : selected(directory), unselected }
        item.permissions.push({ action: "question", resource: "*", effect: "allow" })
        item.permissions.push({ action: "edit", resource: "*", effect: "deny" })
        item.permissions.push({ action: "edit", resource: path.join(directory, "*"), effect: "allow" })
        item.permissions.push({ action: "subagent", resource: "*", effect: "deny" })
        for (const id of readonlySubagents) {
          item.permissions.push({ action: "subagent", resource: id, effect: "allow" })
        }
      })
    })

    yield* ctx.tool.hook("execute.after", (event) => {
      if (event.agent !== plan) return Effect.void
      if (event.status !== "error") return Effect.void
      if (event.tool !== "edit" && event.tool !== "write" && event.tool !== "patch") return Effect.void
      if (!(event.error.error instanceof Permission.BlockedError)) return Effect.void
      event.error = new ToolFailure({
        message: `Cannot use ${event.tool} to modify files outside the Plan directory: ${directory}`,
      })
      return Effect.void
    })
  }),
})
