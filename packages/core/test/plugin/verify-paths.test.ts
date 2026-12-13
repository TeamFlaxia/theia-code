import { describe, expect, test } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { VerifyPlugin } from "@opencode/core/plugin/verify"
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

  test("walks to the filesystem root and returns undefined without a typecheck script", async () => {
    await using tmp = await tmpdir()
    await writePackage(tmp.path, { name: "root" })
    expect(await Effect.runPromise(VerifyPlugin.findTypecheckDirectory(tmp.path))).toBeUndefined()
  })
})

test("report renders no tests and a skipped typecheck", () => {
  const text = VerifyPlugin.report({ tests: "no_tests", typecheck: "skipped" })
  expect(text).toContain("tests: no tests")
  expect(text).toContain("typecheck: skipped")
})
