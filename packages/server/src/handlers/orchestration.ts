import { Agent } from "@opencode/core/agent"
import { Config } from "@opencode/core/config"
import { Flag } from "@opencode/core/flag"
import { Model } from "@opencode/core/model"
import { Orchestration } from "@opencode/core/orchestration"
import { Effect } from "effect"
import { HttpApiBuilder } from "effect/http-api"
import { Api } from "../api"

export const OrchestrationHandler = HttpApiBuilder.group(Api, "server.orchestration", (handlers) =>
  handlers
    .handle(
      "experimental.orchestration.get",
      Effect.fnUntraced(function* () {
        const config = yield* Config.Service
        const models = yield* Model.Service
        const agents = yield* Agent.Service
        const flags = yield* Flag.Service
        const entries = yield* config.entries()
        const available = yield* models.available()
        const defaultModel = yield* models.default()
        const agentList = yield* agents.list()
        const flagState = yield* flags.all
        const flagMap = Object.fromEntries(
          Orchestration.STATE_FLAGS.map((key) => [key, flagState[key].enabled]),
        )
        return yield* Orchestration.snapshot({
          entries,
          models: available,
          ...(defaultModel === undefined ? {} : { defaultModel }),
          agents: agentList,
          flags: flagMap,
        })
      }),
    )
    .handle(
      "experimental.orchestration.plan",
      Effect.fnUntraced(function* (ctx) {
        const config = yield* Config.Service
        const models = yield* Model.Service
        const entries = yield* config.entries()
        const available = yield* models.available()
        const providerID = Config.latest(entries, "model")?.providerID
        return Orchestration.planPatch({
          entries,
          models: available,
          ...(providerID === undefined ? {} : { providerID }),
          selections: {
            ...(ctx.payload.small === undefined ? {} : { small: ctx.payload.small }),
            ...(ctx.payload.medium === undefined ? {} : { medium: ctx.payload.medium }),
            ...(ctx.payload.strong === undefined ? {} : { strong: ctx.payload.strong }),
          },
          candidates: ctx.payload.candidates ?? false,
          pinned: ctx.payload.pinned ?? false,
        })
      }),
    ),
)
