export * as UsageLimits from "./usage-limits.js"

import { Model } from "@opencode/schema/model"
import { Money } from "@opencode/schema/money"
import { UsageLimits } from "@opencode/schema/usage-limits"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { httpClient } from "@opencode/util/effect/app-node-platform"
import { Context, Clock, Duration, Effect, Layer, Option, Result, Schema } from "effect"
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http"
import { AISDK } from "./aisdk.js"
import { Config } from "./config.js"
import { ConsoleAccess } from "./console-access.js"
import type { Credential } from "./credential.js"
import { Integration } from "./integration.js"
import { configuredAPIKey, foldProvider, foldSettings } from "./plugin/provider/configured.js"
import { ProviderRefresh } from "./plugin/provider/refresh.js"
import { Provider } from "./provider.js"

export const Info = UsageLimits.Info
export type Info = UsageLimits.Info

export class UnavailableError extends Schema.TaggedError<UnavailableError>()("UsageLimits.UnavailableError", {
  message: Schema.String,
}) {}

class CommandCodeError extends Schema.TaggedError<CommandCodeError>()("UsageLimits.CommandCodeError", {
  message: Schema.String,
  rejected: Schema.Boolean,
}) {}

export interface Interface {
  /** The usage limits of the OpenCode Console workspace this location is signed in to and its Command Code plan, if configured. */
  readonly get: () => Effect.Effect<Info | undefined, UnavailableError>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/UsageLimits") {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const integrations = yield* Integration.Service
    const providers = yield* Provider.Service
    const config = yield* Effect.serviceOption(Config.Service)
    const http = yield* HttpClient.HttpClient
    const refreshes = yield* ProviderRefresh.Service
    // A Console config fetched before the workspace subscribed to Go still lacks its provider, so the first read that
    // reports Go asks the provider plugin to reload. Once a minute per workspace keeps checkout polling, which reads
    // this every few seconds, from re-fetching while Console still lags behind the purchase.
    const announced = new Map<string, number>()
    const announce = Effect.fnUntraced(function* (workspaceID: string) {
      const now = yield* Clock.currentTimeMillis
      const last = announced.get(workspaceID)
      if (last !== undefined && now - last < Duration.toMillis(Duration.minutes(1))) return
      announced.set(workspaceID, now)
      yield* refreshes.request("opencode")
    })
    const commandCodeKey = Effect.fnUntraced(function* () {
      const provider = yield* providers.get(Provider.ID.make("commandcode"))
      if (provider?.experimental?.identity !== undefined) return undefined
      const connection = yield* integrations.connection.active(Integration.ID.make("commandcode"))
      const credential = connection
        ? yield* integrations.connection.resolve(connection).pipe(Effect.orElseSucceed(() => undefined))
        : undefined
      if (credential?.type === "key" && credential.key !== "" && credential.key !== AISDK.IDENTITY_KEY)
        return credential.key
      const entries = Option.isSome(config) ? yield* config.value.entries() : []
      const configured = foldProvider(entries, "commandcode")
      // Provider plugins read configured `env` names before the catalog defaults, then an explicit settings key.
      const fromEnv = [...configured.env, "CMD_API_KEY", "COMMAND_CODE_API_KEY"]
        .map((name) => process.env[name])
        .find((value): value is string => typeof value === "string" && value !== "")
      if (fromEnv !== undefined) return fromEnv
      const apiKey = configuredAPIKey(foldSettings(entries, "commandcode", provider?.settings))
      if (apiKey === undefined || apiKey === AISDK.IDENTITY_KEY) return undefined
      return apiKey
    })

