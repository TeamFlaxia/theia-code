import { describe, expect, test } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { VerifyPlugin } from "@opencode/core/plugin/verify"
import { Session } from "@opencode/core/session"
import { Effect } from "effect"
import { tmpdir } from "../fixture/tmpdir"

const writePackage = (directory: string, pkg: unknown) =>
  fs.writeFile(path.join(directory, "package.json"), JSON.stringify(pkg))

describe("VerifyPlugin.findTypecheckDirectory", () => {
  test("returns the nearest package that declares a typecheck script", async () => {
    await using tmp = await tmpdir()
    const pkg = path.join(tmp.path, "pkg")
    await fs.mkdir(pkg)
    await writePackage(tmp.path, { name: "root" })
    await writePackage(pkg, { name: "pkg", scripts: { typecheck: "true" } })
    expect(await Effect.runPromise(VerifyPlugin.findTypecheckDirectory(pkg))).toBe(pkg)
  })

  test("stops at the nearest package without climbing to an outer typecheck", async () => {
    await using tmp = await tmpdir()
    const pkg = path.join(tmp.path, "pkg")
    await fs.mkdir(pkg)
    await writePackage(tmp.path, { name: "root", scripts: { typecheck: "true" } })
    await writePackage(pkg, { name: "pkg" })
    expect(await Effect.runPromise(VerifyPlugin.findTypecheckDirectory(pkg))).toBeUndefined()
  })

  test("walks to the filesystem root and returns undefined without a typecheck script", async () => {
    await using tmp = await tmpdir()
    await writePackage(tmp.path, { name: "root" })
    expect(await Effect.runPromise(VerifyPlugin.findTypecheckDirectory(tmp.path))).toBeUndefined()
  })
})

describe("VerifyPlugin.resolveVerificationDirectories", () => {
  test("maps file and directory paths to sorted unique nearest package directories", async () => {
    await using tmp = await tmpdir()
    await writePackage(tmp.path, { name: "root" })
    const alpha = path.join(tmp.path, "packages", "alpha")
    const beta = path.join(tmp.path, "packages", "beta")
    await fs.mkdir(path.join(alpha, "src"), { recursive: true })
    await fs.mkdir(path.join(beta, "src", "nested"), { recursive: true })
    await writePackage(alpha, { name: "alpha" })
    await writePackage(beta, { name: "beta" })

    const scope = await Effect.runPromise(
      VerifyPlugin.resolveVerificationDirectories(tmp.path, [
        "packages/beta/src/nested/file.ts",
        "packages/alpha",
        "packages/alpha/src/other.ts",
      ]),
    )
    expect(scope).toEqual({ directories: [alpha, beta] })
  })

  test("ignores repository-root paths when scoped package paths exist", async () => {
    await using tmp = await tmpdir()
    await writePackage(tmp.path, { name: "root" })
    const alpha = path.join(tmp.path, "packages", "alpha")
    await fs.mkdir(alpha, { recursive: true })
    await writePackage(alpha, { name: "alpha" })

    const scope = await Effect.runPromise(
      VerifyPlugin.resolveVerificationDirectories(tmp.path, ["README.md", "packages/alpha/src/file.ts"]),
    )
    expect(scope.directories).toEqual([alpha])
    expect(scope.detail).toContain("Ignored paths outside scoped packages")
    expect(scope.detail).toContain("README.md")
  })

  test("falls back to the repository directory with detail when no scoped package matches", async () => {
    await using tmp = await tmpdir()
    await writePackage(tmp.path, { name: "root" })

    const noPaths = await Effect.runPromise(VerifyPlugin.resolveVerificationDirectories(tmp.path, undefined))
    expect(noPaths.directories).toEqual([tmp.path])
    expect(noPaths.detail).toContain(`Fallback to repository directory ${tmp.path}`)
    expect(noPaths.detail).toContain("no task paths")

    const rootOnly = await Effect.runPromise(VerifyPlugin.resolveVerificationDirectories(tmp.path, ["README.md"]))
    expect(rootOnly.directories).toEqual([tmp.path])
    expect(rootOnly.detail).toContain(`Fallback to repository directory ${tmp.path}`)
    expect(rootOnly.detail).toContain("only matched the repository root")
    expect(rootOnly.detail).toContain("README.md")
  })

  test("reports unresolved paths when no package exists under the repository directory", async () => {
    await using tmp = await tmpdir()
    const scope = await Effect.runPromise(
      VerifyPlugin.resolveVerificationDirectories(tmp.path, ["packages/alpha/src/file.ts"]),
    )
    expect(scope.directories).toEqual([tmp.path])
    expect(scope.detail).toContain(`Fallback to repository directory ${tmp.path}`)
    expect(scope.detail).toContain("packages/alpha/src/file.ts")
  })
})

test("report renders no tests and a skipped typecheck", () => {
  const text = VerifyPlugin.report({ tests: "no_tests", typecheck: "skipped" })
  expect(text).toContain("tests: no tests")
  expect(text).toContain("typecheck: skipped")
})

