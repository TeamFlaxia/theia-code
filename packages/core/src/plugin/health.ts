export * as HealthPlugin from "./health.js"

import { define } from "@opencode/plugin/effect/plugin"
import type { Document, Entry } from "@opencode/schema/config"
import { ConfigModel } from "@opencode/schema/config/model"
import { ConfigOrchestration } from "@opencode/schema/config/orchestration"
import { SessionMessage } from "@opencode/schema/session-message"
import { Clock, Effect, Option } from "effect"
import { Agent } from "../agent.js"
import { Config } from "../config.js"
import { Flag } from "../flag.js"
import { Generate } from "../generate.js"
import { Model } from "../model.js"
import { Provider } from "../provider.js"
import { TaskProfiles } from "../task-profiles.js"
import { TierResolver } from "../tier.js"
import { FlagGuidance } from "./flag-guidance.js"

const description =
  "resolve every configured model reference — agent models and candidate lists, presets, council, fallback and orchestration task profiles — against the models this installation can use, and lint flag prerequisites and agent references. Pass `live` to also call each usable model once; add `--probe tools` to require a real tool call from each model."

export interface Reference {
  readonly where: string
  readonly value: string
}

export interface Catalog {
  readonly available: ReadonlySet<string>
  readonly activation: ReadonlyMap<string, Provider.Info["activation"]>
}

export type Status =
  | "ok"
  | "missing"
  | "provider disabled"
  | "invalid"
  | "unresolved tier"
  | "disabled"
  | "unknown agent"
  | "primary agent"
  | "conflict"

export interface Finding {
  readonly where: string
  readonly value: string
  readonly status: Status
  readonly detail?: string
  readonly fix?: string
  readonly hint?: boolean
}

export interface ReportOptions {
  /** Maps a tier selector such as `@small` to the concrete `provider/model` it resolves to. Missing keys are unresolved. */
  readonly tiers?: ReadonlyMap<string, string>
  /** Lint findings for flags, structural agent references and conflicts. */
  readonly findings?: readonly Finding[]
}

/** Flags the config lint checks or explains prerequisites for. */
export const PREREQUISITE_FLAGS = [
  "task_scheduler",
  "task-graph",
  "completion_review",
  "verify_command",
  "presets",
  "council",
  "model_fallback",
  "agent_workspaces",
] as const satisfies readonly Flag.Key[]

/** A selection may still be the short string form while a document is only partly normalized. */
const ref = (selection: ConfigModel.Selection | string) =>
  typeof selection === "string"
    ? selection
    : `${selection.providerID}/${selection.model}${selection.variant === undefined ? "" : `#${selection.variant}`}`

const choiceValue = (choice: ConfigModel.Choice | undefined) => {
  if (choice === undefined) return undefined
  if (choice.model !== undefined) return ref(choice.model)
  if (choice.tier !== undefined) return `@${choice.tier}`
  return undefined
}

const configuredAgents = (entries: readonly Entry[]) =>
  new Map(
    entries
      .filter((entry): entry is Document => entry.type === "document")
      .flatMap((document) => Object.entries(document.info.agents ?? {})),
  )

