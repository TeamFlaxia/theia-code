import { createHash } from "node:crypto"
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs"
import os from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"

export type RuntimeModuleLoader = () => Record<string, unknown> | Promise<Record<string, unknown>>

const runtimePackages = ["effect", "@opencode/plugin"] as const
const runtimeCacheFormat = 2
const maxRuntimeCacheDirectories = 8192

type DirectoryStamp = [dev: number, ino: number, size: number, mtimeMs: number, ctimeMs: number]

type RuntimePackageContext = {
  pkgName: string
  realDir: string
  loadDir: string
  rootEntry: string
  scanDir: string
  ext: string
  version: string | undefined
}

export function resolveHostPackageRoots(from = import.meta.dir, packages: readonly string[] = runtimePackages) {
  return packages.flatMap((pkgName) => {
    const dir = path.dirname(Bun.resolveSync(`${pkgName}/package.json`, from))
    return [dir, findNodeModulesDir(pkgName, from, dir)]
  })
}

export function loadRuntimeModules(): Readonly<Record<string, RuntimeModuleLoader>> {
  const entries = discoverPluginRuntimeSpecifiers()
  const effectEntry = entries.get("effect")
  if (effectEntry) require(effectEntry)
  return Object.fromEntries(
    [...entries.entries()].map(([specifier, resolved]) => [specifier, createLoader(resolved)]),
  )
}

export function discoverPluginRuntimeSpecifiers(
  from = import.meta.dir,
  packages: readonly string[] = runtimePackages,
): ReadonlyMap<string, string> {
  const contexts = packages.map((pkgName) => resolveRuntimePackage(pkgName, from))
  const cacheKey = runtimeDiscoveryCacheKey(from, contexts)
  const cached = readRuntimeDiscoveryCache(cacheKey)
  if (cached) return cached
  const directories = collectRuntimeDirectories(contexts.map((context) => context.scanDir))
  const entries = new Map<string, string>()
  for (const context of contexts) {
    // Resolve workspace @opencode/plugin paths via node_modules so OpenTUI does not wrap host files in async rewrite loaders.
    entries.set(context.pkgName, toLoadPath(context, context.rootEntry))
    for (const file of new Bun.Glob(`**/*${context.ext}`).scanSync({ cwd: context.scanDir })) {
      const normalized = file.replaceAll("\\", "/")
      // Psychoscript GUI authoring files (`gui-experimental/`) and legacy `gui/` subpaths never load in the server or TUI runtime.
      if (
        normalized.startsWith("internal/") ||
        normalized.includes("/internal/") ||
        normalized.startsWith("source.") ||
        normalized.startsWith("runtime") ||
        normalized.startsWith("gui/") ||
        normalized.startsWith("gui-experimental/")
      ) {
        continue
      }
      const base = normalized.slice(0, -context.ext.length)
      if (base === "index") continue
      const candidates = base.endsWith("/index")
        ? [`${context.pkgName}/${base.slice(0, -"/index".length)}`, `${context.pkgName}/${base}`]
        : [`${context.pkgName}/${base}`]
      for (const specifier of candidates) {
        if (entries.has(specifier)) continue
        try {
          entries.set(specifier, toLoadPath(context, Bun.resolveSync(specifier, from)))
        } catch {}
      }
    }
  }
  if (directories) writeRuntimeDiscoveryCache(cacheKey, entries, directories)
  return entries
}

export function pluginRuntimeLoaderCode(specifier: string, entries: ReadonlyMap<string, string>) {
  if (specifier.startsWith("effect/")) {
    const slash = specifier.lastIndexOf("/")
    const parent = specifier.slice(0, slash)
    const member = specifier.slice(slash + 1)
    const parentResolved = entries.get(parent)
    const resolved = entries.get(specifier)
    if (
      member !== "index" &&
      parentResolved &&
      resolved &&
      (require(parentResolved) as Record<string, unknown>)[member] === require(resolved)
    ) {
      return `() => require(${JSON.stringify(parent)})[${JSON.stringify(member)}]`
    }
  }
  return `() => require(${JSON.stringify(specifier)})`
}

export function createLoader(resolved: string): RuntimeModuleLoader {
  let cached: Record<string, unknown> | undefined
  let pending: Promise<Record<string, unknown>> | undefined
  return () => {
    if (cached) return cached
    if (pending) return pending
    try {
      return (cached = require(resolved) as Record<string, unknown>)
    } catch {
      return (pending = import(pathToFileURL(resolved).href).then(
        (mod: Record<string, unknown>) => (cached = mod),
        (error) => {
          pending = undefined
          throw error
        },
      ))
    }
  }
}

function resolveRuntimePackage(pkgName: string, from: string): RuntimePackageContext {
  const realDir = path.dirname(Bun.resolveSync(`${pkgName}/package.json`, from))
  const loadDir = findNodeModulesDir(pkgName, from, realDir)
  const rootEntry = Bun.resolveSync(pkgName, from)
  const relParts = path.relative(realDir, rootEntry).replaceAll("\\", "/").split("/")
  const scanDir = relParts.length > 1 ? path.join(realDir, relParts[0]) : realDir
  const ext = path.extname(rootEntry) || ".js"
  return { pkgName, realDir, loadDir, rootEntry, scanDir, ext, version: readPackageVersion(realDir) }
}

