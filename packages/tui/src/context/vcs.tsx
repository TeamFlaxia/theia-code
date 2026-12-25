import type { LocationRef } from "@opencode/client"
import { execFile } from "node:child_process"
import { existsSync } from "node:fs"
import path from "node:path"
import { createEffect, createMemo, createSignal, onCleanup } from "solid-js"
import { useConfig } from "../config"
import {
  commitCommands,
  commitGuidance,
  detectHookFailure,
  detectVcs,
  jjLinkRevset,
  JJ_LINK_TEMPLATE,
  matchJjLinks,
  mutationCommands,
  parseGitBranches,
  parseGitCommitStatus,
  parseGitRemoteBranches,
  parseGitTags,
  parseJjLinks,
  parseGitDiffHunks,
  parseGitHistory,
  parseGitStatus,
  parseJjBookmarks,
  parseJjHistory,
  resolveVcsTool,
  summarizeJj,
  type VcsBranchAction,
  type VcsCommitMode,
  type VcsCommitOptions,
  type VcsCommitPreview,
  type VcsCommitResult,
  type VcsHunkPatch,
  type VcsKind,
  type VcsLinkInfo,
  type VcsLinkRef,
  type VcsListEntry,
  type VcsMutation,
  type VcsSummary,
} from "../util/vcs"
import { errorMessage } from "../util/error"
import { buildCommitMessagePrompt, cleanCommitMessage } from "../util/commit"
import { useToast } from "../ui/toast"
import { useClient } from "./client"
import { useData } from "./data"
import { createSimpleContext } from "./helper"
import { useLocation } from "./location"
import { useRoute } from "./route"
import { useSessionTabs } from "./session-tabs"
import { useSessionTerminals } from "./session-terminals"

const JJ_LOG_TEMPLATE =
  'change_id.short() ++ "\\t" ++ commit_id.short() ++ "\\t" ++ bookmarks.join(" ") ++ "\\t" ++ description.first_line() ++ "\\t" ++ empty ++ "\\t" ++ conflict ++ "\\n"'
const JJ_BOOKMARK_TEMPLATE =
  'name ++ if(remote, "@" ++ remote, "") ++ "\\t" ++ normal_target.change_id().short() ++ "\\t" ++ normal_target.commit_id().short() ++ "\\t" ++ normal_target.description().first_line() ++ "\\t" ++ remote ++ "\\t" ++ normal_target.immutable() ++ "\\t" ++ tracked ++ "\\n"'
const JJ_HISTORY_TEMPLATE =
  'change_id.short() ++ "\\t" ++ commit_id.short() ++ "\\t" ++ bookmarks.join(" ") ++ "\\t" ++ description.first_line() ++ "\\t" ++ immutable ++ "\\n"'

function run(command: string, args: readonly string[], cwd: string, input?: string) {
  return new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
    const child = execFile(
      command,
      args,
      {
        cwd,
        encoding: "utf8",
        maxBuffer: 4 * 1024 * 1024,
        env: { ...process.env, NO_COLOR: "1", JJ_PAGER: "cat", GIT_TERMINAL_PROMPT: "0" },
      },
      (error, stdout, stderr) => {
        if (error) return reject(error)
        resolve({ stdout, stderr })
      },
    )
    child.stdin?.end(input ?? "")
  })
}

function commandFailureOutput(error: unknown) {
  if (error && typeof error === "object") {
    const stderr = "stderr" in error && typeof error.stderr === "string" ? error.stderr.trim() : ""
    const stdout = "stdout" in error && typeof error.stdout === "string" ? error.stdout.trim() : ""
    const output = [stdout, stderr].filter(Boolean).join("\n")
    if (output) return output
  }
  return errorMessage(error)
}

