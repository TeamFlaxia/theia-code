import { accessSync, constants, existsSync, statSync } from "node:fs"
import path from "node:path"

export type VcsKind = "jj" | "git" | "hg" | "none"
export type VcsToolID = "lazygit" | "lazyjj" | "jjui"
export type VcsToolPreference = "auto" | VcsToolID
export type VcsMutation =
  | "describe"
  | "new"
  | "squash"
  | "abandon"
  | "bookmark"
  | "fetch"
  | "push"
  | "push_tag"
  | "track"
  | "untrack"
  | "commit"
  | "commit_all"
  | "pull"
  | "stage"
  | "unstage"
  | "split"
  | "split_parallel"
  | "edit"

export type VcsCommand = {
  readonly command: string
  readonly args: readonly string[]
}

export type VcsFile = {
  readonly file: string
  readonly status: "added" | "modified" | "deleted"
  readonly staged: boolean
  readonly unstaged: boolean
  readonly conflict?: boolean
}

export type VcsCommitFile = {
  readonly file: string
  readonly status: VcsFile["status"]
  readonly staged: boolean
  readonly unstaged: boolean
  readonly untracked: boolean
  readonly conflict?: boolean
}

export type VcsCommitMode = "staged" | "all"

/** Shared commit workflow options. Interactive callers confirm all-mode, amend, signoff, and push explicitly. */
export type VcsCommitOptions = {
  readonly message?: string
  /** Supplies the commit message when `message` is omitted, e.g. for a /commit command. */
  readonly generateMessage?: () => string | Promise<string>
  /** Defaults to "staged": commit only staged changes. "all" stages everything first. */
  readonly mode?: VcsCommitMode
  readonly amend?: boolean
  readonly signoff?: boolean
  /** Push after a successful commit. Interactive callers must confirm this separately. */
  readonly push?: boolean
  readonly remote?: string
}

export type VcsCommitPreview = {
  readonly kind: VcsKind
  readonly branch: string
  readonly head?: string
  readonly detached: boolean
  readonly merge: boolean
  readonly rebase: boolean
  readonly cherryPick: boolean
  readonly conflict: boolean
  readonly staged: readonly VcsCommitFile[]
  readonly unstaged: readonly VcsCommitFile[]
  readonly untracked: readonly VcsCommitFile[]
  readonly stagedStat: string
  readonly unstagedStat: string
}

export type VcsCommitGuidance = {
  readonly kind: "jj" | "hg"
  readonly title: string
  readonly message: string
  readonly commands: readonly string[]
}

export type VcsCommitResult =
  | {
      readonly ok: true
      readonly output?: string
      readonly pushed?: boolean
      readonly pushOutput?: string
      readonly pushError?: string
    }
  | {
      readonly ok: false
      readonly kind?: "error" | "hook" | "guidance" | "nothing"
      readonly message: string
      readonly hook?: string
      readonly guidance?: VcsCommitGuidance
    }

export type VcsListEntry = {
  readonly id: string
  readonly label: string
  readonly name?: string
  readonly detail?: string
  readonly current?: boolean
  readonly remote?: boolean
  readonly remoteName?: string
  readonly tracked?: boolean
  readonly immutable?: boolean
  readonly merge?: boolean
  readonly tag?: boolean
}

export type VcsBranchAction = "create" | "delete" | "rename"

export type VcsHunk = {
  readonly header: string
  readonly text: string
  readonly additions: number
  readonly deletions: number
}

export type VcsHunkPatch = {
  readonly header: string
  readonly hunks: readonly VcsHunk[]
}

export type VcsTool = {
  readonly id: VcsToolID
  readonly label: string
  readonly command: string
}

export const JJ_LINK_TEMPLATE =
  'change_id.short() ++ "\\t" ++ commit_id.short() ++ "\\t" ++ bookmarks.join(" ") ++ "\\t" ++ description.first_line() ++ "\\t" ++ empty ++ "\\t" ++ conflict ++ "\\t" ++ immutable ++ "\\t" ++ parents.map(|p| p.change_id().short()).join(" ") ++ "\\n"'

export type VcsLinkInfo = {
  readonly change: string
  readonly commit: string
  readonly bookmarks: readonly string[]
  readonly description: string
  readonly empty: boolean
  readonly conflict: boolean
  readonly immutable: boolean
  readonly parents: readonly string[]
}

export type VcsLinkRef = {
  readonly key: string
  readonly bookmark?: string
  readonly change?: string
}