    const get = Effect.fn("UsageLimits.get")(function* () {
      const connection = yield* integrations.connection.active(Integration.ID.make("opencode"))
      const resolved =
        connection === undefined
          ? undefined
          : yield* integrations.connection.resolve(connection).pipe(
              Effect.mapError((error) => new UnavailableError({ message: error.message })),
              Effect.result,
            )
      const credential = resolved !== undefined && Result.isSuccess(resolved) ? resolved.success : undefined
      const credentialError = resolved !== undefined && Result.isFailure(resolved) ? resolved.failure : undefined
      const workspaceID =
        credential !== undefined && credential.type !== "external" && typeof credential.metadata?.orgID === "string"
          ? credential.metadata.orgID
          : undefined
      const opencode =
        credential !== undefined && credential.type !== "external"
          ? {
              credential,
              workspaceID,
              announceKey:
                workspaceID ?? (connection?.type === "credential" ? connection.id : Integration.ID.make("opencode")),
            }
          : undefined
      const apiKey = yield* commandCodeKey()
      if (opencode === undefined && credentialError === undefined && apiKey === undefined) return undefined

      const [consoleResult, commandCodeResult] = yield* Effect.all(
        [
          opencode !== undefined
            ? Effect.gen(function* () {
                const server = ConsoleAccess.server(opencode.credential)
                const [budgets, go] = yield* Effect.all(
                  [
                    readBudgets(http, server, opencode.credential),
                    readGo(http, server, opencode.credential, opencode.workspaceID),
                  ],
                  { concurrency: 2 },
                ).pipe(
                  Effect.timeoutOrElse({
                    duration: Duration.seconds(15),
                    orElse: () =>
                      Effect.fail(new UnavailableError({ message: "OpenCode Console usage limits timed out" })),
                  }),
                )
                if (go !== undefined) yield* announce(opencode.announceKey)
                return {
                  ...(opencode.workspaceID === undefined
                    ? {}
                    : {
                        workspace: {
                          id: opencode.workspaceID,
                          ...(typeof opencode.credential.metadata?.orgName === "string"
                            ? { name: opencode.credential.metadata.orgName }
                            : {}),
                          usageURL: `${server}/${opencode.workspaceID}/activity/overview`,
                        },
                      }),
                  ...(go === undefined ? {} : { go }),
                  budgets,
                }
              }).pipe(Effect.result)
            : credentialError !== undefined
              ? Effect.fail(credentialError).pipe(Effect.result)
              : Effect.succeed(undefined),
          apiKey === undefined
            ? Effect.succeed(undefined)
            : readCommandCode(http, apiKey).pipe(
                Effect.timeoutOrElse({
                  duration: Duration.seconds(15),
                  orElse: () =>
                    Effect.fail(
                      new CommandCodeError({
                        message: "Command Code usage is unavailable: request timed out",
                        rejected: false,
                      }),
                    ),
                }),
                Effect.result,
              ),
        ],
        { concurrency: 2 },
      )
      const consoleInfo =
        consoleResult !== undefined && Result.isSuccess(consoleResult) ? consoleResult.success : undefined
      const consoleError =
        consoleResult !== undefined && Result.isFailure(consoleResult) ? consoleResult.failure : undefined
      const commandcode =
        commandCodeResult !== undefined && Result.isSuccess(commandCodeResult) ? commandCodeResult.success : undefined
      const commandcodeError =
        commandCodeResult !== undefined && Result.isFailure(commandCodeResult) && apiKey !== undefined
          ? sanitizeCommandCodeMessage(commandCodeResult.failure.message, apiKey)
          : undefined

      if (consoleError !== undefined) {
        if (commandcode !== undefined) return { budgets: [], commandcode }
        if (commandcodeError !== undefined)
          return yield* Effect.fail(new UnavailableError({ message: `${consoleError.message}; ${commandcodeError}` }))
        return yield* Effect.fail(consoleError)
      }

      return {
        ...(consoleInfo === undefined
          ? {}
          : {
              workspace: consoleInfo.workspace,
              ...(consoleInfo.go === undefined ? {} : { go: consoleInfo.go }),
            }),
        budgets: consoleInfo?.budgets ?? [],
        ...(commandcode === undefined ? {} : { commandcode }),
        ...(commandcodeError === undefined ? {} : { commandcodeError }),
      }
    })

    return Service.of({ get })
  }),
)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [Integration.node, ProviderRefresh.node, Provider.node, httpClient],
})

