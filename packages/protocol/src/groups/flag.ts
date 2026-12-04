import { Location } from "@opencode/schema/location"
import { Schema } from "effect"
import { HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/http-api"
import { LocationQuery, locationQueryOpenApi } from "./location.js"

const FlagState = Schema.Struct({
  enabled: Schema.Boolean,
  source: Schema.Literals(["env", "config", "default"]),
})

export const FlagList = Schema.Struct({
  channel: Schema.String,
  flags: Schema.Record(Schema.String, FlagState),
})

export const FlagGroup = HttpApiGroup.make("server.flag")
  .add(
    HttpApiEndpoint.get("experimental.flag.get", "/api/experimental/flag", {
      query: LocationQuery,
      success: Location.response(Schema.Record(Schema.String, Schema.Boolean)),
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "experimental.flag.get",
          summary: "Get feature flags",
          description:
            "Experimental. Return the resolved feature flags the location's clients may act on, keyed by flag name. Flags not listed are off.",
        }),
      ),
  )
  .add(
    HttpApiEndpoint.get("experimental.flag.list", "/api/experimental/flag/list", {
      query: LocationQuery,
      success: Location.response(FlagList),
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "experimental.flag.list",
          summary: "List feature flags",
          description:
            "Experimental. Return every registry feature flag's resolved state and source for the requested location, plus the build channel that decides the defaults.",
        }),
      ),
  )
  .annotateMerge(
    OpenApi.annotations({
      title: "flag",
      description: "Experimental feature flag routes.",
    }),
  )
