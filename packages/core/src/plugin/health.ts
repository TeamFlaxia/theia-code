export * as HealthPlugin from "./health.js"

import { define } from "@opencode/plugin/effect/plugin"
import type { Document, Entry } from "@opencode/schema/config"
import { ConfigModel } from "@opencode/schema/config/model"
import { SessionMessage } from "@opencode/schema/session-message"
import { Clock, Effect, Option } from "effect"
import { Config } from "../config.js"
import { Flag } from "../flag.js"
import { Generate } from "../generate.js"
import { Model } from "../model.js"
import { Provider } from "../provider.js"

const description =
  "resolve every configured model reference — agent models and candidate lists, presets, council, fallback and orchestration task profiles — against the models this installation can use. Pass `live` to also call each usable model once; add `--probe tools` to require a real tool call from each model."

export interface Reference {
  readonly where: string
  readonly value: string
}

export interface Catalog {
  readonly available: ReadonlySet<string>
  readonly activation: ReadonlyMap<string, Provider.Info["activation"]>
}

export type Status = "ok" | "missing" | "provider disabled" | "selector"

/** A selection may still be the short string form while a document is only partly normalized. */
const ref = (selection: ConfigModel.Selection | string) =>
  typeof selection === "string"
    ? selection
    : `${selection.providerID}/${selection.model}${selection.variant === undefined ? "" : `#${selection.variant}`}`

/** Candidate refs are decoded at the config boundary, but skip malformed strings from partial documents safely. */
const validRef = (value: string) => {
  try {
    Model.Ref.parse(value)
    return true
  } catch {
    return false
  }
}

/** Every model the config names, ordered the way a reader would check it. */
export function collect(entries: readonly Entry[]): Reference[] {
  const documents = entries.filter((entry): entry is Document => entry.type === "document")
  // `agents` merges per id across documents, so a lower document's agent keeps its model unless a higher one names it.
  const agents = new Map(documents.flatMap((document) => Object.entries(document.info.agents ?? {})))
  const council = Config.latest(entries, "council")
  const orchestration = Config.latest(entries, "orchestration")
  const references: Reference[] = [
    ...[...agents].flatMap(([id, agent]) => {
      // An explicit model is a hard pin; candidate lists replace the tier fallback when present.
      if (agent.model !== undefined) return [{ where: `agents.${id}.model`, value: ref(agent.model) }]
      if (agent.models !== undefined && agent.models.length > 0)
        return agent.models.flatMap((model, index) =>
          validRef(model) ? [{ where: `agents.${id}.models[${index}]`, value: model }] : [],
        )
      if (agent.tier !== undefined) return [{ where: `agents.${id}.tier`, value: `@${agent.tier}` }]
      return []
    }),
    ...Object.entries(Config.latest(entries, "presets") ?? {}).flatMap(([preset, overrides]) =>
      Object.entries(overrides).map(([agent, choice]) => ({
        where: `presets.${preset}.${agent}`,
        value: ConfigModel.describe(choice),
      })),
    ),
    ...(council?.models ?? []).map((selection, index) => ({
      where: `council.models[${index}]`,
      value: ref(selection),
    })),
    ...(council?.synthesizer === undefined
      ? []
      : [{ where: "council.synthesizer", value: ref(council.synthesizer) }]),
    ...(Config.latest(entries, "fallback") ?? []).map((selection, index) => ({
      where: `fallback[${index}]`,
      value: ref(selection),
    })),
    ...Object.entries(orchestration?.tasks ?? {}).flatMap(([name, profile]) => {
      if (profile.model !== undefined)
        return [{ where: `orchestration.tasks.${name}.model`, value: profile.model }]
      if (profile.tier !== undefined)
        return [{ where: `orchestration.tasks.${name}.tier`, value: `@${profile.tier}` }]
      return []
    }),
  ]
  return references
}

const status = (value: string, catalog: Catalog): Status => {
  // A tier selector resolves per request against the models that request can use, so it is deferred, not missing.
  if (value.startsWith("@")) return "selector"
  const model = Model.Ref.parse(value)
  if (catalog.activation.get(model.providerID) === "disabled") return "provider disabled"
  return catalog.available.has(`${model.providerID}/${model.id}`) ? "ok" : "missing"
}

