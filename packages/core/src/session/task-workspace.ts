export * as TaskWorkspace from "./task-workspace.js"

import { createHash } from "node:crypto"
import fs from "fs/promises"
import path from "path"
import { DateTime, Effect, Option, Schema } from "effect"
import { Global } from "@opencode/util/global"
import { AbsolutePath } from "../schema.js"
import { KeyedMutex } from "../effect/keyed-mutex.js"
import { gitExecutable } from "../util/git-executable.js"
import { which } from "../util/which.js"
import { SessionSchema } from "./schema.js"

const repoLocks = KeyedMutex.makeUnsafe<string>()
const metadataDirectory = ".opencode-task-workspaces"
const defaultMetadataFile = (name: string) => `${name}.json`
const setupTimeoutMs = 120_000
const defaultAuthor = ["-c", "user.name=OpenCode", "-c", "user.email=opencode@local", "-c", "commit.gpgsign=false"]

export const ErrorCode = Schema.Literals([
  "invalid-directory",
  "no-vcs",
  "unsupported-vcs",
  "binary-missing",
  "invalid-root",
  "root-inside-repo",
  "already-exists",
  "no-base",
  "vcs-failed",
  "setup-failed",
  "target-dirty",
  "conflict",
  "dirty",
  "foreign",
  "metadata-invalid",
  "not-found",
  "repo-mismatch",
  "attach-failed",
])
export type ErrorCode = typeof ErrorCode.Type

export class WorkspaceError extends Schema.TaggedError<WorkspaceError>()("TaskWorkspace.WorkspaceError", {
  code: ErrorCode,
  reason: Schema.String,
  path: Schema.optional(Schema.String),
  command: Schema.optional(Schema.String),
  exitCode: Schema.optional(Schema.Number),
  stderr: Schema.optional(Schema.String),
  conflictFiles: Schema.optional(Schema.Array(Schema.String)),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message() {
    return `${this.code}: ${this.reason}`
  }
}

export const Workspace = Schema.Struct({
  kind: Schema.Literals(["git-worktree", "jj-workspace"]),
  path: AbsolutePath,
  name: Schema.String,
  root: AbsolutePath,
  repository: AbsolutePath,
  taskID: Schema.optional(Schema.String),
  branch: Schema.optional(Schema.String),
  bookmark: Schema.optional(Schema.String),
  change: Schema.optional(Schema.String),
  baseRevision: Schema.optional(Schema.String),
  resultRevision: Schema.optional(Schema.String),
  integratedAt: Schema.optional(Schema.String),
  createdAt: Schema.String,
  updatedAt: Schema.String,
}).annotate({ identifier: "TaskWorkspace.Workspace" })
export interface Workspace extends Schema.Schema.Type<typeof Workspace> {}

export interface Detection {
  readonly kind: "git" | "jj" | "none"
  readonly root?: AbsolutePath
  readonly baseRevision?: string
  readonly colocated: boolean
  readonly supported: boolean
  readonly reason?: string
  readonly gitAvailable: boolean
  readonly jjAvailable: boolean
}

export interface CreateOptions {
  readonly directory: string
  readonly taskID: string
  readonly name?: string
  readonly preferred?: "auto" | "worktree" | "jj"
  readonly root?: string
  readonly baseRevision?: string
  readonly setup?: readonly string[]
  readonly setupTimeoutMs?: number
}

export interface FinalizeOptions {
  readonly message?: string
}

export interface IntegrateOptions {
  readonly directory: string
  readonly mode: "auto" | "manual"
  readonly message?: string
}

export interface AutoIntegrateOptions {
  readonly directory: string
  readonly message?: string
}

export interface IntegrationResult {
  readonly workspace: Workspace
  readonly integrated: boolean
  readonly alreadyIntegrated: boolean
}

export interface RemoveOptions {
  readonly force?: boolean
}

export interface InspectOptions {
  readonly root?: string
}

export interface InspectedWorkspace {
  readonly kind: Workspace["kind"]
  readonly path: AbsolutePath
  readonly name: string
  readonly root: AbsolutePath
  readonly repository: AbsolutePath
  readonly owned: boolean
  readonly exists: boolean
  readonly orphan: boolean
  readonly taskID?: string
  readonly branch?: string
  readonly bookmark?: string
  readonly change?: string
  readonly baseRevision?: string
  readonly resultRevision?: string
  readonly createdAt?: string
  readonly updatedAt?: string
  readonly integratedAt?: string
}

export interface AttachServices {
  readonly pin: (input: {
    readonly sessionID: SessionSchema.ID
    readonly directory: AbsolutePath
  }) => Effect.Effect<unknown, unknown>
  readonly unpin?: (input: { readonly sessionID: SessionSchema.ID }) => Effect.Effect<void, unknown>
  readonly move: (input: {
    readonly sessionID: SessionSchema.ID
    readonly directory: AbsolutePath
  }) => Effect.Effect<void, unknown>
}

const decodeStoredWorkspace = Schema.decodeUnknownOption(Schema.fromJsonString(Workspace))

/** Deterministic, allowlisted directory name for a task workspace. */
export const workspaceName = (input: { readonly taskID: string; readonly name?: string }) => {
  const source = input.name?.trim() ? input.name.trim() : input.taskID
  const slug =
    source
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40)
      .replace(/-+$/g, "") || "task"
  const digest = createHash("sha256")
    .update(`${input.taskID}\0${input.name ?? ""}`)
    .digest("hex")
    .slice(0, 8)
  return `${slug}-${digest}`
}

interface ProcessResult {
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
  readonly timedOut: boolean
}

interface ProcessOptions {
  readonly cwd: string
  readonly env?: Readonly<Record<string, string>>
  readonly timeoutMs?: number
}

const spawnCommand = (
  args: readonly string[],
  options: ProcessOptions,
  failureCode: ErrorCode = "vcs-failed",
): Effect.Effect<ProcessResult, WorkspaceError> =>
  Effect.tryPromise({
    try: async () => {
      let timedOut = false
      const proc = Bun.spawn([...args], {
        cwd: options.cwd,
        ...(options.env === undefined ? {} : { env: options.env }),
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      })
      const timer =
        options.timeoutMs === undefined
          ? undefined
          : setTimeout(() => {
              timedOut = true
              proc.kill()
            }, options.timeoutMs)
      try {
        const [stdout, stderr, exitCode] = await Promise.all([
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
          proc.exited,
        ])
        return { exitCode, stdout, stderr, timedOut }
      } finally {
        if (timer !== undefined) clearTimeout(timer)
      }
    },
    catch: (cause) =>
      new WorkspaceError({
        code: failureCode,
        reason: `Command failed to start: ${args.join(" ")}`,
        command: args.join(" "),
        cause,
      }),
  })

