export * as OrchestrationPlugin from "./orchestration.js"

import { define } from "@opencode/plugin/effect/plugin"
import type { SessionHooks } from "@opencode/plugin/effect/session"
import { Effect } from "effect"
import { Flag } from "../flag.js"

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
    // GoalPlugin owns TaskRun creation and durable contract injection. This hook is a fallback
    // that strips the keyword when that plugin is unavailable; it never mutates the system prompt.
    yield* ctx.session.hook("prompt", (event: SessionHooks["prompt"]) =>
      Effect.gen(function* () {
        if (!(yield* flags.enabled("orchestration_keyword"))) return
        const rest = stripKeyword(event.prompt.text)
        if (rest === undefined) return
        event.prompt.text = rest
      }),
    )
  }),
})