/** Formats the report from plain data so the shape is testable without the config, model and provider services. */
export function report(references: readonly Reference[], catalog: Catalog) {
  const checked = references.map((reference) => [reference, status(reference.value, catalog)] as const)
  const problems = checked.filter(([, value]) => value === "missing" || value === "provider disabled").length
  return [
    "## Check",
    "",
    ...(checked.length === 0
      ? ["No configured model references."]
      : checked.map(([reference, value]) => `- ${reference.where} = ${reference.value}: ${value}`)),
    "",
    `${references.length} references, ${problems} problems`,
  ].join("\n")
}

/** The one-shot text call a live check makes; `Generate.Interface` satisfies it, as it does for the council tool. */
export type TextGenerator = {
  readonly text: (input: {
    readonly prompt: string
    readonly model: Model.Ref
  }) => Effect.Effect<string, { readonly message: string }>
}

/** The tool-call probe a `--probe tools` live check makes; `Generate.Interface` satisfies it. */
export type Generator = TextGenerator & {
  readonly toolCall: (
    input: Generate.ToolCallInput,
  ) => Effect.Effect<Generate.ToolCallResult, { readonly message: string }>
}

export type LiveResult =
  | { readonly model: string; readonly ok: true; readonly elapsed: number; readonly cached?: boolean }
  | { readonly model: string; readonly ok: false; readonly message: string; readonly cached?: boolean }

export const LIVE_CACHE_TTL = 10 * 60 * 1000

export type LiveCache = Map<string, { readonly at: number; readonly result: LiveResult }>

export interface LiveOptions {
  /** With `"tools"`, force a harmless probe tool and require the model to call it instead of answering with text. */
  readonly probe?: "tools"
  readonly cache?: LiveCache
}

const livePrompt = "Reply with the single word: ok"
const probePrompt = "Call the `health_probe` tool with no arguments to confirm tool calling works. Do not answer with text."
const probeTool: Generate.ToolDefinition = {
  name: "health_probe",
  description: "Harmless probe tool. Call it to confirm tool calling works; it has no side effects.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
}
const liveTimeout = "15 seconds"

const liveLabel = (result: LiveResult, probe: boolean) => {
  const prefix = probe ? "tools: " : ""
  const suffix = result.cached ? " (cached)" : ""
  if (result.ok) return `${prefix}ok (${Math.round(result.elapsed)}ms)${suffix}`
  return `${prefix}failed: ${result.message}${suffix}`
}

/** Formats the live report from plain data, mirroring `report`, so its shape is testable without the services. */
export function liveReport(results: readonly LiveResult[], probe = false) {
  const failed = results.filter((result) => !result.ok).length
  return [
    "## Live",
    "",
    ...(results.length === 0
      ? ["No usable models to call."]
      : results.map((result) => `- ${result.model}: ${liveLabel(result, probe)}`)),
    "",
    `${results.length} live checks, ${failed} failed`,
  ].join("\n")
}

type CallOutcome = { readonly ok: true } | { readonly ok: false; readonly message: string }

const invokeLive = (generate: Generator, model: Model.Ref, probe?: "tools"): Effect.Effect<CallOutcome, { readonly message: string }> =>
  probe === "tools"
    ? generate.toolCall({ model, prompt: probePrompt, tool: probeTool }).pipe(
        Effect.map((result): CallOutcome => {
          if (result.called) return { ok: true }
          if (result.text.trim() === "") return { ok: false, message: "empty response" }
          return { ok: false, message: "no tool call returned" }
        }),
      )
    : generate.text({ prompt: livePrompt, model }).pipe(
        Effect.map((text): CallOutcome =>
          text.trim() === "" ? { ok: false, message: "empty response" } : { ok: true },
        ),
      )

