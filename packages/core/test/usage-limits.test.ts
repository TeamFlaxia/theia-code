import { expect } from "bun:test"
import { Config } from "@opencode/core/config"
import { Credential } from "@opencode/core/credential"
import { Integration } from "@opencode/core/integration"
import { ProviderRefresh } from "@opencode/core/plugin/provider/refresh"
import { Provider } from "@opencode/core/provider"
import { UsageLimits } from "@opencode/core/usage-limits"
import { Document, type Entry, Info } from "@opencode/schema/config"
import { Model } from "@opencode/schema/model"
import { Money } from "@opencode/schema/money"
import { Effect, Exit, Layer, Schema } from "effect"
import { HttpClient, type HttpClientRequest, HttpClientResponse } from "effect/http"
import { TestClock } from "effect/testing"
import { withEnv } from "./fixture/env"
import { testEffect } from "./lib/effect"

const it = testEffect(Layer.empty)

const unused = () => Effect.die("unused")

const signedIn = Credential.OAuth.make({
  type: "oauth",
  methodID: Integration.MethodID.make("device"),
  access: "console-access",
  refresh: "console-refresh",
  expires: 1,
  metadata: { server: "https://dev.opencode.ai/console", orgID: "wrk_anomaly", orgName: "Anomaly" },
})

const budget = {
  policyID: "policy_engineering",
  ruleID: "rule_astra",
  limitDollars: 20,
  spentDollars: 15,
  scope: "each",
  per: "model",
  modelCount: 1,
  coverage: "models",
  models: [
    {
      providerID: "opencode",
      connectionID: "conn_managed",
      modelID: "gpt-6-astra",
      name: "GPT-6 Astra",
      spentDollars: 15,
    },
  ],
  vendors: [{ id: "openai", name: "OpenAI" }],
  inputPriceAtLeast: 3,
  picked: false,
  shared: false,
  resetsAt: "2026-11-01T00:00:00.000Z",
}

const meter = (status: string, percent: number) => ({ status, percent, resetsAt: "2026-10-24T17:00:00.000Z" })

const goUsage = {
  usage: { rolling: meter("ok", 42), weekly: meter("ok", 18), monthly: meter("rate-limited", 100) },
}

/** Usage limits for a location whose active OpenCode Console connection resolves to `credential`. */
const withLimits = <A, E>(
  credential: Credential.Value | undefined,
  respond: (url: string) => Response,
  input: {
    /** Every Console, inference and Command Code request the limits made. */
    readonly requests?: HttpClientRequest.HttpClientRequest[]
    /** Every provider config reload the limits asked for. */
    readonly refreshes?: string[]
    /** Environment variables set for the read; Command Code variables are cleared by default. */
    readonly env?: Record<string, string | undefined>
    /** The Command Code provider info the read sees. */
    readonly provider?: Provider.Info
    /** Config documents the read sees. */
    readonly entries?: readonly Entry[]
    /** The active Command Code integration connection's credential. */
    readonly commandCodeCredential?: Credential.Value
  },
  body: (limits: UsageLimits.Interface) => Effect.Effect<A, E>,
) => {
  const requests = input.requests ?? []
  const refreshes = input.refreshes ?? []
  const connection = (id: Integration.ID) => {
    if (id === "opencode" && credential)
      return {
        type: "credential" as const,
        id: Credential.ID.make("console"),
        label: "Anomaly",
        method:
          credential.type === "key"
            ? ("key" as const)
            : credential.type === "oauth"
              ? ("oauth" as const)
              : ("external" as const),
      }
    if (id === "commandcode" && input.commandCodeCredential)
      return {
        type: "credential" as const,
        id: Credential.ID.make("commandcode"),
        label: "Command Code",
        method: "key" as const,
      }
    return undefined
  }
  const resolve = (info: { readonly type?: string; readonly id?: Credential.ID }) =>
    info.id === Credential.ID.make("console")
      ? credential
      : info.id === Credential.ID.make("commandcode")
        ? input.commandCodeCredential
        : undefined
  return withEnv(
    {
      CMD_API_KEY: undefined,
      COMMAND_CODE_API_KEY: undefined,
      COMMANDCODE_API_URL: undefined,
      ...input.env,
    },
    () =>
      Effect.flatMap(UsageLimits.Service, body).pipe(
        Effect.provide(
          UsageLimits.layer.pipe(
            Layer.provide(
              Layer.merge(
                Layer.merge(
                  Layer.mock(Provider.Service, {
                    get: (id) => Effect.succeed(id === "commandcode" ? input.provider : undefined),
                  }),
                  Layer.mock(Config.Service, {
                    entries: () => Effect.succeed([...(input.entries ?? [])]),
                  }),
                ),
                Layer.merge(
                  Layer.mock(Integration.Service, {
                    revision: () => 0,
                    get: unused,
                    connection: {
                      active: (id) => Effect.succeed(connection(id)),
                      resolve: (info) => Effect.succeed(resolve(info)),
                      key: unused,
                      external: unused,
                      activate: unused,
                      remove: unused,
                      status: unused,
                    },
                    oauth: { connect: unused, status: unused, complete: unused, cancel: unused },
                    command: { connect: unused, status: unused, cancel: unused },
                  }),
                  Layer.merge(
                    Layer.succeed(
                      HttpClient.HttpClient,
                      HttpClient.make((request: HttpClientRequest.HttpClientRequest) =>
                        Effect.sync(() => {
                          requests.push(request)
                          return HttpClientResponse.fromWeb(request, respond(request.url))
                        }),
                      ),
                    ),
                    Layer.mock(ProviderRefresh.Service, {
                      register: () => Effect.void,
                      request: (integrationID) =>
                        Effect.sync(() => {
                          refreshes.push(integrationID)
                        }),
                    }),
                  ),
                ),
              ),
            ),
          ),
        ),
      ),
  )
}

