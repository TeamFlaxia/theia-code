import { Checkpoint } from "@opencode/core/checkpoint"
import { ServiceUnavailableError } from "@opencode/protocol/errors"
import { Effect } from "effect"
import { HttpApiBuilder } from "effect/http-api"
import { Api } from "../api"
import { response } from "../location"

export const CheckpointHandler = HttpApiBuilder.group(Api, "server.checkpoint", (handlers) =>
  handlers
    .handle(
      "checkpoint.create",
      Effect.fn("server.checkpoint.create")(function* (ctx) {
        const checkpoint = yield* Checkpoint.Service
        return yield* response(checkpoint.create(ctx.payload).pipe(Effect.mapError(failure)))
      }),
    )
    .handle(
      "checkpoint.list",
      Effect.fn("server.checkpoint.list")(function* () {
        const checkpoint = yield* Checkpoint.Service
        return yield* response(checkpoint.list().pipe(Effect.mapError(failure)))
      }),
    )
    .handle(
      "checkpoint.diff",
      Effect.fn("server.checkpoint.diff")(function* (ctx) {
        const checkpoint = yield* Checkpoint.Service
        return yield* response(checkpoint.diff(ctx.payload).pipe(Effect.mapError(failure)))
      }),
    )
    .handle(
      "checkpoint.restore",
      Effect.fn("server.checkpoint.restore")(function* (ctx) {
        const checkpoint = yield* Checkpoint.Service
        return yield* response(checkpoint.restore(ctx.payload).pipe(Effect.mapError(failure)))
      }),
    ),
)

function failure(error: Checkpoint.Error) {
  return new ServiceUnavailableError({ message: error.message, service: "checkpoint" })
}
