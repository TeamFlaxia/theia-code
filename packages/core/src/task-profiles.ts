export * as TaskProfiles from "./task-profiles.js"

import { ConfigOrchestration } from "@opencode/schema/config/orchestration"

/** Task profiles used when the user does not override them; built-in names cannot be removed, only overridden. */
export const BUILTIN_TASK_PROFILES: Readonly<Record<string, ConfigOrchestration.TaskProfile>> = {
  research: new ConfigOrchestration.TaskProfile({ agent: "explore", tier: "small" }),
  implement: new ConfigOrchestration.TaskProfile({ agent: "general", tier: "medium", verify: "task" }),
  review: new ConfigOrchestration.TaskProfile({ agent: "reviewer", tier: "strong", verify: "typecheck" }),
  docs: new ConfigOrchestration.TaskProfile({ agent: "general", tier: "small", verify: "off" }),
}

const definedFields = (profile: ConfigOrchestration.TaskProfile) => ({
  ...(profile.agent === undefined ? {} : { agent: profile.agent }),
  ...(profile.tier === undefined ? {} : { tier: profile.tier }),
  ...(profile.rank === undefined ? {} : { rank: profile.rank }),
  ...(profile.model === undefined ? {} : { model: profile.model }),
  ...(profile.verify === undefined ? {} : { verify: profile.verify }),
})

/**
 * Merges configured task profiles over the built-in defaults. A configured profile sharing a built-in name
 * overrides only the fields it sets; custom names are added unchanged.
 */
export function merge(
  configured: Readonly<Record<string, ConfigOrchestration.TaskProfile>> | undefined,
): Readonly<Record<string, ConfigOrchestration.TaskProfile>> {
  const result: Record<string, ConfigOrchestration.TaskProfile> = { ...BUILTIN_TASK_PROFILES }
  for (const [name, profile] of Object.entries(configured ?? {})) {
    const builtin = BUILTIN_TASK_PROFILES[name]
    result[name] =
      builtin === undefined
        ? profile
        : new ConfigOrchestration.TaskProfile({ ...definedFields(builtin), ...definedFields(profile) })
  }
  return result
}
