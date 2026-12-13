export * as OrchestrationPlugin from "./orchestration.js"

import { SystemPart } from "@opencode/ai/effect"
import { define } from "@opencode/plugin/effect/plugin"
import type { SessionHooks } from "@opencode/plugin/effect/session"
import { Effect } from "effect"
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
    if (!(yield* Flag.enabled("orchestration_keyword"))) return
    // The contract follows the flags so it never tells the model to use a feature this build has off.
    const directive = OrchestrationPrompt.directive({
      taskGraph: yield* Flag.enabled("task-graph"),
      workspaces: yield* Flag.enabled("agent_workspaces"),
      verify: yield* Flag.enabled("verify_command"),
    })
    // Turns that started with the keyword. The directive is added to their context requests only,
    // never to the persisted prompt text, and `experimental.idle` clears the Session again.
    const sessions = new Set<SessionHooks["prompt"]["sessionID"]>()
    yield* ctx.session.hook("prompt", (event: SessionHooks["prompt"]) =>
      Effect.sync(() => {
        const rest = stripKeyword(event.prompt.text)
        // No keyword, or a bare keyword carries no instruction: leave the text for the user to see.
        if (rest === undefined) return
        event.prompt.text = rest
        sessions.add(event.sessionID)
      }),
    )
    yield* ctx.session.hook("context", (event: SessionHooks["context"]) =>
      Effect.sync(() => {
        if (!sessions.has(event.sessionID)) return
        event.system.push(SystemPart.make(directive))
      }),
    )
    yield* ctx.session.hook("experimental.idle", (event: SessionHooks["experimental.idle"]) =>
      Effect.sync(() => {
        sessions.delete(event.sessionID)
      }),
    )
  }),
})
