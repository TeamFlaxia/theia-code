import { expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

test("app entry keeps lazy dialogs and full-pane views off its static import graph", async () => {
  const outdir = mkdtempSync(path.join(tmpdir(), "opencode-app-graph-"))
  try {
    const result = await Bun.build({
      entrypoints: [path.join(import.meta.dir, "../src/app.tsx")],
      outdir,
      target: "bun",
      format: "esm",
      packages: "external",
      metafile: true,
    })
    const inputs = result.metafile!.inputs
    const entry = Object.keys(inputs).find((key) => key.replaceAll("\\", "/").endsWith("src/app.tsx"))
    expect(entry).toBeDefined()

    const staticGraph = new Set<string>()
    const visit = (key: string) => {
      if (staticGraph.has(key)) return
      staticGraph.add(key)
      for (const item of inputs[key]?.imports ?? []) {
        if (item.external || item.kind !== "import-statement") continue
        const normalized = item.path.replaceAll("\\", "/")
        const target =
          inputs[normalized] !== undefined
            ? normalized
            : Object.keys(inputs).find((candidate) =>
                candidate.replaceAll("\\", "/").endsWith(`/${normalized.replace(/^\.\//, "")}`),
              )
        if (target) visit(target)
      }
    }
    visit(entry!)

    const lazyModules = [
      "src/component/dialog-config.tsx",
      "src/component/dialog-mcp.tsx",
      "src/component/dialog-pair.tsx",
      "src/component/dialog-open.tsx",
      "src/component/dialog-session-list.tsx",
      "src/component/dialog-budget-guard.tsx",
      "src/component/dialog-theme-list.tsx",
      "src/component/dialog-feature-flags.tsx",
      "src/component/dashboard.tsx",
      "src/component/vcs-view.tsx",
      "src/component/task-graph-view.tsx",
    ]
    const reached = [...staticGraph].map((key) => key.replaceAll("\\", "/"))
    for (const lazyModule of lazyModules) {
      expect(reached.some((key) => key.endsWith(lazyModule)), lazyModule).toBe(false)
    }
    expect(reached.some((key) => key.endsWith("src/component/dialog-open-state.ts"))).toBe(true)
  } finally {
    rmSync(outdir, { recursive: true, force: true })
  }
})
