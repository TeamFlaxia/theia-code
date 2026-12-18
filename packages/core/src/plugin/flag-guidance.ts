export * as FlagGuidance from "./flag-guidance.js"

import { ConfigFlag } from "@opencode/schema/config/flag"
import { Flag } from "../flag.js"

/** Explains how to enable a feature flag in config or the environment. */
export function enableInstruction(key: Flag.Key) {
  return ConfigFlag.optInOnly.has(key)
    ? `Enable it with \`experimental.${key}: true\` in your config or \`OPENCODE_FLAGS=${key}\`. This flag is opt-in, so \`OPENCODE_FLAGS=all\` does not enable it and it must be named explicitly.`
    : `Enable it with \`experimental.${key}: true\` in your config or \`OPENCODE_FLAGS=${key}\`. \`OPENCODE_FLAGS=all\` also enables it in local and dev builds.`
}

/** Explains how to enable a feature flag when a command is disabled. */
export function disabled(key: Flag.Key, title: string, command: string) {
  return [
    `## ${title}`,
    "",
    `\`/${command}\` is disabled because the \`${key}\` feature flag is off.`,
    "",
    enableInstruction(key),
  ].join("\n")
}
