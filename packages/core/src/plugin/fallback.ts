export * as FallbackPlugin from "./fallback.js"

import { define } from "@opencode/plugin/effect/plugin"
import type { SessionHooks } from "@opencode/plugin/effect/session"
import { Model } from "@opencode/schema/model"
import type { Session } from "@opencode/schema/session"
import { Effect } from "effect"
import { Agent } from "../agent.js"
import { Config } from "../config.js"
import { Flag } from "../flag.js"

export const Plugin = define({
  id: "opencode.fallback",
  effect: Effect.fn("FallbackPlugin")(function* (ctx) {
    const flags = yield* Flag.Service
    const config = yield* Config.Service
    const agents = yield* Agent.Service
    // Fallback entries are candidates only: the session's selected model is not the first entry. Drop repeated
    // entries here so escalation advances through each distinct candidate once.
    const fallbackEntries = Effect.fnUntraced(function* () {
      const chain = Config.latest(yield* config.entries(), "fallback") ?? []
      return chain.filter(
        (entry, index) =>
          chain.findIndex(
            (other) =>
              other.providerID === entry.providerID &&
              other.model === entry.model &&
              other.variant === entry.variant,
          ) === index,
      )
    })
    // Escalation position per Session. It only steers the next request: the Session keeps its own model.
    const escalations = new Map<Session.ID, number>()
    // Hidden agents are auxiliary work (title, summary, compaction), which should not leave the selected model.
    const isHidden = Effect.fnUntraced(function* (id: Agent.ID) {
      return (yield* agents.get(id))?.hidden === true
    })
    yield* ctx.session.hook("retry", (event: SessionHooks["retry"]) =>
      Effect.gen(function* () {
        if (!(yield* flags.enabled("model_fallback"))) return
        if (event.attempt < 2) return
        if (yield* isHidden(event.agent)) return
        const entries = yield* fallbackEntries()
        if (entries.length === 0) return
        escalations.set(event.sessionID, Math.min((escalations.get(event.sessionID) ?? 0) + 1, entries.length))
      }).pipe(Effect.catch(() => Effect.void)),
    )
    yield* ctx.session.hook("experimental.model.resolve", (event: SessionHooks["experimental.model.resolve"]) =>
      Effect.gen(function* () {
        if (!(yield* flags.enabled("model_fallback"))) return
        if (event.kind !== "primary") return
        const escalation = escalations.get(event.sessionID)
        if (escalation === undefined || escalation === 0) return
        const entries = yield* fallbackEntries()
        if (entries.length === 0) return
        // The runner always passes the Session's selected model here, so index the candidates directly instead of
        // stepping from the current model; otherwise a chain longer than two would never reach its later entries.
        // An entry that repeats the current model would be a no-op, so skip it as well.
        const candidates = entries.filter(
          (entry) =>
            !(
              entry.providerID === event.model.providerID &&
              entry.model === event.model.id &&
              (entry.variant ?? undefined) === event.model.variant
            ),
        )
        if (candidates.length === 0) return
        const entry = candidates[Math.min(escalation - 1, candidates.length - 1)]
        if (entry === undefined) return
        event.model = Model.Ref.make({
          providerID: entry.providerID,
          id: entry.model,
          ...(entry.variant === undefined ? {} : { variant: entry.variant }),
        })
      }).pipe(Effect.catch(() => Effect.void)),
    )
    yield* ctx.session.hook("experimental.idle", (event: SessionHooks["experimental.idle"]) =>
      Effect.sync(() => {
        escalations.delete(event.sessionID)
      }).pipe(Effect.catch(() => Effect.void)),
    )
  }),
})
