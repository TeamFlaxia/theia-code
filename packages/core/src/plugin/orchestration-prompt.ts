export * as OrchestrationPrompt from "./orchestration-prompt.js"

import { ModelSelection } from "../model-selection.js"
import type { Agent } from "../agent.js"

/** Bounded description of agents with configured candidate models, for primary task selection. */
export function candidateModels(agents: ReadonlyArray<Agent.Info>): string | undefined {
  const lines = agents
    .filter((agent) => !agent.hidden && agent.mode !== "primary")
    .flatMap((agent) => {
      const candidates = ModelSelection.candidates(agent)
      if (candidates.length === 0) return []
      const shown = candidates.slice(0, 8).map((model) => ModelSelection.refKey(model))
      const more = candidates.length > shown.length ? `, … +${candidates.length - shown.length}` : ""
      return [`- ${agent.id}: ${shown.join(", ")}${more} (selection: ${agent.selection ?? "ordered"})`]
    })
  if (lines.length === 0) return undefined
  const bounded = lines.slice(0, 10)
  return [
    "<model-candidates>",
    "Optional model overrides for the subagents listed below. Choose the agent by task first; subagents without a candidate list keep their own configured/default model and are still valid choices.",
    ...bounded,
    ...(lines.length > bounded.length ? [`- … ${lines.length - bounded.length} more agents`] : []),
    "When you pick one of an agent's listed models, set `model` and a short `modelReason` explaining why. Omit both to use the agent's default ordered candidate. Models outside a listed agent's candidate list are rejected.",
    "</model-candidates>",
  ].join("\n")
}

/**
 * The execution contract an orchestrated turn receives. Kept in one place so `/divide`, the `/goal` task graph and the
 * `ulw` keyword do not each restate the same rules.
 *
 * The taskwrite tool's own description already documents its fields, statuses, jj bookmarks and that every call
 * replaces the graph. This contract therefore carries only what an orchestrated turn needs beyond that: how to shape
 * the graph for parallelism, how to dispatch it, what counts as evidence, and when to stop.
 */
export interface Options {
  /** Whether the `task-graph` flag is on, so `taskwrite` exists and the contract can ask for a graph. */
  readonly taskGraph: boolean
  /** Whether the `agent_workspaces` flag is on, so a child can run in its own worktree. */
  readonly workspaces: boolean
  /** Whether the `verify_command` flag is on, so the final check can point at `/verify`. */
  readonly verify: boolean
  /** Whether the task scheduler owns implementation dispatch, so the parent must not duplicate it. */
  readonly scheduler?: boolean
}

const GRAPH = `Plan first. Record the work with taskwrite before the first substantive step, and keep it current.
- Treat the graph as a plan, not a checklist: one task is one independently verifiable unit.
- Add a dependency only when a task needs another task's output or edits the same files. Unrelated tasks share
  none, so they land in the same layer and can run at the same time.
- Do not invent a design, implement, test chain when those can overlap.`

const PLAIN = `Plan first, in a few lines, before the first substantive step. List the units of work, what each one
produces, and which units can run at the same time.`

const RESEARCH = `Delegate research actively:
- Use the resident read-only specialist \`explore\` for broad codebase investigation and multi-file tracing instead of searching everything yourself.
- Use \`librarian\` for external documentation, upstream source, specifications, and issue research.
- Reuse the same child session with its sessionID for follow-up questions in the same investigation instead of starting a new one.
- Ask each specialist for concise structured findings with paths or citations, and verify important claims before acting on them.`

const DISPATCH = `Execute in dependency order.
- Pick the agent by the task's work instead of defaulting to general: explore for read-only codebase investigation, librarian for external documentation and upstream sources, general for implementation that edits files.
- Start every task whose dependencies are done in one step: mark them active, then send one subagent call each in
  the same message so they run concurrently.
- Never run two children that edit the same files. Serialize those, and keep integration work, shared files and
  tasks that need your full context in the parent.
- Give each child absolute paths, the pattern to follow, what done means, and the exact verification command.
- Ask each child for a concise structured report (changed files, outcome, verification evidence, remaining issues)
  with no pasted file dumps or logs.
- While children run, continue with non-overlapping ready work. Do not poll them or repeat their work.
- When a child returns, check its claim yourself, then finish the task or send it back.`

const DISPATCH_SCHEDULER = `Execute through the task scheduler.
- The task scheduler owns dispatching implementation tasks from taskwrite. Do not duplicate those dispatches with your own implementation subagent calls; keep the graph accurate and let ready tasks start.
- You remain the conductor: review returned evidence, verify claims yourself, and update the graph to retry, split, cancel or mark work blocked.
- Never run two tasks that edit the same files without dependency ordering.
- Keep implementation and file changes in dispatched tasks; do not edit shared files directly while conducting.`

const EVIDENCE = `Done means verified, not reported.
- Verify each task with its command, a test, a typecheck, or the diff, and keep the output you relied on.
- A child saying it finished is a claim, not evidence.
- End with what changed and the evidence for each task.`

const FAILURE = `When something fails:
- NEED MORE: supply the missing context and continue the same child.
- ESCALATE: hand the task to a different agent. After two failures, do it yourself.
- If a dependency is blocked, mark the dependent task blocked with the reason instead of starting it.`

const FAILURE_SCHEDULER = `When something fails:
- Retry the task or send missing context to the same worker; after two failed attempts mark it blocked with the reason.
- If a dependency is blocked, mark dependent tasks blocked with the reason instead of starting them.
- Escalate to the user when a decision, credential or manual step is the only way forward.`

const STOP = `Stop only when every task is done or blocked, and do not repeat finished work. If a decision, credential or
manual step is the only way forward, ask for it and say exactly what you need.`

function extras(options: Options, short: boolean) {
  return [
    options.workspaces
      ? short
        ? "- A task with no shared files can run in its own worktree: pass workspace: { taskID }."
        : "- A task with no shared files can run in its own worktree: pass workspace: { taskID } so the child is named after the task's bookmark."
      : undefined,
    options.verify
      ? short
        ? "- Before the final report, run /verify."
        : "- Before the final report, run /verify (or the affected tests and the package typecheck)."
      : undefined,
  ].filter((part): part is string => part !== undefined)
}

/** The contract for `/divide`: plan, dispatch, evidence, failure and stop rules. */
export function divide(options: Options) {
  return [
    options.taskGraph ? GRAPH : PLAIN,
    RESEARCH,
    options.scheduler ? DISPATCH_SCHEDULER : DISPATCH,
    EVIDENCE,
    ...extras(options, false),
    options.scheduler ? FAILURE_SCHEDULER : FAILURE,
    STOP,
  ].join("\n\n")
}

/** The contract injected for a `ulw` turn on an ordinary prompt. */
export function directive(options: Options) {
  return [
    "<orchestration>",
    options.taskGraph ? GRAPH : PLAIN,
    "",
    RESEARCH,
    "",
    options.scheduler ? DISPATCH_SCHEDULER : DISPATCH,
    "",
    EVIDENCE,
    ...extras(options, true),
    options.scheduler ? FAILURE_SCHEDULER : FAILURE,
    STOP,
    "</orchestration>",
  ].join("\n")
}
