export * as Snapshot from "./snapshot.js"

import { makeLocationNode } from "@opencode/util/effect/app-node"
import path from "path"
import { lstat, readlink } from "node:fs/promises"
import { Clock, Context, Effect, Fiber, Layer, Schema, Scope } from "effect"
import { FileDiff } from "@opencode/schema/file-diff"
import { FSUtil } from "@opencode/util/fs-util"
import { Environment } from "./environment/index.js"
import { Git } from "./git.js"
import { Global } from "@opencode/util/global"
import { Location } from "./location.js"
import { AbsolutePath, RelativePath } from "./schema.js"
import { ID } from "@opencode/schema/snapshot"
import { Hash } from "@opencode/util/hash"
import { State } from "./state.js"
import { gitExecutable } from "./util/git-executable.js"

export { ID }

export class Error extends Schema.TaggedError<Error>()("Snapshot.Error", {
  operation: Schema.Literals(["capture", "files", "diff", "restore"]),
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

export interface CompareInput {
  readonly from: ID
  readonly to: ID
}

export interface DiffInput extends CompareInput {
  readonly context?: number
  readonly paths?: readonly RelativePath[]
}

export interface RestoreInput {
  /** Paths are relative to the project root. */
  readonly files: ReadonlyMap<RelativePath, ID>
}

export type Editor = {
  configure: (enabled: boolean) => void
}

export interface Interface extends State.Transformable<Editor> {
  /**
   * Capture the current Location-scoped filesystem state as a content-addressed
   * tree. Returns `undefined` when snapshots are disabled, unsupported, or the
   * best-effort capture fails.
   */
  readonly capture: () => Effect.Effect<ID | undefined>

  /**
   * List project-relative paths changed between two captured trees without
   * loading file contents or generating patches.
   */
  readonly files: (input: CompareInput) => Effect.Effect<readonly RelativePath[], Error>

  /**
   * Generate structured per-file diffs between two captured trees. `context`
   * controls unchanged lines around each unified diff hunk.
   */
  readonly diff: (input: DiffInput) => Effect.Effect<readonly FileDiff.Info[], Error>

  /**
   * Restore selected project-relative paths from their associated trees. A path
   * absent from its selected tree is removed; paths outside the map are untouched.
   */
  readonly restore: (input: RestoreInput) => Effect.Effect<void, Error>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Snapshot") {}

const noop: Interface = {
  transform: () => Effect.succeed({ dispose: Effect.void }),
  reload: () => Effect.void,
  capture: () => Effect.undefined,
  files: () => Effect.succeed([]),
  diff: () => Effect.succeed([]),
  restore: () => Effect.void,
}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const environment = yield* Environment.Service
    if (!environment.local) return Service.of(noop)
    const fs = yield* FSUtil.Service
    const git = yield* Git.Service
    const global = yield* Global.Service
    const location = yield* Location.Service
    const lifetime = yield* Scope.Scope
    const state = State.create<{ enabled: boolean }, Editor>({
      name: "snapshot",
      initial: () => ({ enabled: true }),
      editor: (editor) => ({
        configure: (enabled) => {
          editor.enabled = enabled
        },
      }),
    })
    // Cache a scope-owned fiber so caller cancellation stops waiting without poisoning shared initialization.
    const repositoryFiber = yield* Effect.cached(
      Effect.gen(function* () {
        const source = yield* git.repo.discover(location.project.directory)
        if (!source) return yield* new Error({ operation: "capture", message: "Project is not a Git repository" })
        const worktree = AbsolutePath.make(yield* fs.realPath(source.worktree).pipe(Effect.orDie))
        const gitDirectory = AbsolutePath.make(
          path.join(global.data, "snapshot", location.project.id, Hash.fast(worktree)),
        )
        const snapshotRepository = (yield* fs.existsSafe(path.join(gitDirectory, "HEAD")))
          ? new Git.Repository({ worktree, gitDirectory, commonDirectory: gitDirectory })
          : yield* git.repo
              .create({ worktree, gitDirectory, seed: source })
              .pipe(Effect.mapError((cause) => failure("capture", cause)))
        return { source, worktree, snapshotRepository }
      }).pipe(Effect.forkIn(lifetime)),
    )
    const repository = repositoryFiber.pipe(Effect.uninterruptible, Effect.flatMap(Fiber.join))

    // The worktree is a real path, so the Location must be one too: a symlinked or junctioned path would fall outside
    // it, and a path in another letter case would become a pathspec that matches nothing.
    const scope = Effect.fnUntraced(function* (worktree: AbsolutePath) {
      const directory = yield* fs
        .realPath(location.directory)
        .pipe(Effect.mapError((cause) => failure("capture", cause)))
      if (!FSUtil.contains(worktree, directory))
        return yield* new Error({ operation: "capture", message: "Location is outside the project" })
      return RelativePath.make(path.relative(worktree, directory).replaceAll("\\", "/") || ".")
    })

    const enabled = () => location.vcs?.type === "git" && state.get().enabled

    // Last captured tree and its worktree validity fingerprint, so a repeated
    // capture with no intervening filesystem change can reuse it. The fingerprint
    // is taken before capture: any change racing with capture leaves a different
    // fingerprint, forcing the next call to capture again rather than reusing a
    // tree that may not match the current worktree.
    let lastCapture: { readonly validity: string; readonly tree: ID } | undefined

    // A home folder or the filesystem root, opened as a Git worktree (a dotfiles repository), would be copied into the
    // store on every turn, the store's own files included. Such a folder isn't snapshotted.
    const tooBroad = yield* Effect.cached(
      Effect.gen(function* () {
        const real = (value: string) => fs.realPath(value).pipe(Effect.orElseSucceed(() => path.resolve(value)))
        const directory = yield* real(location.directory)
        const reason =
          directory === path.parse(directory).root
            ? "the filesystem root"
            : directory === (yield* real(global.home))
              ? "the home folder"
              : FSUtil.contains(directory, yield* real(global.data))
                ? "a folder that holds OpenCode's own data"
                : undefined
        if (reason) yield* Effect.logWarning(`snapshots are off because ${directory} is ${reason}`)
        return reason !== undefined
      }),
    )
    // `objects.pack` takes a cross-process lock, so a run that outlasts the interval never overlaps the next.
    let lastPackCheck = Number.NEGATIVE_INFINITY
    const packWhenDue = Effect.fnUntraced(function* (repository: Git.Repository) {
      const now = yield* Clock.currentTimeMillis
      if (now - lastPackCheck < 10 * 60 * 1000) return
      lastPackCheck = now
      yield* git.objects.pack(repository).pipe(
        Effect.catch((cause) => Effect.logWarning("failed to pack snapshot objects", { cause })),
        Effect.forkIn(lifetime),
      )
    })

    const capture = Effect.fn("Snapshot.capture")(function* () {
      if (!enabled() || (yield* tooBroad)) return undefined
      return yield* Effect.gen(function* () {
        const repo = yield* repository
        const capturedScope = yield* scope(repo.worktree)
        const validity = yield* worktreeValidity(repo.worktree, capturedScope)
        if (validity !== undefined && lastCapture !== undefined && lastCapture.validity === validity)
          return lastCapture.tree
        const tree = yield* git.tree.capture({
          repository: repo.snapshotRepository,
          scopes: [capturedScope],
          ignores: repo.source,
          maximumUntrackedFileBytes: 2 * 1024 * 1024,
        })
        if (validity !== undefined) lastCapture = { validity, tree: ID.make(tree) }
        yield* packWhenDue(repo.snapshotRepository)
        return ID.make(tree)
      }).pipe(
        Effect.catch((cause) => Effect.logWarning("failed to capture snapshot", { cause }).pipe(Effect.as(undefined))),
      )
    })

    const comparison = Effect.fnUntraced(function* (operation: "files" | "diff", input: CompareInput) {
      const repo = yield* repository.pipe(Effect.mapError((cause) => failure(operation, cause)))
      return {
        source: repo.source,
        repository: repo.snapshotRepository,
        from: Git.TreeID.make(input.from),
        to: Git.TreeID.make(input.to),
      }
    })

    // Snapshots track every scoped file; the source repository's ignore rules decide what callers see.
    const ignored = Effect.fnUntraced(function* (
      operation: "files" | "diff",
      source: Git.Repository,
      paths: readonly RelativePath[],
    ) {
      return yield* git.index
        .ignored({ repository: source, paths })
        .pipe(Effect.mapError((cause) => failure(operation, cause)))
    })

    const files = Effect.fn("Snapshot.files")(function* (input: CompareInput) {
      const compared = yield* comparison("files", input)
      const changed = yield* git.tree
        .files({ repository: compared.repository, from: compared.from, to: compared.to })
        .pipe(Effect.mapError((cause) => failure("files", cause)))
      if (changed.length === 0) return []
      const skipped = yield* ignored("files", compared.source, changed)
      return changed.filter((file) => !skipped.has(file))
    })

    const diff = Effect.fn("Snapshot.diff")(function* (input: DiffInput) {
      if (input.paths?.length === 0) return []
      const compared = yield* comparison("diff", input)
      // Only an explicit selection becomes a pathspec; ignored paths are dropped from the result instead.
      const diffs = yield* git.tree
        .diff({
          repository: compared.repository,
          from: compared.from,
          to: compared.to,
          context: input.context,
          paths: input.paths,
        })
        .pipe(Effect.mapError((cause) => failure("diff", cause)))
      if (diffs.length === 0) return []
      const paths = diffs.map((file) => RelativePath.make(file.file))
      const skipped = yield* ignored("diff", compared.source, paths)
      return diffs.filter((_, index) => !skipped.has(paths[index]!))
    })

    const plan = Effect.fnUntraced(function* (worktree: AbsolutePath, input: RestoreInput) {
      const files = new Map<RelativePath, Git.TreeID>()
      for (const [file, snapshot] of input.files) {
        const absolute = path.resolve(worktree, file)
        if (!FSUtil.contains(worktree, absolute))
          return yield* new Error({ operation: "restore", message: `Path escapes the project: ${file}` })
        files.set(file, Git.TreeID.make(snapshot))
      }
      return files
    })

    const restore = Effect.fn("Snapshot.restore")(function* (input: RestoreInput) {
      if (!enabled()) return yield* new Error({ operation: "restore", message: "Snapshots are disabled" })
      const repo = yield* repository.pipe(Effect.mapError((cause) => failure("restore", cause)))
      yield* git.tree
        .restore({ repository: repo.snapshotRepository, files: yield* plan(repo.worktree, input) })
        .pipe(Effect.mapError((cause) => failure("restore", cause)))
    })

    return Service.of({ transform: state.transform, reload: state.reload, capture, files, diff, restore })
  }).pipe(Effect.withSpan("Snapshot.boot")),
)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [Environment.node, FSUtil.node, Git.node, Global.node, Location.node],
})

