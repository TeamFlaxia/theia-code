import { define } from "@opencode/plugin/effect/plugin"
import { Effect, Option, Schema, Stream } from "effect"
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http"
import { App } from "../../app.js"
import { Config } from "../../config.js"
import { IntegrationConnection } from "../../integration/connection.js"
import { Model } from "../../model.js"
import { Provider } from "../../provider.js"
import { SharedCache } from "../../shared-cache.js"
import type { PluginInternal } from "../internal.js"
import { CommandCodeModels } from "./commandcode-models.js"
import { configuredAPIKey, foldProvider, foldSettings } from "./configured.js"
import { activeCredential } from "./credential-settings.js"
import { ProviderRefresh } from "./refresh.js"

const providerID = Provider.ID.make("commandcode")
const integrationID = "commandcode"

/**
 * Fetches CommandCode's public live model list (`GET <root>/provider/v1/models`)
 * periodically and merges it into the catalog definitions through
 * {@link CommandCodeModels.merge}. The endpoint needs no auth, but polling is
 * gated on CommandCode being configured — an active integration
 * connection/credential, the `CMD_API_KEY` environment variable (or a
 * configured provider `env` name), or a provider-settings `apiKey` — mirroring
 * how usage limits resolve the CommandCode key.
 *
 * `ProviderRefresh.start` compares `IntegrationConnection.key(connection)`
 * against the active connection and only polls when `poll` is set or a
 * connection exists. Settings/env-only configuration has no connection
 * (`key(undefined) === key(undefined)`, so values still apply), so the load
 * returns `poll: true` explicitly whenever CommandCode is configured; that is
 * what keeps the periodic refresh running for those paths.
 */
export const CommandCodePlugin = define({
  id: "opencode.provider.commandcode",
  effect: Effect.fn(function* (ctx) {
    const providers = yield* Provider.Service
    const config = yield* Effect.serviceOption(Config.Service)
    const cache = yield* SharedCache.Service
    const http = HttpClient.filterStatusOk(yield* HttpClient.HttpClient)

    const readConfigured = Effect.fnUntraced(function* () {
      const settings = (yield* providers.get(providerID))?.settings
      const entries = Option.isSome(config) ? yield* config.value.entries() : []
      return {
        settings: foldSettings(entries, providerID, settings),
        env: foldProvider(entries, providerID).env,
      }
    })

    const isConfigured = Effect.fnUntraced(function* () {
      const { connection, credential } = yield* activeCredential(ctx, integrationID)
      const configured = yield* readConfigured()
      const fromEnv = [process.env.CMD_API_KEY, ...configured.env.map((name) => process.env[name])].find(
        (value) => typeof value === "string" && value.trim() !== "",
      )
      const apiKey = configuredAPIKey(configured.settings)
      return {
        connection,
        configured:
          connection !== undefined ||
          credential !== undefined ||
          fromEnv !== undefined ||
          apiKey !== undefined,
        // Distinguishes a settings/env change that needs a fresh load (and a
        // config change that deconfigures the provider) from unrelated edits.
        key: [
          IntegrationConnection.key(connection) ?? "",
          credential?.type === "key" ? SharedCache.fingerprint(credential.key) : "",
          fromEnv ? SharedCache.fingerprint(fromEnv) : "",
          apiKey ? SharedCache.fingerprint(apiKey) : "",
          baseRoot(),
        ].join(":"),
      }
    })

    const discovered = yield* ProviderRefresh.start({
      integrationID,
      initial: undefined as readonly CommandCodeModels.LiveModel[] | undefined,
      active: ctx.integration.connection.active(integrationID),
      reload: ctx.provider.reload(),
      load: Effect.fn("CommandCodePlugin.load")(function* (current, options) {
        const { connection, configured } = yield* isConfigured()
        if (!configured) return { connection, value: undefined, poll: false }
        const root = baseRoot()
        const live = yield* cache
          .get({
            key: `commandcode-models:${root}`,
            ...options,
            load: fetchLiveModels(http, root, ctx.app),
          })
          .pipe(Effect.orElseSucceed(() => undefined))
        // A failed or unusable load keeps the last good list; `poll` stays on
        // so the next interval retries.
        return { connection, value: live ?? current, poll: true }
      }),
    })

    // Settings-only configuration appears through config edits, which no
    // credential switch announces; refresh when the configured fingerprint
    // changes so such a provider starts (or stops) polling.
    const configuredState = { key: (yield* isConfigured()).key }
    yield* ctx.event.subscribe({ types: ["config.updated"] }).pipe(
      Stream.runForEach(() =>
        Effect.gen(function* () {
          const next = (yield* isConfigured()).key
          if (next === configuredState.key) return
          configuredState.key = next
          yield* discovered.refresh
        }),
      ),
      Effect.forkScoped({ startImmediately: true }),
    )

    yield* ctx.provider.transform((evt) => {
      const item = evt.get(providerID)
      if (!item) return
      const live = discovered.current
      // No successful fetch yet: the catalog definitions stand untouched.
      if (!live || live.length === 0) return
      const merged = CommandCodeModels.merge({
        existing: Array.from(item.models.values()),
        live,
        // The editor's records key models by plain string; merge wants the
        // branded definition maps, for sibling lookup and the base URL.
        providers: evt.list().map((record): Provider.Definition => ({
          provider: record.provider,
          models: new Map(
            Array.from(record.models, ([id, model]) => [Model.ID.make(id), model] as const),
          ),
        })),
      })
      evt.models.set(providerID, merged)
    })
  }),
}) satisfies PluginInternal.InternalPlugin

export function baseRoot() {
  return (process.env.COMMANDCODE_API_URL?.trim() || "https://api.commandcode.ai").replace(/\/+$/, "")
}

function fetchLiveModels(http: HttpClient.HttpClient, root: string, app: App.Info) {
  return http
    .execute(
      HttpClientRequest.get(`${root}/provider/v1/models`).pipe(
        HttpClientRequest.acceptJson,
        HttpClientRequest.setHeader("User-Agent", App.useragent(app)),
      ),
    )
    .pipe(
      Effect.flatMap(HttpClientResponse.schemaBodyJson(Schema.Unknown)),
      Effect.flatMap((body) => {
        const live = CommandCodeModels.decodeLiveModels(body)
        // An empty decode is a failed load, not "no models": SharedCache then
        // keeps the last good list (its default), and `orElseSucceed` above
        // preserves `current` when there is none.
        if (live.length === 0) return Effect.fail(new Error("CommandCode model list is empty"))
        return Effect.succeed(live)
      }),
      Effect.timeout("15 seconds"),
    )
}
