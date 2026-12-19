import path from "node:path"

/** Returns the Bun CLI command, or undefined when this is a compiled executable and Bun is not on PATH. */
export const bunCommand = (
  args: readonly string[],
  runtimePath = process.execPath,
  which: (command: string) => string | null = Bun.which,
): string[] | undefined => {
  const runtime = path.basename(runtimePath, path.extname(runtimePath)).toLowerCase()
  if (runtime === "bun") return [runtimePath, ...args]
  const executable = which("bun")
  return executable === null ? undefined : [executable, ...args]
}