/** Reads usage limits once. */
const read = (
  credential: Credential.Value | undefined,
  respond: (url: string) => Response,
  requests: HttpClientRequest.HttpClientRequest[] = [],
  refreshes: string[] = [],
  input: {
    readonly env?: Record<string, string | undefined>
    readonly provider?: Provider.Info
    readonly entries?: readonly Entry[]
    readonly commandCodeCredential?: Credential.Value
  } = {},
) => withLimits(credential, respond, { requests, refreshes, ...input }, (limits) => limits.get())

it.effect("reads the member's Go allowance and budgets from the Console they signed in to", () =>
  Effect.gen(function* () {
    const requests: HttpClientRequest.HttpClientRequest[] = []
    const refreshes: string[] = []
    const limits = yield* read(
      signedIn,
      (url) => (url.endsWith("/zen/go/v1/usage") ? Response.json(goUsage) : Response.json([budget])),
      requests,
      refreshes,
    )

    expect(limits).toEqual({
      workspace: {
        id: "wrk_anomaly",
        name: "Anomaly",
        usageURL: "https://dev.opencode.ai/console/wrk_anomaly/activity/overview",
      },
      go: {
        rolling: { percent: 42, limited: false, resetsAt: Date.parse("2026-10-24T17:00:00.000Z") },
        weekly: { percent: 18, limited: false, resetsAt: Date.parse("2026-10-24T17:00:00.000Z") },
        monthly: { percent: 100, limited: true, resetsAt: Date.parse("2026-10-24T17:00:00.000Z") },
      },
      budgets: [
        {
          id: "rule_astra",
          limit: Money.USD.make(20),
          spent: Money.USD.make(15),
          scope: "each",
          per: "model",
          coverage: "models",
          models: [
            {
              providerID: Provider.ID.make("opencode"),
              modelID: Model.ID.make("gpt-6-astra"),
              name: "GPT-6 Astra",
              spent: Money.USD.make(15),
            },
          ],
          vendors: ["OpenAI"],
          inputPriceAtLeast: Money.USDPerMillionTokens.make(3),
          picked: false,
          shared: false,
          resetsAt: Date.parse("2026-11-01T00:00:00.000Z"),
        },
      ],
    })
    // A Go allowance is what the provider config may still lack, so the read asks for a reload.
    expect(refreshes).toEqual(["opencode"])
    // Console reads the workspace from x-org-id; inference, which serves Go, from x-opencode-org-id.
    expect(
      requests
        .map((request) => ({
          url: request.url,
          authorization: request.headers.authorization,
          workspace: Object.entries(request.headers).filter(([name]) => name.endsWith("org-id")),
        }))
        .toSorted((a, b) => a.url.localeCompare(b.url)),
    ).toEqual([
      {
        url: "https://dev.opencode.ai/console/api/policies/current-budgets",
        authorization: "Bearer console-access",
        workspace: [["x-org-id", "wrk_anomaly"]],
      },
      {
        url: "https://dev.opencode.ai/zen/go/v1/usage",
        authorization: "Bearer console-access",
        workspace: [["x-opencode-org-id", "wrk_anomaly"]],
      },
    ])
  }),
)

