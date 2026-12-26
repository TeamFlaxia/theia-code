export * as DelegationPlugin from "./delegation.js"

import { SystemPart } from "@opencode/ai/effect"
import { define } from "@opencode/plugin/effect/plugin"
import type { SessionHooks } from "@opencode/plugin/effect/session"
import { Effect } from "effect"
import { Agent } from "../agent.js"
import { Flag } from "../flag.js"
import { Efficiency } from "../prompt/efficiency.js"
import { OrchestrationPrompt } from "./orchestration-prompt.js"

const policy = (roster: boolean, rules: boolean) => `<delegation>
Deciding to delegate:
- Read 1 file or make 1 lookup yourself: starting a child session costs more than the call.
- Read 3 or more files, or search widely, through explore: the child's reading stays out of your context.
- Delegate when the work needs more than 4 tool calls. Below that, do it yourself.
- Split implementation into parallel children only when the units touch disjoint files. Dependent work costs more in handoffs.
- Actively use explore for broad codebase investigation and librarian for external documentation, upstream sources, and issue research when the answer is not in the repository.
- Reuse the same explore or librarian child session with its sessionID for follow-up questions in the same investigation instead of starting a new one; send independent investigations in parallel.
${roster ? "- Always delegate review. Do not grade work you wrote yourself." : "- Review your own changes critically before calling work done."}

Choosing an agent:
- Use the most specific available subagent, not general by default: explore for read-only code search, librarian for external docs and upstream code${roster ? ", reviewer for review, security for dependency, permission, or secret audits, designer for UI work, observer for images and screenshots, and translator for translation" : ""}.
- Reserve general for multi-step implementation that edits files and runs tests; split independent units across parallel general children.
- Choose the agent first, then its model. Use the agent's default model unless the task clearly needs a stronger listed candidate; when you pass a candidate model, explain why in modelReason.

Delegating well:
- The child starts with no history. Give it paths, existing patterns, and the exact narrow verification command.
- Keep the brief self-contained and short; do not paste the parent transcript. Ask for a concise structured report
  (changed files, outcome, verification evidence, remaining issues) with no large log dumps or whole-repo sweeps.
- Have it answer with DONE:, NEED MORE:, or ESCALATE:.
- Send independent requests together in one message; decide the next step only after they arrive. Do not duplicate an active child or a task the scheduler already dispatches.
- Do not build on a result that has not arrived.
- Treat a child's report as a claim. Check the targeted diff or test once. If it fails, re-delegate to a different agent; if it still fails, fix it yourself.
${rules ? `\n${Efficiency.RULES}\n` : ""}</delegation>`

export const Plugin = define({
  id: "opencode.delegation",
  effect: Effect.fn("DelegationPlugin")(function* (ctx) {
    const flags = yield* Flag.Service
    const agents = yield* Agent.Service
    yield* ctx.session.hook("context", (event: SessionHooks["context"]) =>
      Effect.gen(function* () {
        const roster = yield* flags.enabled("agent_roster")
        const agent = yield* agents.get(event.agent)
        // An agent we cannot resolve is not known to be primary, so leave its prompt alone.
        if (!agent || agent.mode === "subagent") return
        const hasRules = event.system.some((part) => part.text.includes(Efficiency.RULES))
        event.system.push(SystemPart.make(policy(roster, !hasRules)))
        const candidates = OrchestrationPrompt.candidateModels(yield* agents.list())
        if (candidates !== undefined) event.system.push(SystemPart.make(candidates))
      }),
    )
  }),
})