// One budget as `GET /api/policies/current-budgets` describes it.
const ConsoleBudget = Schema.Struct({
  ruleID: Schema.String,
  limitDollars: Schema.Finite,
  spentDollars: Schema.Finite,
  scope: UsageLimits.Budget.fields.scope,
  per: UsageLimits.Budget.fields.per,
  coverage: UsageLimits.Budget.fields.coverage,
  models: Schema.Array(
    Schema.Struct({
      providerID: Schema.String,
      modelID: Schema.String,
      name: Schema.String,
      spentDollars: Schema.optional(Schema.Finite),
    }),
  ),
  vendors: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String })),
  inputPriceAtLeast: Schema.optional(Schema.Finite),
  picked: Schema.Boolean,
  shared: Schema.Boolean,
  resetsAt: Schema.DateFromString,
})

const GoMeter = Schema.Struct({
  status: Schema.Literals(["ok", "rate-limited"]),
  percent: Schema.Finite,
  resetsAt: Schema.DateFromString,
})
const GoUsage = Schema.Struct({ usage: Schema.Struct({ rolling: GoMeter, weekly: GoMeter, monthly: GoMeter }) })

/** Every budget covering the member. Console refuses a service account's key with 403, and it has no budgets. */
function readBudgets(http: HttpClient.HttpClient, server: string, credential: Credential.Key | Credential.OAuth) {
  return ConsoleAccess.request(http, {
    url: `${server}/api/policies/current-budgets`,
    headers: ConsoleAccess.headers(credential),
  }).pipe(
    Effect.flatMap((response) =>
      response.status === 403
        ? Effect.succeed([])
        : HttpClientResponse.filterStatusOk(response).pipe(
            Effect.flatMap(HttpClientResponse.schemaBodyJson(Schema.Array(ConsoleBudget))),
            Effect.map((budgets) =>
              budgets.map((budget) => ({
                id: budget.ruleID,
                limit: Money.USD.make(budget.limitDollars),
                spent: Money.USD.make(budget.spentDollars),
                scope: budget.scope,
                per: budget.per,
                coverage: budget.coverage,
                models: budget.models.map((model) => ({
                  providerID: Provider.ID.make(model.providerID),
                  modelID: Model.ID.make(model.modelID),
                  name: model.name,
                  ...(model.spentDollars === undefined ? {} : { spent: Money.USD.make(model.spentDollars) }),
                })),
                vendors: budget.vendors.map((vendor) => vendor.name),
                ...(budget.inputPriceAtLeast === undefined
                  ? {}
                  : { inputPriceAtLeast: Money.USDPerMillionTokens.make(budget.inputPriceAtLeast) }),
                picked: budget.picked,
                shared: budget.shared,
                resetsAt: budget.resetsAt.getTime(),
              })),
            ),
          ),
    ),
    Effect.scoped,
    Effect.mapError(
      (error) => new UnavailableError({ message: `OpenCode Console budgets are unavailable: ${error.message}` }),
    ),
  )
}

/**
 * The Go allowance, from the inference API that shares the Console's origin. Go refuses (403) a workspace the member
 * doesn't subscribe to Go in, which has no allowance to show.
 */
function readGo(
  http: HttpClient.HttpClient,
  server: string,
  credential: Credential.Key | Credential.OAuth,
  workspaceID: string | undefined,
) {
  const base = HttpClientRequest.get(`${new URL(server).origin}/zen/go/v1/usage`).pipe(
    HttpClientRequest.acceptJson,
    HttpClientRequest.bearerToken(credential.type === "oauth" ? credential.access : credential.key),
  )
  return HttpClient.withScope(http)
    .execute(
      workspaceID === undefined ? base : base.pipe(HttpClientRequest.setHeader("x-opencode-org-id", workspaceID)),
    )
    .pipe(
      Effect.flatMap((response) =>
        response.status === 403
          ? Effect.succeed(undefined)
          : HttpClientResponse.filterStatusOk(response).pipe(
              Effect.flatMap(HttpClientResponse.schemaBodyJson(GoUsage)),
              Effect.map((body) => ({
                rolling: meter(body.usage.rolling),
                weekly: meter(body.usage.weekly),
                monthly: meter(body.usage.monthly),
              })),
            ),
      ),
      Effect.scoped,
      Effect.mapError(
        (error) => new UnavailableError({ message: `OpenCode Go usage is unavailable: ${error.message}` }),
      ),
    )
}

function meter(value: typeof GoMeter.Type) {
  return { percent: value.percent, limited: value.status === "rate-limited", resetsAt: value.resetsAt.getTime() }
}

