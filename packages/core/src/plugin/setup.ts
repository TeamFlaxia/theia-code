export * as SetupPlugin from "./setup.js"

import { define } from "@opencode/plugin/effect/plugin"
import { SessionMessage } from "@opencode/schema/session-message"
import { ConfigAgent } from "@opencode/schema/config/agent"
import { ConfigOrchestration } from "@opencode/schema/config/orchestration"
import { Patch } from "@opencode/schema/config"
import { Effect, Schema } from "effect"
import { Config } from "../config.js"
import { Flag } from "../flag.js"
import { Model } from "../model.js"
import { CHEAP_ROLES } from "./roles.js"

const description =
  "preview a starter agent and model configuration from the models this installation can use. `/setup apply` writes it, `/setup apply project` writes the project document, `--pinned` writes concrete model ids instead of tiers, and `--candidates` writes ordered candidate model lists with an `ordered` or `primary` selection mode"

const STRONG = ["build", "plan", "reviewer", "architect", "designer"] as const
const PRIMARY_CANDIDATE = [...STRONG, "security"] as const

export interface Available {
  readonly providerID: string
  readonly id: string
  readonly name: string
  readonly cost?: number
  readonly type?: string
  readonly family?: string
  readonly status?: "alpha" | "beta" | "deprecated" | "active"
  readonly capabilities?: {
    readonly tools: boolean
    readonly input: readonly string[]
    readonly output: readonly string[]
  }
}

type Tier = "small" | "medium" | "strong"

/** A config choice: a provider-relative tier, or a concrete selection when the user asks for pinned ids. */
export type Choice = { readonly tier: Tier } | { readonly model: { providerID: string; model: string } }

/** Candidate-mode choice: concrete model ids with the selection behavior for that agent. */
export type CandidateChoice = {
  readonly models: readonly string[]
  readonly selection: ConfigAgent.Selection
}

export type AgentChoice = Choice | CandidateChoice

export interface OrchestrationProfile {
  readonly agent: string
  readonly tier?: Tier
  readonly model?: string
  readonly verify?: "off" | "typecheck" | "task" | "integration"
}

export interface Plan {
  readonly small: Available | undefined
  readonly medium: Available | undefined
  readonly strong: Available | undefined
  readonly agents: Record<string, AgentChoice>
  readonly presets: Record<string, Record<string, Choice>>
  readonly fallback: string[]
  readonly council: { models: string[] } | undefined
  readonly orchestration: {
    readonly scheduler: typeof ConfigOrchestration.SchedulerDefaults
    readonly tasks: Record<string, OrchestrationProfile>
  }
  readonly pinned: boolean
  readonly candidates: boolean
  readonly candidateModels: string[]
}

const ref = (model: Available) => `${model.providerID}/${model.id}`
const choice = (tier: Tier, model: Available, pinned: boolean): Choice =>
  pinned ? { model: { providerID: model.providerID, model: model.id } } : { tier }

const supportsText = (model: Available) => {
  const input = model.capabilities?.input ?? []
  const output = model.capabilities?.output ?? []
  return (
    (input.length === 0 || input.some((item) => item.startsWith("text"))) &&
    (output.length === 0 || output.some((item) => item.startsWith("text")))
  )
}

// Only chat models that can call tools and exchange text fit an agent session. Prefer active models, but keep
// alpha/beta models when they are all that remains; deprecated and non-chat models are never chosen.
const usable = (models: readonly Available[]) => {
  const candidates = models.filter(
    (model) =>
      (model.type ?? "chat") === "chat" &&
      model.status !== "deprecated" &&
      model.capabilities?.tools !== false &&
      supportsText(model),
  )
  const active = candidates.filter((model) => (model.status ?? "active") === "active")
  return active.length > 0 ? active : candidates
}

