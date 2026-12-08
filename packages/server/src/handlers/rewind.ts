import { FileSystem } from "@opencode/core/filesystem"
import { Flag } from "@opencode/core/flag"
import { Session } from "@opencode/core/session"
import { ServiceUnavailableError, SessionBusyError, UnknownError } from "@opencode/protocol/errors"
import { Effect } from "effect"
import { HttpApiBuilder } from "effect/http-api"
import { Api } from "../api"
import { response } from "../location"
import { failedSnapshot, missingMessage, missingSession } from "./session-error"

export const RewindHandler = HttpApiBuilder.group(Api, "server.rewind", (handlers) =>
  Effect.gen(function* () {
    // Session is global (not location-provided); yield it out here so the group layer provides it instead of
    // encoding it as a request-level handler requirement that the router cannot discharge.
    const session = yield* Session.Service
    const busySession = (error: Session.BusyError) =>
      new SessionBusyError({
        sessionID: error.sessionID,
        message: `Session is busy: ${error.sessionID}`,
      })
    const failedDirectory = (error: FileSystem.DirectoryNotFoundError) =>
      Effect.logError(`rewind: workspace directory not found: ${error.directory}`).pipe(
        Effect.andThen(Effect.fail(new UnknownError({ message: `Location not found: ${error.directory}` }))),
      )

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
            .pipe(
              Effect.catchTag("Session.NotFoundError", missingSession),
              Effect.catchTag("Session.MessageNotFoundError", missingMessage),
              Effect.catchTag("Session.BusyError", busySession),
              Effect.catchTag("Snapshot.Error", failedSnapshot("rewind", ctx.payload.sessionID)),
              Effect.catchIf(
                (error): error is FileSystem.DirectoryNotFoundError =>
                  error instanceof FileSystem.DirectoryNotFoundError,
                failedDirectory,
              ),
            ),
        )
      }),
    )
  }),
)
