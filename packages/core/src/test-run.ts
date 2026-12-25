export * as TestRun from "./test-run.js"

import { Effect } from "effect"
import { bunCommand } from "./bun.js"

// v0 keeps the strategy deliberately narrow: a bun package runs its changed tests, and anything else reports that no
// affected tests ran instead of guessing which suite to run.
const command = ["test", "--changed"]
const MAX_OUTPUT = 4_000
const FAILURE_LINE = /^\(fail\)\s+(.+?)(?:\s+[\d.]+\s?m?s\])?\s*$/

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