export type VcsSummary = {
  readonly kind: VcsKind
  readonly label: string
  readonly detail: string
  readonly change?: string
  readonly commit?: string
  readonly bookmarks?: string
  readonly description?: string
  readonly dirty: number
  readonly conflict: boolean
  readonly files: readonly VcsFile[]
  /** True when a Git repository is available, including a Git repository colocated with jj. */
  readonly git?: boolean
}

const PREFERRED_TOOLS: Record<VcsKind, readonly VcsToolID[]> = {
  jj: ["lazyjj", "jjui"],
  git: ["lazygit"],
  hg: [],
  none: [],
}

export function detectVcsKind(canonical: string): VcsKind {
  // A colocated Git repository is part of jj's storage, not a second project to render.
  if (existsSync(path.join(canonical, ".jj"))) return "jj"
  if (existsSync(path.join(canonical, ".git"))) return "git"
  if (existsSync(path.join(canonical, ".hg"))) return "hg"
  return "none"
}

/**
 * jj and Git can share one working copy. The primary kind stays jj so changes and
 * bookmarks are not rendered twice, while the git flag exposes the Git refs and
 * history that jj does not own.
 */
export function detectVcs(canonical: string): { kind: VcsKind; git: boolean } {
  const git = existsSync(path.join(canonical, ".git"))
  const kind = detectVcsKind(canonical)
  return { kind, git: git || kind === "git" }
}

export function parseJjLog(output: string) {
  const line = output.trimEnd().split("\n").at(-1) ?? ""
  const parts = line.split("\t")
  // A description may contain tabs, so only the fixed leading and trailing fields are positional.
  const description = parts.slice(3, -2).join("\t")
  return {
    change: parts[0] ?? "",
    commit: parts[1] ?? "",
    bookmarks: parts[2] ?? "",
    description,
    empty: parts.at(-2) === "true",
    conflict: parts.at(-1) === "true",
  }
}

export function parseJjLinks(output: string): VcsLinkInfo[] {
  return output
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => {
      const parts = line.split("\t")
      return {
        change: parts[0] ?? "",
        commit: parts[1] ?? "",
        bookmarks: (parts[2] ?? "").split(" ").filter(Boolean),
        description: parts.slice(3, -4).join("\t"),
        empty: parts.at(-4) === "true",
        conflict: parts.at(-3) === "true",
        immutable: parts.at(-2) === "true",
        parents: (parts.at(-1) ?? "").split(" ").filter(Boolean),
      }
    })
}

export function jjLinkRevset(refs: readonly VcsLinkRef[]) {
  return [
    ...new Set(
      refs.flatMap((ref) => [
        ref.bookmark ? `bookmarks(${JSON.stringify(ref.bookmark)})` : undefined,
        ref.change,
      ]),
    ),
  ]
    .filter((value): value is string => Boolean(value))
    .join(" | ")
}

export function matchJjLinks(refs: readonly VcsLinkRef[], links: readonly VcsLinkInfo[]) {
  const result: Record<string, VcsLinkInfo> = {}
  for (const ref of refs) {
    const found = links.find(
      (link) =>
        (ref.change !== undefined && link.change === ref.change) ||
        (ref.bookmark !== undefined && link.bookmarks.includes(ref.bookmark)),
    )
    if (found) result[ref.key] = found
  }
  return result
}

export function parseJjFiles(output: string): VcsFile[] {
  return output
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .flatMap((line) => {
      const entry = line.slice(2).trim()
      if (!entry) return []
      const code = line[0]
      // Renames render as `R {old => new}`; the fileset commands take the new path.
      const file =
        code === "R" && entry.startsWith("{") && entry.endsWith("}")
          ? entry.slice(entry.indexOf("=>") + 2, -1).trim()
          : entry
      return [
        {
          file,
          status: code === "A" || code === "?" ? "added" : code === "D" ? "deleted" : "modified",
          staged: false,
          unstaged: true,
        } satisfies VcsFile,
      ]
    })
}

export function parseJjDiffSummary(output: string) {
  return parseJjFiles(output).length
}

export function parseGitStatus(output: string): VcsFile[] {
  const entries = output.split("\0")
  const files: VcsFile[] = []
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index]
    if (!entry) continue
    const x = entry[0] ?? " "
    const y = entry[1] ?? " "
    const file = entry.slice(3)
    if (!file) continue
    // Rename and copy entries carry the original path in the next NUL field.
    if (x === "R" || x === "C") index++
    const code = x === " " || x === "?" ? y : x
    files.push({
      file,
      status: code === "A" || code === "?" ? "added" : code === "D" ? "deleted" : "modified",
      staged: x !== " " && x !== "?",
      unstaged: y !== " " || x === "?",
      conflict: x === "U" || y === "U" || (x === "A" && y === "A") || (x === "D" && y === "D"),
    })
  }
  return files
}