const gitAvailable = () => which(gitExecutable()) !== null
const jjAvailable = () => which("jj") !== null
const jjCommand = () => which("jj") ?? "jj"

const runGit = (cwd: string, args: readonly string[]) => spawnCommand([gitExecutable(), ...args], { cwd })

const runJj = (cwd: string, args: readonly string[]) => spawnCommand([jjCommand(), ...args], { cwd })

const commandText = (args: readonly string[]) => args.join(" ")

const requireSuccess = (
  result: ProcessResult,
  command: string,
  code: ErrorCode = "vcs-failed",
): Effect.Effect<ProcessResult, WorkspaceError> =>
  result.exitCode === 0 && !result.timedOut
    ? Effect.succeed(result)
    : Effect.fail(
        new WorkspaceError({
          code,
          reason: result.timedOut
            ? `Command timed out: ${command}`
            : `Command exited with status ${result.exitCode}: ${command}`,
          command,
          exitCode: result.exitCode,
          stderr: result.stderr.trim(),
        }),
      )

const firstLine = (value: string) => value.trim().split("\n")[0]?.trim() ?? ""

const findMarker = (
  start: string,
): Effect.Effect<{
  readonly kind: "jj" | "git" | "hg" | "none"
  readonly root: string
  readonly colocated: boolean
}> =>
  Effect.promise(async () => {
    let current = start
    while (true) {
      const entries = await fs.readdir(current).catch(() => [] as string[])
      if (entries.includes(".jj")) return { kind: "jj", root: current, colocated: entries.includes(".git") }
      if (entries.includes(".git")) return { kind: "git", root: current, colocated: false }
      if (entries.includes(".hg")) return { kind: "hg", root: current, colocated: false }
      const parent = path.dirname(current)
      if (parent === current) return { kind: "none", root: current, colocated: false }
      current = parent
    }
  })

const jjBaseRevision = (root: string) =>
  Effect.gen(function* () {
    const template = "commit_id"
    const direct = yield* runJj(root, ["log", "-r", "@", "--no-graph", "-T", template])
    if (direct.exitCode === 0) return firstLine(direct.stdout) || undefined
    const ignored = yield* runJj(root, ["--ignore-working-copy", "log", "-r", "@", "--no-graph", "-T", template])
    if (ignored.exitCode === 0) return firstLine(ignored.stdout) || undefined
    return undefined
  })

const asDetection = (value: Detection): Detection => value

export const detect = Effect.fn("TaskWorkspace.detect")(function* (directory: string) {
  const resolved = yield* Effect.tryPromise({
    try: () => fs.realpath(path.resolve(directory)),
    catch: (cause) =>
      new WorkspaceError({
        code: "invalid-directory",
        reason: `Directory does not exist: ${directory}`,
        path: directory,
        cause,
      }),
  })
  const marker = yield* findMarker(resolved)
  const git = gitAvailable()
  const jj = jjAvailable()
  if (marker.kind === "jj") {
    const root = AbsolutePath.make(marker.root)
    if (!jj)
      return asDetection({
        kind: "jj",
        root,
        colocated: marker.colocated,
        supported: false,
        reason: "jj is not installed",
        gitAvailable: git,
        jjAvailable: jj,
      })
    const baseRevision = yield* jjBaseRevision(marker.root)
    return asDetection({
      kind: "jj",
      root,
      ...(baseRevision === undefined ? {} : { baseRevision }),
      colocated: marker.colocated,
      supported: true,
      ...(baseRevision === undefined ? { reason: "The jj repository has no working-copy commit" } : {}),
      gitAvailable: git,
      jjAvailable: jj,
    })
  }
  if (marker.kind === "git") {
    if (!git)
      return asDetection({
        kind: "git",
        root: AbsolutePath.make(marker.root),
        colocated: false,
        supported: false,
        reason: "git is not installed",
        gitAvailable: git,
        jjAvailable: jj,
      })
    const common = yield* runGit(marker.root, ["rev-parse", "--git-common-dir"])
    const commonRoot =
      common.exitCode === 0
        ? (() => {
            const commonDirectory = path.resolve(marker.root, firstLine(common.stdout))
            return path.basename(commonDirectory) === ".git" ? path.dirname(commonDirectory) : marker.root
          })()
        : marker.root
    const root = AbsolutePath.make(commonRoot)
    const head = yield* runGit(marker.root, ["rev-parse", "HEAD"])
    const baseRevision = head.exitCode === 0 ? firstLine(head.stdout) || undefined : undefined
    return asDetection({
      kind: "git",
      root,
      ...(baseRevision === undefined ? {} : { baseRevision }),
      colocated: false,
      supported: true,
      ...(baseRevision === undefined ? { reason: "The repository has no commits" } : {}),
      gitAvailable: git,
      jjAvailable: jj,
    })
  }
  if (marker.kind === "hg")
    return asDetection({
      kind: "none",
      root: AbsolutePath.make(marker.root),
      colocated: false,
      supported: false,
      reason: "Mercurial repositories are not supported by task workspaces",
      gitAvailable: git,
      jjAvailable: jj,
    })
  return asDetection({
    kind: "none",
    colocated: false,
    supported: false,
    reason: "No Git or jj repository found",
    gitAvailable: git,
    jjAvailable: jj,
  })
})

const pathExists = (file: string) =>
  Effect.promise(() =>
    fs
      .access(file)
      .then(() => true)
      .catch(() => false),
  )

const isWithin = (parent: string, child: string) => {
  const relative = path.relative(path.resolve(parent), path.resolve(child))
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative)
}

const isSameOrWithin = (parent: string, child: string) =>
  path.resolve(parent) === path.resolve(child) || isWithin(parent, child)

const metadataDirectoryPath = (root: string) => path.join(root, metadataDirectory)
const metadataFilePath = (root: string, name: string) =>
  path.join(metadataDirectoryPath(root), defaultMetadataFile(name))

const ensureRoot = (optionRoot: string | undefined, repoRoot: string) =>
  Effect.gen(function* () {
    const requested = path.resolve(optionRoot ?? path.join(Global.Path.data, "task-workspace"))
    yield* Effect.tryPromise({
      try: () => fs.mkdir(requested, { recursive: true }),
      catch: (cause) =>
        new WorkspaceError({
          code: "invalid-root",
          reason: `Cannot create the task workspace root: ${requested}`,
          path: requested,
          cause,
        }),
    })
    const root = yield* Effect.tryPromise({
      try: () => fs.realpath(requested),
      catch: (cause) =>
        new WorkspaceError({
          code: "invalid-root",
          reason: `Cannot resolve the task workspace root: ${requested}`,
          path: requested,
          cause,
        }),
    })
    if (isSameOrWithin(repoRoot, root))
      return yield* new WorkspaceError({
        code: "root-inside-repo",
        reason: `Task workspace root must be outside the repository: ${root}`,
        path: root,
      })
    return root
  })