const byCost = (models: readonly Available[], tier: Tier) => {
  const known = models
    .filter((model): model is Available & { readonly cost: number } => model.cost !== undefined)
    .sort((left, right) => left.cost - right.cost)
  const unknown = models.filter((model) => model.cost === undefined)
  if (tier === "small") return known[0] ?? unknown[0]
  if (tier === "strong") return known.at(-1) ?? unknown.at(-1)
  if (known.length > 0) return known[Math.floor((known.length - 1) / 2)]
  return unknown[Math.floor((unknown.length - 1) / 2)]
}

// Mirrors Model.pickTier: a preferred family wins, otherwise input cost breaks the tie. Missing costs never make a
// model look free; they are only considered after models with known costs.
function pickTier(models: readonly Available[], tier: Tier): Available | undefined {
  const preferred = Model.TIER_FAMILIES[tier].flatMap((family) => models.find((model) => model.family === family) ?? [])[0]
  if (preferred) return preferred
  return byCost(models, tier)
}

/**
 * Builds a starter configuration from the models that are actually available. By default it names tiers, so the
 * configuration keeps working after a provider or model change; `--pinned` writes the concrete ids instead, and
 * `--candidates` writes ordered candidate model lists with an explicit selection mode.
 */
export function plan(
  models: readonly Available[],
  providerID: string | undefined,
  pinned = false,
  candidates = false,
): Plan {
  const usableModels = usable(models)
  const sameProvider =
    providerID === undefined ? usableModels : usableModels.filter((model) => model.providerID === providerID)
  const pool = sameProvider.length > 0 ? sameProvider : usableModels
  const small = pickTier(pool, "small")
  const medium = pickTier(pool, "medium")
  // Keep small and strong distinct whenever there are at least two usable candidates.
  const strongPool = pool.length > 1 && small !== undefined ? pool.filter((model) => model !== small) : pool
  const strong = pickTier(strongPool, "strong")
  const candidateModels = [small, medium, strong]
    .filter((model): model is Available => model !== undefined)
    .map(ref)
    .filter((entry, index, entries) => entries.indexOf(entry) === index)
  const agents: Record<string, AgentChoice> = {}
  const presets: Record<string, Record<string, Choice>> = { cheap: {}, strong: {} }
  if (candidates) {
    // Candidate mode uses concrete model lists only; omitting tier and model keeps the patch conflict-free.
    if (candidateModels.length > 0) {
      for (const role of CHEAP_ROLES) agents[role] = { models: candidateModels, selection: "ordered" }
      for (const role of PRIMARY_CANDIDATE) agents[role] = { models: candidateModels, selection: "primary" }
    }
  } else {
    if (small) for (const role of CHEAP_ROLES) agents[role] = choice("small", small, pinned)
    if (strong) for (const role of STRONG) agents[role] = choice("strong", strong, pinned)
  }
  if (small) for (const role of CHEAP_ROLES) presets.cheap[role] = choice("small", small, pinned)
  if (strong) for (const role of STRONG) presets.strong[role] = choice("strong", strong, pinned)
  const chain = pool
    .filter((model) => small === undefined || model !== small)
    .map(ref)
    .filter((entry, index, entries) => entries.indexOf(entry) === index)
    .slice(0, 3)
  const profile = (
    agent: string,
    tier: Tier,
    model: Available | undefined,
    verify?: OrchestrationProfile["verify"],
  ): OrchestrationProfile => ({
    agent,
    ...(model === undefined ? {} : pinned ? { model: ref(model) } : { tier }),
    ...(verify === undefined ? {} : { verify }),
  })
  return {
    small,
    medium,
    strong,
    agents,
    presets,
    fallback: chain,
    council: small && strong && ref(small) !== ref(strong) ? { models: [ref(strong), ref(small)] } : undefined,
    orchestration: {
      scheduler: { ...ConfigOrchestration.SchedulerDefaults },
      tasks: {
        research: profile("explore", "small", small),
        implement: profile("general", "medium", medium, "task"),
        review: profile("reviewer", "strong", strong, "typecheck"),
        docs: profile("general", "small", small, "off"),
      },
    },
    pinned,
    candidates,
    candidateModels: candidates ? candidateModels : [],
  }
}

