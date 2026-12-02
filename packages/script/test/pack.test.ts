import { $ } from "bun"
import { afterEach, describe, expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { pack } from "../src/pack"

const cleanup: string[] = []
const repository = "git+https://github.com/TeamFlaxia/theia-code.git"

afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((file) => rm(file, { recursive: true, force: true })))
})

describe("pack", () => {
  test("lists each TypeScript export's types before its import", async () => {
    const directory = await fixture()

    const tarball = await pack(directory, { source: true })
    cleanup.push(tarball)
    const manifest = await packedManifest(tarball)

    expect(manifest.exports["./button"]).toEqual({ types: "./dist/button.d.ts", import: "./src/button.tsx" })
    expect(Object.keys(manifest.exports["./button"])).toEqual(["types", "import"])
    expect(manifest.exports["./button.css"]).toBe("./src/button.css")
  })

  test("rewrites the published name, workspace dependencies and repository", async () => {
    const directory = await fixture({
      // The fixture is outside the workspace, so bun cannot resolve `workspace:*` for it; concrete
      // versions still show that this package is not rewritten.
      dependencies: { "@opencode/schema": "workspace:*", "@opencode/pty": "0.6.0" },
      peerDependencies: { "@opencode/theme": "workspace:*", "@opentui/core": ">=0.8.0" },
      peerDependenciesMeta: {
        "@opencode/theme": { optional: true },
        "@opentui/core": { optional: true },
      },
      optionalDependencies: { "@opencode/util": "workspace:*" },
      devDependencies: { "@opencode/schema": "0.0.0-dev" },
      repository: { type: "git", url: "git+https://github.com/anomalyco/opencode.git", directory: "packages/schema" },
    })
    const tarball = await pack(directory, { source: true })
    cleanup.push(tarball)
    const manifest = await packedManifest(tarball)
    // SAFETY: workspace packages declare a version.
    const schema = (await Bun.file(path.join(import.meta.dir, "../../schema/package.json")).json()) as {
      version: string
    }

    expect(path.basename(tarball)).toBe("theiacode-pack-fixture-0.0.0-test.tgz")
    expect(manifest.name).toBe("@theiacode/pack-fixture")
    expect(manifest.version).toBe("0.0.0-test")
    expect(manifest.dependencies["@theiacode/schema"]).toBe(schema.version)
    expect(manifest.dependencies["@theiacode/pty"]).toBeUndefined()
    expect(manifest.dependencies["@opencode/pty"]).toBe("0.6.0")
    expect(manifest.peerDependencies["@theiacode/theme"]).toBeString()
    expect(manifest.peerDependencies["@opentui/core"]).toBe(">=0.8.0")
    expect(manifest.peerDependenciesMeta).toEqual({
      "@theiacode/theme": { optional: true },
      "@opentui/core": { optional: true },
    })
    expect(manifest.optionalDependencies["@theiacode/util"]).toBeString()
    expect(manifest.devDependencies).toEqual({ "@opencode/schema": "0.0.0-dev" })
    expect(manifest.repository).toEqual({ type: "git", url: repository, directory: "packages/schema" })
  })

  test("uses OPENCODE_VERSION for the manifest and rewritten dependencies", async () => {
    const previous = process.env.OPENCODE_VERSION
    process.env.OPENCODE_VERSION = "9.9.9-agenttest"
    try {
      const directory = await fixture({ dependencies: { "@opencode/schema": "workspace:*" } })
      const tarball = await pack(directory, { source: true })
      cleanup.push(tarball)
      const manifest = await packedManifest(tarball)

      expect(path.basename(tarball)).toBe("theiacode-pack-fixture-9.9.9-agenttest.tgz")
      expect(manifest.version).toBe("9.9.9-agenttest")
      expect(manifest.dependencies["@theiacode/schema"]).toBe("9.9.9-agenttest")
    } finally {
      if (previous === undefined) delete process.env.OPENCODE_VERSION
      else process.env.OPENCODE_VERSION = previous
    }
  })
})

async function fixture(manifest: Record<string, unknown> = {}) {
  const directory = await mkdtemp(path.join(tmpdir(), "opencode-pack-"))
  cleanup.push(directory)
  await Bun.write(path.join(directory, "src/button.tsx"), "export const Button = 1\n")
  await Bun.write(path.join(directory, "src/button.css"), "button {}\n")
  await Bun.write(
    path.join(directory, "package.json"),
    JSON.stringify({
      name: "@opencode/pack-fixture",
      version: "0.0.0-test",
      type: "module",
      scripts: { build: "true" },
      files: ["src"],
      exports: { "./button": "./src/button.tsx", "./button.css": "./src/button.css" },
      ...manifest,
    }),
  )
  return directory
}

async function packedManifest(tarball: string) {
  return JSON.parse(
    // A relative name, since Windows' GNU tar reads the `C:` in an absolute path as a remote host.
    await $`tar -xOzf ${path.basename(tarball)} package/package.json`.cwd(path.dirname(tarball)).text(),
  )
}