const branchExists = (repoRoot: string, branch: string) =>
  Effect.gen(function* () {
    const result = yield* runGit(repoRoot, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`])
    return result.exitCode === 0
  })

const jjWorkspaceNameExists = (repoRoot: string, name: string) =>
  Effect.gen(function* () {
    const result = yield* runJj(repoRoot, ["--ignore-working-copy", "workspace", "list", "-T", 'name ++ "\\n"'])
    if (result.exitCode !== 0) return false
    return result.stdout
      .split("\n")
      .map((line) => line.trim())
      .includes(name)
  })

const allocateName = (
  root: string,
  repoRoot: string,
  kind: Workspace["kind"],
  taskID: string,
  requestedName: string | undefined,
) =>
  Effect.gen(function* () {
    const baseName = workspaceName({
      taskID,
      ...(requestedName === undefined ? {} : { name: requestedName }),
    })
    for (let suffix = 1; suffix <= 100; suffix++) {
      const name = suffix === 1 ? baseName : `${baseName}-${suffix}`
      const workspacePath = path.join(root, name)
      if (isSameOrWithin(repoRoot, workspacePath))
        return yield* new WorkspaceError({
          code: "root-inside-repo",
          reason: `Task workspace path must be outside the repository: ${workspacePath}`,
          path: workspacePath,
        })
      if (yield* pathExists(workspacePath)) continue
      if (yield* pathExists(metadataFilePath(root, name))) continue
      if (kind === "git-worktree" && (yield* branchExists(repoRoot, `task/${name}`))) continue
      if (kind === "jj-workspace" && (yield* jjWorkspaceNameExists(repoRoot, name))) continue
      return {
        name,
        path: workspacePath,
        branch: `task/${name}`,
        bookmark: `task/${name}`,
      }
    }
    return yield* new WorkspaceError({
      code: "already-exists",
      reason: `Could not allocate a unique workspace name for task "${taskID}"`,
      path: root,
    })
  })

const writeMetadata = (workspace: Workspace) =>
  Effect.tryPromise({
    try: async () => {
      await fs.mkdir(metadataDirectoryPath(workspace.root), { recursive: true })
      await fs.writeFile(metadataFilePath(workspace.root, workspace.name), JSON.stringify(workspace, null, 2), "utf8")
    },
    catch: (cause) =>
      new WorkspaceError({
        code: "metadata-invalid",
        reason: `Failed to write workspace metadata for ${workspace.name}`,
        path: workspace.path,
        cause,
      }),
  })

const removeMetadata = (root: string, name: string) =>
  Effect.promise(() => fs.rm(metadataFilePath(root, name), { force: true }).catch(() => undefined))

const readMetadata = (root: string, name: string): Effect.Effect<Workspace | undefined, WorkspaceError> =>
  Effect.gen(function* () {
    const text = yield* Effect.promise(() => fs.readFile(metadataFilePath(root, name), "utf8").catch(() => undefined))
    if (text === undefined) return undefined
    const decoded = Option.getOrUndefined(decodeStoredWorkspace(text))
    if (decoded === undefined)
      return yield* new WorkspaceError({
        code: "metadata-invalid",
        reason: `Task workspace metadata is invalid for ${name}`,
        path: metadataFilePath(root, name),
      })
    return decoded
  })

const cleanSetupEnv = (): Record<string, string> => {
  const env: Record<string, string> = {}
  const keys = [
    "PATH",
    "Path",
    "HOME",
    "USER",
    "USERNAME",
    "LANG",
    "LC_ALL",
    "TMPDIR",
    "TMP",
    "TEMP",
    "SYSTEMROOT",
    "COMSPEC",
    "PATHEXT",
  ]
  for (const key of keys) {
    const value = process.env[key]
    if (value !== undefined) env[key] = value
  }
  return env
}

const runSetup = (workspacePath: string, command: string, timeoutMs: number) =>
  Effect.gen(function* () {
    const shell = process.platform === "win32" ? "cmd" : "sh"
    const args = process.platform === "win32" ? ["/c", command] : ["-c", command]
    const result = yield* spawnCommand(
      [shell, ...args],
      {
        cwd: workspacePath,
        env: cleanSetupEnv(),
        timeoutMs,
      },
      "setup-failed",
    )
    if (result.exitCode !== 0 || result.timedOut)
      return yield* new WorkspaceError({
        code: "setup-failed",
        reason: result.timedOut
          ? `Setup command timed out: ${command}`
          : `Setup command failed with status ${result.exitCode}: ${command}`,
        command,
        exitCode: result.exitCode,
        stderr: result.stderr.trim(),
      })
  })

const rollbackGit = (repoRoot: string, workspacePath: string, branch: string) =>
  Effect.gen(function* () {
    yield* runGit(repoRoot, ["worktree", "remove", "--force", workspacePath]).pipe(Effect.ignore)
    yield* Effect.promise(() => fs.rm(workspacePath, { recursive: true, force: true }).catch(() => undefined))
    yield* runGit(repoRoot, ["worktree", "prune"]).pipe(Effect.ignore)
    yield* runGit(repoRoot, ["branch", "-D", "--", branch]).pipe(Effect.ignore)
  })

const rollbackJj = (repoRoot: string, workspacePath: string, name: string) =>
  Effect.gen(function* () {
    yield* runJj(repoRoot, ["--ignore-working-copy", "workspace", "forget", name]).pipe(Effect.ignore)
    yield* Effect.promise(() => fs.rm(workspacePath, { recursive: true, force: true }).catch(() => undefined))
  })

export const create = Effect.fn("TaskWorkspace.create")(function* (options: CreateOptions) {
  const preferred = options.preferred ?? "auto"
  const detection = yield* detect(options.directory)
  if (detection.kind === "none")
    return yield* new WorkspaceError({
      code:
        detection.reason === "Mercurial repositories are not supported by task workspaces"
          ? "unsupported-vcs"
          : "no-vcs",
      reason: detection.reason ?? "No Git or jj repository found",
      path: options.directory,
    })
  if (!detection.supported || detection.root === undefined)
    return yield* new WorkspaceError({
      code: detection.reason?.includes("not installed") ? "binary-missing" : "vcs-failed",
      reason: detection.reason ?? `The ${detection.kind} repository is not supported`,
      path: options.directory,
    })
  if (detection.kind === "jj" && preferred === "worktree")
    return yield* new WorkspaceError({
      code: "unsupported-vcs",
      reason: "Git worktrees cannot be created in a jj repository; use jj workspaces instead",
      path: options.directory,
    })
  if (detection.kind === "git" && preferred === "jj")
    return yield* new WorkspaceError({
      code: "unsupported-vcs",
      reason: "The directory is a Git repository, not a jj repository",
      path: options.directory,
    })

  const kind: Workspace["kind"] = detection.kind === "jj" ? "jj-workspace" : "git-worktree"
  const repoRoot = detection.root
  const root = yield* ensureRoot(options.root, repoRoot)
  const lockKey = path.resolve(repoRoot)

  return yield* repoLocks.withLock(lockKey)(
    Effect.gen(function* () {
      const allocated = yield* allocateName(root, repoRoot, kind, options.taskID, options.name)
      const baseRevisionInput = options.baseRevision ?? detection.baseRevision
      if (baseRevisionInput === undefined)
        return yield* new WorkspaceError({
          code: "no-base",
          reason: "No base revision is available for the new task workspace",
          path: repoRoot,
        })

      const createdAt = DateTime.formatIso(yield* DateTime.now)
      const workspacePath = AbsolutePath.make(allocated.path)
      const repository = AbsolutePath.make(repoRoot)
      const workspaceRoot = AbsolutePath.make(root)

      if (kind === "git-worktree") {
        const resolvedBase = yield* runGit(repoRoot, ["rev-parse", "--verify", `${baseRevisionInput}^{commit}`])
        if (resolvedBase.exitCode !== 0)
          return yield* new WorkspaceError({
            code: "no-base",
            reason: `Cannot resolve Git base revision: ${baseRevisionInput}`,
            path: repoRoot,
            stderr: resolvedBase.stderr.trim(),
          })
        const baseRevision = firstLine(resolvedBase.stdout)
        const created = yield* runGit(repoRoot, [
          "worktree",
          "add",
          allocated.path,
          "-b",
          allocated.branch,
          baseRevision,
        ])
        if (created.exitCode !== 0) {
          yield* rollbackGit(repoRoot, allocated.path, allocated.branch)
          return yield* new WorkspaceError({
            code: "vcs-failed",
            reason: `Failed to create Git worktree: ${allocated.path}`,
            path: allocated.path,
            command: commandText(["git", "worktree", "add"]),
            exitCode: created.exitCode,
            stderr: created.stderr.trim(),
          })
        }
        const workspace: Workspace = {
          kind,
          path: workspacePath,
          name: allocated.name,
          root: workspaceRoot,
          repository,
          taskID: options.taskID,
          branch: allocated.branch,
          baseRevision,
          createdAt,
          updatedAt: createdAt,
        }
        for (const command of options.setup ?? []) {
          yield* runSetup(workspace.path, command, options.setupTimeoutMs ?? setupTimeoutMs).pipe(
            Effect.catch((error) =>
              rollbackGit(repoRoot, allocated.path, allocated.branch).pipe(Effect.andThen(Effect.fail(error))),
            ),
          )
        }
        yield* writeMetadata(workspace)
        return workspace
      }

      const resolvedBase = yield* runJj(repoRoot, [
        "--ignore-working-copy",
        "log",
        "-r",
        baseRevisionInput,
        "--no-graph",
        "-T",
        "commit_id",
      ])
      if (resolvedBase.exitCode !== 0)
        return yield* new WorkspaceError({
          code: "no-base",
          reason: `Cannot resolve jj base revision: ${baseRevisionInput}`,
          path: repoRoot,
          stderr: resolvedBase.stderr.trim(),
        })
      const baseRevision = firstLine(resolvedBase.stdout)
      const created = yield* runJj(repoRoot, [
        "workspace",
        "add",
        "--name",
        allocated.name,
        "--revision",
        baseRevision,
        "--",
        allocated.path,
      ])
      if (created.exitCode !== 0) {
        yield* rollbackJj(repoRoot, allocated.path, allocated.name)
        return yield* new WorkspaceError({
          code: "vcs-failed",
          reason: `Failed to create jj workspace: ${allocated.path}`,
          path: allocated.path,
          command: commandText(["jj", "workspace", "add"]),
          exitCode: created.exitCode,
          stderr: created.stderr.trim(),
        })
      }
      const changeResult = yield* runJj(allocated.path, [
        "--ignore-working-copy",
        "log",
        "-r",
        "@",
        "--no-graph",
        "-T",
        "change_id",
      ])
      const change = changeResult.exitCode === 0 ? firstLine(changeResult.stdout) || undefined : undefined
      const workspace: Workspace = {
        kind,
        path: workspacePath,
        name: allocated.name,
        root: workspaceRoot,
        repository,
        taskID: options.taskID,
        bookmark: allocated.bookmark,
        ...(change === undefined ? {} : { change }),
        baseRevision,
        createdAt,
        updatedAt: createdAt,
      }
      for (const command of options.setup ?? []) {
        yield* runSetup(workspace.path, command, options.setupTimeoutMs ?? setupTimeoutMs).pipe(
          Effect.catch((error) =>
            rollbackJj(repoRoot, allocated.path, allocated.name).pipe(Effect.andThen(Effect.fail(error))),
          ),
        )
      }
      yield* writeMetadata(workspace)
      return workspace
    }),
  )
})

export const finalize = Effect.fn("TaskWorkspace.finalize")(function* (
  workspace: Workspace,
  options: FinalizeOptions = {},
) {
  const repoRoot = path.resolve(workspace.repository)
  return yield* repoLocks.withLock(repoRoot)(
    Effect.gen(function* () {
      const exists = yield* pathExists(workspace.path)
      if (!exists)
        return yield* new WorkspaceError({
          code: "not-found",
          reason: `Task workspace directory is missing: ${workspace.path}`,
          path: workspace.path,
        })
      const updatedAt = DateTime.formatIso(yield* DateTime.now)
      if (workspace.kind === "git-worktree") {
        const status = yield* runGit(workspace.path, ["status", "--porcelain"])
        yield* requireSuccess(status, "git status --porcelain")
        const message = options.message ?? `Task workspace ${workspace.name}`
        if (status.stdout.trim() !== "") {
          const added = yield* runGit(workspace.path, ["add", "-A"])
          yield* requireSuccess(added, "git add -A")
          const committed = yield* runGit(workspace.path, [...defaultAuthor, "commit", "-m", message])
          yield* requireSuccess(committed, "git commit")
        }
        const head = yield* runGit(workspace.path, ["rev-parse", "HEAD"])
        yield* requireSuccess(head, "git rev-parse HEAD")
        const resultRevision = firstLine(head.stdout)
        const updated: Workspace = {
          ...workspace,
          resultRevision: resultRevision || workspace.baseRevision,
          updatedAt,
        }
        yield* writeMetadata(updated)
        return updated
      }

      yield* runJj(workspace.path, ["workspace", "update-stale"]).pipe(Effect.ignore)
      const state = yield* runJj(workspace.path, [
        "log",
        "-r",
        "@",
        "--no-graph",
        "-T",
        'empty ++ "\\t" ++ commit_id ++ "\\t" ++ change_id',
      ])
      yield* requireSuccess(state, "jj log -r @")
      const parts = firstLine(state.stdout).split("\t")
      const empty = parts[0] === "true"
      const commitId = parts[1] ?? ""
      const changeId = parts[2] ?? ""
      const message = options.message ?? `Task workspace ${workspace.name}`
      if (!empty || options.message !== undefined) {
        const described = yield* runJj(workspace.path, ["describe", "-m", message])
        yield* requireSuccess(described, "jj describe")
      }
      if (!empty && workspace.bookmark !== undefined && workspace.bookmark.startsWith("task/")) {
        const bookmarked = yield* runJj(workspace.path, ["bookmark", "set", workspace.bookmark, "-r", "@"])
        yield* requireSuccess(bookmarked, `jj bookmark set ${workspace.bookmark}`)
      }
      const current = yield* runJj(workspace.path, [
        "log",
        "-r",
        "@",
        "--no-graph",
        "-T",
        'commit_id ++ "\\t" ++ change_id',
      ])
      yield* requireSuccess(current, "jj log -r @")
      const currentParts = firstLine(current.stdout).split("\t")
      const resultCommit = currentParts[0] || commitId
      const resultChange = currentParts[1] || changeId
      const updated: Workspace = empty
        ? {
            kind: workspace.kind,
            path: workspace.path,
            name: workspace.name,
            root: workspace.root,
            repository: workspace.repository,
            ...(workspace.taskID === undefined ? {} : { taskID: workspace.taskID }),
            ...(workspace.branch === undefined ? {} : { branch: workspace.branch }),
            ...(workspace.bookmark === undefined ? {} : { bookmark: workspace.bookmark }),
            ...(workspace.baseRevision === undefined ? {} : { baseRevision: workspace.baseRevision }),
            resultRevision: workspace.baseRevision ?? resultCommit,
            ...(workspace.integratedAt === undefined ? {} : { integratedAt: workspace.integratedAt }),
            createdAt: workspace.createdAt,
            updatedAt,
          }
        : {
            ...workspace,
            resultRevision: resultCommit,
            change: resultChange,
            updatedAt,
          }
      yield* writeMetadata(updated)
      return updated
    }),
  )
})

const detectTarget = Effect.fn("TaskWorkspace.detectTarget")(function* (workspace: Workspace, directory: string) {
  const detection = yield* detect(directory)
  if (detection.kind === "none")
    return yield* new WorkspaceError({
      code: "no-vcs",
      reason: detection.reason ?? "No Git or jj repository found",
      path: directory,
    })
  if (!detection.supported || detection.root === undefined)
    return yield* new WorkspaceError({
      code: detection.reason?.includes("not installed") ? "binary-missing" : "vcs-failed",
      reason: detection.reason ?? `The ${detection.kind} repository is not supported`,
      path: directory,
    })
  const expectedKind = workspace.kind === "jj-workspace" ? "jj" : "git"
  if (detection.kind !== expectedKind)
    return yield* new WorkspaceError({
      code: "repo-mismatch",
      reason: `Task workspace is ${workspace.kind} but target directory uses ${detection.kind}`,
      path: directory,
    })
  if (path.resolve(workspace.repository) !== path.resolve(detection.root))
    return yield* new WorkspaceError({
      code: "repo-mismatch",
      reason: `Target repository ${detection.root} does not match workspace repository ${workspace.repository}`,
      path: directory,
    })
  return detection
})

const gitIntegrated = (workspace: Workspace, targetRoot: string) =>
  Effect.gen(function* () {
    const revision = workspace.resultRevision ?? workspace.branch
    if (revision === undefined) return false
    const resolved = yield* runGit(targetRoot, ["rev-parse", "--verify", `${revision}^{commit}`])
    if (resolved.exitCode !== 0) return false
    const revisionCommit = firstLine(resolved.stdout)
    const head = yield* runGit(targetRoot, ["rev-parse", "HEAD"])
    yield* requireSuccess(head, "git rev-parse HEAD")
    const headCommit = firstLine(head.stdout)
    const result = yield* runGit(targetRoot, ["merge-base", "--is-ancestor", revisionCommit, headCommit])
    if (result.exitCode === 0) return true
    if (result.exitCode === 1) return false
    return yield* new WorkspaceError({
      code: "vcs-failed",
      reason: "Failed to check whether the task revision is integrated",
      command: "git merge-base --is-ancestor",
      exitCode: result.exitCode,
      stderr: result.stderr.trim(),
    })
  })

const jjIntegrated = (workspace: Workspace, targetRoot: string) =>
  Effect.gen(function* () {
    const revision = workspace.change ?? workspace.resultRevision ?? workspace.baseRevision
    if (revision === undefined) return false
    const result = yield* runJj(targetRoot, [
      "--ignore-working-copy",
      "log",
      "-r",
      `::@ & ${revision}`,
      "--no-graph",
      "-T",
      "commit_id",
    ])
    if (result.exitCode !== 0) return false
    return result.stdout.trim() !== ""
  })

export const isIntegrated = Effect.fn("TaskWorkspace.isIntegrated")(function* (
  workspace: Workspace,
  input: { readonly directory: string },
) {
  const detection = yield* detectTarget(workspace, input.directory)
  const targetRoot = detection.root!
  if (workspace.kind === "git-worktree") return yield* gitIntegrated(workspace, targetRoot)
  return yield* jjIntegrated(workspace, targetRoot)
})

const restoreTargetGit = (targetRoot: string, originalHead: string) =>
  Effect.gen(function* () {
    yield* runGit(targetRoot, ["merge", "--abort"]).pipe(Effect.ignore)
    const head = yield* runGit(targetRoot, ["rev-parse", "HEAD"])
    if (head.exitCode !== 0 || firstLine(head.stdout) !== originalHead)
      yield* runGit(targetRoot, ["reset", "--hard", originalHead]).pipe(Effect.ignore)
  })

const integrateGitAuto = (workspace: Workspace, targetRoot: string, options: AutoIntegrateOptions) =>
  Effect.gen(function* () {
    if (yield* gitIntegrated(workspace, targetRoot)) return { workspace, integrated: true, alreadyIntegrated: true }
    const status = yield* runGit(targetRoot, ["status", "--porcelain"])
    yield* requireSuccess(status, "git status --porcelain")
    if (status.stdout.trim() !== "")
      return yield* new WorkspaceError({
        code: "target-dirty",
        reason: `Target working tree has uncommitted changes: ${targetRoot}`,
        path: targetRoot,
        stderr: status.stdout.trim(),
      })
    const original = yield* runGit(targetRoot, ["rev-parse", "HEAD"])
    yield* requireSuccess(original, "git rev-parse HEAD")
    const originalHead = firstLine(original.stdout)
    const ref = workspace.branch ?? workspace.resultRevision
    if (ref === undefined)
      return yield* new WorkspaceError({
        code: "vcs-failed",
        reason: "Task workspace has no branch or result revision to integrate",
        path: workspace.path,
      })
    const verified = yield* runGit(targetRoot, ["rev-parse", "--verify", `${ref}^{commit}`])
    if (verified.exitCode !== 0)
      return yield* new WorkspaceError({
        code: "vcs-failed",
        reason: `Cannot resolve the task revision to integrate: ${ref}`,
        path: workspace.path,
        stderr: verified.stderr.trim(),
      })
    const merged = yield* runGit(targetRoot, [
      ...defaultAuthor,
      "merge",
      "--no-edit",
      ...(options.message === undefined ? [] : ["-m", options.message]),
      ref,
    ])
    if (merged.exitCode !== 0) {
      const conflicted = yield* runGit(targetRoot, ["diff", "--name-only", "--diff-filter=U"])
      const conflictFiles =
        conflicted.exitCode === 0
          ? conflicted.stdout
              .split("\n")
              .map((line) => line.trim())
              .filter(Boolean)
          : []
      yield* restoreTargetGit(targetRoot, originalHead)
      return yield* new WorkspaceError({
        code: conflictFiles.length > 0 ? "conflict" : "vcs-failed",
        reason:
          conflictFiles.length > 0
            ? `Merging task workspace ${workspace.name} conflicted in ${conflictFiles.length} file(s)`
            : `Failed to merge task workspace ${workspace.name}: ${merged.stderr.trim() || merged.stdout.trim()}`,
        path: targetRoot,
        command: "git merge",
        exitCode: merged.exitCode,
        stderr: merged.stderr.trim(),
        ...(conflictFiles.length > 0 ? { conflictFiles } : {}),
      })
    }
    const head = yield* runGit(targetRoot, ["rev-parse", "HEAD"])
    yield* requireSuccess(head, "git rev-parse HEAD")
    const now = DateTime.formatIso(yield* DateTime.now)
    const updated: Workspace = {
      ...workspace,
      resultRevision: firstLine(head.stdout) || workspace.resultRevision,
      integratedAt: now,
      updatedAt: now,
    }
    yield* writeMetadata(updated)
    return { workspace: updated, integrated: true, alreadyIntegrated: false }
  })

const jjConflictFiles = (targetRoot: string, revision: string) =>
  Effect.gen(function* () {
    const listed = yield* runJj(targetRoot, ["--ignore-working-copy", "resolve", "--list", "-r", revision])
    if (listed.exitCode !== 0) return [] as string[]
    return listed.stdout
      .split("\n")
      .map((line) => line.trim().split(/\s+/)[0] ?? "")
      .filter(Boolean)
  })

const jjConflictState = (targetRoot: string, revision: string) =>
  Effect.gen(function* () {
    const log = yield* runJj(targetRoot, [
      "--ignore-working-copy",
      "log",
      "-r",
      revision,
      "--no-graph",
      "-T",
      "conflict",
    ])
    if (log.exitCode !== 0) return false
    return firstLine(log.stdout) === "true"
  })

const restoreJj = (targetRoot: string, operationId: string) =>
  runJj(targetRoot, ["--ignore-working-copy", "op", "restore", operationId]).pipe(Effect.ignore)

const integrateJjAuto = (workspace: Workspace, targetRoot: string, options: AutoIntegrateOptions) =>
  Effect.gen(function* () {
    if (yield* jjIntegrated(workspace, targetRoot)) return { workspace, integrated: true, alreadyIntegrated: true }
    const op = yield* runJj(targetRoot, [
      "--ignore-working-copy",
      "op",
      "log",
      "--limit",
      "1",
      "--no-graph",
      "-T",
      "id",
    ])
    yield* requireSuccess(op, "jj op log")
    const operationId = firstLine(op.stdout)
    yield* runJj(targetRoot, ["workspace", "update-stale"]).pipe(Effect.ignore)
    const status = yield* runJj(targetRoot, ["diff", "--summary"])
    if (status.exitCode !== 0) {
      yield* restoreJj(targetRoot, operationId)
      return yield* new WorkspaceError({
        code: "vcs-failed",
        reason: "Failed to inspect the target jj working copy",
        path: targetRoot,
        stderr: status.stderr.trim(),
      })
    }
    if (status.stdout.trim() !== "") {
      yield* restoreJj(targetRoot, operationId)
      return yield* new WorkspaceError({
        code: "target-dirty",
        reason: `Target jj working copy has uncommitted changes: ${targetRoot}`,
        path: targetRoot,
        stderr: status.stdout.trim(),
      })
    }
    const revision = workspace.change ?? workspace.resultRevision
    if (revision === undefined)
      return yield* new WorkspaceError({
        code: "vcs-failed",
        reason: "Task workspace has no change or result revision to integrate",
        path: workspace.path,
      })
    const rebased = yield* runJj(targetRoot, ["--ignore-working-copy", "rebase", "-s", revision, "-d", "@"])
    const conflict = yield* jjConflictState(targetRoot, revision)
    if (rebased.exitCode !== 0 || conflict) {
      const conflictFiles = conflict ? yield* jjConflictFiles(targetRoot, revision) : []
      yield* restoreJj(targetRoot, operationId)
      return yield* new WorkspaceError({
        code: conflict || conflictFiles.length > 0 ? "conflict" : "vcs-failed",
        reason:
          conflict || conflictFiles.length > 0
            ? `Rebasing task workspace ${workspace.name} conflicted in ${conflictFiles.length} file(s)`
            : `Failed to rebase task workspace ${workspace.name}: ${rebased.stderr.trim() || rebased.stdout.trim()}`,
        path: targetRoot,
        command: "jj rebase",
        exitCode: rebased.exitCode,
        stderr: rebased.stderr.trim(),
        ...(conflictFiles.length > 0 ? { conflictFiles } : {}),
      })
    }
    const edited = yield* runJj(targetRoot, ["edit", revision])
    if (edited.exitCode !== 0) {
      yield* restoreJj(targetRoot, operationId)
      return yield* new WorkspaceError({
        code: "vcs-failed",
        reason: `Failed to check out the integrated jj change: ${edited.stderr.trim() || edited.stdout.trim()}`,
        path: targetRoot,
        command: "jj edit",
        exitCode: edited.exitCode,
        stderr: edited.stderr.trim(),
      })
    }
    const current = yield* runJj(targetRoot, ["log", "-r", "@", "--no-graph", "-T", 'commit_id ++ "\\t" ++ change_id'])
    yield* requireSuccess(current, "jj log -r @")
    const parts = firstLine(current.stdout).split("\t")
    const now = DateTime.formatIso(yield* DateTime.now)
    const updated: Workspace = {
      ...workspace,
      resultRevision: parts[0] || workspace.resultRevision,
      ...(parts[1] ? { change: parts[1] } : {}),
      integratedAt: now,
      updatedAt: now,
    }
    yield* writeMetadata(updated)
    return { workspace: updated, integrated: true, alreadyIntegrated: false }
  })

export const integrateAuto = Effect.fn("TaskWorkspace.integrateAuto")(function* (
  workspace: Workspace,
  options: AutoIntegrateOptions,
) {
  const detection = yield* detectTarget(workspace, options.directory)
  const targetRoot = detection.root!
  const lockKey = path.resolve(targetRoot)
  return yield* repoLocks.withLock(lockKey)(
    workspace.kind === "git-worktree"
      ? integrateGitAuto(workspace, targetRoot, options)
      : integrateJjAuto(workspace, targetRoot, options),
  )
})

export const integrate = Effect.fn("TaskWorkspace.integrate")(function* (
  workspace: Workspace,
  options: IntegrateOptions,
) {
  if (options.mode === "auto")
    return yield* integrateAuto(workspace, {
      directory: options.directory,
      ...(options.message === undefined ? {} : { message: options.message }),
    })
  const integrated = yield* isIntegrated(workspace, { directory: options.directory })
  return { workspace, integrated, alreadyIntegrated: integrated }
})

export const remove = Effect.fn("TaskWorkspace.remove")(function* (workspace: Workspace, options: RemoveOptions = {}) {
  const root = path.resolve(workspace.root)
  const workspacePath = path.resolve(workspace.path)
  if (!isWithin(root, workspacePath) || path.basename(workspacePath) !== workspace.name)
    return yield* new WorkspaceError({
      code: "invalid-root",
      reason: `Workspace path is not inside its managed root: ${workspace.path}`,
      path: workspace.path,
    })
  const repoRoot = path.resolve(workspace.repository)
  return yield* repoLocks.withLock(repoRoot)(
    Effect.gen(function* () {
      const exists = yield* pathExists(workspace.path)
      if (exists) {
        const stored = yield* readMetadata(root, workspace.name)
        if (stored === undefined)
          return yield* new WorkspaceError({
            code: "foreign",
            reason: `Refusing to remove an unowned worktree: ${workspace.path}`,
            path: workspace.path,
          })
        if (path.resolve(stored.path) !== workspacePath)
          return yield* new WorkspaceError({
            code: "foreign",
            reason: `Workspace metadata does not match the requested path: ${workspace.path}`,
            path: workspace.path,
          })
      }
      const force = options.force ?? false
      if (workspace.kind === "git-worktree") {
        if (exists) {
          if (!force) {
            const status = yield* runGit(workspace.path, ["status", "--porcelain"])
            yield* requireSuccess(status, "git status --porcelain")
            if (status.stdout.trim() !== "")
              return yield* new WorkspaceError({
                code: "dirty",
                reason: `Task workspace has uncommitted changes: ${workspace.path}`,
                path: workspace.path,
                stderr: status.stdout.trim(),
              })
          }
          if (yield* pathExists(repoRoot)) {
            const removed = yield* runGit(repoRoot, [
              "worktree",
              "remove",
              ...(force ? ["--force"] : []),
              workspace.path,
            ])
            if (removed.exitCode !== 0 && !force)
              return yield* new WorkspaceError({
                code: "vcs-failed",
                reason: `Failed to remove Git worktree: ${workspace.path}`,
                path: workspace.path,
                command: "git worktree remove",
                exitCode: removed.exitCode,
                stderr: removed.stderr.trim(),
              })
            if (removed.exitCode !== 0 && force) {
              yield* Effect.promise(() =>
                fs.rm(workspace.path, { recursive: true, force: true }).catch(() => undefined),
              )
              yield* runGit(repoRoot, ["worktree", "prune"]).pipe(Effect.ignore)
            }
          }
        } else {
          yield* runGit(repoRoot, ["worktree", "prune"]).pipe(Effect.ignore)
        }
        yield* Effect.promise(() => fs.rm(workspace.path, { recursive: true, force: true }).catch(() => undefined))
        if (
          workspace.branch !== undefined &&
          /^task\/[a-z0-9-]+$/.test(workspace.branch) &&
          (yield* branchExists(repoRoot, workspace.branch))
        ) {
          yield* runGit(repoRoot, ["branch", "-D", "--", workspace.branch]).pipe(Effect.ignore)
        }
      } else {
        if (exists && !force) {
          yield* runJj(workspace.path, ["workspace", "update-stale"]).pipe(Effect.ignore)
          const status = yield* runJj(workspace.path, ["diff", "--summary"])
          yield* requireSuccess(status, "jj diff --summary")
          if (status.stdout.trim() !== "")
            return yield* new WorkspaceError({
              code: "dirty",
              reason: `Task workspace has uncommitted changes: ${workspace.path}`,
              path: workspace.path,
              stderr: status.stdout.trim(),
            })
        }
        if (yield* pathExists(path.join(repoRoot, ".jj"))) {
          const listed = yield* runJj(repoRoot, [
            "--ignore-working-copy",
            "workspace",
            "list",
            "-T",
            'name ++ "\\t" ++ root ++ "\\n"',
          ])
          if (listed.exitCode === 0) {
            const found = listed.stdout
              .split("\n")
              .map((line) => line.split("\t"))
              .find(([name, rootValue]) => {
                if (name === workspace.name) return true
                if (!rootValue) return false
                return path.resolve(rootValue.trim()) === workspacePath
              })
            if (found?.[0] !== undefined) {
              const forgotten = yield* runJj(repoRoot, ["--ignore-working-copy", "workspace", "forget", found[0]])
              if (forgotten.exitCode !== 0 && !force)
                return yield* new WorkspaceError({
                  code: "vcs-failed",
                  reason: `Failed to forget jj workspace ${found[0]}`,
                  path: workspace.path,
                  command: "jj workspace forget",
                  exitCode: forgotten.exitCode,
                  stderr: forgotten.stderr.trim(),
                })
            }
            if (workspace.bookmark !== undefined && /^task\/[A-Za-z0-9._-]+$/.test(workspace.bookmark))
              yield* runJj(repoRoot, ["--ignore-working-copy", "bookmark", "delete", workspace.bookmark]).pipe(
                Effect.ignore,
              )
          }
        }
        yield* Effect.promise(() => fs.rm(workspace.path, { recursive: true, force: true }).catch(() => undefined))
      }
      yield* removeMetadata(root, workspace.name)
    }),
  )
})

const readMetadataDirectory = (root: string, repository: string): Effect.Effect<readonly Workspace[], WorkspaceError> =>
  Effect.gen(function* () {
    const entries = yield* Effect.tryPromise({
      try: () => fs.readdir(metadataDirectoryPath(root)),
      catch: (cause) => cause,
    }).pipe(
      Effect.catch((cause) =>
        typeof cause === "object" && cause !== null && "code" in cause && cause.code === "ENOENT"
          ? Effect.succeed([] as string[])
          : Effect.fail(
              new WorkspaceError({
                code: "metadata-invalid",
                reason: `Cannot read task workspace metadata under ${root}`,
                path: metadataDirectoryPath(root),
                cause,
              }),
            ),
      ),
    )
    const workspaces: Workspace[] = []
    for (const entry of entries) {
      if (!entry.endsWith(".json")) continue
      const text = yield* Effect.promise(() =>
        fs.readFile(path.join(metadataDirectoryPath(root), entry), "utf8").catch(() => undefined),
      )
      if (text === undefined) continue
      const decoded = Option.getOrUndefined(decodeStoredWorkspace(text))
      if (decoded === undefined) continue
      if (path.resolve(decoded.repository) !== path.resolve(repository)) continue
      workspaces.push(decoded)
    }
    return workspaces
  })

const inspectVcsWorkspaces = (
  detection: Detection,
  root: string,
): Effect.Effect<
  readonly {
    readonly kind: Workspace["kind"]
    readonly path: AbsolutePath
    readonly name: string
  }[],
  never
> =>
  Effect.gen(function* () {
    if (detection.root === undefined || !detection.supported) return []
    if (detection.kind === "git") {
      const listed = yield* runGit(detection.root, ["worktree", "list", "--porcelain"]).pipe(
        Effect.orElseSucceed(() => undefined),
      )
      if (listed === undefined || listed.exitCode !== 0) return []
      const entries: { kind: Workspace["kind"]; path: AbsolutePath; name: string }[] = []
      for (const line of listed.stdout.split("\n")) {
        if (!line.startsWith("worktree ")) continue
        const value = line.slice("worktree ".length).trim()
        if (!value) continue
        const resolved = path.resolve(value)
        if (!isWithin(root, resolved)) continue
        entries.push({
          kind: "git-worktree",
          path: AbsolutePath.make(resolved),
          name: path.basename(resolved),
        })
      }
      return entries
    }
    if (detection.kind === "jj") {
      const listed = yield* runJj(detection.root, [
        "--ignore-working-copy",
        "workspace",
        "list",
        "-T",
        'name ++ "\\t" ++ root ++ "\\n"',
      ]).pipe(Effect.orElseSucceed(() => undefined))
      if (listed === undefined || listed.exitCode !== 0) return []
      const entries: { kind: Workspace["kind"]; path: AbsolutePath; name: string }[] = []
      for (const line of listed.stdout.split("\n")) {
        const separator = line.indexOf("\t")
        if (separator <= 0) continue
        const name = line.slice(0, separator).trim()
        const value = line.slice(separator + 1).trim()
        if (!name || !value) continue
        const resolved = path.resolve(value)
        if (!isWithin(root, resolved)) continue
        entries.push({ kind: "jj-workspace", path: AbsolutePath.make(resolved), name })
      }
      return entries
    }
    return []
  })

export const inspect = Effect.fn("TaskWorkspace.inspect")(function* (directory: string, options: InspectOptions = {}) {
  const detection = yield* detect(directory)
  let root: string
  if (options.root !== undefined) {
    root = path.resolve(options.root)
  } else if (detection.root !== undefined) {
    const autoRoot = yield* ensureRoot(undefined, detection.root)
    root = autoRoot
  } else {
    root = path.resolve(path.join(Global.Path.data, "task-workspace"))
  }
  const repository = detection.root === undefined ? root : detection.root
  const owned = yield* readMetadataDirectory(root, repository)
  const seen = new Set<string>(owned.map((workspace) => path.resolve(workspace.path)))
  const entries: InspectedWorkspace[] = []
  for (const workspace of owned) {
    const exists = yield* pathExists(workspace.path)
    entries.push({
      kind: workspace.kind,
      path: workspace.path,
      name: workspace.name,
      root: workspace.root,
      repository: workspace.repository,
      owned: true,
      exists,
      orphan: !exists,
      ...(workspace.taskID === undefined ? {} : { taskID: workspace.taskID }),
      ...(workspace.branch === undefined ? {} : { branch: workspace.branch }),
      ...(workspace.bookmark === undefined ? {} : { bookmark: workspace.bookmark }),
      ...(workspace.change === undefined ? {} : { change: workspace.change }),
      ...(workspace.baseRevision === undefined ? {} : { baseRevision: workspace.baseRevision }),
      ...(workspace.resultRevision === undefined ? {} : { resultRevision: workspace.resultRevision }),
      ...(workspace.createdAt === undefined ? {} : { createdAt: workspace.createdAt }),
      ...(workspace.updatedAt === undefined ? {} : { updatedAt: workspace.updatedAt }),
      ...(workspace.integratedAt === undefined ? {} : { integratedAt: workspace.integratedAt }),
    })
  }
  const discovered = yield* inspectVcsWorkspaces(detection, root)
  for (const entry of discovered) {
    const resolved = path.resolve(entry.path)
    if (seen.has(resolved)) continue
    seen.add(resolved)
    entries.push({
      kind: entry.kind,
      path: entry.path,
      name: entry.name,
      root: AbsolutePath.make(root),
      repository: AbsolutePath.make(repository),
      owned: false,
      exists: yield* pathExists(entry.path),
      orphan: false,
    })
  }
  return entries
})

export const list = inspect

export const attach = Effect.fn("TaskWorkspace.attach")(function* (
  input: { readonly workspace: Workspace; readonly sessionID: SessionSchema.ID },
  services: AttachServices,
) {
  const pin = yield* services.pin({ sessionID: input.sessionID, directory: input.workspace.path }).pipe(
    Effect.mapError(
      (cause) =>
        new WorkspaceError({
          code: "attach-failed",
          reason: `Failed to pin session ${input.sessionID} to ${input.workspace.path}`,
          path: input.workspace.path,
          cause,
        }),
    ),
  )
  const rollback =
    services.unpin === undefined ? Effect.void : services.unpin({ sessionID: input.sessionID }).pipe(Effect.ignore)
  yield* services.move({ sessionID: input.sessionID, directory: input.workspace.path }).pipe(
    Effect.mapError(
      (cause) =>
        new WorkspaceError({
          code: "attach-failed",
          reason: `Failed to move session ${input.sessionID} into ${input.workspace.path}`,
          path: input.workspace.path,
          cause,
        }),
    ),
    Effect.catch((error) => rollback.pipe(Effect.andThen(Effect.fail(error)))),
  )
  return pin
})
