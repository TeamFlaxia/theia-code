import { describe, expect } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { Effect } from "effect"
import { AbsolutePath } from "@opencode/core/schema"
import { TaskWorkspace } from "@opencode/core/session/task-workspace"
import { SessionSchema } from "@opencode/core/session/schema"
import { Layer } from "effect"
import { git, initGit } from "./fixture/git"
import { withTempDir } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"

const it = testEffect(Layer.empty)
const jjAvailable = Bun.which("jj") !== null
const jjIt = jjAvailable ? it.live : it.live.skip

async function exec(cwd: string, command: string[]) {
  const proc = Bun.spawn(command, {
    cwd,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  return { exitCode, stdout, stderr }
}

const createRepo = (repo: string, files: Record<string, string> = { "README.md": "base\n" }) =>
  Effect.promise(async () => {
    await fs.mkdir(repo, { recursive: true })
    await initGit(repo)
    for (const [name, content] of Object.entries(files)) {
      const file = path.join(repo, name)
      await fs.mkdir(path.dirname(file), { recursive: true })
      await fs.writeFile(file, content)
    }
    await git(repo, "add", "-A")
    await git(repo, "commit", "-m", "initial")
  })

const initJj = (repo: string) =>
  Effect.gen(function* () {
    const initialized = yield* Effect.promise(() => exec(repo, ["jj", "git", "init", "--colocate"]))
    if (initialized.exitCode !== 0) return yield* Effect.die(new Error(`jj git init failed: ${initialized.stderr}`))
  })

const writeFile = (file: string, content: string) =>
  Effect.promise(async () => {
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, content)
  })

const readFile = (file: string) => Effect.promise(() => fs.readFile(file, "utf8"))

const pathExists = (target: string) =>
  Effect.promise(() =>
    fs
      .access(target)
      .then(() => true)
      .catch(() => false),
  )

describe("TaskWorkspace naming", () => {
  it.live("generates deterministic, traversal-safe bounded names", () =>
    Effect.gen(function* () {
      const first = TaskWorkspace.workspaceName({ taskID: "../../etc/passwd", name: "../../evil name" })
      const second = TaskWorkspace.workspaceName({ taskID: "../../etc/passwd", name: "../../evil name" })
      const other = TaskWorkspace.workspaceName({ taskID: "other task", name: "../../evil name" })
      expect(first).toBe(second)
      expect(first).not.toBe(other)
      expect(first).toMatch(/^[a-z0-9][a-z0-9-]*-[0-9a-f]{8}$/)
      expect(first.includes("/")).toBe(false)
      expect(first.includes("..")).toBe(false)
      expect(first.length).toBeLessThanOrEqual(49)
      const long = TaskWorkspace.workspaceName({ taskID: "x".repeat(500) })
      expect(long.length).toBeLessThanOrEqual(49)
      expect(long).toMatch(/^[a-z0-9][a-z0-9-]*-[0-9a-f]{8}$/)
    }),
  )

  it.live("rejects a root inside the repository and keeps traversal names under the root", () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        const repo = path.join(tmp.path, "repo")
        const root = path.join(tmp.path, "workspaces")
        yield* createRepo(repo)
        const inside = yield* Effect.flip(
          TaskWorkspace.create({ directory: repo, taskID: "task-a", root: path.join(repo, "worktrees") }),
        )
        expect(inside.code).toBe("root-inside-repo")

        const created = yield* TaskWorkspace.create({
          directory: repo,
          taskID: "task-a",
          name: "../../evil name",
          root,
        })
        expect(path.dirname(created.path)).toBe(path.resolve(root))
        expect(path.basename(created.path)).toBe(created.name)
        expect(path.basename(created.path).includes("/")).toBe(false)
        expect(path.basename(created.path).includes("..")).toBe(false)
      }),
    ),
  )
})

