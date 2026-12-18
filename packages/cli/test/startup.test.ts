import { expect, test } from "bun:test"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { mkdtemp, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { isShortInvocation, isVersionInvocation } from "../src/startup"

const cli = path.join(import.meta.dir, "../src/index.ts")

test("detects help and version invocations without matching arguments after --", () => {
  expect(isShortInvocation(["--help"])).toBe(true)
  expect(isShortInvocation(["-h"])).toBe(true)
  expect(isShortInvocation(["--version"])).toBe(true)
  expect(isShortInvocation(["upgrade", "--help"])).toBe(true)
  expect(isShortInvocation(["--completions", "zsh"])).toBe(true)
  expect(isShortInvocation(["run", "--", "--help"])).toBe(false)
  expect(isShortInvocation(["debug", "paths"])).toBe(false)
})

test("only a bare version flag takes the dependency-free version fast path", () => {
  expect(isVersionInvocation(["--version"])).toBe(true)
  expect(isVersionInvocation(["-v"])).toBe(true)
  expect(isVersionInvocation([])).toBe(false)
  expect(isVersionInvocation(["--help"])).toBe(false)
  expect(isVersionInvocation(["--version", "--help"])).toBe(false)
  expect(isVersionInvocation(["upgrade", "--version"])).toBe(false)
})

test("version module graph does not import effect or local modules", async () => {
  const outdir = mkdtempSync(path.join(tmpdir(), "opencode-version-graph-"))
  try {
    const result = await Bun.build({
      entrypoints: [path.join(import.meta.dir, "../src/version.ts")],
      outdir,
      target: "bun",
      format: "esm",
      packages: "external",
      metafile: true,
    })
    const inputs = Object.keys(result.metafile!.inputs).map((input) => input.replaceAll("\\", "/"))
    expect(inputs.some((input) => input.includes("/node_modules/") || input.includes("effect"))).toBe(false)
    expect(inputs.every((input) => input.endsWith("src/version.ts") || input.endsWith("/version.ts"))).toBe(true)
  } finally {
    rmSync(outdir, { recursive: true, force: true })
  }
})

test("eager short-invocation modules do not pull the updater or config graphs", async () => {
  for (const entry of ["../src/commands/commands.ts", "../src/framework/runtime.ts"]) {
    const outdir = mkdtempSync(path.join(tmpdir(), "opencode-startup-graph-"))
    try {
      const result = await Bun.build({
        entrypoints: [path.join(import.meta.dir, entry)],
        outdir,
        target: "bun",
        format: "esm",
        packages: "external",
        metafile: true,
      })
      const inputs = Object.keys(result.metafile!.inputs).map((input) => input.replaceAll("\\", "/"))
      expect(inputs.some((input) => input.endsWith("/services/updater.ts"))).toBe(false)
      expect(inputs.some((input) => input.endsWith("/services/updater-release.ts"))).toBe(false)
      expect(inputs.some((input) => input.includes("/src/config/"))).toBe(false)
    } finally {
      rmSync(outdir, { recursive: true, force: true })
    }
  }
})

test("simple debug paths skips the observability logger and process lifecycle setup", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "opencode-simple-startup-"))
  try {
    const proc = Bun.spawn([process.execPath, "run", cli, "debug", "paths"], {
      cwd: path.join(import.meta.dir, ".."),
      env: {
        ...process.env,
        XDG_CONFIG_HOME: path.join(root, "config"),
        XDG_DATA_HOME: path.join(root, "data"),
        XDG_CACHE_HOME: path.join(root, "cache"),
        XDG_STATE_HOME: path.join(root, "state"),
      },
      stdout: "pipe",
      stderr: "pipe",
    })
    const [code, stdout, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ])
    expect({ code, stderr }).toEqual({ code: 0, stderr: "" })
    expect(stdout).toContain(path.join(root, "data", "opencode", "log"))
    const logDir = path.join(root, "data", "opencode", "log")
    expect(existsSync(logDir) ? await readdir(logDir) : []).toEqual([])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

for (const args of [["--version"], ["--help"]]) {
  test(`${args[0]} does not initialize global services or logging`, async () => {
    const root = await mkdtemp(path.join(import.meta.dir, ".short-startup-"))
    try {
      const proc = Bun.spawn([process.execPath, "run", cli, ...args], {
        cwd: path.join(import.meta.dir, ".."),
        env: {
          ...process.env,
          XDG_CONFIG_HOME: path.join(root, "config"),
          XDG_DATA_HOME: path.join(root, "data"),
          XDG_CACHE_HOME: path.join(root, "cache"),
          XDG_STATE_HOME: path.join(root, "state"),
        },
        stdout: "pipe",
        stderr: "pipe",
      })
      const [code, stdout, stderr] = await Promise.all([
        proc.exited,
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ])
      expect(code).toBe(0)
      expect(stderr).toBe("")
      if (args[0] === "--version") expect(stdout).toContain("v")
      else expect(stdout).toContain("Theia Code command line interface")
      for (const name of ["config", "data", "cache", "state"]) {
        expect(existsSync(path.join(root, name, "opencode"))).toBe(false)
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
}