it.effect("asks for a config reload once a minute while Console reports Go", () =>
  Effect.gen(function* () {
    const refreshes: string[] = []
    yield* withLimits(
      signedIn,
      (url) => (url.endsWith("/current-budgets") ? Response.json([]) : Response.json(goUsage)),
      { refreshes },
      (limits) =>
        Effect.gen(function* () {
          yield* limits.get()
          yield* TestClock.adjust("30 seconds")
          yield* limits.get()
          expect(refreshes).toEqual(["opencode"])
          yield* TestClock.adjust("31 seconds")
          yield* limits.get()
        }),
    )

    expect(refreshes).toEqual(["opencode", "opencode"])
  }),
)

it.effect("has no Go allowance or budgets to show where Console refuses them", () =>
  Effect.gen(function* () {
    // Go refuses a workspace without the member's subscription; Console refuses budgets to a service account's key.
    const requests: HttpClientRequest.HttpClientRequest[] = []
    const refreshes: string[] = []
    const limits = yield* read(
      signedIn,
      () => Response.json({ type: "error" }, { status: 403 }),
      requests,
      refreshes,
    )

    expect(limits).toEqual({
      workspace: {
        id: "wrk_anomaly",
        name: "Anomaly",
        usageURL: "https://dev.opencode.ai/console/wrk_anomaly/activity/overview",
      },
      budgets: [],
    })
    // Without Go there is no subscription for the cached config to have missed.
    expect(refreshes).toEqual([])
  }),
)

it.effect("reads OpenCode Go usage with an API key connection that names no workspace", () =>
  Effect.gen(function* () {
    const consoleKey = Credential.Key.make({ type: "key", key: "console-key" })
    const requests: HttpClientRequest.HttpClientRequest[] = []
    const limits = yield* read(
      consoleKey,
      (url) => (url.endsWith("/zen/go/v1/usage") ? Response.json(goUsage) : Response.json([])),
      requests,
    )

    expect(limits).toEqual({
      budgets: [],
      go: {
        rolling: { percent: 42, limited: false, resetsAt: Date.parse("2026-10-24T17:00:00.000Z") },
        weekly: { percent: 18, limited: false, resetsAt: Date.parse("2026-10-24T17:00:00.000Z") },
        monthly: { percent: 100, limited: true, resetsAt: Date.parse("2026-10-24T17:00:00.000Z") },
      },
    })
    const usage = requests.find((request) => request.url.endsWith("/zen/go/v1/usage"))
    expect(usage?.headers.authorization).toBe("Bearer console-key")
    expect(usage?.headers["x-opencode-org-id"]).toBeUndefined()
  }),
)

it.effect("has nothing to show for a location that isn't signed in to OpenCode Console", () =>
  Effect.gen(function* () {
    expect(yield* read(undefined, () => Response.json([budget]))).toBeUndefined()
  }),
)

it.effect("reports a Console that can't answer as unavailable", () =>
  Effect.gen(function* () {
    // Go has nothing to show, so only the Console's failure can fail the read.
    const exit = yield* read(signedIn, (url) =>
      url.endsWith("/current-budgets")
        ? new Response("upstream down", { status: 502 })
        : Response.json({ type: "error" }, { status: 403 }),
    ).pipe(Effect.exit)

    expect(Exit.isFailure(exit) && Exit.findErrorOption(exit)).toMatchObject({
      value: { _tag: "UsageLimits.UnavailableError" },
    })
  }),
)