/** Parses Git status including the untracked flag needed by the commit preview. */
export function parseGitCommitStatus(output: string): VcsCommitFile[] {
  const entries = output.split("\0")
  const files: VcsCommitFile[] = []
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index]
    if (!entry) continue
    const x = entry[0] ?? " "
    const y = entry[1] ?? " "
    const file = entry.slice(3)
    if (!file) continue
    if (x === "R" || x === "C") index++
    const code = x === " " || x === "?" ? y : x
    files.push({
      file,
      status: code === "A" || code === "?" ? "added" : code === "D" ? "deleted" : "modified",
      staged: x !== " " && x !== "?",
      unstaged: y !== " " || x === "?",
      untracked: x === "?" && y === "?",
      conflict: x === "U" || y === "U" || (x === "A" && y === "A") || (x === "D" && y === "D"),
    })
  }
  return files
}

export function parseGitBranches(output: string): VcsListEntry[] {
  return output
    .split("\n")
    .filter(Boolean)
    .flatMap((line) => {
      const [head, name, commit, ...subject] = line.split("\t")
      if (!name || name.startsWith("(")) return []
      return [
        {
          id: name,
          label: name,
          name,
          current: head.trim() === "*",
          detail: [commit, subject.join("\t")].filter(Boolean).join(" · "),
        },
      ]
    })
}

export function parseGitRemoteBranches(output: string, remotes: readonly string[] = []): VcsListEntry[] {
  return output
    .split("\n")
    .filter(Boolean)
    .flatMap((line) => {
      const [ref, commit, ...subject] = line.split("\t")
      if (!ref || ref.endsWith("/HEAD")) return []
      // Remote names may contain slashes, so prefer the longest configured remote prefix.
      const remoteName =
        remotes
          .filter((remote) => ref.startsWith(`${remote}/`))
          .toSorted((a, b) => b.length - a.length)[0] ??
        (remotes.length === 0 ? ref.slice(0, Math.max(0, ref.indexOf("/"))) : undefined)
      if (!remoteName) return []
      const name = ref.slice(remoteName.length + 1)
      if (!name) return []
      return [
        {
          id: ref,
          label: ref,
          name,
          remote: true,
          remoteName,
          detail: [commit, subject.join("\t")].filter(Boolean).join(" · "),
        },
      ]
    })
}

export function parseGitHistory(output: string): VcsListEntry[] {
  return output
    .split("\n")
    .filter(Boolean)
    .flatMap((line) => {
      const [id, date, author, ...rest] = line.split("\t")
      if (!id) return []
      // The history format appends the parent list before the subject. Accept the older
      // three-field format as well so a stale command or fixture still parses.
      const parentField = rest.length >= 2 ? rest[0] : undefined
      const newFormat =
        parentField !== undefined &&
        (parentField === "" || /^[0-9a-f]{7,40}( [0-9a-f]{7,40})*$/.test(parentField))
      const parents = newFormat ? parentField : undefined
      const subject = (newFormat ? rest.slice(1) : rest).join("\t") || "(no subject)"
      const merge = parents ? parents.split(" ").length > 1 : false
      return [
        {
          id,
          label: subject,
          detail: [id, date, author, merge ? "merge" : undefined].filter(Boolean).join(" · "),
          ...(merge ? { merge: true } : {}),
        },
      ]
    })
}

export function parseGitTags(output: string): VcsListEntry[] {
  return output
    .split("\n")
    .filter(Boolean)
    .flatMap((line) => {
      const [name, commit, ...subject] = line.split("\t")
      if (!name) return []
      return [
        {
          id: name,
          label: name,
          name,
          detail: [commit, subject.join("\t")].filter(Boolean).join(" · "),
          tag: true,
        },
      ]
    })
}

export function parseJjBookmarks(output: string, currentChange?: string): VcsListEntry[] {
  return output
    .split("\n")
    .filter(Boolean)
    .flatMap((line) => {
      const [label, change, commit, ...rest] = line.split("\t")
      const tracked = rest.at(-1) === "true"
      const immutable = rest.at(-2) === "true"
      const remote = rest.at(-3) ?? ""
      // The colocated Git repository appears as the internal `git` remote; it mirrors
      // the local bookmarks and would only duplicate them in the list.
      if (!label || remote === "git") return []
      const subject = rest.slice(0, -3).join("\t")
      const name = remote ? label.slice(0, label.lastIndexOf("@")) : label
      return [
        {
          id: label,
          label,
          name,
          current: !remote && currentChange !== undefined && change === currentChange,
          detail: [commit, subject].filter(Boolean).join(" · "),
          ...(remote ? { remote: true, remoteName: remote, tracked } : {}),
          ...(immutable ? { immutable: true } : {}),
        },
      ]
    })
}

