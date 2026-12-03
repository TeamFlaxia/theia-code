import { Checkpoint } from "@opencode/schema/checkpoint"
import { FileDiff } from "@opencode/schema/file-diff"
import { Location } from "@opencode/schema/location"
import { Schema } from "effect"
import { HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/http-api"
import { ServiceUnavailableError } from "../errors.js"
import { LocationQuery, locationQueryOpenApi } from "./location.js"

const root = "/api/experimental/checkpoint"

export const CheckpointGroup = HttpApiGroup.make("server.checkpoint")
  .add(
    HttpApiEndpoint.post("checkpoint.create", `${root}/create`, {
      query: LocationQuery,
      payload: Checkpoint.CreateInput,
      success: Location.response(Checkpoint.Info),
      error: ServiceUnavailableError,
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "experimental.checkpoint.create",
          summary: "Create checkpoint",
          description:
            "Experimental: may change without compatibility guarantees. Capture the location's current files as a named checkpoint over the snapshot layer.",
        }),
      ),
  )
  .add(
    HttpApiEndpoint.get("checkpoint.list", `${root}/list`, {
      query: LocationQuery,
      success: Location.response(Schema.Array(Checkpoint.Info)),
      error: ServiceUnavailableError,
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "experimental.checkpoint.list",
          summary: "List checkpoints",
          description:
            "Experimental: may change without compatibility guarantees. List the checkpoints captured for this location, newest first.",
        }),
      ),
  )
  .add(
    HttpApiEndpoint.post("checkpoint.diff", `${root}/diff`, {
      query: LocationQuery,
      payload: Checkpoint.DiffInput,
      success: Location.response(Schema.Array(FileDiff.Info)),
      error: ServiceUnavailableError,
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "experimental.checkpoint.diff",
          summary: "Diff checkpoints",
          description:
            "Experimental: may change without compatibility guarantees. Return structured per-file diffs between two checkpoints, optionally limited to selected paths.",
        }),
      ),
  )
  .add(
    HttpApiEndpoint.post("checkpoint.restore", `${root}/restore`, {
      query: LocationQuery,
      payload: Checkpoint.RestoreInput,
      success: Location.response(Checkpoint.RestoreOutput),
      error: ServiceUnavailableError,
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "experimental.checkpoint.restore",
          summary: "Restore checkpoint paths",
          description:
            "Experimental: may change without compatibility guarantees. Capture the current state, then restore explicitly selected paths from a checkpoint; selected paths absent from the checkpoint are removed and unselected paths are untouched.",
        }),
      ),
  )
  .annotateMerge(
    OpenApi.annotations({
      title: "checkpoint",
      description: "Experimental named checkpoint routes over the snapshot layer.",
    }),
  )
