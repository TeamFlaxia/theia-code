export * as SetupPlugin from "./setup.js"

import path from "path"
import { define } from "@opencode/plugin/effect/plugin"
import { SessionMessage } from "@opencode/schema/session-message"
import { Effect, Option } from "effect"
import { ConfigDiscovery } from "../config/discovery.js"
import { Config } from "../config.js"
import { Global } from "@opencode/util/global"
import { Flag } from "../flag.js"
import { Location } from "../location.js"
import { Model } from "../model.js"
import { Orchestration } from "../orchestration.js"
import type { Available, Plan, PlanDiagnostic, PlanPatchResult, TierName } from "../orchestration.js"

export { plan, SCHEMA_URL, starterConfig } from "../orchestration.js"
export type {
  AgentChoice,
  Available,
  CandidateChoice,
  Plan,
  PlanDiagnostic,
  PlanEffective,
  PlanKeyDiff,
  PlanPatchResult,
  PlanTaskInput,
  PlanRoleInput,
  PlanValidation,
} from "../orchestration.js"

const description =
  "preview or apply a starter configuration that maps the small, medium, and strong model tiers, roles, task profiles, council, and fallback from the models this installation can use. The default is preview; `/setup apply` writes the global document, `/setup apply --project` writes the project document, and `--overwrite` replaces existing keys instead of preserving them"

export const USAGE =
  "Usage: /setup [preview|apply] [--global|--project] [--overwrite] [--candidates] [--pinned] [--provider <id>] [--small <ref>] [--medium <ref>] [--strong <ref>] [--role <role>=<ref|tier>] [--task <name>=<agent|tier|ref>[:verify=<off|typecheck|task|integration>]] [--council <refs>] [--council-synthesizer <ref>] [--fallback <refs>] [--fallback-heuristic]"

const TIERS: readonly TierName[] = ["small", "medium", "strong"]
const VERIFICATIONS = ["off", "typecheck", "task", "integration"] as const

export interface SetupTaskArguments {
  readonly agent?: string
  readonly tier?: TierName
  readonly model?: string
  readonly verify?: (typeof VERIFICATIONS)[number]
}

export interface SetupArguments {
  readonly mode: "preview" | "apply"
  readonly scope: "global" | "project"
  readonly candidates: boolean
  readonly pinned: boolean
  readonly overwrite: boolean
  readonly fallbackHeuristic: boolean
  readonly provider?: string
  readonly small?: string
  readonly medium?: string
  readonly strong?: string
  readonly roles: Readonly<Record<string, { readonly model?: string; readonly tier?: TierName }>>
  readonly tasks: Readonly<Record<string, SetupTaskArguments>>
  readonly council?: readonly string[]
  readonly councilSynthesizer?: string
  readonly fallback?: readonly string[]
}

const usageError = (message: string): never => {
  throw new Error(`${message}\n${USAGE}`)
}