export function parseJjHistory(output: string): VcsListEntry[] {
  return output
    .split("\n")
    .filter(Boolean)
    .flatMap((line) => {
      const [change, commit, bookmarks, ...rest] = line.split("\t")
      if (!change) return []
      const immutable = rest.at(-1) === "true"
      return [
        {
          id: change,
          label: rest.slice(0, -1).join("\t") || "(no description)",
          detail: [change, commit, bookmarks].filter(Boolean).join(" · "),
          ...(immutable ? { immutable: true } : {}),
        },
      ]
    })
}

export function parseGitDiffHunks(patch: string): VcsHunkPatch {
  const starts = [...patch.matchAll(/^@@/gm)].map((match) => match.index)
  if (starts.length === 0) return { header: patch, hunks: [] }
  const header = patch.slice(0, starts[0])
  const hunks = starts.map((start, index) => {
    const text = patch.slice(start, starts[index + 1] ?? patch.length)
    const lines = text.split("\n")
    return {
      header: lines[0] ?? "",
      text,
      additions: lines.filter((line) => line.startsWith("+")).length,
      deletions: lines.filter((line) => line.startsWith("-")).length,
    } satisfies VcsHunk
  })
  return { header, hunks }
}

export function buildHunkPatch(patch: VcsHunkPatch, selected: readonly VcsHunk[]) {
  return patch.header + selected.map((hunk) => hunk.text).join("")
}

export function summarizeJj(log: string, diff: string): VcsSummary {
  const parsed = parseJjLog(log)
  const files = parseJjFiles(diff)
  const dirty = files.length
  return {
    kind: "jj",
    label: parsed.bookmarks || parsed.change || "working copy",
    detail: parsed.description || (dirty === 0 ? "clean" : `${dirty} changed file${dirty === 1 ? "" : "s"}`),
    dirty,
    conflict: parsed.conflict,
    files,
    ...(parsed.change ? { change: parsed.change } : {}),
    ...(parsed.commit ? { commit: parsed.commit } : {}),
    ...(parsed.bookmarks ? { bookmarks: parsed.bookmarks } : {}),
    ...(parsed.description ? { description: parsed.description } : {}),
  }
}

export function mutationCommands(
  kind: VcsKind,
  action: VcsMutation,
  input?: string,
  paths: readonly string[] = [],
  remote?: string,
): VcsCommand[] {
  const value = input?.trim()
  if (kind === "jj") {
    if (action === "describe") return value ? [{ command: "jj", args: ["describe", "-m", value] }] : []
    if (action === "new") return [{ command: "jj", args: ["new"] }]
    if (action === "squash") return [{ command: "jj", args: ["squash", "--use-destination-message"] }]
    if (action === "abandon") return [{ command: "jj", args: ["abandon", "@"] }]
    if (action === "bookmark") return value ? [{ command: "jj", args: ["bookmark", "set", value, "-r", "@"] }] : []
    if (action === "split")
      return value && paths.length ? [{ command: "jj", args: ["split", "-m", value, "--", ...paths] }] : []
    if (action === "split_parallel")
      return value && paths.length ? [{ command: "jj", args: ["split", "-p", "-m", value, "--", ...paths] }] : []
    if (action === "edit") return value ? [{ command: "jj", args: ["edit", value] }] : []
    if (action === "fetch") {
      const args = ["git", "fetch", ...(remote ? ["--remote", remote] : [])]
      if (value === "tracked") args.push("--tracked")
      else if (value === "bookmarks") args.push("--branch", "*")
      else if (value === "tags") args.push("--tag", "*")
      return [{ command: "jj", args }]
    }
    if (action === "push")
      return [
        {
          command: "jj",
          args: ["git", "push", ...(value ? ["--bookmark", value] : []), ...(remote ? ["--remote", remote] : [])],
        },
      ]
    if (action === "push_tag")
      return [
        {
          command: "jj",
          args: ["git", "push", ...(value ? ["--tag", value] : ["--tag", "*"]), ...(remote ? ["--remote", remote] : [])],
        },
      ]
    if (action === "track") return value ? [{ command: "jj", args: ["bookmark", "track", value] }] : []
    if (action === "untrack") return value ? [{ command: "jj", args: ["bookmark", "untrack", value] }] : []
    return []
  }
  if (kind === "git") {
    if (action === "commit") return value ? [{ command: "git", args: ["commit", "-m", value] }] : []
    if (action === "commit_all")
      return value
        ? [
            { command: "git", args: ["add", "-A"] },
            { command: "git", args: ["commit", "-m", value] },
          ]
        : []
    if (action === "stage") return paths.length ? [{ command: "git", args: ["add", "--", ...paths] }] : []
    if (action === "unstage")
      return paths.length ? [{ command: "git", args: ["restore", "--staged", "--", ...paths] }] : []
    if (action === "fetch")
      return [
        { command: "git", args: remote ? ["fetch", "--prune", remote] : ["fetch", "--all", "--prune"] },
      ]
    if (action === "pull") return [{ command: "git", args: ["pull", "--ff-only"] }]
    if (action === "push")
      return [
        {
          command: "git",
          args: [
            "push",
            ...(remote ? ["--set-upstream", remote] : []),
            ...(value ? [value] : []),
          ],
        },
      ]
    if (action === "push_tag")
      return [
        {
          command: "git",
          args: ["push", ...(remote ? [remote] : []), ...(value && value !== "*" ? [value] : ["--tags"])],
        },
      ]
    return []
  }
  return []
}

