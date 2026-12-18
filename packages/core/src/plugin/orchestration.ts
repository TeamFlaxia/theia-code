export * as OrchestrationPlugin from "./orchestration.js"

import { SystemPart } from "@opencode/ai/effect"
import { define } from "@opencode/plugin/effect/plugin"
import type { SessionHooks } from "@opencode/plugin/effect/session"
import { Effect, Option } from "effect"
import { Agent } from "../agent.js"
import { Flag } from "../flag.js"
import { OrchestrationPrompt } from "./orchestration-prompt.js"

// Only the leading token counts, so an incidental mention inside a sentence never triggers.
const KEYWORD = /^(?:ultrawork|ulw)\b[:\s]*/i

/**
 * Removes a leading orchestration keyword. Returns the instruction without it, or `undefined` when the prompt does
 * not start with one or carries nothing after it.
 */
export function stripKeyword(text: string) {
  const match = KEYWORD.exec(text.trimStart())
  if (!match) return undefined
  const rest = text.trimStart().slice(match[0].length)
  if (rest.trim().length === 0) return undefined
  return rest
}

export const Plugin = define({
  id: "opencode.orchestration",
  effect: Effect.fn("OrchestrationPlugin")(function* (ctx) {
    const flags = yield* Flag.Service
    const agents = Option.getOrUndefined(yield* Effect.serviceOption(Agent.Service))
    // Turns that started with the keyword. The directive is added to their context requests only,
    // never to the persisted prompt text, and `experimental.idle` clears the Session again.
    const sessions = new Set<SessionHooks["prompt"]["sessionID"]>()
    yield* ctx.session.hook("prompt", (event: SessionHooks["prompt"]) =>
      Effect.gen(function* () {
        if (!(yield* flags.enabled("orchestration_keyword"))) return
        const rest = stripKeyword(event.prompt.text)
        // No keyword, or a bare keyword carries no instruction: leave the text for the user to see.
        if (rest === undefined) return
        event.prompt.text = rest
        sessions.add(event.sessionID)
      }),
    )
    yield* ctx.session.hook("context", (event: SessionHooks["context"]) =>
      Effect.gen(function* () {
        if (!(yield* flags.enabled("orchestration_keyword"))) return
        if (!sessions.has(event.sessionID)) return
        // The contract follows the flags so it never tells the model to use a feature this build has off.
        const directive = OrchestrationPrompt.directive({
          taskGraph: yield* flags.enabled("task-graph"),
          workspaces: yield* flags.enabled("agent_workspaces"),
          verify: yield* flags.enabled("verify_command"),
        })
        event.system.push(SystemPart.make(directive))
        // Delegation already injects candidate models when the roster or scheduler is on.
        const injectCandidates =
          !(yield* flags.enabled("agent_roster")) && !(yield* flags.enabled("task_scheduler"))
        if (!injectCandidates || agents === undefined) return
        const candidateList = yield* agents
          .list()
          .pipe(Effect.map(OrchestrationPrompt.candidateModels), Effect.orElseSucceed(() => undefined))
        if (candidateList !== undefined) event.system.push(SystemPart.make(candidateList))
      }),
    )
    yield* ctx.session.hook("experimental.idle", (event: SessionHooks["experimental.idle"]) =>
      Effect.sync(() => {
        sessions.delete(event.sessionID)
      }),
    )
  }),
})
