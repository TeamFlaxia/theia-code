const shortFlags = ["--help", "-h", "--version", "-v"] as const

/**
 * Help, version, and shell-completion actions are handled by the command parser before any handler runs, so they do
 * not need the plugin runtime, profiling listeners, logging, or command services.
 */
export function isShortInvocation(args: ReadonlyArray<string>) {
  for (const arg of args) {
    if (arg === "--") return false
    if (shortFlags.some((flag) => flag === arg)) return true
    if (arg === "--completions" || arg.startsWith("--completions=")) return true
  }
  return false
}
