export * as DelegationPlugin from "./delegation.js"

import { SystemPart } from "@opencode/ai/effect"
import { define } from "@opencode/plugin/effect/plugin"
import type { SessionHooks } from "@opencode/plugin/effect/session"
import { Effect } from "effect"
import { Agent } from "../agent.js"
import { Flag } from "../flag.js"

const POLICY = `<delegation>
Deciding to delegate:
- Do not delegate a lookup that one tool call can finish: starting a child session costs more than the call.
- Delegate read-heavy work whose result is small. The child's reading stays out of your context.
- Parallelize implementation only across independent units. Splitting dependent work costs more in handoffs.
- Always delegate review. Do not grade work you wrote yourself.

Delegating well:
- The child starts with no history. Give it paths, existing patterns, and the exact verification command.
- Have it answer with DONE:, NEED MORE:, or ESCALATE:.
- Send independent requests together in one message; decide the next step only after they arrive.
- Do not build on a result that has not arrived.
- Treat a child's report as a claim. Check the diff, or run the test yourself. If it fails, re-delegate to a different agent; if it still fails, fix it yourself.
</delegation>`

export const Plugin = define({
  id: "opencode.delegation",
  effect: Effect.fn("DelegationPlugin")(function* (ctx) {
    if (!(yield* Flag.enabled("agent_roster"))) return
    const agents = yield* Agent.Service
    yield* ctx.session.hook("context", (event: SessionHooks["context"]) =>
      Effect.gen(function* () {
        const agent = yield* agents.get(event.agent)
        // An agent we cannot resolve is not known to be primary, so leave its prompt alone.
        if (!agent || agent.mode === "subagent") return
        event.system.push(SystemPart.make(POLICY))
      }),
    )
  }),
})
