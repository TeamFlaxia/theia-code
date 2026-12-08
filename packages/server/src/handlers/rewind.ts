import { Flag } from "@opencode/core/flag"
import { Session } from "@opencode/core/session"
import { ServiceUnavailableError } from "@opencode/protocol/errors"
import { Effect } from "effect"
import { HttpApiBuilder } from "effect/http-api"
import { Api } from "../api"
import { response } from "../location"

export const RewindHandler = HttpApiBuilder.group(Api, "server.rewind", (handlers) =>
  Effect.gen(function* () {
    // Session is global (not location-provided); yield it out here so the group layer provides it instead of
    // encoding it as a request-level handler requirement that the router cannot discharge.
    const session = yield* Session.Service

    return handlers.handle(
      "rewind.run",
      Effect.fn("server.rewind.run")(function* (ctx) {
        if (!(yield* Flag.enabled("session_rewind")))
          return yield* new ServiceUnavailableError({
            message: "Rewind is experimental and disabled; enable experimental.session_rewind.",
            service: "rewind",
          })
        return yield* response(
          session
            .revert.rewind({
              sessionID: ctx.payload.sessionID,
              messageID: ctx.payload.messageID,
              scope: ctx.payload.scope,
            })
            .pipe(Effect.mapError(failure)),
        )
      }),
    )
  }),
)

function failure(error: { readonly _tag: string; readonly message?: string }) {
  return new ServiceUnavailableError({
    message: error.message ?? `Rewind failed: ${error._tag}`,
    service: "rewind",
  })
}
