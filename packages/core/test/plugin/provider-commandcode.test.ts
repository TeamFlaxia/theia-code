import { describe, expect } from "bun:test"
import { Money } from "@opencode/schema/money"
import { Effect } from "effect"
import { HttpClient, HttpClientResponse } from "effect/http"
import { TestClock } from "effect/testing"
import { Credential } from "@opencode/core/credential"
import { Integration } from "@opencode/core/integration"
import { Model } from "@opencode/core/model"
import { Plugin } from "@opencode/core/plugin"
import { PluginHost } from "@opencode/core/plugin/host"
import { CommandCodePlugin } from "@opencode/core/plugin/provider/commandcode"
import { CommandCodeModels } from "@opencode/core/plugin/provider/commandcode-models"
import { Provider } from "@opencode/core/provider"
import { withEnv } from "../fixture/env"
import { advance, drain } from "../lib/clock"
import { testEffect } from "../lib/effect"
import { PluginTestLayer } from "./fixture"

const it = testEffect(PluginTestLayer)
const cc = Provider.ID.make("commandcode")
const price = Money.USDPerMillionTokens.make

function required<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("Expected value")
  return value
}

type Mode = "ok" | "ok2" | "fail" | "invalid" | "hang"

const payload = (extra: readonly unknown[] = []) => ({
  data: [
    {
      id: "known",
      name: "Live Known",
      context_length: 999,
      supported_endpoints: ["/chat/completions"],
    },
    {
      id: "brand-new",
      name: "Brand New Live",
      context_length: 500_000,
      supported_endpoints: ["/chat/completions", "/responses"],
    },
    ...extra,
  ],
})

function stub() {
  const state = {
    mode: "ok" as Mode,
    requests: [] as Array<{ url: string; ua: string | undefined; accept: string | undefined }>,
    finished: 0,
  }
  const client = HttpClient.make((request) => {
    const record = () => {
      state.requests.push({
        url: request.url,
        ua: request.headers["user-agent"],
        accept: request.headers.accept,
      })
    }
    if (state.mode === "hang")
      return Effect.sync(record).pipe(
        Effect.andThen(Effect.sleep("1 hour")),
        Effect.andThen(
          Effect.sync(() => HttpClientResponse.fromWeb(request, Response.json(payload()))),
        ),
        Effect.ensuring(Effect.sync(() => state.finished++)),
      )
    return Effect.sync(() => {
      record()
      if (state.mode === "fail")
        return HttpClientResponse.fromWeb(request, new Response("down", { status: 404 }))
      if (state.mode === "invalid")
        return HttpClientResponse.fromWeb(
          request,
          Response.json({ data: [{ id: "x", supported_endpoints: ["/embeddings"] }] }),
        )
      if (state.mode === "ok2")
        return HttpClientResponse.fromWeb(
          request,
          Response.json(
            payload([
              {
                id: "second-new",
                name: "Second New",
                context_length: 100_000,
                supported_endpoints: ["/responses"],
              },
            ]),
          ),
        )
      return HttpClientResponse.fromWeb(request, Response.json(payload()))
    })
  })
  return { state, client }
}

const seed = Effect.fnUntraced(function* (settings?: Provider.Settings) {
  const providers = yield* Provider.Service
  yield* providers.transform((draft) => {
    draft.update(cc, (provider) => {
      provider.activation = "enabled"
      if (settings) provider.settings = { ...provider.settings, ...settings }
    })
    draft.models.update(cc, Model.ID.make("known"), (model) => {
      model.name = "Catalog Known"
      model.package = "@opencode/ai/providers/openai-compatible"
      model.settings = { baseURL: CommandCodeModels.defaultBaseURL, provider: cc }
      model.capabilities = { tools: true, input: ["text", "image"], output: ["text"] }
      model.cost = [{ input: price(2.5), output: price(15), cache: { read: price(0.25), write: price(0) } }]
      model.limit = { context: 400_000, output: 128_000 }
      model.time = { released: 42 }
    })
    draft.models.update(cc, Model.ID.make("retired"), (model) => {
      model.name = "Retired"
    })
    // A sibling listing of the brand-new model, for metadata borrowing.
    draft.update(Provider.ID.openai, (provider) => {
      provider.activation = "enabled"
    })
    draft.models.update(Provider.ID.openai, Model.ID.make("brand-new"), (model) => {
      model.name = "Brand New (OpenAI listing)"
      model.capabilities = { tools: true, input: ["text", "image", "pdf"], output: ["text"] }
      model.cost = [{ input: price(9), output: price(9), cache: { read: price(9), write: price(9) } }]
      model.limit = { context: 300_000, input: 200_000, output: 64_000 }
      model.time = { released: 123 }
    })
  })
})

