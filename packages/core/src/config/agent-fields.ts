export * as ConfigAgentFields from "./agent-fields.js"

import { ConfigAgent } from "@opencode/schema/config/agent"

export type IssueReason = "legacy" | "unsupported"

export interface Issue {
  readonly field: string
  readonly reason: IssueReason
  readonly message: string
}

export interface Classification {
  readonly format: "legacy" | "native"
  readonly data: Record<string, unknown>
  readonly issues: readonly Issue[]
}

const legacyFields = new Set([
  "model",
  "variant",
  "temperature",
  "top_p",
  "prompt",
  "tools",
  "disable",
  "description",
  "mode",
  "hidden",
  "options",
  "color",
  "steps",
  "maxSteps",
  "permission",
])
const nativeFields = new Set(Object.keys(ConfigAgent.Info.fields))
const nativeOnlyFields = new Set([...nativeFields].filter((key) => !legacyFields.has(key)))
const legacyOnlyFields = new Set([...legacyFields].filter((key) => !nativeFields.has(key)))
// A separate variant is accepted by both formats and folded into model instead of selecting legacy migration.
const legacyTriggers = new Set([...legacyOnlyFields].filter((key) => key !== "variant"))
const legacyAliases: Readonly<Record<string, string>> = {
  permission: "permissions",
  tools: "permissions",
  maxSteps: "steps",
  prompt: "system",
  disable: "disabled",
  temperature: "request",
  top_p: "request",
  options: "request",
}

export function classify(
  input: Record<string, unknown>,
  agent: string,
  options?: { readonly markdown?: boolean; readonly legacyNamespace?: boolean },
): Classification {
  const markdown = options?.markdown === true
  const legacyNamespace = options?.legacyNamespace === true
  const keys = Object.keys(input)
  const conflicts = new Set(
    keys.filter((key) => {
      const target = legacyAliases[key]
      return target !== undefined && Object.hasOwn(input, target)
    }),
  )
  const allowed = (key: string) =>
    nativeFields.has(key) || legacyFields.has(key) || (markdown && key === "name")
  const model = input.model
  const nativeShape = model !== undefined && typeof model !== "string"
  const format: "legacy" | "native" =
    nativeShape ||
    conflicts.size > 0 ||
    keys.some((key) => nativeOnlyFields.has(key)) ||
    (!legacyNamespace && !keys.some((key) => legacyTriggers.has(key)))
      ? "native"
      : "legacy"
  const data: Record<string, unknown> = {}
  const issues: Issue[] = []
  for (const key of keys) {
    if (!allowed(key)) {
      issues.push(issue(agent, key, "unsupported"))
      continue
    }
    if (format === "native" && (conflicts.has(key) || legacyTriggers.has(key))) {
      issues.push(issue(agent, key, "legacy"))
      continue
    }
    data[key] = input[key]
  }
  return { format, data, issues }
}

function issue(agent: string, field: string, reason: IssueReason): Issue {
  return {
    field,
    reason,
    message:
      reason === "legacy"
        ? `ignored legacy agent field "${field}" for agent "${agent}" because native fields take precedence`
        : `ignored unsupported agent field "${field}" for agent "${agent}"`,
  }
}