it.effect("reads Command Code plan, credits and usage windows when an API key is configured", () =>
  Effect.gen(function* () {
    const requests: HttpClientRequest.HttpClientRequest[] = []
    const limits = yield* read(
      undefined,
      (url) => {
        const path = new URL(url).pathname
        if (path === "/alpha/whoami") return Response.json({ org: { id: "org_cc" } })
        if (path === "/alpha/billing/credits")
          return Response.json({
            credits: { monthlyCredits: 10, purchasedCredits: 5, freeCredits: 1, belowThreshold: false },
            windowLimits: {
              limited: false,
              exceeded: null,
              fiveHour: { used: 25, cap: 100, resetAt: "1790000000.5" },
              weekly: { used: 120, cap: 100, resetAt: "2026-10-24T17:00:00.000Z", exceeded: true },
            },
          })
        if (path === "/alpha/billing/subscriptions")
          return Response.json({
            success: true,
            data: {
              planId: "pro",
              status: "active",
              currentPeriodStart: "2026-10-01T00:00:00.000Z",
              currentPeriodEnd: 1790000000000,
              cancelAtPeriodEnd: true,
            },
          })
        if (path === "/alpha/usage/summary")
          return Response.json({ totalMonthlyCredits: 30, totalCost: 999, periodBasis: "billingPeriod" })
        return new Response(null, { status: 404 })
      },
      requests,
      [],
      { env: { CMD_API_KEY: "cc-secret" } },
    )

    expect(limits).toEqual({
      budgets: [],
      commandcode: {
        plan: { id: "pro", status: "active", renewsAt: 1790000000000, cancelAtPeriodEnd: true },
        credits: {
          monthly: Money.USD.make(10),
          purchased: Money.USD.make(5),
          free: Money.USD.make(1),
          remaining: Money.USD.make(16),
        },
        fiveHour: { used: Money.USD.make(25), cap: Money.USD.make(100), percent: 25, resetsAt: 1790000000500 },
        weekly: {
          used: Money.USD.make(120),
          cap: Money.USD.make(100),
          percent: 100,
          resetsAt: Date.parse("2026-10-24T17:00:00.000Z"),
          exceeded: true,
        },
        monthly: {
          used: Money.USD.make(30),
          cap: Money.USD.make(40),
          percent: 75,
          resetsAt: 1790000000000,
        },
        limited: false,
      },
    })
    expect(
      requests
        .map((request) => ({ url: request.url, authorization: request.headers.authorization }))
        .toSorted((a, b) => a.url.localeCompare(b.url)),
    ).toEqual([
      {
        url: "https://api.commandcode.ai/alpha/billing/credits?orgId=org_cc",
        authorization: "Bearer cc-secret",
      },
      {
        url: "https://api.commandcode.ai/alpha/billing/subscriptions?orgId=org_cc",
        authorization: "Bearer cc-secret",
      },
      {
        url: "https://api.commandcode.ai/alpha/usage/summary?orgId=org_cc&since=2026-10-01T00%3A00%3A00.000Z",
        authorization: "Bearer cc-secret",
      },
      { url: "https://api.commandcode.ai/alpha/whoami", authorization: "Bearer cc-secret" },
    ])
  }),
)