const CommandCodeResetAt = Schema.optional(Schema.NullOr(Schema.Union([Schema.Finite, Schema.String])))
const CommandCodeFlag = Schema.optional(Schema.NullOr(Schema.Union([Schema.Boolean, Schema.String])))
const CommandCodeWindowBody = Schema.Struct({
  used: Schema.Finite,
  cap: Schema.Finite,
  resetAt: CommandCodeResetAt,
  exceeded: CommandCodeFlag,
})
const CommandCodeWindowLimitsBody = Schema.Struct({
  limited: CommandCodeFlag,
  exceeded: CommandCodeFlag,
  fiveHour: Schema.optional(CommandCodeWindowBody),
  weekly: Schema.optional(CommandCodeWindowBody),
})
const CommandCodeCreditsBody = Schema.Struct({
  credits: Schema.Struct({
    monthlyCredits: Schema.Finite,
    purchasedCredits: Schema.optional(Schema.NullOr(Schema.Finite)),
    freeCredits: Schema.optional(Schema.NullOr(Schema.Finite)),
    belowThreshold: Schema.optional(Schema.Boolean),
    windowLimits: Schema.optional(CommandCodeWindowLimitsBody),
  }),
  windowLimits: Schema.optional(CommandCodeWindowLimitsBody),
})
const CommandCodeWhoami = Schema.Struct({
  org: Schema.optional(Schema.NullOr(Schema.Struct({ id: Schema.optional(Schema.NullOr(Schema.String)) }))),
})
const CommandCodeSubscription = Schema.Struct({
  planId: Schema.String,
  status: Schema.optional(Schema.NullOr(Schema.String)),
  currentPeriodStart: CommandCodeResetAt,
  currentPeriodEnd: CommandCodeResetAt,
  cancelAtPeriodEnd: Schema.optional(Schema.Boolean),
})
const CommandCodeSubscriptions = Schema.Struct({
  success: Schema.optional(Schema.Boolean),
  data: Schema.NullOr(CommandCodeSubscription),
})
const CommandCodeUsageSummaryBody = Schema.Struct({
  totalMonthlyCredits: Schema.optional(Schema.NullOr(Schema.Finite)),
  totalCost: Schema.optional(Schema.NullOr(Schema.Finite)),
  periodBasis: Schema.optional(Schema.NullOr(Schema.String)),
})
const CommandCodeUsageSummary = Schema.Struct({
  totalMonthlyCredits: Schema.optional(Schema.NullOr(Schema.Finite)),
  totalCost: Schema.optional(Schema.NullOr(Schema.Finite)),
  periodBasis: Schema.optional(Schema.NullOr(Schema.String)),
  data: Schema.optional(Schema.NullOr(CommandCodeUsageSummaryBody)),
  summary: Schema.optional(Schema.NullOr(CommandCodeUsageSummaryBody)),
})

function commandCodeBase() {
  return process.env.COMMANDCODE_API_URL?.trim() || "https://api.commandcode.ai"
}

function commandCodeURL(base: string, path: string, orgID?: string, since?: string) {
  const url = new URL(`${base}${path}`)
  if (orgID !== undefined) url.searchParams.set("orgId", orgID)
  if (since !== undefined) url.searchParams.set("since", since)
  return url.toString()
}

function commandCodeRequest(http: HttpClient.HttpClient, url: string, apiKey: string) {
  return HttpClient.withScope(http).execute(
    HttpClientRequest.get(url).pipe(
      HttpClientRequest.acceptJson,
      HttpClientRequest.bearerToken(apiKey),
    ),
  )
}