describe("TaskWorkspace git lifecycle", () => {
  it.live("detects git and creates a worktree at the requested base on a task branch", () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        const repo = path.join(tmp.path, "repo")
        const root = path.join(tmp.path, "workspaces")
        yield* createRepo(repo)
        const head = (yield* Effect.promise(() => exec(repo, ["git", "rev-parse", "HEAD"]))).stdout.trim()
        const detection = yield* TaskWorkspace.detect(repo)
        expect(detection.kind).toBe("git")
        expect(detection.supported).toBe(true)
        expect(String(detection.root)).toBe(repo)
        expect(detection.baseRevision).toBe(head)

        const workspace = yield* TaskWorkspace.create({
          directory: repo,
          taskID: "parser",
          name: "Feature Parser!",
          root,
        })
        expect(workspace.kind).toBe("git-worktree")
        expect(workspace.baseRevision).toBe(head)
        expect(workspace.branch?.startsWith("task/")).toBe(true)
        expect(yield* pathExists(workspace.path)).toBe(true)
        const branch = yield* Effect.promise(() => exec(workspace.path, ["git", "rev-parse", "--abbrev-ref", "HEAD"]))
        expect(branch.stdout.trim()).toBe(workspace.branch ?? "")
        const workspaceHead = yield* Effect.promise(() => exec(workspace.path, ["git", "rev-parse", "HEAD"]))
        expect(workspaceHead.stdout.trim()).toBe(head)
      }),
    ),
  )

  it.live("allocates a collision suffix for the same task", () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        const repo = path.join(tmp.path, "repo")
        const root = path.join(tmp.path, "workspaces")
        yield* createRepo(repo)
        const first = yield* TaskWorkspace.create({ directory: repo, taskID: "parser", name: "same", root })
        const second = yield* TaskWorkspace.create({ directory: repo, taskID: "parser", name: "same", root })
        expect(second.name).toBe(`${first.name}-2`)
        expect(second.path).not.toBe(first.path)
        expect(second.branch).not.toBe(first.branch)
        expect(yield* pathExists(first.path)).toBe(true)
        expect(yield* pathExists(second.path)).toBe(true)
      }),
    ),
  )

  it.live("runs setup commands sequentially and rolls back on failure", () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        const repo = path.join(tmp.path, "repo")
        const root = path.join(tmp.path, "workspaces")
        yield* createRepo(repo)
        const success = yield* TaskWorkspace.create({
          directory: repo,
          taskID: "setup-ok",
          root,
          setup: ["printf one > one.txt", "printf two > two.txt"],
        })
        expect(yield* readFile(path.join(success.path, "one.txt"))).toBe("one")
        expect(yield* readFile(path.join(success.path, "two.txt"))).toBe("two")

        const failure = yield* Effect.flip(
          TaskWorkspace.create({
            directory: repo,
            taskID: "setup-fail",
            root,
            setup: ["printf partial > partial.txt", "exit 7"],
          }),
        )
        expect(failure.code).toBe("setup-failed")
        expect(failure.exitCode).toBe(7)
        const failedPath = path.join(root, TaskWorkspace.workspaceName({ taskID: "setup-fail" }))
        expect(yield* pathExists(failedPath)).toBe(false)
        const listed = yield* Effect.promise(() => exec(repo, ["git", "worktree", "list", "--porcelain"]))
        expect(listed.stdout.includes(failedPath)).toBe(false)
        const branches = yield* Effect.promise(() => exec(repo, ["git", "branch", "--list", "task/*"]))
        expect(branches.stdout.includes(`task/${TaskWorkspace.workspaceName({ taskID: "setup-fail" })}`)).toBe(false)
      }),
    ),
  )

  it.live("finalizes with and without changes", () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        const repo = path.join(tmp.path, "repo")
        const root = path.join(tmp.path, "workspaces")
        yield* createRepo(repo)
        const workspace = yield* TaskWorkspace.create({ directory: repo, taskID: "finalize", root })
        const clean = yield* TaskWorkspace.finalize(workspace)
        expect(clean.resultRevision).toBe(workspace.baseRevision)

        yield* writeFile(path.join(workspace.path, "feature.txt"), "work\n")
        const changed = yield* TaskWorkspace.finalize(workspace, { message: "Add feature" })
        expect(changed.resultRevision).not.toBe(workspace.baseRevision)
        const log = yield* Effect.promise(() => exec(workspace.path, ["git", "log", "-1", "--format=%s"]))
        expect(log.stdout.trim()).toBe("Add feature")
        const status = yield* Effect.promise(() => exec(workspace.path, ["git", "status", "--porcelain"]))
        expect(status.stdout.trim()).toBe("")

        const again = yield* TaskWorkspace.finalize(changed)
        expect(again.resultRevision).toBe(changed.resultRevision)
      }),
    ),
  )

  it.live("integrates automatically, is idempotent, and merges diverged target", () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        const repo = path.join(tmp.path, "repo")
        const root = path.join(tmp.path, "workspaces")
        yield* createRepo(repo)
        const workspace = yield* TaskWorkspace.create({ directory: repo, taskID: "integrate", root })
        yield* writeFile(path.join(workspace.path, "feature.txt"), "feature\n")
        const finalized = yield* TaskWorkspace.finalize(workspace, { message: "Feature" })

        yield* writeFile(path.join(repo, "other.txt"), "other\n")
        yield* Effect.promise(async () => {
          await git(repo, "add", "other.txt")
          await git(repo, "commit", "-m", "Other work")
        })

        const integrated = yield* TaskWorkspace.integrate(finalized, { directory: repo, mode: "auto" })
        expect(integrated.integrated).toBe(true)
        expect(integrated.alreadyIntegrated).toBe(false)
        expect(yield* readFile(path.join(repo, "feature.txt"))).toBe("feature\n")
        expect(yield* readFile(path.join(repo, "other.txt"))).toBe("other\n")
        const status = yield* Effect.promise(() => exec(repo, ["git", "status", "--porcelain"]))
        expect(status.stdout.trim()).toBe("")
        expect(yield* TaskWorkspace.isIntegrated(integrated.workspace, { directory: repo })).toBe(true)

        const again = yield* TaskWorkspace.integrateAuto(integrated.workspace, { directory: repo })
        expect(again.integrated).toBe(true)
        expect(again.alreadyIntegrated).toBe(true)
      }),
    ),
  )

  it.live("returns target-dirty without touching the target", () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        const repo = path.join(tmp.path, "repo")
        const root = path.join(tmp.path, "workspaces")
        yield* createRepo(repo)
        const workspace = yield* TaskWorkspace.create({ directory: repo, taskID: "dirty-target", root })
        yield* writeFile(path.join(workspace.path, "feature.txt"), "feature\n")
        const finalized = yield* TaskWorkspace.finalize(workspace)
        yield* writeFile(path.join(repo, "README.md"), "local edit\n")

        const error = yield* Effect.flip(TaskWorkspace.integrateAuto(finalized, { directory: repo }))
        expect(error.code).toBe("target-dirty")
        expect(yield* readFile(path.join(repo, "README.md"))).toBe("local edit\n")
        expect(yield* pathExists(path.join(repo, "feature.txt"))).toBe(false)
      }),
    ),
  )

  it.live("aborts a conflicted merge, reports files, and restores the target", () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        const repo = path.join(tmp.path, "repo")
        const root = path.join(tmp.path, "workspaces")
        yield* createRepo(repo)
        const workspace = yield* TaskWorkspace.create({ directory: repo, taskID: "conflict", root })
        yield* writeFile(path.join(workspace.path, "README.md"), "workspace\n")
        const finalized = yield* TaskWorkspace.finalize(workspace)
        yield* writeFile(path.join(repo, "README.md"), "target\n")
        yield* Effect.promise(async () => {
          await git(repo, "add", "README.md")
          await git(repo, "commit", "-m", "Target change")
        })
        const before = (yield* Effect.promise(() => exec(repo, ["git", "rev-parse", "HEAD"]))).stdout.trim()

        const error = yield* Effect.flip(TaskWorkspace.integrateAuto(finalized, { directory: repo }))
        expect(error.code).toBe("conflict")
        expect(error.conflictFiles).toEqual(["README.md"])
        expect(yield* readFile(path.join(repo, "README.md"))).toBe("target\n")
        const after = (yield* Effect.promise(() => exec(repo, ["git", "rev-parse", "HEAD"]))).stdout.trim()
        expect(after).toBe(before)
        const status = yield* Effect.promise(() => exec(repo, ["git", "status", "--porcelain"]))
        expect(status.stdout.trim()).toBe("")
        const mergeHead = yield* Effect.promise(() => exec(repo, ["git", "rev-parse", "--verify", "MERGE_HEAD"]))
        expect(mergeHead.exitCode).not.toBe(0)
      }),
    ),
  )

  it.live("manual integrate never merges and reports external integration", () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        const repo = path.join(tmp.path, "repo")
        const root = path.join(tmp.path, "workspaces")
        yield* createRepo(repo)
        const workspace = yield* TaskWorkspace.create({ directory: repo, taskID: "manual", root })
        yield* writeFile(path.join(workspace.path, "feature.txt"), "feature\n")
        const finalized = yield* TaskWorkspace.finalize(workspace)

        const pending = yield* TaskWorkspace.integrate(finalized, { directory: repo, mode: "manual" })
        expect(pending.integrated).toBe(false)
        expect(pending.alreadyIntegrated).toBe(false)
        expect(yield* pathExists(path.join(repo, "feature.txt"))).toBe(false)

        yield* Effect.promise(() => git(repo, "merge", "--no-edit", finalized.branch!))
        expect(yield* TaskWorkspace.isIntegrated(finalized, { directory: repo })).toBe(true)
        const done = yield* TaskWorkspace.integrate(finalized, { directory: repo, mode: "manual" })
        expect(done.integrated).toBe(true)
        expect(done.alreadyIntegrated).toBe(true)
        expect(yield* readFile(path.join(repo, "feature.txt"))).toBe("feature\n")
      }),
    ),
  )

  it.live("removes worktrees and owned branches idempotently and handles dirty/foreign safety", () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        const repo = path.join(tmp.path, "repo")
        const root = path.join(tmp.path, "workspaces")
        yield* createRepo(repo)
        const workspace = yield* TaskWorkspace.create({ directory: repo, taskID: "remove", root })
        const finalized = yield* TaskWorkspace.finalize(workspace)
        yield* writeFile(path.join(workspace.path, "feature.txt"), "feature\n")

        const dirty = yield* Effect.flip(TaskWorkspace.remove(finalized))
        expect(dirty.code).toBe("dirty")
        expect(yield* pathExists(finalized.path)).toBe(true)

        yield* TaskWorkspace.remove(finalized, { force: true })
        expect(yield* pathExists(finalized.path)).toBe(false)
        const listed = yield* Effect.promise(() => exec(repo, ["git", "worktree", "list", "--porcelain"]))
        expect(listed.stdout.includes(finalized.path)).toBe(false)
        const branch = yield* Effect.promise(() => exec(repo, ["git", "branch", "--list", finalized.branch!]))
        expect(branch.stdout.trim()).toBe("")
        yield* TaskWorkspace.remove(finalized, { force: true })

        const foreignPath = path.join(root, "foreign-worktree")
        yield* Effect.promise(() => git(repo, "worktree", "add", foreignPath, "-b", "other"))
        const foreign = {
          ...finalized,
          name: "foreign-worktree",
          path: AbsolutePath.make(foreignPath),
          branch: "other",
        }
        const refused = yield* Effect.flip(TaskWorkspace.remove(foreign, { force: true }))
        expect(refused.code).toBe("foreign")
        expect(yield* pathExists(foreignPath)).toBe(true)
      }),
    ),
  )

  it.live("inspects owned worktrees, orphan metadata, and foreign worktrees under root", () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        const repo = path.join(tmp.path, "repo")
        const root = path.join(tmp.path, "workspaces")
        yield* createRepo(repo)
        const owned = yield* TaskWorkspace.create({ directory: repo, taskID: "inspect", root })
        const orphan = yield* TaskWorkspace.create({ directory: repo, taskID: "orphan", root })
        yield* Effect.promise(() => fs.rm(orphan.path, { recursive: true, force: true }))
        const foreignPath = path.join(root, "external")
        yield* Effect.promise(() => git(repo, "worktree", "add", foreignPath, "-b", "external"))

        const listed = yield* TaskWorkspace.inspect(repo, { root })
        const ownedEntry = listed.find((entry) => entry.name === owned.name)
        expect(ownedEntry?.owned).toBe(true)
        expect(ownedEntry?.exists).toBe(true)
        expect(ownedEntry?.orphan).toBe(false)
        expect(ownedEntry?.kind).toBe("git-worktree")
        const orphanEntry = listed.find((entry) => entry.name === orphan.name)
        expect(orphanEntry?.owned).toBe(true)
        expect(orphanEntry?.exists).toBe(false)
        expect(orphanEntry?.orphan).toBe(true)
        const foreignEntry = listed.find((entry) => entry.name === "external")
        expect(foreignEntry?.owned).toBe(false)
        expect(String(foreignEntry?.path)).toBe(foreignPath)
      }),
    ),
  )

  it.live("serializes concurrent creates without corrupting the repository", () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        const repo = path.join(tmp.path, "repo")
        const root = path.join(tmp.path, "workspaces")
        yield* createRepo(repo)
        const [first, second] = yield* Effect.all(
          [
            TaskWorkspace.create({ directory: repo, taskID: "parallel", name: "same", root }),
            TaskWorkspace.create({ directory: repo, taskID: "parallel", name: "same", root }),
          ],
          { concurrency: 2 },
        )
        expect(first.name).not.toBe(second.name)
        expect(first.branch).not.toBe(second.branch)
        expect(yield* pathExists(first.path)).toBe(true)
        expect(yield* pathExists(second.path)).toBe(true)
        const listed = yield* Effect.promise(() => exec(repo, ["git", "worktree", "list", "--porcelain"]))
        expect(listed.exitCode).toBe(0)
        expect(listed.stdout).toContain(first.path)
        expect(listed.stdout).toContain(second.path)
      }),
    ),
  )

  it.live("fails preflight in a directory without a supported VCS", () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        const empty = path.join(tmp.path, "empty")
        yield* Effect.promise(() => fs.mkdir(empty))
        const detection = yield* TaskWorkspace.detect(empty)
        expect(detection.kind).toBe("none")
        expect(detection.supported).toBe(false)
        const error = yield* Effect.flip(
          TaskWorkspace.create({ directory: empty, taskID: "none", root: path.join(tmp.path, "workspaces") }),
        )
        expect(error.code).toBe("no-vcs")
      }),
    ),
  )

  it.live("pins and moves a session through attach and rolls back the pin on move failure", () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        const repo = path.join(tmp.path, "repo")
        const root = path.join(tmp.path, "workspaces")
        yield* createRepo(repo)
        const workspace = yield* TaskWorkspace.create({ directory: repo, taskID: "attach", root })
        const sessionID = SessionSchema.ID.make("ses_task_workspace")
        const calls: string[] = []
        yield* TaskWorkspace.attach(
          { workspace, sessionID },
          {
            pin: (input) =>
              Effect.sync(() => {
                calls.push(`pin:${input.directory}`)
                return input
              }),
            unpin: (input) =>
              Effect.sync(() => {
                calls.push(`unpin:${input.sessionID}`)
              }),
            move: (input) =>
              Effect.sync(() => {
                calls.push(`move:${input.directory}`)
              }),
          },
        )
        expect(calls).toEqual([`pin:${workspace.path}`, `move:${workspace.path}`])

        calls.length = 0
        const error = yield* Effect.flip(
          TaskWorkspace.attach(
            { workspace, sessionID },
            {
              pin: () => Effect.void,
              unpin: (input) =>
                Effect.sync(() => {
                  calls.push(`unpin:${input.sessionID}`)
                }),
              move: () => Effect.fail(new Error("move failed")),
            },
          ),
        )
        expect(error.code).toBe("attach-failed")
        expect(calls).toEqual([`unpin:${sessionID}`])
      }),
    ),
  )
})

