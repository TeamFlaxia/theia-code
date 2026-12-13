export * as TieredPlugin from "./tiered.js"

import { define } from "@opencode/plugin/effect/plugin"
import type { SessionHooks } from "@opencode/plugin/effect/session"
import { Effect } from "effect"
import { Agent } from "../agent.js"
import { Flag } from "../flag.js"
import { Model } from "../model.js"

/** Roles that only read and search, so the provider's small model is enough for them. */
const CHEAP: ReadonlySet<string> = new Set(["explore", "librarian", "observer"])

export const Plugin = define({
  id: "opencode.tiered",
  effect: Effect.fn("TieredPlugin")(function* (ctx) {
    if (!(yield* Flag.enabled("agent_roster"))) return
    const agents = yield* Agent.Service
    const models = yield* Model.Service
    yield* ctx.session.hook("experimental.model.resolve", (event: SessionHooks["experimental.model.resolve"]) =>
      Effect.gen(function* () {
        // Auxiliary work (title, summary, compaction) keeps the selected model.
        if (event.kind !== "primary") return
        if (!CHEAP.has(event.agent)) return
        // An explicit agent model is a deliberate choice, so it wins over the cheap default.
        if ((yield* agents.get(event.agent))?.model) return
        // Ask the provider rather than guessing a model id: it knows which of its models is small.
        const small = yield* models.small(event.model.providerID)
        if (small === undefined) return
        event.model = Model.Ref.make({ providerID: small.providerID, id: small.id })
      }).pipe(Effect.catch(() => Effect.void)),
    )
  }),
})