export function starterConfig(plan: Plan) {
  return Schema.decodeUnknownSync(Patch)({
    agents: plan.agents,
    presets: plan.presets,
    ...(plan.fallback.length > 0 ? { fallback: plan.fallback } : {}),
    ...(plan.council === undefined ? {} : { council: plan.council }),
    orchestration: {
      scheduler: plan.orchestration.scheduler,
      tasks: plan.orchestration.tasks,
    },
    experimental: {
      agent_roster: true,
      presets: true,
      council: true,
      model_fallback: true,
      orchestration_keyword: true,
    },
  })
}

export function render(plan: Plan, available: readonly Available[], applied: string | undefined) {
  const lines = [
    "## Setup",
    "",
    plan.candidates && plan.small && plan.strong
      ? `Using candidate model lists (${plan.candidateModels.map((model) => `\`${model}\``).join(", ")}): cheap roles use \`ordered\` and main roles use \`primary\` selection.`
      : plan.small && plan.strong
        ? plan.pinned
          ? `Pinned \`${ref(plan.small)}\` for read-heavy roles and \`${ref(plan.strong)}\` for the rest.`
          : "Using `@small` for read-heavy roles and `@strong` for the rest, resolved against whichever provider the session uses."
        : "This installation reports no usable models, so the configuration below sets no models.",
    "",
    applied === undefined
      ? "Preview only. Run `/setup apply` to merge this into your global config, `/setup apply project` for the project document, add `--pinned` to write concrete model ids, or add `--candidates` to list concrete candidate models with a selection mode."
      : `Merged into the ${applied} configuration document.`,
    "",
    "Workspace isolation is opt-in: set `orchestration.scheduler.isolation` to `auto`, `worktree`, or `jj` with the `agent_workspaces` flag enabled, and add `workspace_setup` commands to prepare dependencies in isolated workspaces.",
    "",
    "```json",
    JSON.stringify(starterConfig(plan), null, 2),
    "```",
    "",
    `${available.length} model${available.length === 1 ? "" : "s"} available.`,
  ]
  if (plan.small === undefined) lines.push("", "Connect a provider with `theiacode auth login`, then run `/setup` again.")
  return lines.join("\n")
}

export const Plugin = define({
  id: "opencode.setup",
  effect: Effect.fn("SetupPlugin")(function* (ctx) {
    if (!(yield* Flag.enabled("setup_command"))) return
    const models = yield* Model.Service
    const configService = yield* Config.Service
    yield* ctx.command.transform((editor) => {
      editor.add({
        name: "setup",
        description,
        execute: (input) =>
          Effect.gen(function* () {
            const words = input.prompt.text.trim().toLowerCase().split(/\s+/u)
            const apply = words.includes("apply")
            const pinned = words.includes("--pinned") || words.includes("pinned")
            const candidates = words.includes("--candidates") || words.includes("candidates")
            const scope = words.includes("project") ? ("project" as const) : ("global" as const)
            const available = (yield* models.available()).map((model) => ({
              providerID: model.providerID,
              id: model.modelID,
              name: model.name,
              cost: model.cost.at(0)?.input,
              type: model.type,
              family: model.family,
              status: model.status,
              capabilities: model.capabilities,
            }))
            const providerID = Config.latest(yield* configService.entries(), "model")?.providerID
            const starter = plan(available, providerID, pinned, candidates)
            if (apply && starter.small !== undefined && configService.update !== undefined)
              yield* configService.update(starterConfig(starter), { scope })
            yield* ctx.session.synthetic({
              sessionID: input.sessionID,
              id: SessionMessage.ID.make(`msg_setup_${input.sessionID}_${Date.now()}`),
              text: render(starter, available, apply && starter.small !== undefined ? scope : undefined),
              description: "Setup",
              resume: false,
            })
          }).pipe(Effect.asVoid),
      })
    })
  }),
})