it.effect("omits Command Code monthly when the usage summary fails", () =>
  Effect.gen(function* () {
    const requests: HttpClientRequest.HttpClientRequest[] = []
    const limits = yield* read(
      undefined,
      (url) => {
        const path = new URL(url).pathname
        if (path === "/alpha/whoami") return Response.json({ org: { id: "org_cc" } })
        if (path === "/alpha/billing/credits")
          return Response.json({ credits: { monthlyCredits: 10 }, windowLimits: { limited: false } })
        if (path === "/alpha/billing/subscriptions")
          return Response.json({
            success: true,
            data: {
              planId: "pro",
              status: "active",
              currentPeriodStart: "2026-10-01T00:00:00.000Z",
              currentPeriodEnd: 1790000000000,
            },
          })
        if (path === "/alpha/usage/summary") return Response.json({ error: "unauthorized" }, { status: 401 })
        return new Response(null, { status: 404 })
      },
      requests,
      [],
      { env: { CMD_API_KEY: "cc-secret" } },
    )

    expect(limits).toEqual({
      budgets: [],
      commandcode: {
        plan: { id: "pro", status: "active", renewsAt: 1790000000000 },
        credits: {
          monthly: Money.USD.make(10),
          purchased: Money.USD.make(0),
          free: Money.USD.make(0),
          remaining: Money.USD.make(10),
        },
        limited: false,
      },
    })
    const summary = requests.find((request) => new URL(request.url).pathname === "/alpha/usage/summary")
    expect(summary?.url).toBe(
      "https://api.commandcode.ai/alpha/usage/summary?orgId=org_cc&since=2026-10-01T00%3A00%3A00.000Z",
    )
  }),
)

it.effect("falls back to totalCost for Command Code monthly and omits since without a period start", () =>
  Effect.gen(function* () {
    const requests: HttpClientRequest.HttpClientRequest[] = []
    const limits = yield* read(
      undefined,
      (url) => {
        const path = new URL(url).pathname
        if (path === "/alpha/whoami") return Response.json({ org: { id: "org_cc" } })
        if (path === "/alpha/billing/credits")
          return Response.json({ credits: { monthlyCredits: 5 }, windowLimits: { limited: false } })
        if (path === "/alpha/billing/subscriptions")
          return Response.json({
            success: true,
            data: { planId: "pro", status: "active", currentPeriodEnd: 1790000000000 },
          })
        if (path === "/alpha/usage/summary") return Response.json({ totalCost: 5 })
        return new Response(null, { status: 404 })
      },
      requests,
      [],
      { env: { CMD_API_KEY: "cc-secret" } },
    )

    expect(limits?.commandcode?.monthly).toEqual({
      used: Money.USD.make(5),
      cap: Money.USD.make(10),
      percent: 50,
      resetsAt: 1790000000000,
    })
    const summary = requests.find((request) => new URL(request.url).pathname === "/alpha/usage/summary")
    expect(summary?.url).toBe("https://api.commandcode.ai/alpha/usage/summary?orgId=org_cc")
  }),
)

it.effect("reports a rejected Command Code key without failing the read", () =>
  Effect.gen(function* () {
    const limits = yield* read(
      undefined,
      (url) =>
        new URL(url).pathname === "/alpha/whoami"
          ? Response.json({ error: "unauthorized" }, { status: 401 })
          : new Response(null, { status: 404 }),
      [],
      [],
      { env: { CMD_API_KEY: "bad-secret" } },
    )

    expect(limits).toEqual({ budgets: [], commandcodeError: "Command Code API key was rejected" })
    expect(JSON.stringify(limits)).not.toContain("bad-secret")
  }),
)

it.effect("keeps OpenCode limits when Command Code credits are unavailable", () =>
  Effect.gen(function* () {
    const limits = yield* read(
      signedIn,
      (url) => {
        const path = new URL(url).pathname
        if (path === "/console/api/policies/current-budgets") return Response.json([])
        if (path === "/zen/go/v1/usage") return Response.json({ type: "error" }, { status: 403 })
        if (path === "/alpha/whoami") return Response.json({ org: { id: "org_cc" } })
        if (path === "/alpha/billing/credits") return Response.json({ error: "cc-secret leaked" }, { status: 502 })
        if (path === "/alpha/billing/subscriptions") return Response.json({ success: true, data: null })
        return new Response(null, { status: 404 })
      },
      [],
      [],
      { env: { CMD_API_KEY: "cc-secret" } },
    )

    expect(limits?.workspace).toEqual({
      id: "wrk_anomaly",
      name: "Anomaly",
      usageURL: "https://dev.opencode.ai/console/wrk_anomaly/activity/overview",
    })
    expect(limits?.budgets).toEqual([])
    expect(limits?.commandcode).toBeUndefined()
    expect(limits?.commandcodeError).toContain("Command Code usage is unavailable")
    expect(JSON.stringify(limits)).not.toContain("cc-secret")
  }),
)

