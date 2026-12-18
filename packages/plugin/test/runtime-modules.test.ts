import assert from "node:assert/strict"
import { mkdir, mkdtemp, realpath, rm, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { describe, it } from "node:test"
import { discoverPluginRuntimeSpecifiers } from "../src/runtime-modules.js"

async function installedPackage(files: Record<string, string>) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "opencode-runtime-modules-")))
  const directory = path.join(root, "node_modules", "fixture-pkg")
  await Promise.all(
    Object.entries(files).map(async ([file, content]) => {
      await mkdir(path.dirname(path.join(directory, file)), { recursive: true })
      await writeFile(path.join(directory, file), content)
    }),
  )
  return {
    root,
    directory,
    [Symbol.asyncDispose]: () => rm(root, { recursive: true, force: true }),
  }
}

const entry = "module.exports = {}"

describe("discoverPluginRuntimeSpecifiers", () => {
  it("discovers package entrypoints and skips non-runtime files", async () => {
    await using pkg = await installedPackage({
      "package.json": JSON.stringify({ name: "fixture-pkg", version: "1.0.0", main: "./index.js" }),
      "index.js": entry,
      "foo.js": entry,
      "internal/secret.js": entry,
      "nested/internal/hidden.js": entry,
      "source.js": entry,
      "runtime.js": entry,
      "gui/app.js": entry,
    })
    const entries = discoverPluginRuntimeSpecifiers(pkg.root, ["fixture-pkg"])
    assert.equal(entries.get("fixture-pkg"), path.join(pkg.directory, "index.js"))
    assert.equal(entries.get("fixture-pkg/foo"), path.join(pkg.directory, "foo.js"))
    assert.equal(entries.has("fixture-pkg/internal/secret"), false)
    assert.equal(entries.has("fixture-pkg/nested/internal/hidden"), false)
    assert.equal(entries.has("fixture-pkg/source"), false)
    assert.equal(entries.has("fixture-pkg/runtime"), false)
    assert.equal(entries.has("fixture-pkg/gui/app"), false)
  })

  it("invalidates the cached manifest when package metadata or directories change", async () => {
    await using pkg = await installedPackage({
      "package.json": JSON.stringify({ name: "fixture-pkg", version: "1.0.0", main: "./index.js" }),
      "index.js": entry,
      "foo.js": entry,
    })
    const first = discoverPluginRuntimeSpecifiers(pkg.root, ["fixture-pkg"])
    assert.equal(first.has("fixture-pkg/foo"), true)
    assert.equal(first.has("fixture-pkg/bar"), false)

    await rm(path.join(pkg.directory, "foo.js"))
    const future = new Date(Date.now() + 10_000)
    await utimes(path.join(pkg.directory, "package.json"), future, future)
    await utimes(pkg.directory, future, future)

    const second = discoverPluginRuntimeSpecifiers(pkg.root, ["fixture-pkg"])
    assert.equal(second.has("fixture-pkg/foo"), false)
    assert.equal(second.has("fixture-pkg"), true)
  })

  it("invalidates the cached manifest when files change in nested directories", async () => {
    await using pkg = await installedPackage({
      "package.json": JSON.stringify({ name: "fixture-pkg", version: "1.0.0", main: "./index.js" }),
      "index.js": entry,
      "nested/keep.js": entry,
      "nested/remove.js": entry,
    })
    const first = discoverPluginRuntimeSpecifiers(pkg.root, ["fixture-pkg"])
    assert.equal(first.has("fixture-pkg/nested/keep"), true)
    assert.equal(first.has("fixture-pkg/nested/remove"), true)

    const nested = path.join(pkg.directory, "nested")
    await rm(path.join(nested, "remove.js"))
    const removedAt = new Date(Date.now() + 10_000)
    await utimes(nested, removedAt, removedAt)
    const second = discoverPluginRuntimeSpecifiers(pkg.root, ["fixture-pkg"])
    assert.equal(second.has("fixture-pkg/nested/keep"), true)
    assert.equal(second.has("fixture-pkg/nested/remove"), false)

    await writeFile(path.join(nested, "remove.js"), entry)
    const addedAt = new Date(Date.now() + 20_000)
    await utimes(nested, addedAt, addedAt)
    const third = discoverPluginRuntimeSpecifiers(pkg.root, ["fixture-pkg"])
    assert.equal(third.has("fixture-pkg/nested/remove"), true)
  })
})