async function gitCommitPreview(directory: string): Promise<VcsCommitPreview> {
  const optional = (args: readonly string[]) =>
    run("git", args, directory).then(
      (result) => result.stdout.trim(),
      () => "",
    )
  const [status, branch, head, stagedStat, unstagedStat, mergeHead, cherryPickHead, gitDir] = await Promise.all([
    run("git", ["status", "--porcelain=v1", "-z"], directory).then(
      (result) => result.stdout,
      () => "",
    ),
    optional(["branch", "--show-current"]),
    optional(["rev-parse", "--short", "HEAD"]),
    optional(["diff", "--cached", "--stat"]),
    optional(["diff", "--stat"]),
    optional(["rev-parse", "-q", "--verify", "MERGE_HEAD"]),
    optional(["rev-parse", "-q", "--verify", "CHERRY_PICK_HEAD"]),
    optional(["rev-parse", "--git-dir"]),
  ])
  const files = parseGitCommitStatus(status)
  const staged = files.filter((file) => file.staged)
  const unstaged = files.filter((file) => file.unstaged && !file.untracked)
  const untracked = files.filter((file) => file.untracked)
  const repository = gitDir ? path.resolve(directory, gitDir) : undefined
  const rebase =
    repository !== undefined &&
    (existsSync(path.join(repository, "rebase-merge")) || existsSync(path.join(repository, "rebase-apply")))
  const detached = branch.length === 0
  return {
    kind: "git",
    branch: detached ? "detached" : branch,
    ...(head ? { head } : {}),
    detached,
    merge: mergeHead.length > 0,
    rebase,
    cherryPick: cherryPickHead.length > 0,
    conflict: files.some((file) => file.conflict),
    staged,
    unstaged,
    untracked,
    stagedStat,
    unstagedStat,
  }
}

export function createVcsRefresh(input: {
  enabled: () => boolean
  canonical: () => string | undefined
  locate: () => { location: LocationRef; canonical: string } | undefined
  detect: (canonical: string) => { kind: VcsKind; git: boolean }
  collect: (kind: VcsKind, location: LocationRef, canonical: string, git: boolean) => Promise<VcsSummary>
  setSummary: (summary: VcsSummary | undefined) => void
}) {
  let generation = 0
  let running = false
  let queued = false
  let summaryTarget: string | undefined

  const clearSummary = () => {
    summaryTarget = undefined
    input.setSummary(undefined)
  }

  const invalidate = () => {
    generation++
    clearSummary()
  }

  const refresh = async () => {
    if (!input.enabled()) return
    if (running) {
      // Invalidate the in-flight attempt for the same target too: the queued refresh will
      // rerun from the latest state, so the older result must not win.
      generation++
      queued = true
      return
    }
    const target = input.locate()
    if (!target) return
    const targetKey = target.canonical
    running = true
    const attempt = ++generation
    const currentAttempt = () => attempt === generation && input.canonical() === targetKey
    try {
      const detected = input.detect(targetKey)
      const kind = detected.kind
      if (kind === "none") {
        if (currentAttempt()) clearSummary()
        return
      }
      const next = await input.collect(kind, target.location, targetKey, detected.git).catch(() => undefined)
      if (!currentAttempt()) return
      if (next === undefined) {
        // Keep the existing summary on a failed same-target refresh, but never carry a
        // different repository's summary across a target switch.
        if (summaryTarget !== targetKey) clearSummary()
        return
      }
      summaryTarget = targetKey
      input.setSummary(next)
    } finally {
      running = false
      if (queued) {
        queued = false
        void refresh()
      }
    }
  }

  return { refresh, invalidate }
}

