/** @jsxImportSource @opentui/solid */
import { expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { stories } from "../../src/feature-plugins/system/storybook"

test("storybook registers unique fixture stories including help, prompt, and permission", () => {
  const ids = stories.map((story) => story.id)
  expect(new Set(ids).size).toBe(ids.length)
  expect(ids).toContain("help-browser")
  expect(ids).toContain("prompt-status")
  expect(ids).toContain("permission-queue")
  for (const story of stories) {
    expect(story.title.length).toBeGreaterThan(0)
    expect(typeof story.render).toBe("function")
  }
})

test("normal launches do not eagerly evaluate the storybook module graph", async () => {
  const outdir = mkdtempSync(path.join(tmpdir(), "opencode-storybook-graph-"))
  try {
    const result = await Bun.build({
      entrypoints: [path.join(import.meta.dir, "../../src/plugin/builtins.ts")],
      outdir,
      target: "bun",
      format: "esm",
      packages: "external",
      metafile: true,
    })
    const inputs = Object.keys(result.metafile!.inputs).map((input) => input.replaceAll("\\", "/"))
    expect(inputs.some((input) => input.includes("feature-plugins/system/storybook"))).toBe(false)
    expect(inputs.some((input) => input.endsWith("plugin/builtins.ts"))).toBe(true)
  } finally {
    rmSync(outdir, { recursive: true, force: true })
  }
})
