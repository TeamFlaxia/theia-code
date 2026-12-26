export * as VerifyPlugin from "./verify.js"

import { define } from "@opencode/plugin/effect/plugin"
import { SessionMessage } from "@opencode/schema/session-message"
import type { Session } from "@opencode/schema/session"
import { TaskGraph } from "@opencode/schema/task-graph"
import { Effect } from "effect"
import fs from "node:fs/promises"
import path from "path"
import { bunCommand } from "../bun.js"
import { Location } from "../location.js"
import { run } from "../test-run.js"

const description = "run the affected tests and the nearest package typecheck, then report both"
const MAX_OUTPUT = 4_000

const clip = (text: string) => (text.length <= MAX_OUTPUT ? text : `…\n${text.slice(-MAX_OUTPUT)}`)

export type CheckStatus = "passed" | "failed" | "skipped"
export type TestStatus = "passed" | "failed" | "no_tests"

export function report(input: {
  readonly tests: TestStatus
  readonly typecheck: CheckStatus
  readonly output?: string
}) {
  const lines = [
    "## Verify",
    `tests: ${input.tests === "no_tests" ? "no tests" : input.tests}`,
    `typecheck: ${input.typecheck}`,
  ]
  if (input.output) lines.push("", "```", input.output, "```")
  return lines.join("\n")
}

/** Combines a finished subprocess into a check result. Kept pure so the report shape is testable without spawning. */
export function combine(stdout: string, stderr: string, exitCode: number) {
  const output = [stdout, stderr].filter((part) => part.trim().length > 0).join("\n").trim()
  return {
    status: exitCode === 0 ? ("passed" as const) : ("failed" as const),
    output: clip(output),
  }
}

function hasTypecheckScript(pkg: unknown) {
  if (typeof pkg !== "object" || pkg === null || !("scripts" in pkg)) return false
  const scripts = pkg.scripts
  return (
    typeof scripts === "object" && scripts !== null && "typecheck" in scripts && typeof scripts.typecheck === "string"
  )
}

export const findTypecheckDirectory = (directory: string) =>
  Effect.promise(async () => {
    let current = path.resolve(directory)
    for (;;) {
      const file = Bun.file(path.join(current, "package.json"))
      if (await file.exists()) {
        const pkg: unknown = await file.json().catch(() => undefined)
        return hasTypecheckScript(pkg) ? current : undefined
      }
      const parent = path.dirname(current)
      if (parent === current) return undefined
      current = parent
    }
  })

export interface VerificationScope {
  readonly directories: ReadonlyArray<string>
  readonly detail?: string
}

const withinDirectory = (base: string, target: string) => {
  const relative = path.relative(base, target)
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative))
}

const nearestPackage = async (target: string, base: string) => {
  const stat = await fs.stat(target).catch(() => undefined)
  let current = stat?.isDirectory() === false ? path.dirname(target) : target
  if (!withinDirectory(base, current)) current = base
  for (;;) {
    if (await Bun.file(path.join(current, "package.json")).exists()) return current
    if (current === base) return undefined
    const parent = path.dirname(current)
    if (parent === current || !withinDirectory(base, parent)) return undefined
    current = parent
  }
}

const uniqueSorted = (values: ReadonlyArray<string>) => [...new Set(values)].sort()

/**
 * Resolves each relative task path to its nearest package directory under `directory`. Existing file paths start at
 * their containing directory; existing directory paths start at the directory itself. Returns sorted, unique package
 * directories, excludes the repository root when scoped packages exist, and falls back to `directory` with a clear
 * explanatory detail when no scoped package matches.
 */