export const { use: useVcs, provider: VcsProvider } = createSimpleContext({
  name: "Vcs",
  init: () => {
    const config = useConfig()
    const client = useClient()
    const data = useData()
    const route = useRoute()
    const location = useLocation()
    const sessionTabs = useSessionTabs()
    const sessions = useSessionTerminals()
    const toast = useToast()
    const enabled = () => config.data.experimental?.["vcs-dock"] === true
    const [summary, setSummary] = createSignal<VcsSummary>()
    const sessionID = createMemo(() => {
      if (route.data.type === "session") return route.data.sessionID
      return sessionTabs.current()
    })
    const ref = createMemo<LocationRef | undefined>(() => {
      const id = sessionID()
      const session = id ? data.session.get(id) : undefined
      if (session) return session.location
      return location.ref ?? data.location.default()
    })
    const info = createMemo(() => {
      const target = ref()
      return target ? data.location.info(target) : undefined
    })
    const canonical = createMemo(() => info()?.project.canonical)
    const visible = () => enabled() && summary() !== undefined
    const tool = createMemo(() => {
      const current = summary()
      if (!current) return
      return resolveVcsTool(current.kind, config.data.vcs.tool)
    })
    const collectApi = async (kind: VcsKind, target: LocationRef, git: boolean): Promise<VcsSummary> => {
      const [info, status] = await Promise.all([
        client.api.vcs.get({ location: target }).then(
          (result) => result.data,
          () => undefined,
        ),
        client.api.vcs.status({ location: target }).then(
          (result) => result.data,
          () => [],
        ),
      ])
      const files = status.map((file) => ({
        file: file.file,
        status: file.status,
        staged: false,
        unstaged: true,
      }))
      const dirty = files.length
      return {
        kind,
        label: info?.branch.current ?? "detached",
        detail: dirty === 0 ? "clean" : `${dirty} changed file${dirty === 1 ? "" : "s"}`,
        dirty,
        conflict: false,
        files,
        ...(git ? { git: true } : {}),
      }
    }

    const collectGit = async (_target: LocationRef, directory: string): Promise<VcsSummary> => {
      const [branch, status] = await Promise.all([
        run("git", ["branch", "--show-current"], directory),
        run("git", ["status", "--porcelain=v1", "-z"], directory),
      ])
      const files = parseGitStatus(status.stdout)
      const dirty = files.length
      return {
        kind: "git",
        label: branch.stdout.trim() || "detached",
        detail: dirty === 0 ? "clean" : `${dirty} changed file${dirty === 1 ? "" : "s"}`,
        dirty,
        conflict: files.some((file) => file.conflict),
        files,
        git: true,
      }
    }

    const collectJj = async (directory: string, git: boolean): Promise<VcsSummary> => {
      const [log, diff] = await Promise.all([
        run("jj", ["--no-pager", "--color=never", "log", "--no-graph", "-r", "@", "-T", JJ_LOG_TEMPLATE], directory),
        run("jj", ["--no-pager", "--color=never", "diff", "--summary"], directory),
      ])
      return { ...summarizeJj(log.stdout, diff.stdout), ...(git ? { git: true } : {}) }
    }

    // jj owns its colocated Git repository, so render only the preferred kind instead of
    // listing the same files, bookmarks, and history twice.
    const refreshController = createVcsRefresh({
      enabled,
      canonical,
      locate: () => {
        const target = ref()
        const current = info()
        if (!target || !current) return
        return { location: target, canonical: current.project.canonical }
      },
      detect: detectVcs,
      collect: (kind, target, directory, git) =>
        kind === "jj"
          ? collectJj(directory, git)
          : kind === "git"
            ? collectGit(target, directory)
            : collectApi(kind, target, git),
      setSummary,
    })
    const refresh = refreshController.refresh
    for (const type of [
      "session.execution.succeeded",
      "session.execution.failed",
      "session.execution.interrupted",
      "session.revert.committed",
      "session.revert.cleared",
      "session.step.ended",
    ] as const) {
      onCleanup(
        data.on(type, () => {
          void refresh()
        }),
      )
    }

    const launch = async (title: string, command: string, args: string[] = []) => {
      const id = sessionID()
      if (!id) {
        toast.show({ variant: "warning", message: "Open a session to launch a version control tool." })
        return
      }
      try {
        const existing = sessions
          .get(id)
          .terminals.find((terminal) => terminal.title === title && terminal.status === "running")
        if (existing) {
          await sessions.selectTerminal(id, existing.id)
          return
        }
        await sessions.newTerminal(id, {
          command,
          args,
          title,
          cwd: info()?.project.canonical,
          focus: true,
        })
      } catch (error) {
        toast.show({
          variant: "error",
          title: `Failed to open ${title}`,
          message: errorMessage(error),
        })
      }
    }

    const openTool = async () => {
      const current = summary()
      if (!current) return
      const selected = tool()
      if (!selected) {
        const suggestion = current.kind === "jj" ? "lazyjj or jjui" : current.kind === "git" ? "lazygit" : undefined
        toast.show({
          variant: "warning",
          title: "Version control tool not found",
          message: suggestion
            ? `Install ${suggestion} or set vcs.tool in your TUI config.`
            : "Set vcs.tool in your TUI config to an installed version control TUI.",
        })
        return
      }
      await launch(selected.label, selected.command)
    }

    const openCommand = async (title: string, command: string, args: string[]) => {
      await launch(title, command, args)
    }

    const execute = async (
      action: VcsMutation,
      input?: string,
      paths: readonly string[] = [],
      remote?: string,
    ) => {
      const current = summary()
      const target = info()
      if (!current || !target) return
      const commands = mutationCommands(current.kind, action, input, paths, remote)
      if (commands.length === 0) return
      // Version control commands print root-relative paths, so they run from the repository root.
      const cwd = current.kind === "jj" || current.kind === "git" ? target.project.canonical : target.directory
      try {
        for (const command of commands) await run(command.command, command.args, cwd)
        await refresh()
        toast.show({
          variant: "success",
          message:
            action === "push" && input
              ? `Version control: pushed ${input}${remote ? ` to ${remote}` : ""}`
              : `Version control: ${action} completed`,
        })
      } catch (error) {
        toast.show({
          variant: "error",
          title: "Version control action failed",
          message: errorMessage(error),
        })
      }
    }

    const patch = async (file: string, staged: boolean) => {
      const current = summary()
      const target = info()
      if (!current || !target) return ""
      const kind = current.kind
      if (kind === "git")
        return (await run("git", ["diff", ...(staged ? ["--cached"] : []), "--", file], target.project.canonical))
          .stdout
      if (kind === "jj")
        return (await run("jj", ["--no-pager", "--color=never", "diff", "--git", "--", file], target.project.canonical))
          .stdout
      return ""
    }

    const gitBranches = async (): Promise<VcsListEntry[]> => {
      const target = info()
      if (!target) return []
      const [local, remoteBranches, remoteNames] = await Promise.all([
        run(
          "git",
          ["--no-pager", "branch", "--format=%(HEAD)%09%(refname:short)%09%(objectname:short)%09%(contents:subject)"],
          target.project.canonical,
        ),
        run(
          "git",
          ["--no-pager", "branch", "--remotes", "--format=%(refname:short)%09%(objectname:short)%09%(contents:subject)"],
          target.project.canonical,
        ),
        remotes(),
      ])
      return [...parseGitBranches(local.stdout), ...parseGitRemoteBranches(remoteBranches.stdout, remoteNames)]
    }

    const branches = async (): Promise<VcsListEntry[]> => {
      const current = summary()
      const target = info()
      if (!current || !target) return []
      const kind = current.kind
      if (kind === "git") return gitBranches()
      if (kind === "jj") {
        const result = await run(
          "jj",
          ["--no-pager", "--color=never", "bookmark", "list", "--all-remotes", "-T", JJ_BOOKMARK_TEMPLATE],
          target.project.canonical,
        )
        return parseJjBookmarks(result.stdout, current.change)
      }
      return []
    }

    const remotes = async (): Promise<string[]> => {
      const current = summary()
      const target = info()
      if (!current || !target) return []
      try {
        const result =
          current.kind === "jj"
            ? await run("jj", ["--no-pager", "--color=never", "git", "remote", "list"], target.project.canonical)
            : current.kind === "git"
              ? await run("git", ["remote"], target.project.canonical)
              : undefined
        if (!result) return []
        return result.stdout
          .split("\n")
          .map((line) => line.trim().split(/\s+/)[0])
          .filter((name): name is string => Boolean(name))
      } catch {
        return []
      }
    }

    const gitHistory = async (ref?: string): Promise<VcsListEntry[]> => {
      const target = info()
      if (!target) return []
      const result = await run(
        "git",
        [
          "--no-pager",
          "log",
          "--date=short",
          "--topo-order",
          "--pretty=format:%h%x09%ad%x09%an%x09%p%x09%s",
          "-n",
          "100",
          ...(ref ? [ref] : []),
        ],
        target.project.canonical,
      )
      return parseGitHistory(result.stdout)
    }

    const history = async (ref?: string): Promise<VcsListEntry[]> => {
      const current = summary()
      const target = info()
      if (!current || !target) return []
      const kind = current.kind
      if (kind === "git") return gitHistory(ref)
      if (kind === "jj") {
        const result = await run(
          "jj",
          ["--no-pager", "--color=never", "log", "--no-graph", "-r", "::@", "-n", "50", "-T", JJ_HISTORY_TEMPLATE],
          target.project.canonical,
        )
        return parseJjHistory(result.stdout)
      }
      return []
    }

    const tags = async (): Promise<VcsListEntry[]> => {
      const current = summary()
      const target = info()
      if (!current || !target) return []
      if (current.git || current.kind === "git") {
        const result = await run(
          "git",
          ["--no-pager", "tag", "--sort=-creatordate", "--format=%(refname:short)%09%(objectname:short)%09%(contents:subject)"],
          target.project.canonical,
        )
        return parseGitTags(result.stdout)
      }
      if (current.kind === "jj") {
        const result = await run(
          "jj",
          [
            "--no-pager",
            "--color=never",
            "tag",
            "list",
            "-T",
            'name ++ "\\t" ++ normal_target.commit_id().short() ++ "\\t" ++ normal_target.description().first_line() ++ "\\n"',
          ],
          target.project.canonical,
        )
        return parseGitTags(result.stdout)
      }
      return []
    }

    const gitShow = async (ref: string) => {
      const target = info()
      if (!target) return ""
      return (
        await run(
          "git",
          ["--no-pager", "show", "--color=never", "--format=medium", "--stat", "--patch", ref],
          target.project.canonical,
        )
      ).stdout
    }

    const show = async (ref: string) => {
      const current = summary()
      const target = info()
      if (!current || !target) return ""
      const kind = current.kind
      if (kind === "git") return gitShow(ref)
      if (kind === "jj")
        return (await run("jj", ["--no-pager", "--color=never", "show", "--git", "-r", ref], target.project.canonical))
          .stdout
      return ""
    }

    const switchTo = async (ref: string, options?: { localName?: string }) => {
      const current = summary()
      const target = info()
      if (!current || !target) return
      const kind = current.kind
      try {
        if (kind === "git") {
          if (options?.localName) {
            const local = await run(
              "git",
              ["branch", "--list", options.localName, "--format=%(refname:short)"],
              target.project.canonical,
            ).then(
              (result) => result.stdout.trim() === options.localName,
              () => false,
            )
            await run(
              "git",
              local ? ["switch", options.localName] : ["switch", "--track", ref],
              target.project.canonical,
            )
          } else {
            await run("git", ["switch", ref], target.project.canonical)
          }
        } else if (kind === "jj") await run("jj", ["edit", ref], target.project.canonical)
        await refresh()
        toast.show({ variant: "success", message: `Version control: switched to ${ref}` })
      } catch (error) {
        toast.show({
          variant: "error",
          title: "Version control action failed",
          message: errorMessage(error),
        })
      }
    }

    const gitSwitchTo = async (ref: string, options?: { localName?: string }) => {
      const target = info()
      if (!target) return
      try {
        const cwd = target.project.canonical
        const localName = options?.localName
        const local = localName
          ? await run("git", ["branch", "--list", localName, "--format=%(refname:short)"], cwd).then(
              (result) => result.stdout.trim() === localName,
              () => false,
            )
          : await run("git", ["branch", "--list", ref, "--format=%(refname:short)"], cwd).then(
              (result) => result.stdout.trim() === ref,
              () => false,
            )
        if (localName) {
          await run("git", local ? ["switch", localName] : ["switch", "--track", ref], cwd)
        } else if (local) {
          await run("git", ["switch", ref], cwd)
        } else {
          const remote = await run(
            "git",
            ["branch", "--remotes", "--list", ref, "--format=%(refname:short)"],
            cwd,
          ).then(
            (result) => result.stdout.trim() === ref,
            () => false,
          )
          await run("git", remote ? ["switch", "--track", ref] : ["switch", "--detach", ref], cwd)
        }
        await refresh()
        toast.show({ variant: "success", message: `Version control: checked out ${ref}` })
      } catch (error) {
        toast.show({
          variant: "error",
          title: "Version control action failed",
          message: errorMessage(error),
        })
      }
    }

    const gitPush = async (branch?: string, remote?: string) => {
      const target = info()
      if (!target) return
      try {
        await run(
          "git",
          ["push", ...(remote ? ["--set-upstream", remote] : []), ...(branch ? [branch] : [])],
          target.project.canonical,
        )
        await refresh()
        toast.show({
          variant: "success",
          message: `Version control: pushed ${branch ?? "HEAD"}${remote ? ` to ${remote}` : ""}`,
        })
      } catch (error) {
        toast.show({
          variant: "error",
          title: "Version control action failed",
          message: errorMessage(error),
        })
      }
    }

    const pushTag = async (tag: string, remote?: string) => {
      const current = summary()
      const target = info()
      if (!current || !target) return
      const commands = mutationCommands(current.kind, "push_tag", tag, [], remote)
      if (commands.length === 0) return
      try {
        for (const command of commands) await run(command.command, command.args, target.project.canonical)
        await refresh()
        toast.show({
          variant: "success",
          message: `Version control: pushed ${tag === "*" ? "all tags" : `tag ${tag}`}${remote ? ` to ${remote}` : ""}`,
        })
      } catch (error) {
        toast.show({
          variant: "error",
          title: "Version control action failed",
          message: errorMessage(error),
        })
      }
    }

    const startChange = async (ref: string) => {
      const current = summary()
      const target = info()
      if (!current || current.kind !== "jj" || !target) return
      try {
        await run("jj", ["new", ref], target.project.canonical)
        await refresh()
        toast.show({ variant: "success", message: `Version control: started a change from ${ref}` })
      } catch (error) {
        toast.show({
          variant: "error",
          title: "Version control action failed",
          message: errorMessage(error),
        })
      }
    }

    const moveBookmark = async (name: string, target: string) => {
      const current = summary()
      const targetLocation = info()
      if (!current || current.kind !== "jj" || !targetLocation) return
      try {
        await run("jj", ["bookmark", "move", name, "--to", target], targetLocation.project.canonical)
        await refresh()
        toast.show({ variant: "success", message: `Version control: moved ${name} to ${target}` })
      } catch (error) {
        toast.show({
          variant: "error",
          title: "Version control action failed",
          message: errorMessage(error),
        })
      }
    }

    const branchAction = async (
      action: VcsBranchAction,
      input: { name?: string; previous?: string; target?: string },
    ) => {
      const current = summary()
      const target = info()
      if (!current || !target) return
      const kind = current.kind
      try {
        if (kind === "git") {
          if (action === "create" && input.name) {
            await run(
              "git",
              input.target ? ["branch", input.name, input.target] : ["switch", "-c", input.name],
              target.project.canonical,
            )
          }
          if (action === "delete" && input.previous)
            await run("git", ["branch", "-d", input.previous], target.project.canonical)
          if (action === "rename" && input.previous && input.name)
            await run("git", ["branch", "-m", input.previous, input.name], target.project.canonical)
        } else if (kind === "jj") {
          if (action === "create" && input.name)
            await run("jj", ["bookmark", "set", input.name, "-r", input.target ?? "@"], target.project.canonical)
          if (action === "delete" && input.previous)
            await run("jj", ["bookmark", "delete", input.previous], target.project.canonical)
          if (action === "rename" && input.previous && input.name)
            await run("jj", ["bookmark", "rename", input.previous, input.name], target.project.canonical)
        }
        await refresh()
        toast.show({ variant: "success", message: `Version control: ${action} completed` })
      } catch (error) {
        toast.show({
          variant: "error",
          title: "Version control action failed",
          message: errorMessage(error),
        })
      }
    }

    const commitPreview = async (): Promise<VcsCommitPreview | undefined> => {
      const current = summary()
      const target = info()
      if (!current || !target || current.kind !== "git") return
      return gitCommitPreview(target.project.canonical)
    }

    const commit = async (options: VcsCommitOptions = {}): Promise<VcsCommitResult> => {
      const current = summary()
      const target = info()
      if (!current || !target) return { ok: false, kind: "error", message: "No repository is selected." }
      if (current.kind !== "git") {
        const guidance = commitGuidance(current.kind)
        if (guidance) return { ok: false, kind: "guidance", message: guidance.message, guidance }
        return { ok: false, kind: "error", message: "This repository cannot be committed from here." }
      }
      if (current.conflict) {
        return { ok: false, kind: "error", message: "Resolve conflicts before committing." }
      }
      const mode = options.mode ?? "staged"
      if (!options.amend && mode === "staged" && !current.files.some((file) => file.staged)) {
        return { ok: false, kind: "nothing", message: "No staged changes to commit." }
      }
      if (!options.amend && mode === "all" && current.dirty === 0) {
        return { ok: false, kind: "nothing", message: "No changes to commit." }
      }
      const explicit = options.message?.trim() ?? ""
      const messageResult = explicit
        ? { ok: true as const, message: explicit }
        : options.generateMessage
          ? await Promise.resolve()
              .then(() => options.generateMessage!())
              .then(
                (value) => ({ ok: true as const, message: value.trim() }),
                (error) => ({
                  ok: false as const,
                  message: `Commit message generation failed: ${commandFailureOutput(error)}`,
                }),
              )
          : { ok: true as const, message: "" }
      if (!messageResult.ok) return { ok: false, kind: "error", message: messageResult.message }
      if (!messageResult.message) return { ok: false, kind: "error", message: "A commit message is required." }
      const commands = commitCommands("git", { ...options, message: messageResult.message }, messageResult.message)
      if (commands.length === 0) return { ok: false, kind: "error", message: "Nothing to commit." }
      const cwd = target.project.canonical
      const output: string[] = []
      try {
        for (const command of commands) {
          const result = await run(command.command, command.args, cwd)
          const captured = [result.stdout.trim(), result.stderr.trim()].filter(Boolean).join("\n")
          if (captured) output.push(captured)
        }
      } catch (error) {
        const message = commandFailureOutput(error)
        const hook = detectHookFailure(message)
        return hook ? { ok: false, kind: "hook", message, hook } : { ok: false, kind: "error", message }
      }
      await refresh()
      if (!options.push) return { ok: true, output: output.join("\n") }
      if (current.label === "detached") {
        return {
          ok: true,
          output: output.join("\n"),
          pushed: false,
          pushError: "Cannot push from a detached HEAD.",
        }
      }
      const branch = current.label
      const pushCommands = mutationCommands("git", "push", branch, [], options.remote)
      const pushOutput: string[] = []
      try {
        for (const command of pushCommands) {
          const result = await run(command.command, command.args, cwd)
          const captured = [result.stdout.trim(), result.stderr.trim()].filter(Boolean).join("\n")
          if (captured) pushOutput.push(captured)
        }
        await refresh()
        return { ok: true, output: output.join("\n"), pushed: true, pushOutput: pushOutput.join("\n") }
      } catch (error) {
        return { ok: true, output: output.join("\n"), pushed: false, pushError: commandFailureOutput(error) }
      }
    }

    const generateCommitMessage = async (mode: VcsCommitMode = "staged"): Promise<string> => {
      const current = summary()
      const target = info()
      const id = sessionID()
      if (!current || !target || current.kind !== "git") {
        throw new Error("Commit message generation requires a Git repository.")
      }
      if (!id) throw new Error("Open a session to generate a commit message.")
      const cwd = target.project.canonical
      const optional = (args: readonly string[]) =>
        run("git", args, cwd).then(
          (result) => result.stdout.trim(),
          () => "",
        )
      const [stagedDiff, stagedStat, log, unstagedDiff, unstagedStat, status] = await Promise.all([
        optional(["--no-pager", "diff", "--cached"]),
        optional(["--no-pager", "diff", "--cached", "--stat"]),
        optional(["--no-pager", "log", "-n", "10", "--pretty=format:%s"]),
        mode === "all" ? optional(["--no-pager", "diff"]) : Promise.resolve(""),
        mode === "all" ? optional(["--no-pager", "diff", "--stat"]) : Promise.resolve(""),
        mode === "all" ? optional(["status", "--short"]) : Promise.resolve(""),
      ])
      const agentsPath = path.join(cwd, "AGENTS.md")
      const agents = existsSync(agentsPath)
        ? await Bun.file(agentsPath)
            .text()
            .catch(() => "")
        : ""
      const diff = [
        stagedDiff
          ? `Staged diff${stagedStat ? ` (${stagedStat.split("\n").at(-1) ?? stagedStat})` : ""}:\n${stagedDiff}`
          : "",
        mode === "all" && unstagedDiff
          ? `Unstaged diff${unstagedStat ? ` (${unstagedStat.split("\n").at(-1) ?? unstagedStat})` : ""}:\n${unstagedDiff}`
          : "",
      ]
        .filter(Boolean)
        .join("\n\n")
      const prompt = buildCommitMessagePrompt({ diff, log, agents, status })
      const result = await client.api.session.generate({ sessionID: id, prompt })
      const message = cleanCommitMessage(result.text)
      if (!message) throw new Error("Commit message generation returned an empty message.")
      return message
    }

    const hunks = async (file: string, cached: boolean): Promise<VcsHunkPatch> => {
      const target = info()
      if (!target) return { header: "", hunks: [] }
      const result = await run("git", ["diff", ...(cached ? ["--cached"] : []), "--", file], target.project.canonical)
      return parseGitDiffHunks(result.stdout)
    }

    const applyHunks = async (patch: string, reverse: boolean) => {
      const target = info()
      if (!target) return
      try {
        await run("git", ["apply", "--cached", ...(reverse ? ["-R"] : [])], target.project.canonical, patch)
        await refresh()
        toast.show({ variant: "success", message: reverse ? "Hunks unstaged" : "Hunks staged" })
      } catch (error) {
        toast.show({
          variant: "error",
          title: "Hunk operation failed",
          message: errorMessage(error),
        })
      }
    }

    createEffect(() => {
      // The target can change while a refresh is in flight. Invalidate it immediately so its
      // result can never be applied after the switch.
      refreshController.invalidate()
      if (!enabled()) return
      if (!canonical()) return
      let disposed = false
      void refresh()
      const interval = setInterval(() => {
        if (!disposed) void refresh()
      }, config.data.vcs.refresh_interval)
      onCleanup(() => {
        disposed = true
        clearInterval(interval)
      })
    })

    const jjRepository = () => {
      const current = summary()
      const target = info()
      if (!current || current.kind !== "jj" || !target) return
      return { cwd: target.project.canonical }
    }

    const resolveLinks = async (refs: ReadonlyArray<VcsLinkRef>): Promise<Record<string, VcsLinkInfo>> => {
      const repository = jjRepository()
      if (!repository || refs.length === 0) return {}
      const revset = jjLinkRevset(refs)
      if (!revset) return {}
      try {
        const result = await run(
          "jj",
          ["--no-pager", "--color=never", "log", "--no-graph", "-r", revset, "-T", JJ_LINK_TEMPLATE],
          repository.cwd,
        )
        return matchJjLinks(refs, parseJjLinks(result.stdout))
      } catch {
        // One malformed change ID must not hide every other link. Retry each reference on its own.
        const result: Record<string, VcsLinkInfo> = {}
        for (const ref of refs) {
          const single = jjLinkRevset([ref])
          if (!single) continue
          try {
            const output = await run(
              "jj",
              ["--no-pager", "--color=never", "log", "--no-graph", "-r", single, "-T", JJ_LINK_TEMPLATE],
              repository.cwd,
            )
            Object.assign(result, matchJjLinks([ref], parseJjLinks(output.stdout)))
          } catch {
            // A task with a broken reference stays unlinked.
          }
        }
        return result
      }
    }

    const jjAction = async (
      title: string,
      args: readonly string[],
      options: { refresh?: boolean; success?: string } = {},
    ) => {
      const repository = jjRepository()
      if (!repository) return undefined
      try {
        const result = await run("jj", ["--no-pager", "--color=never", ...args], repository.cwd)
        if (options.refresh !== false) await refresh()
        if (options.success) toast.show({ variant: "success", message: options.success })
        return result.stdout.trim()
      } catch (error) {
        toast.show({ title, message: errorMessage(error), variant: "error" })
        return undefined
      }
    }

    const newTaskChange = async (message: string) => {
      const result = await jjAction("Unable to create a change", ["new", "-m", message], {
        success: "Version control: started a change",
      })
      if (result === undefined) return
      const change = await jjAction("Unable to read the new change", [
        "log",
        "--no-graph",
        "-r",
        "@",
        "-T",
        "change_id.short()",
      ])
      return change || undefined
    }

    const describeTask = async (ref: string, message: string) =>
      (await jjAction("Unable to describe the change", ["describe", "-r", ref, "-m", message], {
        success: "Version control: described the change",
      })) !== undefined

    const bookmarkTask = async (ref: string, bookmark: string) =>
      (await jjAction("Unable to set the bookmark", ["bookmark", "set", bookmark, "-r", ref], {
        success: `Version control: set ${bookmark}`,
      })) !== undefined

    const editTask = async (ref: string) =>
      (await jjAction("Unable to edit the change", ["edit", ref], {
        success: `Version control: switched to ${ref}`,
      })) !== undefined

    const squashTask = async (ref: string) =>
      (await jjAction("Unable to squash the change", ["squash", "--from", ref], {
        success: "Version control: squashed the change",
      })) !== undefined

    const abandonTask = async (ref: string) =>
      (await jjAction("Unable to abandon the change", ["abandon", ref], {
        success: "Version control: abandoned the change",
      })) !== undefined

    const isAncestor = async (ancestor: string, descendant: string) => {
      const repository = jjRepository()
      if (!repository) return false
      try {
        const result = await run(
          "jj",
          ["--no-pager", "--color=never", "log", "--no-graph", "-r", `${ancestor} & ::${descendant}`, "-T", "change_id.short()"],
          repository.cwd,
        )
        return result.stdout.trim().length > 0
      } catch {
        return false
      }
    }

    return {
      visible,
      summary,
      tool,
      refresh,
      openTool,
      openCommand,
      execute,
      patch,
      branches,
      gitBranches,
      remotes,
      history,
      gitHistory,
      tags,
      show,
      gitShow,
      switchTo,
      gitSwitchTo,
      gitPush,
      pushTag,
      commitPreview,
      generateCommitMessage,
      commit,
      startChange,
      moveBookmark,
      branchAction,
      hunks,
      applyHunks,
      resolveLinks,
      newTaskChange,
      describeTask,
      bookmarkTask,
      editTask,
      squashTask,
      abandonTask,
      isAncestor,
    }
  },
})