const addPlugin = (client: HttpClient.HttpClient) =>
  Effect.gen(function* () {
    const plugin = yield* Plugin.Service
    const host = yield* PluginHost.make(plugin, "test")
    yield* CommandCodePlugin.effect(host)
  }).pipe(Effect.provideService(HttpClient.HttpClient, client))

const env = (extra: Record<string, string | undefined> = {}) => ({
  CMD_API_KEY: undefined,
  COMMANDCODE_API_URL: "http://cc.test",
  ...extra,
})

describe("CommandCodePlugin", () => {
  it.effect("skips the network when CommandCode is not configured", () =>
    withEnv(env(), () =>
      Effect.gen(function* () {
        yield* seed()
        const { state, client } = stub()
        yield* addPlugin(client)
        yield* drain
        expect(state.requests).toEqual([])
        const models = yield* Model.Service
        expect(required(yield* models.get(cc, Model.ID.make("known"))).name).toBe("Catalog Known")
        expect(yield* models.get(cc, Model.ID.make("brand-new"))).toBeUndefined()
      }),
    ),
  )

  it.effect("fetches the live list with CMD_API_KEY and merges it over the catalog", () =>
    withEnv(env({ CMD_API_KEY: "env-key", COMMANDCODE_API_URL: "http://cc.test/" }), () =>
      Effect.gen(function* () {
        yield* seed()
        const { state, client } = stub()
        yield* addPlugin(client)
        yield* advance(() => state.requests.length === 1)
        yield* drain

        expect(state.requests).toHaveLength(1)
        expect(state.requests[0]?.url).toBe("http://cc.test/provider/v1/models")
        expect(state.requests[0]?.accept).toContain("application/json")
        expect(state.requests[0]?.ua).toBeTruthy()

        const models = yield* Model.Service
        const known = required(yield* models.get(cc, Model.ID.make("known")))
        // Catalog metadata wins over the thinner live entry.
        expect(known.name).toBe("Catalog Known")
        expect(known.cost[0]?.input).toBe(price(2.5))
        expect(known.limit.context).toBe(400_000)
        expect(known.enabled).toBe(true)

        const added = required(yield* models.get(cc, Model.ID.make("brand-new")))
        expect(added.providerID).toBe(cc)
        expect(added.name).toBe("Brand New Live")
        expect(added.enabled).toBe(true)
        expect(added.package).toBe("@opencode/ai/providers/openai-compatible")
        expect(added.settings?.baseURL).toBe(CommandCodeModels.defaultBaseURL)
        // Sibling metadata borrowed, sibling cost never taken, live context wins.
        expect(added.capabilities.input).toEqual(["text", "image", "pdf"])
        expect(added.limit).toEqual({ context: 500_000, input: 200_000, output: 64_000 })
        expect(added.cost).toEqual([])
        expect(added.time.released).toBe(123)

        const retired = required(yield* models.get(cc, Model.ID.make("retired")))
        expect(retired.enabled).toBe(false)
        const available = yield* models.available()
        expect(available.some((model) => model.providerID === cc && model.id === "retired")).toBe(false)
        expect(available.some((model) => model.providerID === cc && model.id === "brand-new")).toBe(true)
      }),
    ),
  )

  it.effect("fetches when an integration credential is configured", () =>
    withEnv(env(), () =>
      Effect.gen(function* () {
        yield* seed()
        const integrations = yield* Integration.Service
        yield* integrations.transform((draft) => {
          draft.method.update({
            integrationID: Integration.ID.make("commandcode"),
            method: { type: "key" },
          })
        })
        const credentials = yield* Credential.Service
        yield* credentials.create({
          integrationID: Integration.ID.make("commandcode"),
          value: Credential.Key.make({ type: "key", key: "cred-key" }),
        })
        const { state, client } = stub()
        yield* addPlugin(client)
        yield* advance(() => state.requests.length === 1)
        yield* drain
        expect(state.requests[0]?.url).toBe("http://cc.test/provider/v1/models")
        const models = yield* Model.Service
        expect(yield* models.get(cc, Model.ID.make("brand-new"))).toBeDefined()
      }),
    ),
  )

  it.effect("fetches and keeps polling with only a provider-settings apiKey", () =>
    withEnv(env(), () =>
      Effect.gen(function* () {
        yield* seed({ apiKey: "settings-key" })
        const { state, client } = stub()
        yield* addPlugin(client)
        yield* advance(() => state.requests.length === 1)
        yield* drain
        const models = yield* Model.Service
        expect(yield* models.get(cc, Model.ID.make("brand-new"))).toBeDefined()

        // No integration connection exists here; `poll: true` in the load is
        // what keeps the periodic refresh alive.
        yield* TestClock.adjust("10 minutes")
        yield* advance(() => state.requests.length === 2)
        yield* drain
        expect(state.requests).toHaveLength(2)
      }),
    ),
  )

  it.effect("keeps the catalog untouched when the first fetch fails", () =>
    withEnv(env({ CMD_API_KEY: "env-key" }), () =>
      Effect.gen(function* () {
        yield* seed()
        const { state, client } = stub()
        state.mode = "fail"
        yield* addPlugin(client)
        yield* advance(() => state.requests.length === 1)
        yield* drain
        const models = yield* Model.Service
        const known = required(yield* models.get(cc, Model.ID.make("known")))
        expect(known.name).toBe("Catalog Known")
        expect(known.enabled).toBe(true)
        expect(yield* models.get(cc, Model.ID.make("brand-new"))).toBeUndefined()
        expect(required(yield* models.get(cc, Model.ID.make("retired"))).enabled).toBe(true)
      }),
    ),
  )

  it.effect("keeps the last good list on invalid bodies and timeouts", () =>
    withEnv(env({ CMD_API_KEY: "env-key" }), () =>
      Effect.gen(function* () {
        yield* seed()
        const { state, client } = stub()
        yield* addPlugin(client)
        yield* advance(() => state.requests.length === 1)
        yield* drain
        const models = yield* Model.Service
        expect(yield* models.get(cc, Model.ID.make("brand-new"))).toBeDefined()

        state.mode = "invalid"
        yield* TestClock.adjust("10 minutes")
        yield* advance(() => state.requests.length === 2)
        yield* drain
        expect(yield* models.get(cc, Model.ID.make("brand-new"))).toBeDefined()
        expect(required(yield* models.get(cc, Model.ID.make("known"))).name).toBe("Catalog Known")

        const before = state.requests.length
        state.mode = "hang"
        yield* TestClock.adjust("10 minutes")
        // 15s timeout per attempt, retried transiently by SharedCache.
        yield* advance(() => state.finished >= 4)
        yield* drain
        expect(state.requests.length).toBeGreaterThan(before)
        expect(yield* models.get(cc, Model.ID.make("brand-new"))).toBeDefined()
      }),
    ),
  )

  it.effect("reloads only when the periodic list changes", () =>
    withEnv(env({ CMD_API_KEY: "env-key" }), () =>
      Effect.gen(function* () {
        yield* seed()
        const providers = yield* Provider.Service
        const { state, client } = stub()
        yield* addPlugin(client)
        yield* advance(() => state.requests.length === 1)
        yield* drain

        const folds = { count: 0 }
        yield* providers.transform(() => {
          folds.count++
        })
        const before = folds.count

        yield* TestClock.adjust("10 minutes")
        yield* advance(() => state.requests.length === 2)
        yield* drain
        expect(folds.count).toBe(before)

        state.mode = "ok2"
        yield* TestClock.adjust("10 minutes")
        yield* advance(() => state.requests.length === 3)
        yield* drain
        expect(folds.count).toBeGreaterThan(before)
        const models = yield* Model.Service
        expect(yield* models.get(cc, Model.ID.make("second-new"))).toBeDefined()
      }),
    ),
  )

  it.effect("leaves room for a later config-style transform", () =>
    withEnv(env({ CMD_API_KEY: "env-key" }), () =>
      Effect.gen(function* () {
        yield* seed()
        const providers = yield* Provider.Service
        const { state, client } = stub()
        yield* addPlugin(client)
        yield* advance(() => state.requests.length === 1)
        yield* drain

        yield* providers.transform((draft) => {
          draft.update(cc, (provider) => {
            provider.settings = { ...provider.settings, apiKey: "configured-later" }
          })
          draft.models.update(cc, Model.ID.make("custom-1"), (model) => {
            model.name = "Custom"
          })
          draft.models.update(cc, Model.ID.make("known"), (model) => {
            model.name = "Configured Known"
          })
        })
        yield* drain

        const models = yield* Model.Service
        expect(required(yield* models.get(cc, Model.ID.make("known"))).name).toBe("Configured Known")
        expect(required(yield* models.get(cc, Model.ID.make("custom-1"))).name).toBe("Custom")
        expect(yield* models.get(cc, Model.ID.make("brand-new"))).toBeDefined()
        expect((yield* providers.get(cc))?.settings?.apiKey).toBe("configured-later")
      }),
    ),
  )
})
