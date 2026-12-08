import { Location } from "@opencode/schema/location"
import { SessionRewind } from "@opencode/schema/session-rewind"
import { HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/http-api"
import {
  MessageNotFoundError,
  ServiceUnavailableError,
  SessionBusyError,
  SessionNotFoundError,
  UnknownError,
} from "../errors.js"
import { LocationQuery, locationQueryOpenApi } from "./location.js"

const root = "/api/experimental/rewind"

export const RewindGroup = HttpApiGroup.make("server.rewind")
  .add(
    HttpApiEndpoint.post("rewind.run", root, {
      query: LocationQuery,
      payload: SessionRewind.Input,
      success: Location.response(SessionRewind.Output),
      error: [
        MessageNotFoundError,
        SessionNotFoundError,
        SessionBusyError,
        ServiceUnavailableError,
        UnknownError,
      ],
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "experimental.rewind.run",
          summary: "Rewind a session to a message",
          description:
            "Experimental: may change without compatibility guarantees. Rewind a session to a chosen message. Scope `files` restores the files changed after it and keeps the conversation, `conversation` deletes the messages from it onward and keeps the files, and `both` restores the files before deleting the messages.",
        }),
      ),
  )
  .annotateMerge(
    OpenApi.annotations({
      title: "rewind",
      description: "Experimental scoped rewind routes over the session and snapshot layers.",
    }),
  )