export function commitCommands(kind: VcsKind, options: VcsCommitOptions, message?: string): VcsCommand[] {
  if (kind !== "git") return []
  const value = (message ?? options.message)?.trim()
  if (!value) return []
  // Hooks run normally: never add --no-verify here.
  const args = ["commit"]
  if (options.amend) args.push("--amend")
  if (options.signoff) args.push("--signoff")
  args.push("-m", value)
  const command = { command: "git", args } satisfies VcsCommand
  if (options.mode === "all") return [{ command: "git", args: ["add", "-A"] }, command]
  return [command]
}

export function commitGuidance(kind: VcsKind): VcsCommitGuidance | undefined {
  if (kind === "jj") {
    return {
      kind: "jj",
      title: "Use jj to save this change",
      message:
        "jj records working-copy changes automatically, so there is no git staging area or commit step. Describe the change, start a new change, or set a bookmark instead.",
      commands: ['jj describe -m "<message>"', "jj new", "jj bookmark set <name> -r @"],
    }
  }
  if (kind === "hg") {
    return {
      kind: "hg",
      title: "Mercurial commits are unsupported here",
      message:
        "Mercurial (hg) commits are unsupported in this version control view. Run hg commit in a terminal or open an external tool.",
      commands: ['hg commit -m "<message>"'],
    }
  }
  return
}

export function detectHookFailure(output: string): string | undefined {
  const lines = output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  const index = lines.findIndex(
    (line) =>
      /(?:^|[\/\\.\s_-])(?:pre-commit|pre-merge-commit|prepare-commit-msg|commit-msg|post-commit|pre-push)(?:[\/\\.\s:_-]|$)/i.test(
        line,
      ) ||
      /\b(?:husky|hook)\b.*\b(?:fail(?:ed)?|exited|declined|error|aborted)\b/i.test(line) ||
      /\b(?:fail(?:ed)?|exited|declined|aborted)\b.*\b(?:hook|husky)\b/i.test(line),
  )
  if (index === -1) return
  return lines.slice(index).join("\n")
}

export function resolveVcsTool(
  kind: VcsKind,
  preference: VcsToolPreference,
  environment: Readonly<Record<string, string | undefined>> = process.env,
): VcsTool | undefined {
  if (kind === "none") return
  const candidates = preference === "auto" ? PREFERRED_TOOLS[kind] : [preference]
  for (const id of candidates) {
    const command = findExecutable(id, environment)
    if (command) return { id, label: id, command }
  }
}

export function findExecutable(
  command: string,
  environment: Readonly<Record<string, string | undefined>> = process.env,
) {
  const search = environment.PATH ?? environment.Path ?? ""
  const extensions = process.platform === "win32" ? (environment.PATHEXT ?? ".EXE;.CMD;.BAT;.COM").split(";") : [""]
  for (const directory of search.split(path.delimiter)) {
    if (!directory) continue
    for (const extension of extensions) {
      const file = path.join(directory, command + extension)
      if (isExecutable(file)) return file
    }
  }
}

function isExecutable(file: string) {
  try {
    if (!statSync(file).isFile()) return false
    if (process.platform !== "win32") accessSync(file, constants.X_OK)
    return true
  } catch {
    return false
  }
}