export function parseArguments(text: string): SetupArguments {
  const tokens = text.trim().split(/\s+/u).filter((token) => token.length > 0)
  let mode: "preview" | "apply" = "preview"
  let explicitMode: "preview" | "apply" | undefined
  let scope: "global" | "project" = "global"
  let explicitScope: "global" | "project" | undefined
  let candidates = false
  let pinned = false
  let overwrite = false
  let fallbackHeuristic = false
  let provider: string | undefined
  let small: string | undefined
  let medium: string | undefined
  let strong: string | undefined
  let councilSynthesizer: string | undefined
  let council: readonly string[] | undefined
  let fallback: readonly string[] | undefined
  const roles: Record<string, { readonly model?: string; readonly tier?: TierName }> = {}
  const tasks: Record<string, SetupTaskArguments> = {}

  const setMode = (next: "preview" | "apply") => {
    if (explicitMode !== undefined && explicitMode !== next)
      usageError(`Conflicting modes: ${explicitMode} and ${next}`)
    explicitMode = next
    mode = next
  }
  const setScope = (next: "global" | "project") => {
    if (explicitScope !== undefined && explicitScope !== next)
      usageError("--global and --project cannot be combined")
    explicitScope = next
    scope = next
  }
  const scalar = (name: string, current: string | undefined, value: string) => {
    if (current !== undefined && current !== value) usageError(`Conflicting values for ${name}`)
    if (value.length === 0) usageError(`Missing value for ${name}`)
    return value
  }
  const list = (name: string, value: string) => {
    const items = value.split(",").map((item) => item.trim())
    if (items.length === 0 || items.some((item) => item.length === 0))
      usageError(`Invalid value for ${name}: expected comma-separated model references`)
    return items
  }

  for (let index = 0; index < tokens.length; index++) {
    let token = tokens[index]!
    let inline: string | undefined
    if (token.startsWith("--") && token.includes("=")) {
      const separator = token.indexOf("=")
      inline = token.slice(separator + 1)
      token = token.slice(0, separator)
    }
    const takeValue = () => {
      if (inline !== undefined) return inline
      const next = tokens[++index]
      if (next === undefined || next.startsWith("--")) usageError(`Missing value for ${token}`)
      return next
    }
    const noValue = () => {
      if (inline !== undefined) usageError(`Option ${token} does not take a value`)
    }

    if (token === "apply" || token === "preview") {
      setMode(token)
      continue
    }
    if (token === "project") {
      setScope("project")
      continue
    }
    if (token === "candidates") {
      candidates = true
      continue
    }
    if (token === "pinned") {
      pinned = true
      continue
    }
    if (token === "--candidates") {
      noValue()
      candidates = true
      continue
    }
    if (token === "--pinned") {
      noValue()
      pinned = true
      continue
    }
    if (token === "--overwrite") {
      noValue()
      overwrite = true
      continue
    }
    if (token === "--fallback-heuristic") {
      noValue()
      fallbackHeuristic = true
      continue
    }
    if (token === "--global") {
      noValue()
      setScope("global")
      continue
    }
    if (token === "--project") {
      noValue()
      setScope("project")
      continue
    }
    if (token === "--provider") {
      provider = scalar("--provider", provider, takeValue())
      continue
    }
    if (token === "--small") {
      small = scalar("--small", small, takeValue())
      continue
    }
    if (token === "--medium") {
      medium = scalar("--medium", medium, takeValue())
      continue
    }
    if (token === "--strong") {
      strong = scalar("--strong", strong, takeValue())
      continue
    }
    if (token === "--council") {
      const parsed = list("--council", takeValue())
      if (council !== undefined && JSON.stringify(council) !== JSON.stringify(parsed))
        usageError("Conflicting values for --council")
      council = parsed
      continue
    }
    if (token === "--fallback") {
      const parsed = list("--fallback", takeValue())
      if (fallback !== undefined && JSON.stringify(fallback) !== JSON.stringify(parsed))
        usageError("Conflicting values for --fallback")
      fallback = parsed
      continue
    }
    if (token === "--council-synthesizer") {
      councilSynthesizer = scalar("--council-synthesizer", councilSynthesizer, takeValue())
      continue
    }
    if (token === "--role") {
      const raw = takeValue()
      const separator = raw.indexOf("=")
      if (separator <= 0 || separator === raw.length - 1)
        usageError("Invalid --role value: expected role=<ref|tier>")
      const role = raw.slice(0, separator)
      const value = raw.slice(separator + 1)
      if (role.length === 0 || value.length === 0)
        usageError("Invalid --role value: expected role=<ref|tier>")
      const tier = value.startsWith("@") ? value.slice(1) : value
      const assignment = (TIERS as readonly string[]).includes(tier)
        ? { tier: tier as TierName }
        : { model: value }
      const existing = roles[role]
      if (existing !== undefined && JSON.stringify(existing) !== JSON.stringify(assignment))
        usageError(`Conflicting --role values for "${role}"`)
      roles[role] = assignment
      continue
    }
    if (token === "--task") {
      const raw = takeValue()
      const separator = raw.indexOf("=")
      if (separator <= 0 || separator === raw.length - 1)
        usageError("Invalid --task value: expected name=<agent|tier|ref[:verify=...]>")
      const name = raw.slice(0, separator)
      const assignment: {
        agent?: string
        tier?: TierName
        model?: string
        verify?: (typeof VERIFICATIONS)[number]
      } = {}
      for (const segment of raw.slice(separator + 1).split(":")) {
        if (segment.length === 0) usageError(`Invalid --task value for "${name}"`)
        if (segment.startsWith("verify=")) {
          const verify = segment.slice("verify=".length)
          if (!(VERIFICATIONS as readonly string[]).includes(verify))
            usageError(`Invalid --task verification "${verify}": expected off, typecheck, task, or integration`)
          if (assignment.verify !== undefined && assignment.verify !== verify)
            usageError(`Conflicting verify values for task "${name}"`)
          assignment.verify = verify as (typeof VERIFICATIONS)[number]
          continue
        }
        if (segment.startsWith("agent=")) {
          const agent = segment.slice("agent=".length)
          if (agent.length === 0) usageError(`Invalid --task agent for "${name}"`)
          if (assignment.agent !== undefined && assignment.agent !== agent)
            usageError(`Conflicting agent values for task "${name}"`)
          assignment.agent = agent
          continue
        }
        if (segment.startsWith("tier=")) {
          const tier = segment.slice("tier=".length)
          if (!(TIERS as readonly string[]).includes(tier))
            usageError(`Invalid --task tier "${tier}": expected small, medium, or strong`)
          if (assignment.tier !== undefined && assignment.tier !== tier)
            usageError(`Conflicting tier values for task "${name}"`)
          assignment.tier = tier as TierName
          continue
        }
        if (segment.startsWith("model=") || segment.startsWith("ref=")) {
          const value = segment.slice(segment.indexOf("=") + 1)
          if (value.length === 0) usageError(`Invalid --task model for "${name}"`)
          if (assignment.model !== undefined && assignment.model !== value)
            usageError(`Conflicting model values for task "${name}"`)
          assignment.model = value
          continue
        }
        if (segment.startsWith("@")) {
          const tier = segment.slice(1)
          if ((TIERS as readonly string[]).includes(tier)) {
            if (assignment.tier !== undefined && assignment.tier !== tier)
              usageError(`Conflicting tier values for task "${name}"`)
            assignment.tier = tier as TierName
            continue
          }
        }
        if ((TIERS as readonly string[]).includes(segment)) {
          if (assignment.tier !== undefined && assignment.tier !== segment)
            usageError(`Conflicting tier values for task "${name}"`)
          assignment.tier = segment as TierName
          continue
        }
        if (segment.includes("/") || segment.includes("#")) {
          if (assignment.model !== undefined && assignment.model !== segment)
            usageError(`Conflicting model values for task "${name}"`)
          assignment.model = segment
          continue
        }
        if (assignment.agent !== undefined && assignment.agent !== segment)
          usageError(`Conflicting agent values for task "${name}"`)
        assignment.agent = segment
      }
      const existing = tasks[name]
      const sameTask =
        existing !== undefined &&
        existing.agent === assignment.agent &&
        existing.tier === assignment.tier &&
        existing.model === assignment.model &&
        existing.verify === assignment.verify
      if (existing !== undefined && !sameTask)
        usageError(`Conflicting --task values for "${name}"`)
      tasks[name] = assignment
      continue
    }
    if (token.startsWith("--")) usageError(`Unknown /setup option: ${token}`)
    usageError(`Unknown /setup argument: ${token}`)
  }

  return {
    mode,
    scope,
    candidates,
    pinned,
    overwrite,
    fallbackHeuristic,
    ...(provider === undefined ? {} : { provider }),
    ...(small === undefined ? {} : { small }),
    ...(medium === undefined ? {} : { medium }),
    ...(strong === undefined ? {} : { strong }),
    roles,
    tasks,
    ...(council === undefined ? {} : { council }),
    ...(councilSynthesizer === undefined ? {} : { councilSynthesizer }),
    ...(fallback === undefined ? {} : { fallback }),
  }
}