function readPackageVersion(realDir: string) {
  try {
    const manifest: unknown = JSON.parse(readFileSync(path.join(realDir, "package.json"), "utf8"))
    if (
      typeof manifest === "object" &&
      manifest !== null &&
      "version" in manifest &&
      typeof manifest.version === "string"
    ) {
      return manifest.version
    }
  } catch {}
  return undefined
}

function directoryStamp(dir: string): DirectoryStamp | undefined {
  try {
    const stat = statSync(dir)
    return [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs]
  } catch {
    return undefined
  }
}

function sameStamp(left: DirectoryStamp, right: DirectoryStamp) {
  return left.every((value, index) => value === right[index])
}

function collectRuntimeDirectories(scanDirs: readonly string[]) {
  const directories = new Map<string, DirectoryStamp>()
  const pending = [...scanDirs]
  while (pending.length) {
    const dir = pending.pop()!
    if (directories.has(dir)) continue
    if (directories.size >= maxRuntimeCacheDirectories) return undefined
    const stamp = directoryStamp(dir)
    if (!stamp) return undefined
    directories.set(dir, stamp)
    try {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.isDirectory()) pending.push(path.join(dir, entry.name))
      }
    } catch {}
  }
  return directories
}

function runtimeDiscoveryCacheKey(from: string, contexts: readonly RuntimePackageContext[]) {
  const payload = {
    bun: Bun.version,
    from,
    packages: contexts.map((context) => ({
      pkgName: context.pkgName,
      realDir: context.realDir,
      loadDir: context.loadDir,
      rootEntry: context.rootEntry,
      scanDir: context.scanDir,
      version: context.version,
      packageJson: directoryStamp(path.join(context.realDir, "package.json")),
    })),
  }
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex")
}

function runtimeDiscoveryCacheDir() {
  return path.join(os.tmpdir(), "opencode-plugin-runtime-cache")
}

function runtimeDiscoveryCacheDisabled() {
  return process.env.OPENCODE_PLUGIN_RUNTIME_CACHE === "0"
}

function isDirectoryStamp(value: unknown): value is DirectoryStamp {
  return Array.isArray(value) && value.length === 5 && value.every((item) => typeof item === "number")
}

function parseDirectoryStamps(value: unknown) {
  if (!Array.isArray(value) || value.length === 0) return undefined
  const directories = new Map<string, DirectoryStamp>()
  for (const item of value) {
    if (!Array.isArray(item) || typeof item[0] !== "string" || !isDirectoryStamp(item[1])) return undefined
    directories.set(item[0], item[1])
  }
  return directories
}

function directoriesStillMatch(directories: ReadonlyMap<string, DirectoryStamp>) {
  for (const [dir, expected] of directories) {
    const current = directoryStamp(dir)
    if (!current || !sameStamp(current, expected)) return false
  }
  return true
}

function readRuntimeDiscoveryCache(key: string): ReadonlyMap<string, string> | undefined {
  if (runtimeDiscoveryCacheDisabled()) return undefined
  try {
    const data: unknown = JSON.parse(readFileSync(path.join(runtimeDiscoveryCacheDir(), `${key}.json`), "utf8"))
    if (
      typeof data !== "object" ||
      data === null ||
      !("format" in data) ||
      data.format !== runtimeCacheFormat ||
      !("entries" in data) ||
      !Array.isArray(data.entries) ||
      !("directories" in data)
    ) {
      return undefined
    }
    const directories = parseDirectoryStamps(data.directories)
    if (!directories || !directoriesStillMatch(directories)) return undefined
    const entries = new Map<string, string>()
    for (const entry of data.entries) {
      if (!Array.isArray(entry) || typeof entry[0] !== "string" || typeof entry[1] !== "string") return undefined
      entries.set(entry[0], entry[1])
    }
    return entries.size ? entries : undefined
  } catch {
    return undefined
  }
}

function writeRuntimeDiscoveryCache(
  key: string,
  entries: ReadonlyMap<string, string>,
  directories: ReadonlyMap<string, DirectoryStamp>,
) {
  if (runtimeDiscoveryCacheDisabled()) return
  try {
    const dir = runtimeDiscoveryCacheDir()
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const file = path.join(dir, `${key}.json`)
    const temp = `${file}.${process.pid}.tmp`
    writeFileSync(
      temp,
      JSON.stringify({
        format: runtimeCacheFormat,
        entries: [...entries.entries()],
        directories: [...directories.entries()],
      }),
      { mode: 0o600 },
    )
    renameSync(temp, file)
  } catch {}
}

function toLoadPath(context: RuntimePackageContext, resolved: string) {
  if (context.loadDir === context.realDir) return resolved
  return path.join(context.loadDir, path.relative(context.realDir, resolved))
}

function findNodeModulesDir(pkgName: string, from: string, realDir: string) {
  if (/[/\\]node_modules[/\\]/.test(realDir)) return realDir
  for (let dir = path.resolve(from); ; dir = path.dirname(dir)) {
    const candidate = path.join(dir, "node_modules", pkgName)
    if (existsSync(candidate) && realpathSync(candidate) === realDir) return candidate
    if (path.dirname(dir) === dir) return realDir
  }
}