function sanitizeCommandCodeMessage(message: string, apiKey: string) {
  const hidden = apiKey === "" ? message : message.replaceAll(apiKey, "[redacted]")
  return hidden.replace(/Bearer\s+[^\s"']+/gi, "Bearer [redacted]")
}

function resetAt(value: number | string | null | undefined) {
  if (typeof value === "number") return resetNumber(value)
  if (typeof value === "string") {
    const trimmed = value.trim()
    if (trimmed === "") return undefined
    if (/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(trimmed)) return resetNumber(Number(trimmed))
    const parsed = Date.parse(trimmed)
    return parsed > 0 ? parsed : undefined
  }
  return undefined
}

function resetNumber(value: number) {
  if (!Number.isFinite(value) || value <= 0) return undefined
  return value < 1_000_000_000_000 ? value * 1000 : value
}

function parseFlag(value: boolean | string | null | undefined) {
  if (typeof value === "boolean") return value
  if (typeof value !== "string") return undefined
  const normalized = value.trim().toLowerCase()
  return normalized === "true" || normalized === "1" || normalized === "yes"
}

function percent(used: number, cap: number) {
  if (!(cap > 0)) return 0
  const value = (used / cap) * 100
  if (!Number.isFinite(value)) return 0
  return Math.min(100, Math.max(0, value))
}

function commandCodeWindow(value: typeof CommandCodeWindowBody.Type | undefined) {
  if (value === undefined) return undefined
  const resetsAt = resetAt(value.resetAt)
  const exceeded = parseFlag(value.exceeded)
  return {
    used: Money.USD.make(value.used),
    cap: Money.USD.make(value.cap),
    percent: percent(value.used, value.cap),
    ...(resetsAt === undefined ? {} : { resetsAt }),
    ...(exceeded === undefined ? {} : { exceeded }),
  }
}

function commandCodeCredits(credits: {
  readonly monthlyCredits: number
  readonly purchasedCredits?: number | null
  readonly freeCredits?: number | null
}) {
  const purchased = credits.purchasedCredits ?? 0
  const free = credits.freeCredits ?? 0
  return {
    monthly: Money.USD.make(credits.monthlyCredits),
    purchased: Money.USD.make(purchased),
    free: Money.USD.make(free),
    remaining: Money.USD.make(credits.monthlyCredits + purchased + free),
  }
}

function unavailableCommandCode(message: string, apiKey: string) {
  return new CommandCodeError({
    message: `Command Code usage is unavailable: ${sanitizeCommandCodeMessage(message, apiKey)}`,
    rejected: false,
  })
}

function readCommandCodeOrg(http: HttpClient.HttpClient, base: string, apiKey: string) {
  return commandCodeRequest(http, commandCodeURL(base, "/alpha/whoami"), apiKey).pipe(
    Effect.mapError((error) => unavailableCommandCode(error.message, apiKey)),
    Effect.flatMap((response) => {
      if (response.status === 401 || response.status === 403)
        return Effect.fail(new CommandCodeError({ message: "Command Code API key was rejected", rejected: true }))
      if (response.status < 200 || response.status >= 300) return Effect.succeed(undefined)
      return HttpClientResponse.schemaBodyJson(CommandCodeWhoami)(response).pipe(
        Effect.map((body) => {
          const id = body.org?.id
          return typeof id === "string" && id !== "" ? id : undefined
        }),
        Effect.orElseSucceed(() => undefined),
      )
    }),
    Effect.scoped,
  )
}

function readCommandCodeCredits(http: HttpClient.HttpClient, base: string, apiKey: string, orgID?: string) {
  return commandCodeRequest(http, commandCodeURL(base, "/alpha/billing/credits", orgID), apiKey).pipe(
    Effect.mapError((error) => unavailableCommandCode(error.message, apiKey)),
    Effect.flatMap((response) => {
      if (response.status === 401 || response.status === 403)
        return Effect.fail(new CommandCodeError({ message: "Command Code API key was rejected", rejected: true }))
      return HttpClientResponse.filterStatusOk(response).pipe(
        Effect.flatMap(HttpClientResponse.schemaBodyJson(CommandCodeCreditsBody)),
        Effect.mapError((error) => unavailableCommandCode(error.message, apiKey)),
      )
    }),
    Effect.scoped,
    Effect.map((body) => {
      const windows = body.windowLimits ?? body.credits.windowLimits
      const fiveHour = commandCodeWindow(windows?.fiveHour)
      const weekly = commandCodeWindow(windows?.weekly)
      const limitedFlag = parseFlag(windows?.limited)
      const exceeded = parseFlag(windows?.exceeded)
      const limited =
        windows === undefined
          ? undefined
          : limitedFlag === true || exceeded === true
            ? true
            : limitedFlag === false || exceeded === false
              ? false
              : undefined
      return {
        credits: commandCodeCredits(body.credits),
        ...(fiveHour === undefined ? {} : { fiveHour }),
        ...(weekly === undefined ? {} : { weekly }),
        ...(limited === undefined ? {} : { limited }),
      }
    }),
  )
}

function readCommandCodePlan(http: HttpClient.HttpClient, base: string, apiKey: string, orgID?: string) {
  return commandCodeRequest(http, commandCodeURL(base, "/alpha/billing/subscriptions", orgID), apiKey).pipe(
    Effect.flatMap((response) => {
      if (response.status < 200 || response.status >= 300) return Effect.succeed(undefined)
      return HttpClientResponse.schemaBodyJson(CommandCodeSubscriptions)(response).pipe(
        Effect.map((body) => {
          const data = body.data
          if (data === null) return undefined
          const renewsAt = resetAt(data.currentPeriodEnd)
          const periodStart = resetAt(data.currentPeriodStart)
          return {
            plan: {
              id: data.planId,
              ...(typeof data.status === "string" && data.status !== "" ? { status: data.status } : {}),
              ...(renewsAt === undefined ? {} : { renewsAt }),
              ...(data.cancelAtPeriodEnd === undefined ? {} : { cancelAtPeriodEnd: data.cancelAtPeriodEnd }),
            },
            ...(periodStart === undefined ? {} : { periodStart }),
          }
        }),
      )
    }),
    Effect.scoped,
    Effect.orElseSucceed(() => undefined),
  )
}

function readCommandCodeMonthly(
  http: HttpClient.HttpClient,
  base: string,
  apiKey: string,
  orgID: string | undefined,
  periodStart: number | undefined,
  remaining: number,
  resetsAt: number | undefined,
) {
  const sinceDate = periodStart === undefined ? undefined : new Date(periodStart)
  const since = sinceDate === undefined || Number.isNaN(sinceDate.getTime()) ? undefined : sinceDate.toISOString()
  return commandCodeRequest(http, commandCodeURL(base, "/alpha/usage/summary", orgID, since), apiKey).pipe(
    Effect.flatMap((response) => {
      if (response.status < 200 || response.status >= 300) return Effect.succeed(undefined)
      return HttpClientResponse.schemaBodyJson(CommandCodeUsageSummary)(response).pipe(
        Effect.map((body) => {
          const source = body.data ?? body.summary ?? body
          const used = source.totalMonthlyCredits ?? source.totalCost
          if (used === undefined || used === null) return undefined
          const cap = used + remaining
          if (!(cap > 0)) return undefined
          return {
            used: Money.USD.make(used),
            cap: Money.USD.make(cap),
            percent: percent(used, cap),
            ...(resetsAt === undefined ? {} : { resetsAt }),
          }
        }),
      )
    }),
    Effect.scoped,
    Effect.orElseSucceed(() => undefined),
  )
}

function readCommandCode(http: HttpClient.HttpClient, apiKey: string) {
  const base = commandCodeBase()
  return Effect.gen(function* () {
    const parsed = URL.parse(base)
    if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:"))
      return yield* Effect.fail(
        new CommandCodeError({
          message: "Command Code usage is unavailable: COMMANDCODE_API_URL is not a valid HTTP(S) URL",
          rejected: false,
        }),
      )
    parsed.search = ""
    parsed.hash = ""
    const root = parsed.toString().replace(/\/+$/, "")
    const orgID = yield* readCommandCodeOrg(http, root, apiKey).pipe(
      Effect.catch((error) => (error.rejected ? Effect.fail(error) : Effect.succeed(undefined))),
    )
    const [credits, subscription] = yield* Effect.all(
      [readCommandCodeCredits(http, root, apiKey, orgID), readCommandCodePlan(http, root, apiKey, orgID)],
      { concurrency: 2 },
    )
    const monthly = yield* readCommandCodeMonthly(
      http,
      root,
      apiKey,
      orgID,
      subscription?.periodStart,
      credits.credits.monthly,
      subscription?.plan.renewsAt,
    )
    return {
      ...(subscription === undefined ? {} : { plan: subscription.plan }),
      ...credits,
      ...(monthly === undefined ? {} : { monthly }),
    }
  })
}
