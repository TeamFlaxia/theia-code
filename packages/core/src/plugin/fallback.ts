export * as FallbackPlugin from "./fallback.js"

import { define } from "@opencode/plugin/effect/plugin"
import type { SessionHooks } from "@opencode/plugin/effect/session"
import { ConfigModel } from "@opencode/schema/config/model"
import { Model } from "@opencode/schema/model"
import { Effect } from "effect"
import { Config } from "../config.js"
import { Flag } from "../flag.js"

/** The entry after `current`, or the first entry when `current` is not in the chain. */
export function next(chain: readonly ConfigModel.Selection[], current: Model.Ref): Model.Ref | undefined {
  const entry = chain[chain.findIndex((item) => item.providerID === current.providerID && item.model === current.id) + 1]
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
    // The switch is stateless: the chain position comes from the model that failed, not stored state.
    yield* ctx.session.hook("retry", (event: SessionHooks["retry"]) =>
      Effect.gen(function* () {
        if (event.attempt < 2) return
        const model = next(chain, event.model)
        if (model === undefined) return
        yield* ctx.session.switchModel({ sessionID: event.sessionID, model })
      }).pipe(Effect.catch(() => Effect.void)),
    )
  }),
})
