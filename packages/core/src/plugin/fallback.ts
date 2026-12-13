export * as FallbackPlugin from "./fallback.js"

import { define } from "@opencode/plugin/effect/plugin"
import type { SessionHooks } from "@opencode/plugin/effect/session"
import { ConfigModel } from "@opencode/schema/config/model"
import { Model } from "@opencode/schema/model"
import type { Session } from "@opencode/schema/session"
import { Effect } from "effect"
import { Agent } from "../agent.js"
import { Config } from "../config.js"
import { Flag } from "../flag.js"

/** The entry after `current`, or the first entry when `current` is not in the chain. */
export function next(chain: readonly ConfigModel.Selection[], current: Model.Ref): Model.Ref | undefined {
  const entry =
    chain[chain.findIndex((item) => item.providerID === current.providerID && item.model === current.id) + 1]
  if (entry === undefined) return undefined
  return Model.Ref.make({
    providerID: entry.providerID,
    id: entry.model,
    ...(entry.variant === undefined ? {} : { variant: entry.variant }),
  })
}

export const Plugin = define({
  id: "opencode.fallback",
  effect: Effect.fn("FallbackPlugin")(function* (ctx) {
    if (!(yield* Flag.enabled("model_fallback"))) return
    const config = yield* Config.Service
    const chain = Config.latest(yield* config.entries(), "fallback")
    if (chain === undefined || chain.length === 0) return
    const agents = yield* Agent.Service
    // Escalation position per Session. It only steers the next request: the Session keeps its own model.
    const escalations = new Map<Session.ID, number>()
    const highest = chain.length - 1
    // Hidden agents are auxiliary work (title, summary, compaction), which should not leave the selected model.
    const isHidden = Effect.fnUntraced(function* (id: Agent.ID) {
      return (yield* agents.get(id))?.hidden === true
    })
    yield* ctx.session.hook("retry", (event: SessionHooks["retry"]) =>
      Effect.gen(function* () {
        if (event.attempt < 2) return
        if (yield* isHidden(event.agent)) return
        escalations.set(event.sessionID, Math.min((escalations.get(event.sessionID) ?? 0) + 1, highest))
      }).pipe(Effect.catch(() => Effect.void)),
    )
    yield* ctx.session.hook("experimental.model.resolve", (event: SessionHooks["experimental.model.resolve"]) =>
      Effect.gen(function* () {
        if (event.kind !== "primary") return
        const escalation = escalations.get(event.sessionID)
        if (escalation === undefined || escalation === 0) return
        const model = next(chain, event.model)
        if (model === undefined) return
        event.model = model
        escalations.set(event.sessionID, Math.min(escalation + 1, highest))
      }).pipe(Effect.catch(() => Effect.void)),
    )
    yield* ctx.session.hook("experimental.idle", (event: SessionHooks["experimental.idle"]) =>
      Effect.sync(() => {
        escalations.delete(event.sessionID)
      }).pipe(Effect.catch(() => Effect.void)),
    )
  }),
})