it.effect("omits the Command Code plan when subscriptions fail and accepts nested window limits", () =>
  Effect.gen(function* () {
    const limits = yield* read(
      undefined,
      (url) => {
        const path = new URL(url).pathname
        if (path === "/alpha/whoami") return Response.json({ org: { id: "org_cc" } })
        if (path === "/alpha/billing/credits")
          return Response.json({
            credits: {
              monthlyCredits: 3,
              windowLimits: {
                limited: true,
                fiveHour: { used: 5, cap: 10, resetAt: 1790000000000 },
              },
            },
          })
        if (path === "/alpha/billing/subscriptions") return new Response("down", { status: 500 })
        return new Response(null, { status: 404 })
      },
      [],
      [],
      { env: { COMMAND_CODE_API_KEY: "cc-fallback" } },
    )

    expect(limits).toEqual({
      budgets: [],
      commandcode: {
        credits: {
          monthly: Money.USD.make(3),
          purchased: Money.USD.make(0),
          free: Money.USD.make(0),
          remaining: Money.USD.make(3),
        },
        fiveHour: { used: Money.USD.make(5), cap: Money.USD.make(10), percent: 50, resetsAt: 1790000000000 },
        limited: true,
      },
    })
  }),
)

it.effect("uses the Command Code provider settings API key when no environment key is set", () =>
  Effect.gen(function* () {
    const requests: HttpClientRequest.HttpClientRequest[] = []
    const limits = yield* read(
      undefined,
      (url) => {
        const path = new URL(url).pathname
        if (path === "/alpha/whoami") return Response.json({ org: { id: "org_cc" } })
        if (path === "/alpha/billing/credits")
          return Response.json({ credits: { monthlyCredits: 1 }, windowLimits: { limited: false } })
        if (path === "/alpha/billing/subscriptions") return Response.json({ success: true, data: null })
        return new Response(null, { status: 404 })
      },
      requests,
      [],
      {
        provider: {
          id: Provider.ID.make("commandcode"),
          name: "CommandCode",
          activation: "auto",
          package: "",
          settings: { apiKey: "settings-key" },
        },
      },
    )

    expect(limits?.commandcode?.credits?.monthly).toBe(Money.USD.make(1))
    expect(requests.every((request) => request.headers.authorization === "Bearer settings-key")).toBe(true)
  }),
)

it.effect("prefers Command Code config document settings over provider settings", () =>
  Effect.gen(function* () {
    const requests: HttpClientRequest.HttpClientRequest[] = []
    const limits = yield* read(
      undefined,
      (url) => {
        const path = new URL(url).pathname
        if (path === "/alpha/whoami") return Response.json({ org: { id: "org_cc" } })
        if (path === "/alpha/billing/credits")
          return Response.json({ credits: { monthlyCredits: 1 }, windowLimits: { limited: false } })
        if (path === "/alpha/billing/subscriptions") return Response.json({ success: true, data: null })
        return new Response(null, { status: 404 })
      },
      requests,
      [],
      {
        provider: {
          id: Provider.ID.make("commandcode"),
          name: "CommandCode",
          activation: "auto",
          package: "",
          settings: { apiKey: "provider-key" },
        },
        entries: [
          new Document({
            type: "document",
            info: Schema.decodeUnknownSync(Info)({
              providers: { commandcode: { settings: { apiKey: "config-key" } } },
            }),
          }),
        ],
      },
    )

    expect(limits?.commandcode?.credits?.monthly).toBe(Money.USD.make(1))
    expect(requests.every((request) => request.headers.authorization === "Bearer config-key")).toBe(true)
  }),
)