export const resolveVerificationDirectories = (
  directory: string,
  paths: ReadonlyArray<string> | undefined,
): Effect.Effect<VerificationScope> =>
  Effect.promise(async () => {
    const base = path.resolve(directory)
    const hints = paths ?? []
    if (hints.length === 0)
      return {
        directories: [base],
        detail: `Fallback to repository directory ${base}: no task paths were declared.`,
      }
    const packages = new Set<string>()
    const rootMatches: string[] = []
    const unresolved: string[] = []
    for (const raw of hints) {
      const normalized = TaskGraph.normalizePath(raw)
      const target = normalized === undefined ? undefined : path.resolve(base, normalized)
      if (normalized === undefined || target === undefined || !withinDirectory(base, target)) {
        unresolved.push(raw)
        continue
      }
      const found = await nearestPackage(target, base)
      if (found === undefined) unresolved.push(normalized)
      else if (found === base) rootMatches.push(normalized)
      else packages.add(found)
    }
    if (packages.size === 0) {
      const reason =
        rootMatches.length > 0
          ? `task paths only matched the repository root (${uniqueSorted(rootMatches).join(", ")})`
          : `task paths did not match a package under ${base} (${uniqueSorted(unresolved).join(", ")})`
      return {
        directories: [base],
        detail: `Fallback to repository directory ${base}: ${reason}.`,
      }
    }
    const ignored = [
      ...rootMatches.map((item) => `${item} (repository root)`),
      ...unresolved.map((item) => `${item} (no package)`),
    ]
    return {
      directories: [...packages].sort(),
      ...(ignored.length === 0
        ? {}
        : { detail: `Ignored paths outside scoped packages: ${uniqueSorted(ignored).join(", ")}.` }),
    }
  })

const TYPECHECK_TIMEOUT_MS = 120_000

export const typecheck = (directory: string, timeoutMs = TYPECHECK_TIMEOUT_MS) =>
  Effect.promise(async () => {
    const spawnCommand = bunCommand(["run", "typecheck"])
    if (spawnCommand === undefined)
      return {
        status: "failed" as const,
        output: "bun was not found in PATH; cannot run typecheck.",
      }
    const child = Bun.spawn(spawnCommand, {
      cwd: directory,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      // A hung typecheck must not hold the command open forever; the timeout kills it and reports a failure.
      signal: AbortSignal.timeout(timeoutMs),
    })
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    if (child.signalCode !== null)
      return {
        status: "failed" as const,
        output: clip(
          `${[stdout, stderr].filter((part) => part.trim().length > 0).join("\n")}\n` +
            `typecheck timed out after ${timeoutMs / 1000}s`,
        ),
      }
    return combine(stdout, stderr, exitCode)
  })

export interface Checks {
  readonly tests: (directory: string) => Effect.Effect<{ readonly status: TestStatus }>
  readonly findTypecheckDirectory: (directory: string) => Effect.Effect<string | undefined>
  readonly typecheck: (directory: string) => Effect.Effect<{ readonly status: CheckStatus; readonly output: string }>
}

/**
 * Runs both checks and formats the report. The checks are injected so the command's flow is tested without
 * spawning tests or a typecheck.
 */
export const verify = (checks: Checks, directory: string) =>
  Effect.gen(function* () {
    const tests = yield* checks.tests(directory)
    const typecheckDirectory = yield* checks.findTypecheckDirectory(directory)
    const check = typecheckDirectory
      ? yield* checks.typecheck(typecheckDirectory)
      : { status: "skipped" as const, output: "" }
    return report({ tests: tests.status, typecheck: check.status, output: check.output })
  })

const real: Checks = { tests: run, findTypecheckDirectory, typecheck }

/**
 * Builds the command with injected checks and a report sink, so the execute body is tested without spawning tests
 * or a typecheck.
 */
export const command = (
  checks: Checks,
  directory: string,
  post: (sessionID: Session.ID, text: string) => Effect.Effect<void, unknown>,
) => ({
  name: "verify",
  description,
  execute: (input: { readonly sessionID: Session.ID }) =>
    Effect.gen(function* () {
      const text = yield* verify(checks, directory)
      yield* post(input.sessionID, text)
    }).pipe(Effect.asVoid),
})

export const Plugin = define({
  id: "opencode.verify",
  effect: Effect.fn("VerifyPlugin")(function* (ctx) {
    // Commands run outside the plugin's service scope, so capture what execute needs at construction.
    const location = yield* Location.Service
    const post = (sessionID: Session.ID, text: string) =>
      ctx.session
        .synthetic({
          sessionID,
          id: SessionMessage.ID.make(`msg_verify_${sessionID}_${Date.now()}`),
          text,
          description: "Verify results",
          metadata: { source: "command" },
          resume: false,
        })
        .pipe(Effect.asVoid)
    yield* ctx.command.transform((editor) => {
      editor.add(command(real, location.project.directory, post))
    })
  }),
})