const checks = (input: {
  tests: VerifyPlugin.TestStatus
  directory?: string
  check?: { status: VerifyPlugin.CheckStatus; output: string }
  calls?: string[]
}): VerifyPlugin.Checks => ({
  tests: (directory) => {
    input.calls?.push(`tests:${directory}`)
    return Effect.succeed({ status: input.tests })
  },
  findTypecheckDirectory: (directory) => {
    input.calls?.push(`find:${directory}`)
    return Effect.succeed(input.directory)
  },
  typecheck: (directory) => {
    input.calls?.push(`typecheck:${directory}`)
    return Effect.succeed(input.check ?? { status: "passed", output: "" })
  },
})

describe("VerifyPlugin.verify", () => {
  test("runs tests, then the nearest typecheck, and reports both", async () => {
    const calls: string[] = []
    const text = await Effect.runPromise(
      VerifyPlugin.verify(
        checks({ tests: "passed", directory: "/repo/pkg", check: { status: "passed", output: "" }, calls }),
        "/repo/app",
      ),
    )
    expect(calls).toEqual(["tests:/repo/app", "find:/repo/app", "typecheck:/repo/pkg"])
    expect(text).toContain("tests: passed")
    expect(text).toContain("typecheck: passed")
  })

  test("skips the typecheck when no package declares one", async () => {
    const calls: string[] = []
    const text = await Effect.runPromise(
      VerifyPlugin.verify(checks({ tests: "no_tests", calls }), "/repo/app"),
    )
    expect(calls).toEqual(["tests:/repo/app", "find:/repo/app"])
    expect(text).toContain("tests: no tests")
    expect(text).toContain("typecheck: skipped")
  })

  test("reports a failed typecheck with its clipped output", async () => {
    const text = await Effect.runPromise(
      VerifyPlugin.verify(
        checks({ tests: "failed", directory: "/repo/pkg", check: { status: "failed", output: "TS2322: bad" } }),
        "/repo/app",
      ),
    )
    expect(text).toContain("tests: failed")
    expect(text).toContain("typecheck: failed")
    expect(text).toContain("TS2322: bad")
  })
})

describe("VerifyPlugin.command", () => {
  test("execute posts the report for the session that ran it", async () => {
    const posted: Array<{ sessionID: string; text: string }> = []
    const definition = VerifyPlugin.command(
      checks({ tests: "passed", directory: "/repo/pkg", check: { status: "passed", output: "" } }),
      "/repo/app",
      (sessionID, text) => Effect.sync(() => void posted.push({ sessionID, text })),
    )
    const sessionID = Session.ID.make("ses_verify")
    await Effect.runPromise(definition.execute({ sessionID }))
    expect(posted).toEqual([{ sessionID: "ses_verify", text: expect.stringContaining("## Verify") }])
  })
})

describe("VerifyPlugin.typecheck", () => {
  test("runs the package typecheck script and reports its exit status", async () => {
    await using tmp = await tmpdir()
    await fs.writeFile(path.join(tmp.path, "package.json"), JSON.stringify({ scripts: { typecheck: "true" } }))
    const result = await Effect.runPromise(VerifyPlugin.typecheck(tmp.path))
    expect(result.status).toBe("passed")
  })

  test("reports a failing typecheck script", async () => {
    await using tmp = await tmpdir()
    await fs.writeFile(
      path.join(tmp.path, "package.json"),
      JSON.stringify({ scripts: { typecheck: "node -e \"console.error('bad'); process.exit(1)\"" } }),
    )
    const result = await Effect.runPromise(VerifyPlugin.typecheck(tmp.path))
    expect(result.status).toBe("failed")
    expect(result.output).toContain("bad")
  })

  test("kills a hung typecheck and reports the timeout", async () => {
    await using tmp = await tmpdir()
    await fs.writeFile(
      path.join(tmp.path, "package.json"),
      JSON.stringify({ scripts: { typecheck: "node -e \"setTimeout(() => {}, 60000)\"" } }),
    )
    const result = await Effect.runPromise(VerifyPlugin.typecheck(tmp.path, 200))
    expect(result.status).toBe("failed")
    expect(result.output).toContain("timed out after 0.2s")
  })
})

describe("VerifyPlugin.combine", () => {
  test("joins stdout and stderr, drops blank streams, and keeps the exit status", () => {
    expect(VerifyPlugin.combine("out", "", 0)).toEqual({ status: "passed", output: "out" })
    expect(VerifyPlugin.combine("", "err", 2)).toEqual({ status: "failed", output: "err" })
    expect(VerifyPlugin.combine("out", "err", 1)).toEqual({ status: "failed", output: "out\nerr" })
  })

  test("keeps only the tail of a long output", () => {
    const result = VerifyPlugin.combine("x".repeat(10_000), "", 1)
    expect(result.output.length).toBeLessThanOrEqual(4_002)
    expect(result.output.startsWith("…")).toBe(true)
  })
})