it.effect("uses the Command Code integration connection's stored API key over environment and settings", () =>
  Effect.gen(function* () {
    const requests: HttpClientRequest.HttpClientRequest[] = []
    const limits = yield* read(
      undefined,
      (url) => {
        const path = new URL(url).pathname
        if (path === "/alpha/whoami") return Response.json({ org: { id: "org_cc" } })
        if (path === "/alpha/billing/credits")
          return Response.json({ credits: { monthlyCredits: 1 }, windowLimits: { limited: false } })
        if (path === "/alpha/billing/subscriptions") return Response.json({ success: true, data: null })
        return new Response(null, { status: 404 })
      },
      requests,
      [],
      {
        commandCodeCredential: Credential.Key.make({ type: "key", key: "stored-key" }),
        env: { CMD_API_KEY: "env-key" },
      },
    )

    expect(limits?.commandcode?.credits?.monthly).toBe(Money.USD.make(1))
    expect(requests.every((request) => request.headers.authorization === "Bearer stored-key")).toBe(true)
  }),
)

it.effect("returns Command Code limits when the Console branch fails", () =>
  Effect.gen(function* () {
    const limits = yield* read(
      signedIn,
      (url) => {
        const path = new URL(url).pathname
        if (path === "/console/api/policies/current-budgets") return new Response("down", { status: 502 })
        if (path === "/zen/go/v1/usage") return Response.json({ type: "error" }, { status: 403 })
        if (path === "/alpha/whoami") return Response.json({ org: { id: "org_cc" } })
        if (path === "/alpha/billing/credits")
          return Response.json({ credits: { monthlyCredits: 4 }, windowLimits: { limited: false } })
        if (path === "/alpha/billing/subscriptions") return Response.json({ success: true, data: null })
        return new Response(null, { status: 404 })
      },
      [],
      [],
      { env: { CMD_API_KEY: "cc-secret" } },
    )

    expect(limits).toEqual({
      budgets: [],
      commandcode: {
        credits: {
          monthly: Money.USD.make(4),
          purchased: Money.USD.make(0),
          free: Money.USD.make(0),
          remaining: Money.USD.make(4),
        },
        limited: false,
      },
    })
  }),
)

it.effect("parses Command Code flags and ignores non-positive reset timestamps", () =>
  Effect.gen(function* () {
    const limits = yield* read(
      undefined,
      (url) => {
        const path = new URL(url).pathname
        if (path === "/alpha/whoami") return Response.json({ org: { id: "org_cc" } })
        if (path === "/alpha/billing/credits")
          return Response.json({
            credits: { monthlyCredits: 2 },
            windowLimits: {
              exceeded: "false",
              fiveHour: { used: 1, cap: 10, resetAt: 0, exceeded: "none" },
              weekly: { used: 2, cap: 10, resetAt: "1790000000.5", exceeded: "yes" },
            },
          })
        if (path === "/alpha/billing/subscriptions") return Response.json({ success: true, data: null })
        return new Response(null, { status: 404 })
      },
      [],
      [],
      { env: { CMD_API_KEY: "cc-secret" } },
    )

    expect(limits).toEqual({
      budgets: [],
      commandcode: {
        credits: {
          monthly: Money.USD.make(2),
          purchased: Money.USD.make(0),
          free: Money.USD.make(0),
          remaining: Money.USD.make(2),
        },
        fiveHour: {
          used: Money.USD.make(1),
          cap: Money.USD.make(10),
          percent: 10,
          exceeded: false,
        },
        weekly: {
          used: Money.USD.make(2),
          cap: Money.USD.make(10),
          percent: 20,
          resetsAt: 1790000000500,
          exceeded: true,
        },
        limited: false,
      },
    })
  }),
)

it.effect("reports a malformed Command Code API URL without leaking the key", () =>
  Effect.gen(function* () {
    const limits = yield* read(
      undefined,
      () => Response.json({}),
      [],
      [],
      { env: { CMD_API_KEY: "cc-secret", COMMANDCODE_API_URL: "not a url" } },
    )

    expect(limits?.budgets).toEqual([])
    expect(limits?.commandcode).toBeUndefined()
    expect(limits?.commandcodeError).toBe(
      "Command Code usage is unavailable: COMMANDCODE_API_URL is not a valid HTTP(S) URL",
    )
    expect(JSON.stringify(limits)).not.toContain("cc-secret")
  }),
)
