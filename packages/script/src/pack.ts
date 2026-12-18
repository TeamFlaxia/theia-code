import { $ } from "bun"
import { mkdir, rm } from "node:fs/promises"
import path from "node:path"

const root = path.resolve(import.meta.dir, "../../..")

// Release outputs land at the repository root, where the release workflow uploads them.
export const npmDir = path.join(root, "dist", "npm")
export const archiveDir = path.join(root, "dist", "archives")

const workspaceScope = "@opencode/"
const publishedScope = "@theiacode/"
const publishedRepository = "git+https://github.com/TeamFlaxia/theia-code.git"

type Manifest = {
  name: string
  version: string
  exports: Record<string, string | null>
  imports?: Record<string, Record<string, string>>
  repository?: { type?: string; url?: string; directory?: string }
  dependencies?: Record<string, string>
  peerDependencies?: Record<string, string>
  peerDependenciesMeta?: Record<string, Record<string, unknown>>
  optionalDependencies?: Record<string, string>
}

/**
 * Builds the package in `directory`, points its TypeScript exports at the build output, and packs it
 * into dist/npm. `types` is where the build writes declarations; `source` keeps `import` on the
 * TypeScript sources for packages that ship them. `workspaceOnly` exports map to null, so the published package
 * resolves none of them, even through a wildcard export.
 */
export async function pack(
  directory: string,
  options: { types?: string; source?: boolean; workspaceOnly?: readonly string[] } = {},
) {
  const types = options.types ?? "./dist/"
  const file = path.join(directory, "package.json")
  const original = await Bun.file(file).text()
  // SAFETY: release packages declare a name, a version, and string export targets.
  const pkg = JSON.parse(original) as Manifest
  const version = process.env.OPENCODE_VERSION || pkg.version
  // The workspace stays on @opencode/*; only the packed manifest moves to the published scope.
  const name = pkg.name.startsWith(workspaceScope) ? pkg.name.replace(workspaceScope, publishedScope) : pkg.name
  const declaration = (value: string) => value.replace("./src/", types).replace(/\.tsx?$/, ".d.ts")
  const output = (value: string) => value.replace("./src/", "./dist/").replace(/\.tsx?$/, ".js")
  const tarball = path.join(npmDir, `${name.replace("@", "").replace("/", "-")}-${version}.tgz`)

  await $`bun run build`.cwd(directory)

  const dependencies = await rewriteDependencies(pkg.dependencies)
  const peerDependencies = await rewriteDependencies(pkg.peerDependencies)
  const peerDependenciesMeta = pkg.peerDependenciesMeta
    ? rewritePeerMeta(pkg.peerDependenciesMeta, peerDependencies)
    : undefined
  const optionalDependencies = await rewriteDependencies(pkg.optionalDependencies)

  const exports = Object.fromEntries(
    Object.entries(pkg.exports).map(([key, value]) => {
      if (value === null || options.workspaceOnly?.includes(key)) return [key, null]

      if (!/\.tsx?$/.test(value) || value.endsWith(".d.ts")) return [key, value]

      // TypeScript takes the first condition it matches, so `types` goes first or it type-checks the `import` target.
      return [key, { types: declaration(value), import: options.source ? value : output(value) }]
    }),
  )
  const imports = pkg.imports
    ? Object.fromEntries(
        Object.entries(pkg.imports).map(([key, conditions]) => [
          key,
          Object.fromEntries(
            Object.entries(conditions).map(([condition, value]) => [
              condition,
              condition === "types" ? declaration(value) : output(value),
            ]),
          ),
        ]),
      )
    : undefined

  await mkdir(npmDir, { recursive: true })
  await rm(tarball, { force: true })
  await Bun.write(
    file,
    JSON.stringify(
      {
        ...pkg,
        name,
        version,
        repository: { ...pkg.repository, url: publishedRepository },
        ...(dependencies ? { dependencies } : {}),
        ...(peerDependencies ? { peerDependencies } : {}),
        ...(peerDependenciesMeta ? { peerDependenciesMeta } : {}),
        ...(optionalDependencies ? { optionalDependencies } : {}),
        exports,
        ...(imports ? { imports } : {}),
      },
      null,
      2,
    ) + "\n",
  )

  try {
    await $`bun pm pack --destination ${npmDir}`.cwd(directory)
  } finally {
    await Bun.write(file, original)
  }

  return tarball
}

/**
 * `bun pm pack` cannot resolve `workspace:*` outside this repository, so rewrite workspace dependencies
 * to the published scope with the version from the workspace package before packing. `@opencode/pty` is
 * already published upstream and keeps its name and version.
 */
async function rewriteDependencies(dependencies: Record<string, string> | undefined) {
  if (!dependencies) return undefined
  return Object.fromEntries(
    await Promise.all(
      Object.entries(dependencies).map(async ([key, value]) => {
        if (!key.startsWith(workspaceScope) || key === `${workspaceScope}pty`) return [key, value]
        const dependency = await readWorkspaceVersion(key.slice(workspaceScope.length))
        if (!dependency) return [key, value]
        return [
          `${publishedScope}${key.slice(workspaceScope.length)}`,
          process.env.OPENCODE_VERSION || dependency,
        ]
      }),
    ),
  )
}

async function readWorkspaceVersion(name: string) {
  const manifest = Bun.file(path.join(root, "packages", name, "package.json"))
  if (!(await manifest.exists())) return undefined
  // SAFETY: every workspace package declares a version.
  return ((await manifest.json()) as { version: string }).version
}

/**
 * Optional-peer markers follow the peer they annotate, so a meta key moves to the published scope exactly
 * when that peer was renamed; `@opencode/pty` and non-workspace peers keep their original meta key.
 */
function rewritePeerMeta(meta: Record<string, Record<string, unknown>>, peers: Record<string, string> | undefined) {
  if (!peers) return meta
  return Object.fromEntries(
    Object.entries(meta).map(([key, value]) => {
      const renamed = key.startsWith(workspaceScope) ? `${publishedScope}${key.slice(workspaceScope.length)}` : key
      return [peers[renamed] === undefined ? key : renamed, value]
    }),
  )
}
