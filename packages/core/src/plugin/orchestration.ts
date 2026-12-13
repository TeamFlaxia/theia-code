export * as OrchestrationPlugin from "./orchestration.js"

import { define } from "@opencode/plugin/effect/plugin"
import type { SessionHooks } from "@opencode/plugin/effect/session"
import { Effect } from "effect"
import { Flag } from "../flag.js"

const DIRECTIVE = `<orchestration>
Plan before acting: split the work into a task graph with taskwrite, then work through it.
Delegate every independent unit to a subagent in one message, and verify each result yourself.
Do not stop until the task graph is done. Report what changed and how you verified it.
</orchestration>`

// Only the leading token counts, so an incidental mention inside a sentence never triggers.
const KEYWORD = /^(?:ultrawork|ulw)\b[:\s]*/i

export const Plugin = define({
  id: "opencode.orchestration",
  effect: Effect.fn("OrchestrationPlugin")(function* (ctx) {
    if (!(yield* Flag.enabled("orchestration_keyword"))) return
    yield* ctx.session.hook("prompt", (event: SessionHooks["prompt"]) =>
      Effect.sync(() => {
        const text = event.prompt.text
        const match = KEYWORD.exec(text.trimStart())
        if (!match) return
        const rest = text.trimStart().slice(match[0].length)
        if (rest.trim().length === 0) return
        event.prompt.text = `${DIRECTIVE}\n\n${rest}`
      }),
    )
  }),
})
