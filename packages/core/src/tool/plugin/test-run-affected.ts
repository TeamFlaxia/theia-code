export * as TestRunAffectedTool from "./test-run-affected.js"

import { ToolFailure } from "@opencode/ai/effect"
import type { Context } from "@opencode/plugin/effect/plugin"
import { Clock, Effect, Option, Schema } from "effect"
import { bunCommand } from "../../bun.js"
import { Checkpoint } from "../../checkpoint.js"
import { Flag } from "../../flag.js"
import { Permission } from "../../permission.js"
import { SessionSchema } from "../../session/schema.js"

export const name = "runaffectedtests"

// v0 keeps the strategy deliberately narrow: a bun package runs its changed tests, and anything else reports that no
// affected tests ran instead of guessing which suite to run.
const command = ["test", "--changed"]
const MAX_OUTPUT = 4_000
const FAILURE_LINE = /^\(fail\)\s+(.+?)(?:\s+\[[\d.]+\s?m?s\])?\s*$/

const description = [
  "Run the affected tests for this location with `bun test --changed` and report the pass and fail counts plus the failing test names.",
  "The raw output is trimmed; when output is large only its tail is returned.",
  "On failure the tool creates a checkpoint of the current files at the failure point so the user can later restore it with experimental.checkpoint.restore. Restoring is user-driven; this tool only captures the state.",
  "Experimental: available only when the test_loop flag is enabled, and it may change without compatibility guarantees.",
].join(" ")

export const Input = Schema.Struct({
  workdir: Schema.optionalKey(Schema.String).annotate({
    description: "Directory to run the tests in. Defaults to the working directory.",
  }),
})

export const Output = Schema.Struct({
  status: Schema.Literals(["passed", "failed", "no_tests"]).annotate({
    description: "Whether the affected tests passed, failed, or none ran",
  }),
  exitCode: Schema.Number.annotate({ description: "The test command's exit code" }),
  passed: Schema.Number.annotate({ description: "Number of passing tests" }),
  failed: Schema.Number.annotate({ description: "Number of failing tests" }),
  failingTests: Schema.Array(Schema.String).annotate({ description: "Names of the failing tests" }),
  directory: Schema.String.annotate({ description: "Directory the tests ran in" }),
  checkpointID: Schema.optionalKey(Checkpoint.ID).annotate({
    description: "Checkpoint captured at the failure point, when tests failed and the checkpoint feature is enabled",
  }),
  output: Schema.String.annotate({ description: "Trimmed test output, keeping the tail when it is long" }),
})

interface Result {
  readonly status: "passed" | "failed" | "no_tests"
  readonly exitCode: number
  readonly passed: number
  readonly failed: number
  readonly failingTests: string[]
  readonly directory: string
  readonly output: string
}

const clip = (text: string) => (text.length <= MAX_OUTPUT ? text : `…\n${text.slice(-MAX_OUTPUT)}`)

const count = (output: string, word: "pass" | "fail") => {
  const match = new RegExp(`(\\d+)\\s+${word}`).exec(output)
  return match ? Number(match[1]) : 0
}

export const run = (directory: string): Effect.Effect<Result> =>
  Effect.promise(async () => {
    const spawnCommand = bunCommand(command)
    if (spawnCommand === undefined) {
      return {
        status: "failed",
        exitCode: -1,
        passed: 0,
        failed: 0,
        failingTests: [],
        directory,
        output: "bun was not found in PATH; cannot run affected tests.",
      }
    }
    const child = Bun.spawn(spawnCommand, {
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
    const raw = [stdout, stderr].filter((part) => part.trim().length > 0).join("\n")
    const failingTests = raw.split("\n").flatMap((line) => {
      const match = FAILURE_LINE.exec(line.trim())
      return match ? [match[1] ?? ""] : []
    })
    const failed = Math.max(count(raw, "fail"), failingTests.length)
    const passed = count(raw, "pass")
    const noTests = /no tests? found|0 tests/i.test(raw)
    const status =
      failed > 0 || (exitCode !== 0 && !noTests) ? "failed" : noTests || passed === 0 ? "no_tests" : "passed"
    return {
      status,
      exitCode,
      passed,
      failed,
      failingTests,
      directory,
      output: clip(raw.trim()),
    }
  })

const summary = (result: Result, checkpointID: Checkpoint.ID | undefined) => {
  if (result.status === "passed") return `Passed ${result.passed} tests in ${result.directory}.`
  if (result.status === "no_tests")
    return `No affected tests ran in ${result.directory}. Change or add a test, or run the package's full test suite.`
  return [
    result.failingTests.length > 0
      ? `Failed ${result.failed} of ${result.passed + result.failed} tests in ${result.directory}.`
      : `Tests failed in ${result.directory} (exit code ${result.exitCode}).`,
    ...(result.failingTests.length > 0 ? [`Failing: ${result.failingTests.join(", ")}`] : []),
    checkpointID
      ? `Checkpoint ${checkpointID} captured the failure point. The user can restore it with experimental.checkpoint.restore.`
      : "No checkpoint was created; the checkpoint feature is disabled here.",
    ...(result.output ? ["Output:", result.output] : []),
  ].join("\n")
}

export const Plugin = {
  id: "opencode.tool.runaffectedtests",
  effect: Effect.fn("TestRunAffectedTool.Plugin")(function* (ctx: Context) {
    const permission = yield* Permission.Service
    const flag = yield* Flag.Service
    const checkpoint = yield* Checkpoint.Service
    const enabled = () => flag.current().test_loop.enabled

    const capture = Effect.fnUntraced(function* (sessionID: SessionSchema.ID) {
      const created = yield* checkpoint
        .create({
          name: `test failure ${new Date(yield* Clock.currentTimeMillis).toISOString()}`,
          sessionID,
        })
        .pipe(Effect.option)
      return Option.isSome(created) ? created.value.id : undefined
    })

    yield* ctx.tool
      .transform((editor) => {
        if (!enabled()) return
        editor.add({
          name,
          options: { codemode: false },
          description,
          input: Input,
          output: Output,
          execute: (input, context) =>
            Effect.gen(function* () {
              // v0 defaults to the server's working directory; a Location-aware resolver can replace this without
              // changing the tool's behavior or result shape.
              const directory = input.workdir ?? process.cwd()
              yield* permission
                .assert({
                  action: name,
                  resources: [directory],
                  save: ["*"],
                  ...Permission.invocation(context),
                })
                .pipe(Effect.mapError((error) => new ToolFailure({ message: "Unable to run affected tests", error })))
              const result = yield* run(directory)
              const checkpointID = result.status === "failed" ? yield* capture(context.sessionID) : undefined
              const checkpointField = checkpointID === undefined ? {} : { checkpointID }
              return {
                output: { ...result, ...checkpointField },
                content: [{ type: "text" as const, text: summary(result, checkpointID) }],
                metadata: { ...result, ...checkpointField },
              }
            }),
        })
      })
      .pipe(Effect.orDie)
  }),
}