export const parse = parseArguments

export interface SetupReport {
  readonly scope: "global" | "project"
  readonly path: string
  readonly result: PlanPatchResult
}

export type ApplyOutcome =
  | { readonly kind: "preview"; readonly report?: SetupReport }
  | {
      readonly kind: "applied"
      readonly scope: "global" | "project"
      readonly path?: string
      readonly restart?: readonly Flag.Key[]
      readonly schema?: string | null
      readonly report?: SetupReport
    }
  | {
      readonly kind: "failed"
      readonly reason: "no_usable_model" | "update_unavailable" | "validation"
      readonly message?: string
      readonly diagnostics?: readonly PlanDiagnostic[]
      readonly report?: SetupReport
    }

const ref = (model: Available) => `${model.providerID}/${model.id}`

const restartLabel = (key: Flag.Key) => {
  if (key === "agent_roster") return "agent roster"
  return key
}

function outcomeMessage(outcome: ApplyOutcome) {
  if (outcome.kind === "preview")
    return "Preview only. Run `/setup apply` to write this configuration, `/setup apply --project` for the project document, or add `--candidates` to also write ordered candidate model lists with a selection mode."
  if (outcome.kind === "failed") {
    if (outcome.reason === "no_usable_model")
      return "Nothing was applied because no usable model was found."
    if (outcome.reason === "update_unavailable")
      return "The configuration could not be updated because configuration updates are unavailable."
    return outcome.message ?? "Setup was not applied because validation failed."
  }
  const merged =
    outcome.path === undefined
      ? `Merged into the ${outcome.scope} configuration document.`
      : `Merged into the ${outcome.scope} configuration document at ${outcome.path}.`
  const restart = (outcome.restart ?? []).filter((key) =>
    (Orchestration.RESTART_FLAGS as readonly string[]).includes(key),
  )
  if (restart.length === 0) return merged
  return `${merged}\n\nRestart theiacode to activate the ${restart.map(restartLabel).join("/")} for newly enabled flags: ${restart.join(", ")}.`
}