export const noopLayer = Layer.succeed(Service, Service.of(noop))

/**
 * A cheap worktree fingerprint over the same scoped file set Git captures.
 * `ls-files --cached --others --exclude-standard` applies Git's ignore rules
 * without scanning ignored trees; stat metadata of every candidate catches
 * content, mode, symlink, deletion, and replacement changes. Returns undefined
 * when the probe cannot establish validity: embedded repositories (directory
 * entries) and failed Git probes always fall back to a real capture.
 */
function worktreeValidity(worktree: string, scope: string) {
  return Effect.promise(() => probeWorktree(worktree, scope))
}

async function probeWorktree(worktree: string, scope: string) {
  try {
    const process = Bun.spawn(
      [
        gitExecutable(),
        "-c",
        "core.fsmonitor=false",
        "ls-files",
        "--cached",
        "--others",
        "--exclude-standard",
        "-z",
        "--",
        `:(literal)${scope}`,
      ],
      { cwd: worktree, stdin: "ignore", stdout: "pipe", stderr: "ignore" },
    )
    const [output, exitCode] = await Promise.all([new Response(process.stdout).text(), process.exited])
    if (exitCode !== 0) return undefined
    const files = output.split("\0").filter(Boolean).toSorted()
    const records: string[] = []
    for (let index = 0; index < files.length; index += 64) {
      const batch = await Promise.all(files.slice(index, index + 64).map((file) => statRecord(worktree, file)))
      if (batch.includes(undefined)) return undefined
      records.push(...(batch as string[]))
    }
    return Hash.sha256([scope, ...records].join("\0"))
  } catch {
    return undefined
  }
}

async function statRecord(worktree: string, file: string) {
  const absolute = path.join(worktree, file)
  const info = await lstat(absolute).catch(() => undefined)
  if (!info) return `${file}\0missing`
  // A directory means an embedded repository or gitlink; let Git decide every time.
  if (info.isDirectory()) return undefined
  if (info.isSymbolicLink()) {
    const target = await readlink(absolute).catch(() => undefined)
    return `${file}\0link\0${target ?? "missing"}\0${info.mode}\0${info.mtimeMs}\0${info.ctimeMs}`
  }
  return `${file}\0file\0${info.mode}\0${info.size}\0${info.mtimeMs}\0${info.ctimeMs}\0${info.ino}`
}

function failure(operation: Error["operation"], cause: unknown) {
  if (cause instanceof Error && cause.operation === operation) return cause
  return new Error({
    operation,
    message: cause instanceof globalThis.Error ? cause.message : String(cause),
    cause,
  })
}
