export * as VerifyPlugin from "./verify.js"

import { define } from "@opencode/plugin/effect/plugin"
import { SessionMessage } from "@opencode/schema/session-message"
import { Effect } from "effect"
import path from "path"
import { Flag } from "../flag.js"
import { Location } from "../location.js"
import { run } from "../tool/plugin/test-run-affected.js"

const description = "run the affected tests and the nearest package typecheck, then report both"
const MAX_OUTPUT = 4_000

const clip = (text: string) => (text.length <= MAX_OUTPUT ? text : `…\n${text.slice(-MAX_OUTPUT)}`)

export function report(input: {
  readonly tests: "passed" | "failed" | "no_tests"
  readonly typecheck: "passed" | "failed" | "skipped"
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

function hasTypecheckScript(pkg: unknown) {
  if (typeof pkg !== "object" || pkg === null || !("scripts" in pkg)) return false
  const scripts = pkg.scripts
  return (
    typeof scripts === "object" && scripts !== null && "typecheck" in scripts && typeof scripts.typecheck === "string"
  )
}

export const findTypecheckDirectory = (directory: string) =>
  Effect.promise(async () => {
    let current = directory
    for (;;) {
      const pkg: unknown = await Bun.file(path.join(current, "package.json"))
        .json()
        .catch(() => undefined)
      if (hasTypecheckScript(pkg)) return current
      const parent = path.dirname(current)
      if (parent === current) return undefined
      current = parent
    }
  })

const typecheck = (directory: string) =>
  Effect.promise(async () => {
    const child = Bun.spawn([process.execPath, "run", "typecheck"], {
      cwd: directory,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    })
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    const output = [stdout, stderr].filter((part) => part.trim().length > 0).join("\n").trim()
    return {
      status: exitCode === 0 ? ("passed" as const) : ("failed" as const),
      output: clip(output),
    }
  })

export const Plugin = define({
  id: "opencode.verify",
  effect: Effect.fn("VerifyPlugin")(function* (ctx) {
    if (!(yield* Flag.enabled("verify_command"))) return
    const location = yield* Location.Service
    yield* ctx.command.transform((editor) => {
      editor.add({
        name: "verify",
        description,
        execute: (input) =>
          Effect.gen(function* () {
            const directory = location.project.directory
            const tests = yield* run(directory)
            const typecheckDirectory = yield* findTypecheckDirectory(directory)
            const check = typecheckDirectory
              ? yield* typecheck(typecheckDirectory)
              : { status: "skipped" as const, output: "" }
            yield* ctx.session.synthetic({
              sessionID: input.sessionID,
              id: SessionMessage.ID.make(`msg_verify_${input.sessionID}_${Date.now()}`),
              text: report({ tests: tests.status, typecheck: check.status, output: check.output }),
              description: "Verify results",
              resume: false,
            })
          }).pipe(Effect.asVoid),
      })
    })
  }),
})