const keyList = (keys: readonly string[]) => (keys.length === 0 ? "(none)" : keys.join(", "))

function effectiveLines(result: PlanPatchResult): string[] {
  const lines: string[] = []
  lines.push("Effective tiers:")
  for (const tier of TIERS)
    lines.push(`- \`${tier}\` → ${result.effective.tiers[tier] === undefined ? "unset" : `\`${result.effective.tiers[tier]}\``}`)
  lines.push("Effective agents:")
  const agentEntries = Object.entries(result.effective.agents).toSorted(([left], [right]) => left.localeCompare(right))
  if (agentEntries.length === 0) lines.push("- none")
  for (const [id, agent] of agentEntries) {
    const parts = [
      ...(agent.model === undefined ? [] : [`model \`${agent.model}\``]),
      ...(agent.tier === undefined ? [] : [`tier \`${agent.tier}\``]),
      ...(agent.models === undefined ? [] : [`models ${agent.models.map((model) => `\`${model}\``).join(", ")}`]),
      ...(agent.selection === undefined ? [] : [`selection \`${agent.selection}\``]),
    ]
    lines.push(`- \`${id}\`: ${parts.length === 0 ? "configured" : parts.join(", ")}`)
  }
  lines.push("Effective task profiles:")
  const taskEntries = Object.entries(result.effective.tasks).toSorted(([left], [right]) => left.localeCompare(right))
  if (taskEntries.length === 0) lines.push("- none")
  for (const [name, task] of taskEntries) {
    const parts = [
      ...(task.agent === undefined ? [] : [`agent \`${task.agent}\``]),
      ...(task.tier === undefined ? [] : [`tier \`${task.tier}\``]),
      ...(task.model === undefined ? [] : [`model \`${task.model}\``]),
      ...(task.rank === undefined ? [] : [`rank ${task.rank}`]),
      ...(task.verify === undefined ? [] : [`verify \`${task.verify}\``]),
    ]
    lines.push(`- \`${name}\`: ${parts.length === 0 ? "inherited defaults" : parts.join(", ")}`)
  }
  lines.push("Effective council:")
  if (result.effective.council === undefined || result.effective.council.models.length === 0) {
    lines.push("- not configured")
    if (result.effective.council?.synthesizer !== undefined)
      lines.push(`- synthesizer \`${result.effective.council.synthesizer}\``)
  } else {
    lines.push(`- models: ${result.effective.council.models.map((model) => `\`${model}\``).join(", ")}`)
    if (result.effective.council.synthesizer !== undefined)
      lines.push(`- synthesizer: \`${result.effective.council.synthesizer}\``)
  }
  lines.push("Effective fallback:", result.effective.fallback.length === 0 ? "- none" : `- ${result.effective.fallback.map((model) => `\`${model}\``).join(", ")}`)
  return lines
}

export function render(plan: Plan, available: readonly Available[], outcome: ApplyOutcome) {
  const report = outcome.report
  const result = report?.result
  const mapping = (
    [
      ["small", plan.small],
      ["medium", plan.medium],
      ["strong", plan.strong],
    ] as const
  ).flatMap(([tier, model]) => (model === undefined ? [] : [`\`${tier}\` → \`${ref(model)}\``]))
  const summary =
    result !== undefined
      ? result.summary
      : mapping.length > 0
        ? `Tier mappings: ${mapping.join(", ")}.`
        : "This installation reports no usable models, so the configuration below sets no model tiers."
  const candidateNote =
    result === undefined && plan.candidates && plan.candidateModels.length > 0
      ? ` Candidate model lists (${plan.candidateModels.map((model) => `\`${model}\``).join(", ")}): cheap roles use \`ordered\` and main roles use \`primary\` selection.`
      : ""
  const patch =
    result?.patch ?? Orchestration.starterConfig(plan, outcome.kind === "applied" ? outcome.schema : undefined)
  const lines = [
    "## Setup",
    "",
    `${summary}${candidateNote}`,
    "",
  ]
  if (report !== undefined) {
    lines.push(`Target scope: ${report.scope}`, `Configuration file: ${report.path}`, "")
  }
  if (result === undefined) {
    const picked = new Set(
      [plan.small, plan.medium, plan.strong].flatMap((model) =>
        model === undefined ? [] : [`${model.providerID}/${model.id}`],
      ),
    )
    if (picked.size < 2) {
      lines.push(
        "Warnings:",
        "- Skipped council configuration: fewer than 2 distinct available models are available.",
        "",
      )
    }
  }
  if (result !== undefined) {
    if (result.warnings.length > 0) {
      lines.push("Warnings:")
      for (const warning of result.warnings) lines.push(`- ${warning}`)
      lines.push("")
    }
    lines.push(
      `Added keys: ${keyList(result.keys.added)}`,
      `Changed keys: ${keyList(result.keys.changed)}`,
      `Preserved keys: ${keyList(result.keys.preserved)}`,
      "",
      ...effectiveLines(result),
      "",
    )
  }
  lines.push(outcomeMessage(outcome))
  const diagnostics = result?.diagnostics ?? (outcome.kind === "failed" ? outcome.diagnostics : undefined) ?? []
  if (diagnostics.length > 0) {
    lines.push("", "Diagnostics:")
    for (const diagnostic of diagnostics) lines.push(`- ${diagnostic.message}`)
  }
  lines.push(
    "",
    "Workspace isolation is opt-in: set `orchestration.scheduler.isolation` to `auto`, `worktree`, or `jj` with the `agent_workspaces` flag enabled, and add `workspace_setup` commands to prepare dependencies in isolated workspaces.",
    "",
    "```json",
    JSON.stringify(patch, null, 2),
    "```",
    "",
    `${available.length} model${available.length === 1 ? "" : "s"} available.`,
  )
  if (plan.small === undefined) lines.push("", "Connect a provider with `theiacode auth login`, then run `/setup` again.")
  const validationOk = outcome.kind === "failed" ? false : (result?.validation.ok ?? true)
  lines.push("", `Validation: ${validationOk ? "passed" : "failed"}`)
  if (result !== undefined && result.validation.messages.length > 0)
    for (const message of result.validation.messages) lines.push(`- ${message}`)
  lines.push(
    "",
    "Next steps:",
    "- Run `/check` to validate the configuration references, flags, and conflicts without live requests.",
    "- Run `/check --live` to probe each configured model.",
    "- Run `/ulw <instruction>` to start an orchestrated task graph.",
    "- Run `/orchestration` to review or edit tiers, agents, task profiles, council, and fallback.",
  )
  return lines.join("\n")
}

