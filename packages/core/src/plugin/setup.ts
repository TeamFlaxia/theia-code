export * as SetupPlugin from "./setup.js"

import { define } from "@opencode/plugin/effect/plugin"
import { SessionMessage } from "@opencode/schema/session-message"
import { Effect } from "effect"
import { Config } from "../config.js"
import { Flag } from "../flag.js"
import { Model } from "../model.js"
import { Orchestration } from "../orchestration.js"
import type { Available, Plan } from "../orchestration.js"
import { FlagGuidance } from "./flag-guidance.js"

export { plan, SCHEMA_URL, starterConfig } from "../orchestration.js"
export type { AgentChoice, Available, CandidateChoice, Plan } from "../orchestration.js"

const description =
  "preview a starter configuration that maps the small, medium, and strong model tiers to concrete models from those this installation can use. `/setup apply` writes it, `/setup apply project` writes the project document, and `--candidates` also writes ordered candidate model lists with an `ordered` or `primary` selection mode (`--pinned` is accepted for compatibility; tiers are always concrete)"

export type ApplyOutcome =
  | { readonly kind: "preview" }
  | {
      readonly kind: "applied"
      readonly scope: "global" | "project"
      readonly restart?: readonly Flag.Key[]
      readonly schema?: string | null
    }
  | { readonly kind: "failed"; readonly reason: "no_usable_model" | "update_unavailable" }

const ref = (model: Available) => `${model.providerID}/${model.id}`

const restartLabel = (key: Flag.Key) => {
  if (key === "task_scheduler") return "task scheduler"
  if (key === "agent_roster") return "agent roster"
  return key
}

function outcomeMessage(outcome: ApplyOutcome) {
  if (outcome.kind === "preview")
    return "Preview only. Run `/setup apply` to merge this into your global config, `/setup apply project` for the project document, or add `--candidates` to also write ordered candidate model lists with a selection mode."
  if (outcome.kind === "failed")
    return outcome.reason === "no_usable_model"
      ? "Nothing was applied because no usable model was found."
      : "The configuration could not be updated because configuration updates are unavailable."
  const merged = `Merged into the ${outcome.scope} configuration document.`
  const restart = outcome.restart ?? []
  if (restart.length === 0) return merged
  return `${merged}\n\nRestart theiacode to activate the ${restart.map(restartLabel).join("/")} for newly enabled flags: ${restart.join(", ")}.`
}

export function render(plan: Plan, available: readonly Available[], outcome: ApplyOutcome) {
  const mapping = (
    [
      ["small", plan.small],
      ["medium", plan.medium],
      ["strong", plan.strong],
    ] as const
  ).flatMap(([tier, model]) => (model === undefined ? [] : [`\`${tier}\` → \`${ref(model)}\``]))
  const summary =
    mapping.length > 0
      ? `Tier mappings: ${mapping.join(", ")}.`
      : "This installation reports no usable models, so the configuration below sets no model tiers."
  const candidateNote =
    plan.candidates && plan.candidateModels.length > 0
      ? ` Candidate model lists (${plan.candidateModels.map((model) => `\`${model}\``).join(", ")}): cheap roles use \`ordered\` and main roles use \`primary\` selection.`
      : ""
  const lines = [
    "## Setup",
    "",
    `${summary}${candidateNote}`,
    "",
    outcomeMessage(outcome),
    "",
    "Workspace isolation is opt-in: set `orchestration.scheduler.isolation` to `auto`, `worktree`, or `jj` with the `agent_workspaces` flag enabled, and add `workspace_setup` commands to prepare dependencies in isolated workspaces.",
    "",
    "```json",
    JSON.stringify(Orchestration.starterConfig(plan, outcome.kind === "applied" ? outcome.schema : undefined), null, 2),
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
    const flags = yield* Flag.Service
    const models = yield* Model.Service
    const configService = yield* Config.Service
    yield* ctx.command.transform((editor) => {
      editor.add({
        name: "setup",
        description,
        execute: (input) =>
          Effect.gen(function* () {
            if (!(yield* flags.enabled("setup_command"))) {
              yield* ctx.session.synthetic({
                sessionID: input.sessionID,
                id: SessionMessage.ID.make(`msg_setup_${input.sessionID}_${Date.now()}`),
                text: FlagGuidance.disabled("setup_command", "Setup", "setup"),
                description: "Setup",
                metadata: { source: "command" },
                resume: false,
              })
              return
            }
            const words = input.prompt.text.trim().toLowerCase().split(/\s+/u)
            const apply = words.includes("apply")
            const pinned = words.includes("--pinned") || words.includes("pinned")
            const candidates = words.includes("--candidates") || words.includes("candidates")
            const scope = words.includes("project") ? ("project" as const) : ("global" as const)
            const available = (yield* models.available()).map(Orchestration.toAvailable)
            const entries = yield* configService.entries()
            const providerID = Config.latest(entries, "model")?.providerID
            const starter = Orchestration.plan(available, providerID, pinned, candidates)
            const outcome = yield* Effect.gen(function* () {
              if (!apply) return { kind: "preview" } as const
              if (starter.small === undefined) return { kind: "failed", reason: "no_usable_model" } as const
              const update = configService.update
              if (update === undefined) return { kind: "failed", reason: "update_unavailable" } as const
              const restart = yield* Effect.forEach(Orchestration.RESTART_FLAGS, (key) =>
                Effect.map(flags.enabled(key), (enabled) => (enabled ? undefined : key)),
              ).pipe(
                Effect.map((keys) =>
                  keys.filter((key): key is (typeof Orchestration.RESTART_FLAGS)[number] => key !== undefined),
                ),
              )
              const existingSchema = Config.latest(entries, "$schema")
              const schema = existingSchema === undefined ? Orchestration.SCHEMA_URL : null
              yield* update(Orchestration.starterConfig(starter, schema), { scope })
              return { kind: "applied", scope, restart, schema } as const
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