/** Every model the config names, ordered the way a reader would check it. */
export function collect(entries: readonly Entry[]): Reference[] {
  // `agents` merges per id across documents, so a lower document's agent keeps its model unless a higher one names it.
  const agents = configuredAgents(entries)
  const council = Config.latest(entries, "council")
  const orchestration = Config.latest(entries, "orchestration")
  const references: Reference[] = [
    ...[...agents].flatMap(([id, agent]) => {
      // An explicit model is a hard pin; candidate lists replace the tier fallback when present.
      if (agent.model !== undefined) return [{ where: `agents.${id}.model`, value: ref(agent.model) }]
      if (agent.models !== undefined && agent.models.length > 0)
        return agent.models.map((model, index) => ({ where: `agents.${id}.models[${index}]`, value: model }))
      if (agent.tier !== undefined) return [{ where: `agents.${id}.tier`, value: `@${agent.tier}` }]
      return []
    }),
    ...Object.entries(Config.latest(entries, "presets") ?? {}).flatMap(([preset, overrides]) =>
      Object.entries(overrides).flatMap(([agent, choice]) => {
        const value = choiceValue(choice)
        return value === undefined ? [] : [{ where: `presets.${preset}.${agent}`, value }]
      }),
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
    ...Object.entries(orchestration?.tiers ?? {}).flatMap(([tier, selection]) =>
      selection === undefined ? [] : [{ where: `orchestration.tiers.${tier}`, value: ref(selection) }],
    ),
  ]
  return references
}

const parseTier = (value: string): ConfigModel.Tier | undefined => {
  if (!value.startsWith("@")) return undefined
  const tier = value.slice(1)
  return tier === "small" || tier === "medium" || tier === "strong" ? tier : undefined
}

const invalidRefFix = `Use "provider/model" or "provider/model#variant"; tiers are "@small", "@medium" or "@strong".`

const status = (value: string, catalog: Catalog, tiers?: ReadonlyMap<string, string>): Finding => {
  if (value.startsWith("@")) {
    if (parseTier(value) === undefined)
      return { where: "", value, status: "invalid", fix: invalidRefFix }
    // Runtime resolves a tier against the provider serving the request; resolution across providers that have
    // available models is conservative and kept deterministic by `resolveTiers`.
    const resolved = tiers?.get(value)
    if (resolved === undefined)
      return {
        where: "",
        value,
        status: "unresolved tier",
        fix: `Enable a provider with active text models, or replace "${value}" with a concrete "provider/model" reference.`,
      }
    return { where: "", value, status: "ok", detail: `resolved to ${resolved}` }
  }
  let model: Model.Ref
  try {
    model = Model.Ref.parse(value)
  } catch {
    return { where: "", value, status: "invalid", fix: invalidRefFix }
  }
  if (catalog.activation.get(model.providerID) === "disabled")
    return {
      where: "",
      value,
      status: "provider disabled",
      fix: `Enable provider "${model.providerID}" or update this reference to an enabled provider.`,
    }
  if (catalog.available.has(`${model.providerID}/${model.id}`))
    return { where: "", value, status: "ok" }
  return {
    where: "",
    value,
    status: "missing",
    fix: `Enable the model or update "${value}" to a model this installation can use.`,
  }
}

/**
 * Resolves each tier selector from configured `orchestration.tiers` first, then against every provider with an
 * available model, in sorted order, using the shared tier resolver. A request resolves a tier against its own
 * provider, so the heuristic fallback is conservative: a tier counts as resolved when any provider with available
 * models resolves it.
 */
export const resolveTiers = (
  models: Pick<Model.Interface, "available" | "tier">,
  references: readonly Reference[],
  catalog: Catalog,
  tiers?: ConfigOrchestration.Tiers,
): Effect.Effect<ReadonlyMap<string, string>> =>
  Effect.gen(function* () {
    const selectors = [
      ...new Set(
        references
          .map((reference) => reference.value)
          .filter((value) => parseTier(value) !== undefined),
      ),
    ].toSorted()
    const providers = [
      ...new Set(
        [...catalog.available].flatMap((value) => {
          const index = value.indexOf("/")
          return index > 0 ? [value.slice(0, index)] : []
        }),
      ),
    ].toSorted()
    const resolved = yield* Effect.forEach(selectors, (value) => {
      const tier = parseTier(value)
      if (tier === undefined) return Effect.succeed(undefined)
      const configured = TierResolver.resolve({ tier, tiers, models }).pipe(
        Effect.map((model) => (model === undefined ? undefined : `${model.providerID}/${model.id}`)),
      )
      const attempt = configured.pipe(
        Effect.flatMap((found) => {
          if (found !== undefined) return Effect.succeed(found)
          return providers.reduce<Effect.Effect<string | undefined>>(
            (current, providerID) =>
              current.pipe(
                Effect.flatMap((resolved) =>
                  resolved !== undefined
                    ? Effect.succeed(resolved)
                    : TierResolver.resolve({
                        tier,
                        providerID: Provider.ID.make(providerID),
                        models,
                      }).pipe(
                        Effect.map((model) =>
                          model === undefined ? undefined : `${model.providerID}/${model.id}`,
                        ),
                      ),
                ),
              ),
            Effect.succeed(undefined),
          )
        }),
      )
      return attempt.pipe(
        Effect.map((model) => (model === undefined ? undefined : ([value, model] as const))),
      )
    })
    return new Map(resolved.filter((entry): entry is readonly [string, string] => entry !== undefined))
  })

const isProblemStatus = (row: Pick<Finding, "status">) =>
  row.status === "missing" ||
  row.status === "provider disabled" ||
  row.status === "invalid" ||
  row.status === "unresolved tier" ||
  row.status === "disabled" ||
  row.status === "unknown agent" ||
  row.status === "primary agent"

/** Formats the report from plain data so the shape is testable without the config, model and provider services. */
export function report(
  references: readonly Reference[],
  catalog: Catalog,
  options: ReportOptions = {},
) {
  const rows: Finding[] = [
    ...references.map((reference) => ({
      ...status(reference.value, catalog, options.tiers),
      where: reference.where,
      value: reference.value,
    })),
    ...(options.findings ?? []),
  ]
  const problems = rows.filter((row) => row.hint !== true && isProblemStatus(row)).length
  const hints = rows.filter((row) => row.hint === true).length
  return [
    "## Check",
    "",
    ...(rows.length === 0
      ? ["No configured model references."]
      : rows.flatMap((row) => [
          `- ${row.where} = ${row.value}: ${row.status}${row.detail === undefined ? "" : ` (${row.detail})`}`,
          ...(row.fix === undefined ? [] : [`  Fix: ${row.fix}`]),
        ])),
    "",
    `${references.length} references, ${problems} problems, ${hints} hints`,
  ].join("\n")
}

export interface KnownAgent {
  readonly id: string
  readonly mode?: Agent.Info["mode"]
}

export interface LintInput {
  readonly entries: readonly Entry[]
  /** Registered agents from `Agent.Service`; when empty, built-in roster names and config agents are used. */
  readonly agents?: readonly KnownAgent[]
  /** Prerequisite flags that are currently enabled. When omitted, every flag is treated as enabled. */
  readonly enabled?: ReadonlySet<Flag.Key>
}

// Mirrors the built-in roster for isolated callers without a populated Agent.Service. Real runs use the registry.
const builtinAgents: readonly KnownAgent[] = [
  { id: "build", mode: "primary" },
  { id: "general", mode: "subagent" },
  { id: "explore", mode: "subagent" },
  { id: "librarian", mode: "subagent" },
  { id: "reviewer", mode: "all" },
  { id: "security", mode: "all" },
  { id: "designer", mode: "all" },
  { id: "observer", mode: "subagent" },
  { id: "translator", mode: "subagent" },
  { id: "compaction", mode: "primary" },
  { id: "title", mode: "primary" },
  { id: "summary", mode: "primary" },
]

/** Lints flag prerequisites, agent/preset/task references and conflicts from config entries. */
export function lint(input: LintInput): Finding[] {
  const findings: Finding[] = []
  const isEnabled = (key: Flag.Key) => input.enabled === undefined || input.enabled.has(key)
  const requireFlag = (key: Flag.Key, reason: string) => {
    if (isEnabled(key)) return
    findings.push({
      where: `flags.${key}`,
      value: "off",
      status: "disabled",
      fix: `${reason} ${FlagGuidance.enableInstruction(key)}`,
    })
  }

  const agents = configuredAgents(input.entries)
  const provided = input.agents ?? []
  const usingFallback = provided.length === 0
  const knownAgents = new Map<string, KnownAgent>(
    (usingFallback ? builtinAgents : provided).map((agent) => [agent.id, agent]),
  )
  for (const [id, item] of agents) {
    if (item.disabled) {
      knownAgents.delete(id)
      continue
    }
    if (usingFallback) {
      knownAgents.set(id, { id, mode: item.mode ?? knownAgents.get(id)?.mode ?? "primary" })
      continue
    }
    if (!knownAgents.has(id)) knownAgents.set(id, { id, mode: item.mode ?? "primary" })
  }

  for (const [preset, overrides] of Object.entries(Config.latest(input.entries, "presets") ?? {})) {
    for (const [agent, choice] of Object.entries(overrides)) {
      if (!knownAgents.has(agent))
        findings.push({
          where: `presets.${preset}.${agent}`,
          value: agent,
          status: "unknown agent",
          fix: `Add an agent named "${agent}" under \`agents\` or remove it from preset "${preset}".`,
        })
      if (choice.model !== undefined && choice.tier !== undefined)
        findings.push({
          where: `presets.${preset}.${agent}`,
          value: `@${choice.tier}`,
          status: "conflict",
          hint: true,
          fix: `This preset choice sets both \`model\` and \`tier\`; \`model\` wins. Remove \`tier\` or \`model\`.`,
        })
    }
  }

  for (const [id, agent] of agents) {
    // Normalized config drops `models` when `model` is set (the diagnostic is not retained on entries), so this fires
    // for partially decoded or raw documents where both fields remain visible.
    if (agent.model === undefined || agent.models === undefined || agent.models.length === 0) continue
    findings.push({
      where: `agents.${id}.models`,
      value: agent.models.join(", "),
      status: "conflict",
      hint: true,
      fix: `Both \`model\` and \`models\` are set for agent "${id}"; \`model\` wins and \`models\` is ignored. Remove one field.`,
    })
  }

  const orchestration = Config.latest(input.entries, "orchestration")
  const configuredTasks = orchestration?.tasks ?? {}
  // Built-in task profiles apply whenever an orchestration block is present, so lint checks the effective set.
  const tasks = orchestration === undefined ? {} : TaskProfiles.merge(configuredTasks)
  const scheduler = orchestration?.scheduler
  if (orchestration !== undefined) {
    requireFlag("task_scheduler", "Orchestration tasks require the `task_scheduler` flag.")
    requireFlag("task-graph", "Orchestration tasks require the `task-graph` flag.")
    const verification = scheduler?.verification ?? ConfigOrchestration.SchedulerDefaults.verification
    if (Object.values(tasks).some((profile) => (profile.verify ?? verification) !== "off"))
      requireFlag("verify_command", "Orchestration task verification requires the `verify_command` flag.")
  }
  if (scheduler?.isolation === "auto" || scheduler?.isolation === "worktree" || scheduler?.isolation === "jj")
    requireFlag("agent_workspaces", "Orchestrated task workspace isolation requires the `agent_workspaces` flag.")

  const completion = orchestration?.completion
  if (completion !== undefined && (completion.agents?.length ?? 0) > 0) {
    requireFlag("completion_review", "Completion audits require the `completion_review` flag.")
    for (const agentID of new Set(completion.agents ?? [])) {
      const known = knownAgents.get(agentID)
      if (known === undefined)
        findings.push({
          where: "orchestration.completion.agents",
          value: agentID,
          status: "unknown agent",
          fix: `Enable the built-in agent "${agentID}" by turning on the \`agent_roster\` flag (${FlagGuidance.enableInstruction("agent_roster")}), or remove it from \`orchestration.completion.agents\`.`,
        })
      else if (known.mode === "primary")
        findings.push({
          where: "orchestration.completion.agents",
          value: agentID,
          status: "primary agent",
          fix: `Agent "${agentID}" has mode "primary", which the completion audit rejects. Use the built-in reviewer or security agent, or choose a subagent/all agent.`,
        })
    }
  }

  const presets = Config.latest(input.entries, "presets")
  if (presets !== undefined && Object.keys(presets).length > 0)
    requireFlag("presets", "Configured presets require the `presets` flag.")
  const council = Config.latest(input.entries, "council")
  if (council !== undefined && ((council.models?.length ?? 0) > 0 || council.synthesizer !== undefined))
    requireFlag("council", "Configured council models require the `council` flag.")
  const fallback = Config.latest(input.entries, "fallback") ?? []
  if (fallback.length > 0) requireFlag("model_fallback", "Configured fallback models require the `model_fallback` flag.")

  for (const [name, profile] of Object.entries(tasks)) {
    const agentID = profile.agent ?? "general"
    const known = knownAgents.get(agentID)
    if (known === undefined) {
      const builtin =
        TaskProfiles.BUILTIN_TASK_PROFILES[name] !== undefined && configuredTasks[name]?.agent === undefined
      findings.push({
        where: `orchestration.tasks.${name}.agent`,
        value: agentID,
        status: "unknown agent",
        fix: builtin
          ? `Enable the built-in agent "${agentID}" by turning on the \`agent_roster\` flag (${FlagGuidance.enableInstruction("agent_roster")}), or override \`orchestration.tasks.${name}.agent\` with a known subagent.`
          : profile.agent === undefined
            ? `The default task agent "general" is not registered. Add it under \`agents.general\` or set \`orchestration.tasks.${name}.agent\` to a known subagent.`
            : `Register agent "${agentID}" under \`agents.${agentID}\` or set \`orchestration.tasks.${name}.agent\` to a known subagent.`,
      })
      continue
    }
    if (known.mode === "primary")
      findings.push({
        where: `orchestration.tasks.${name}.agent`,
        value: agentID,
        status: "primary agent",
        fix: `Agent "${agentID}" has mode "primary", which the task scheduler rejects. Use a subagent or "all" agent, or change \`agents.${agentID}.mode\`.`,
      })
  }

  return findings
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
      references.flatMap((reference) =>
        !reference.value.startsWith("@") && status(reference.value, catalog).status === "ok"
          ? [reference.value]
          : [],
      ),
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

export const parseOptions = (text: string) => {
  const tokens = text
    .toLowerCase()
    .split(/\s+/)
    .filter((token) => token !== "")
  return {
    live: tokens.includes("live") || tokens.includes("--live"),
    probe:
      tokens.includes("--probe") && tokens[tokens.indexOf("--probe") + 1] === "tools"
        ? ("tools" as const)
        : undefined,
  }
}

export const Plugin = define({
  id: "opencode.health",
  effect: Effect.fn("HealthPlugin")(function* (ctx) {
    // Commands run outside the plugin's service scope, so capture what execute needs at construction.
    const flags = yield* Flag.Service
    const config = yield* Config.Service
    const generate = yield* Generate.Service
    const models = yield* Model.Service
    const providers = yield* Provider.Service
    const agents = yield* Agent.Service
    const cache: LiveCache = new Map()
    yield* ctx.command.transform((editor) => {
      editor.add({
        name: "check",
        description,
        execute: (input) =>
          Effect.gen(function* () {
            if (!(yield* flags.enabled("health_check"))) {
              yield* ctx.session.synthetic({
                sessionID: input.sessionID,
                id: SessionMessage.ID.make(`msg_check_${input.sessionID}_${Date.now()}`),
                text: FlagGuidance.disabled("health_check", "Check", "check"),
                description: "Check",
                metadata: { source: "command" },
                resume: false,
              })
              return
            }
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
            const tiers = yield* resolveTiers(models, references, catalog, Config.latest(entries, "orchestration")?.tiers)
            const flagStates = yield* Effect.forEach(PREREQUISITE_FLAGS, (key) =>
              flags.enabled(key).pipe(Effect.map((enabled) => [key, enabled] as const)),
            )
            const findings = lint({
              entries,
              agents: yield* agents.list(),
              enabled: new Set(flagStates.filter(([, enabled]) => enabled).map(([key]) => key)),
            })
            // `live` costs one request per model, so it is opt-in wherever the arguments place it.
            const { live, probe } = parseOptions(input.prompt.text)
            const results = live ? yield* liveChecks(generate, references, catalog, { probe, cache }) : []
            yield* ctx.session.synthetic({
              sessionID: input.sessionID,
              id: SessionMessage.ID.make(`msg_check_${input.sessionID}_${Date.now()}`),
              text: [
                report(references, catalog, { tiers, findings }),
                ...(live ? [liveReport(results, probe === "tools")] : []),
              ].join("\n\n"),
              description: "Check",
              metadata: { source: "command" },
              resume: false,
            })
          }).pipe(Effect.asVoid),
      })
    })
  }),
})
