import type { ExperimentalConfigUpdateInput, ModelInfo, ModelRef } from "@opencode/client"

export type ConfigPatch = Omit<ExperimentalConfigUpdateInput, "location" | "scope">

export const TIERS = ["inherit", "small", "medium", "strong"] as const
export type TierChoice = (typeof TIERS)[number]
export type TierName = "small" | "medium" | "strong"

export const VERIFIES = ["off", "typecheck", "task", "integration"] as const
export type VerifyName = (typeof VERIFIES)[number]

export const ISOLATIONS = ["none", "auto", "worktree", "jj"] as const
export type IsolationName = (typeof ISOLATIONS)[number]

export type Selection = "ordered" | "primary"

export function refOf(ref: ModelRef | null | undefined): string | undefined {
  if (!ref) return undefined
  return `${ref.providerID}/${ref.id}${ref.variant ? `#${ref.variant}` : ""}`
}

export function modelRef(model: ModelInfo) {
  return `${model.providerID}/${model.id}`
}

export function usableModels(models: readonly ModelInfo[]) {
  const usable = models.filter((model) => {
    if (model.status === "deprecated") return false
    if (model.capabilities.tools === false) return false
    const input = model.capabilities.input
    const output = model.capabilities.output
    return (
      (input.length === 0 || input.some((type) => type.startsWith("text"))) &&
      (output.length === 0 || output.some((type) => type.startsWith("text")))
    )
  })
  const active = usable.filter((model) => (model.status ?? "active") === "active")
  return active.length > 0 ? active : usable
}

/** Config patch for one agent's tier. Inherit deletes the field so the agent falls back to its provider. */
export function tierPatch(id: string, tier: TierChoice): ConfigPatch {
  return { agents: { [id]: { tier: tier === "inherit" ? null : tier } } }
}

export function agentModelPatch(id: string, model: string | null): ConfigPatch {
  return { agents: { [id]: { model } } }
}

export function agentModelsPatch(
  id: string,
  models: readonly string[] | null,
  selection?: Selection | null,
): ConfigPatch {
  return {
    agents: {
      [id]: {
        models: models === null || models.length === 0 ? null : [...models],
        ...(selection === undefined ? {} : { selection }),
      },
    },
  }
}

export function agentSelectionPatch(id: string, selection: Selection | null): ConfigPatch {
  return { agents: { [id]: { selection } } }
}

export function presetActivePatch(name: string | null): ConfigPatch {
  return { preset: name }
}

export function presetDeletePatch(name: string): ConfigPatch {
  return { presets: { [name]: null } }
}

export function presetCreatePatch(name: string): ConfigPatch {
  return { presets: { [name]: {} } }
}

export function presetChoicePatch(
  name: string,
  agent: string,
  choice: { model?: string | null; tier?: TierName | null } | null,
): ConfigPatch {
  return { presets: { [name]: { [agent]: choice } } }
}

export function taskPatch(
  name: string,
  fields: {
    agent?: string | null
    tier?: TierName | null
    verify?: VerifyName | null
    model?: string | null
    rank?: number | null
  },
): ConfigPatch {
  return { orchestration: { tasks: { [name]: fields } } }
}

export function taskDeletePatch(name: string): ConfigPatch {
  return { orchestration: { tasks: { [name]: null } } }
}

export function schedulerPatch(fields: {
  isolation?: IsolationName | null
  max_concurrent?: number | null
  verification?: VerifyName | null
}): ConfigPatch {
  return { orchestration: { scheduler: fields } }
}

export function fallbackPatch(refs: readonly string[]): ConfigPatch {
  return { fallback: refs.length === 0 ? null : [...refs] }
}

export function councilModelsPatch(models: readonly string[]): ConfigPatch {
  return { council: { models: models.length === 0 ? null : [...models] } }
}

export function councilSynthesizerPatch(synthesizer: string | null): ConfigPatch {
  return { council: { synthesizer } }
}
