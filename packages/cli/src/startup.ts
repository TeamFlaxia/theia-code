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

/**
 * A bare `--version` or `-v` only prints the embedded version, so it can skip loading Effect, the command graph, and
 * platform services entirely. Flags combined with other arguments keep the full parser's behavior.
 */
export function isVersionInvocation(args: ReadonlyArray<string>) {
  return args.length === 1 && (args[0] === "--version" || args[0] === "-v")
}