describe("TaskWorkspace jj lifecycle", () => {
  jjIt("prefers jj in a colocated repository and refuses an explicit Git worktree", () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        const repo = path.join(tmp.path, "repo")
        const root = path.join(tmp.path, "workspaces")
        yield* createRepo(repo)
        yield* initJj(repo)
        const detection = yield* TaskWorkspace.detect(repo)
        expect(detection.kind).toBe("jj")
        expect(detection.colocated).toBe(true)
        expect(detection.supported).toBe(true)
        expect(typeof detection.baseRevision).toBe("string")

        const workspace = yield* TaskWorkspace.create({ directory: repo, taskID: "jj-task", root })
        expect(workspace.kind).toBe("jj-workspace")
        expect(workspace.bookmark?.startsWith("task/")).toBe(true)
        expect(yield* pathExists(path.join(workspace.path, ".jj"))).toBe(true)

        const before = yield* Effect.promise(() => exec(repo, ["git", "worktree", "list", "--porcelain"]))
        const error = yield* Effect.flip(
          TaskWorkspace.create({
            directory: repo,
            taskID: "jj-worktree",
            root,
            preferred: "worktree",
          }),
        )
        expect(error.code).toBe("unsupported-vcs")
        const after = yield* Effect.promise(() => exec(repo, ["git", "worktree", "list", "--porcelain"]))
        expect(after.stdout).toBe(before.stdout)
      }),
    ),
  )

  jjIt("creates, finalizes, integrates, detects conflicts, and removes jj workspaces", () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        const repo = path.join(tmp.path, "repo")
        const root = path.join(tmp.path, "workspaces")
        yield* createRepo(repo)
        yield* initJj(repo)

        const workspace = yield* TaskWorkspace.create({ directory: repo, taskID: "jj-work", root })
        yield* writeFile(path.join(workspace.path, "feature.txt"), "feature\n")
        const finalized = yield* TaskWorkspace.finalize(workspace, { message: "JJ feature" })
        expect(finalized.resultRevision).toBeDefined()
        expect(finalized.change).toBeDefined()
        expect(finalized.bookmark).toBe(workspace.bookmark)
        expect(yield* TaskWorkspace.isIntegrated(finalized, { directory: repo })).toBe(false)

        const integrated = yield* TaskWorkspace.integrateAuto(finalized, { directory: repo })
        expect(integrated.integrated).toBe(true)
        expect(integrated.alreadyIntegrated).toBe(false)
        expect(yield* readFile(path.join(repo, "feature.txt"))).toBe("feature\n")
        expect(yield* TaskWorkspace.isIntegrated(integrated.workspace, { directory: repo })).toBe(true)
        const again = yield* TaskWorkspace.integrateAuto(integrated.workspace, { directory: repo })
        expect(again.alreadyIntegrated).toBe(true)

        const listed = yield* TaskWorkspace.inspect(repo, { root })
        expect(listed.some((entry) => entry.name === workspace.name && entry.owned)).toBe(true)
        yield* TaskWorkspace.remove(integrated.workspace, { force: true })
        expect(yield* pathExists(integrated.workspace.path)).toBe(false)
        yield* TaskWorkspace.remove(integrated.workspace, { force: true })

        const conflictWorkspace = yield* TaskWorkspace.create({ directory: repo, taskID: "jj-conflict", root })
        yield* writeFile(path.join(conflictWorkspace.path, "README.md"), "workspace\n")
        const conflictFinalized = yield* TaskWorkspace.finalize(conflictWorkspace, { message: "Workspace conflict" })
        yield* writeFile(path.join(repo, "README.md"), "target\n")
        yield* Effect.promise(() => exec(repo, ["jj", "describe", "-m", "Target change"]))
        yield* Effect.promise(() => exec(repo, ["jj", "new"]))
        const error = yield* Effect.flip(TaskWorkspace.integrateAuto(conflictFinalized, { directory: repo }))
        expect(error.code).toBe("conflict")
        expect(error.conflictFiles).toContain("README.md")
        expect(yield* readFile(path.join(repo, "README.md"))).toBe("target\n")
        expect(yield* TaskWorkspace.isIntegrated(conflictFinalized, { directory: repo })).toBe(false)
      }),
    ),
  )

  jjIt("rolls back a jj workspace when setup fails", () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        const repo = path.join(tmp.path, "repo")
        const root = path.join(tmp.path, "workspaces")
        yield* createRepo(repo)
        yield* initJj(repo)
        const name = TaskWorkspace.workspaceName({ taskID: "jj-setup-fail" })
        const error = yield* Effect.flip(
          TaskWorkspace.create({
            directory: repo,
            taskID: "jj-setup-fail",
            root,
            setup: ["exit 3"],
          }),
        )
        expect(error.code).toBe("setup-failed")
        expect(yield* pathExists(path.join(root, name))).toBe(false)
        const workspaces = yield* Effect.promise(() =>
          exec(repo, ["jj", "--ignore-working-copy", "workspace", "list", "-T", 'name ++ "\\n"']),
        )
        expect(workspaces.stdout.split("\n").map((line) => line.trim())).not.toContain(name)
      }),
    ),
  )
})