/** A failed or timed-out call is a result, never an error, so one bad model cannot stop the others. */
const checkLive = (generate: Generator, value: string, probe?: "tools"): Effect.Effect<LiveResult> =>
  Effect.try({
    try: () => Model.Ref.parse(value),
    catch: () => `invalid model ref: ${value}`,
  }).pipe(
    Effect.matchEffect({
      onFailure: (message) => Effect.succeed({ model: value, ok: false, message } as const),
      onSuccess: (model) =>
        Effect.gen(function* () {
          const started = yield* Clock.currentTimeMillis
          const outcome = yield* invokeLive(generate, model, probe).pipe(
            Effect.timeoutOption(liveTimeout),
            Effect.match({
              onFailure: (error) => ({ ok: false, message: error.message }) as const,
              onSuccess: (result) =>
                Option.match(result, {
                  onNone: () => ({ ok: false, message: `timed out after ${liveTimeout}` }) as const,
                  onSome: (outcome) => outcome,
                }),
            }),
          )
          const elapsed = Math.round((yield* Clock.currentTimeMillis) - started)
          return outcome.ok
            ? ({ model: value, ok: true, elapsed } as const)
            : ({ model: value, ok: false, message: outcome.message } as const)
        }),
    }),
  )

/**
 * One minimal request per distinct model the static check already resolved. Selectors, missing models and disabled
 * providers are skipped because the catalog cannot call them; repeats share the first where they appear.
 */
export function liveChecks(
  generate: Generator,
  references: readonly Reference[],
  catalog: Catalog,
  options: LiveOptions = {},
): Effect.Effect<LiveResult[]> {
  const targets = [
    ...new Set(
      references.flatMap((reference) => (status(reference.value, catalog) === "ok" ? [reference.value] : [])),
    ),
  ]
  return Effect.forEach(
    targets,
    (value) => {
      const cached = options.cache?.get(value)
      if (cached !== undefined && Date.now() - cached.at < LIVE_CACHE_TTL)
        return Effect.succeed({ ...cached.result, cached: true } as LiveResult)
      return checkLive(generate, value, options.probe).pipe(
        Effect.tap((result) => Effect.sync(() => options.cache?.set(value, { at: Date.now(), result }))),
      )
    },
    { concurrency: 4 },
  )
}

export const Plugin = define({
  id: "opencode.health",
  effect: Effect.fn("HealthPlugin")(function* (ctx) {
    if (!(yield* Flag.enabled("health_check"))) return
    // Commands run outside the plugin's service scope, so capture what execute needs at construction.
    const config = yield* Config.Service
    const generate = yield* Generate.Service
    const models = yield* Model.Service
    const providers = yield* Provider.Service
    const cache: LiveCache = new Map()
    yield* ctx.command.transform((editor) => {
      editor.add({
        name: "check",
        description,
        execute: (input) =>
          Effect.gen(function* () {
            const entries = yield* config.entries()
            const available = yield* models.available()
            const all = yield* providers.all()
            const catalog = {
              available: new Set(available.map((model) => `${model.providerID}/${model.id}`)),
              activation: new Map<string, Provider.Info["activation"]>(
                all.map((provider) => [provider.id, provider.activation]),
              ),
            }
            const references = collect(entries)
            // `live` costs one request per model, so it is opt-in wherever the arguments place it.
            const tokens = input.prompt.text
              .toLowerCase()
              .split(/\s+/)
              .filter((token) => token !== "")
            const live = tokens.includes("live")
            const probe =
              tokens.includes("--probe") && tokens[tokens.indexOf("--probe") + 1] === "tools"
                ? ("tools" as const)
                : undefined
            const results = live ? yield* liveChecks(generate, references, catalog, { probe, cache }) : []
            yield* ctx.session.synthetic({
              sessionID: input.sessionID,
              id: SessionMessage.ID.make(`msg_check_${input.sessionID}_${Date.now()}`),
              text: [
                report(references, catalog),
                ...(live ? [liveReport(results, probe === "tools")] : []),
              ].join("\n\n"),
              description: "Check",
              resume: false,
            })
          }).pipe(Effect.asVoid),
      })
    })
  }),
})
