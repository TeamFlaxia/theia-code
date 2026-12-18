import { expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import path from "node:path"

const launcher = path.join(import.meta.dir, "../bin/opencode.cjs")
const linux = test.skipIf(process.platform !== "linux" || existsSync("/etc/alpine-release"))

linux("caches host library probes and invalidates them when the cache key changes", async () => {
  const root = await mkdtemp(path.join(import.meta.dir, ".launcher-cache-"))
  const bin = path.join(root, "bin")
  const log = path.join(root, "ldd.log")
  const cacheFile = path.join(root, "cache", "opencode", "launcher-probes.json")
  await mkdir(bin, { recursive: true })
  await writeFile(
    path.join(bin, "ldd"),
    '#!/bin/sh\nprintf x >> "$FAKE_LDD_LOG"\nprintf "ldd (GNU libc) 2.39\\n"\n',
    { mode: 0o755 },
  )
  const env = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH ?? ""}`,
    FAKE_LDD_LOG: log,
    XDG_CACHE_HOME: path.join(root, "cache"),
    OPENCODE_BIN_PATH: "/bin/true",
  }
  const run = async () => {
    const proc = Bun.spawn([process.execPath, launcher, "--version"], {
      env,
      stdout: "ignore",
      stderr: "pipe",
    })
    const [code, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()])
    expect(stderr).toBe("")
    expect(code).toBe(0)
  }
  try {
    await run()
    expect(await Bun.file(log).text()).toBe("x")
    expect(existsSync(cacheFile)).toBe(true)
    const cached = await Bun.file(cacheFile).json()
    expect(cached.version).toBe(1)
    expect(cached.platform).toBe("linux")
    expect(typeof cached.avx2).toBe("boolean")
    expect(typeof cached.musl).toBe("boolean")

    await run()
    expect(await Bun.file(log).text()).toBe("x")

    await writeFile(cacheFile, JSON.stringify({ ...cached, arch: "other" }))
    await run()
    expect(await Bun.file(log).text()).toBe("xx")
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