const targetPath = (
  scope: "global" | "project",
  entries: readonly { readonly type: string; readonly path?: string | undefined }[],
  globalConfig: string,
  projectDirectory: string,
  projectDirectoryDefault: string = projectDirectory,
) => {
  if (scope === "project") {
    const existing = entries.findLast(
      (entry) =>
        entry.type === "document" &&
        entry.path !== undefined &&
        ConfigDiscovery.names.includes(path.basename(entry.path)) &&
        (entry.path === projectDirectory || entry.path.startsWith(`${projectDirectory}${path.sep}`)) &&
        entry.path !== globalConfig &&
        !entry.path.startsWith(`${globalConfig}${path.sep}`),
    )
    return existing?.path === undefined ? path.join(projectDirectoryDefault, "theiacode.jsonc") : existing.path
  }
  const existing = entries.findLast(
    (entry) =>
      entry.type === "document" &&
      entry.path !== undefined &&
      path.dirname(entry.path) === globalConfig &&
      ConfigDiscovery.names.includes(path.basename(entry.path)),
  )
  return existing?.path === undefined ? path.join(globalConfig, "theiacode.jsonc") : existing.path
}

export const Plugin = define({
  id: "opencode.setup",
  effect: Effect.fn("SetupPlugin")(function* (ctx) {
    const flags = yield* Flag.Service
    const models = yield* Model.Service
    const configService = yield* Config.Service
    const location = yield* Location.Service
    const global = Option.getOrUndefined(yield* Effect.serviceOption(Global.Service))
    yield* ctx.command.transform((editor) => {
      editor.add({
        name: "setup",
        description,
        execute: (input) =>
          Effect.gen(function* () {
            const args = yield* Effect.try({
              try: () => parseArguments(input.prompt.text),
              catch: (error) => (error instanceof Error ? error : new Error(String(error))),
            })
            const rawModels = yield* models.available()
            const available = rawModels.map(Orchestration.toAvailable)
            const entries = yield* configService.entries()
            const providerID = args.provider ?? Config.latest(entries, "model")?.providerID
            const result = Orchestration.planPatch({
              entries,
              models: rawModels,
              ...(providerID === undefined ? {} : { providerID }),
              selections: {
                ...(args.small === undefined ? {} : { small: args.small }),
                ...(args.medium === undefined ? {} : { medium: args.medium }),
                ...(args.strong === undefined ? {} : { strong: args.strong }),
              },
              roles: args.roles,
              tasks: args.tasks,
              ...(args.council === undefined ? {} : { council: args.council }),
              ...(args.councilSynthesizer === undefined ? {} : { councilSynthesizer: args.councilSynthesizer }),
              ...(args.fallback === undefined ? {} : { fallback: args.fallback }),
              candidates: args.candidates,
              pinned: args.pinned,
              overwrite: args.overwrite,
              fallbackHeuristic: args.fallbackHeuristic,
            })
            const report: SetupReport = {
              scope: args.scope,
              path: targetPath(
                args.scope,
                entries as readonly { readonly type: string; readonly path?: string | undefined }[],
                global?.config ?? path.join("~", ".config", "opencode"),
                String(location.project.directory ?? location.directory),
                String(location.directory),
              ),
              result,
            }
            const starter = Orchestration.plan(available, providerID, args.pinned, args.candidates)
            const hasNoUsableModel = available.length === 0 || Orchestration.usable(available).length === 0
            const selectionDiagnostics = result.diagnostics.filter((diagnostic) => diagnostic.code !== "no-usable-model")
            const outcome = yield* Effect.gen(function* () {
              if (selectionDiagnostics.length > 0 && !args.fallbackHeuristic)
                return {
                  kind: "failed",
                  reason: "validation",
                  message: `Setup was not applied because validation failed: ${selectionDiagnostics.map((diagnostic) => diagnostic.message).join(" ")}`,
                  diagnostics: selectionDiagnostics,
                  report,
                } as const
              if (args.mode === "preview") return { kind: "preview", report } as const
              if (hasNoUsableModel) return { kind: "failed", reason: "no_usable_model", report } as const
              const update = configService.update
              if (update === undefined) return { kind: "failed", reason: "update_unavailable", report } as const
              const existingRoster = Config.latest(entries, "experimental")?.agent_roster === true
              const restart = yield* Effect.map(flags.enabled("agent_roster"), (enabled) =>
                result.patch.experimental?.agent_roster === true && !existingRoster && !enabled
                  ? (["agent_roster"] as const)
                  : ([] as const),
              )
              const schema = result.patch.$schema === undefined ? null : result.patch.$schema
              yield* update(result.patch, { scope: args.scope })
              return {
                kind: "applied",
                scope: args.scope,
                path: report.path,
                restart,
                schema,
                report,
              } as const
            })
            yield* ctx.session.synthetic({
              sessionID: input.sessionID,
              id: SessionMessage.ID.make(`msg_setup_${input.sessionID}_${Date.now()}`),
              text: render(starter, available, outcome),
              description: "Setup",
              metadata: { source: "command" },
              resume: false,
            })
          }).pipe(Effect.asVoid),
      })
    })
  }),
})
