import type { Goal } from "@opencode/schema/goal"
import type { TaskRun } from "@opencode/schema/task-run"
import type { TaskScheduler } from "@opencode/schema/task-scheduler"
import type { VcsCommitFile, VcsCommitPreview, VcsSummary } from "./vcs"

export const COMMIT_USAGE =
  "Usage: /commit [--all] [--amend] [--signoff] [--message <text>] [--push]"

/** Slash option completion spec for the local TUI /commit command. */
export const COMMIT_SLASH_COMMAND = {
  name: "commit",
  arguments: {
    usage: "[--all] [--amend] [--signoff] [--message <text>] [--push]",
    options: [
      { value: "--all", description: "Commit all changes (staged-only is the default)" },
      { value: "--amend", description: "Amend the previous commit" },
      { value: "--signoff", description: "Add a Signed-off-by trailer" },
      { value: "--message", description: "Use this commit message instead of generating one" },
      { value: "--push", description: "Push after committing (explicit confirmation required)" },
    ],
  },
} as const

export type CommitCommandOptions = {
  readonly all: boolean
  readonly amend: boolean
  readonly signoff: boolean
  readonly message?: string
  readonly push: boolean
}

export type ParseCommitCommandResult =
  | { readonly ok: true; readonly options: CommitCommandOptions }
  | { readonly ok: false; readonly message: string }

function tokenize(input: string): { readonly tokens: string[] } | { readonly error: string } {
  const tokens: string[] = []
  let token = ""
  let quote: "'" | '"' | undefined
  let escaped = false
  let active = false
  for (const character of input) {
    if (escaped) {
      token += character
      active = true
      escaped = false
      continue
    }
    if (character === "\\" && quote !== "'") {
      escaped = true
      active = true
      continue
    }
    if (quote !== undefined) {
      if (character === quote) quote = undefined
      else token += character
      continue
    }
    if (character === "'" || character === '"') {
      quote = character
      active = true
      continue
    }
    if (/\s/u.test(character)) {
      if (active) {
        tokens.push(token)
        token = ""
        active = false
      }
      continue
    }
    token += character
    active = true
  }
  if (quote !== undefined) return { error: `Unclosed ${quote} quote.` }
  if (active) tokens.push(token)
  return { tokens }
}

export function parseCommitCommand(input: string): ParseCommitCommandResult {
  const tokenized = tokenize(input)
  if ("error" in tokenized) return { ok: false, message: `${tokenized.error} ${COMMIT_USAGE}` }
  const tokens = tokenized.tokens
  let all = false
  let amend = false
  let signoff = false
  let push = false
  let message: string | undefined
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index]!
    if (token === "--all") {
      all = true
      continue
    }
    if (token === "--amend") {
      amend = true
      continue
    }
    if (token === "--signoff") {
      signoff = true
      continue
    }
    if (token === "--push") {
      push = true
      continue
    }
    if (token === "--message") {
      const parts: string[] = []
      while (index + 1 < tokens.length && !tokens[index + 1]!.startsWith("--")) {
        parts.push(tokens[++index]!)
      }
      const value = parts.join(" ").trim()
      if (!value) return { ok: false, message: `Option --message requires a value. ${COMMIT_USAGE}` }
      message = value
      continue
    }
    if (token.startsWith("--message=")) {
      const value = token.slice("--message=".length).trim()
      if (!value) return { ok: false, message: `Option --message requires a value. ${COMMIT_USAGE}` }
      message = value
      continue
    }
    if (token.startsWith("-")) {
      return { ok: false, message: `Unknown /commit option: ${token}. ${COMMIT_USAGE}` }
    }
    return { ok: false, message: `Unexpected /commit argument: ${token}. ${COMMIT_USAGE}` }
  }
  return { ok: true, options: { all, amend, signoff, push, ...(message === undefined ? {} : { message }) } }
}

const clip = (value: string, max: number) => {
  const trimmed = value.trim()
  if (trimmed.length <= max) return trimmed
  return `${trimmed.slice(0, max)}\n… (truncated)`
}

export const COMMIT_PROMPT_MAX_DIFF = 12_000
export const COMMIT_PROMPT_MAX_LOG = 2_000
export const COMMIT_PROMPT_MAX_AGENTS = 4_000

export function buildCommitMessagePrompt(input: {
  readonly diff: string
  readonly log?: string
  readonly agents?: string
  readonly status?: string
}): string {
  const sections = [
    "Generate one git commit message for the changes in this repository.",
    [
      "Rules:",
      "- Use conventional commit format: `type(scope): summary`.",
      "- Valid types: feat, fix, docs, chore, refactor, test. The scope is optional; omit it when there is no clear scope.",
      "- The summary must be imperative and specific about the user-visible reason for the change.",
      "- Return only the commit message. Do not include code fences, quotes, or commentary.",
    ].join("\n"),
  ]
  if (input.agents?.trim()) {
    sections.push(`Repository instructions (AGENTS.md):\n${clip(input.agents, COMMIT_PROMPT_MAX_AGENTS)}`)
  }
  if (input.log?.trim()) {
    sections.push(`Recent commits:\n${clip(input.log, COMMIT_PROMPT_MAX_LOG)}`)
  }
  if (input.status?.trim()) {
    sections.push(`Git status:\n${clip(input.status, COMMIT_PROMPT_MAX_LOG)}`)
  }
  sections.push(input.diff.trim() ? `Diff:\n${clip(input.diff, COMMIT_PROMPT_MAX_DIFF)}` : "No diff is available.")
  return sections.join("\n\n")
}

export function cleanCommitMessage(text: string): string {
  let value = text.trim()
  const fenced = value.match(/^```(?:[\w-]+)?\s*\n?([\s\S]*?)\n?\s*```$/)
  if (fenced) value = fenced[1]!.trim()
  value = value.replace(/^commit message:\s*/i, "").trim()
  if (
    value.length >= 2 &&
    ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) &&
    !value.slice(1, -1).includes(value[0]!)
  ) {
    value = value.slice(1, -1).trim()
  }
  return value
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .join("\n")
    .trim()
}

export function commitPreviewFromSummary(summary: VcsSummary): VcsCommitPreview {
  const files: VcsCommitFile[] = summary.files.map((file) => ({
    file: file.file,
    status: file.status,
    staged: file.staged,
    unstaged: file.unstaged,
    untracked: !file.staged && file.unstaged && file.status === "added",
    ...(file.conflict ? { conflict: true } : {}),
  }))
  const staged = files.filter((file) => file.staged)
  const untracked = files.filter((file) => file.untracked)
  const unstaged = files.filter((file) => file.unstaged && !file.untracked)
  const detached = summary.label === "detached"
  return {
    kind: "git",
    branch: summary.label,
    ...(summary.commit ? { head: summary.commit } : {}),
    detached,
    merge: false,
    rebase: false,
    cherryPick: false,
    conflict: summary.conflict,
    staged,
    unstaged,
    untracked,
    stagedStat: staged.length > 0 ? `${staged.length} staged file${staged.length === 1 ? "" : "s"}` : "",
    unstagedStat: unstaged.length > 0 ? `${unstaged.length} unstaged file${unstaged.length === 1 ? "" : "s"}` : "",
  }
}

export type CompletionAuditStatus = "running" | "blocked" | "failed" | "passed" | "pending"

export function completionAuditStatus(completion: Goal.Completion | undefined): CompletionAuditStatus | undefined {
  if (!completion) return undefined
  const runs = completion.runs ?? []
  if (runs.some((run) => run.status === "running")) return "running"
  if (runs.some((run) => run.status === "blocked")) return "blocked"
  if (runs.some((run) => run.status === "failed")) return "failed"
  if (runs.length > 0 && runs.every((run) => run.status === "passed")) return "passed"
  return "pending"
}

export type CommitOrchestrationInput = {
  readonly goal?: Goal.State
  readonly run?: TaskRun.State
  readonly scheduler?: TaskScheduler.State
  readonly hasChanges?: boolean
}

export type CommitOrchestrationSummary = {
  readonly lines: string[]
  readonly warnings: string[]
  readonly suggestion?: string
  readonly completed: boolean
  readonly needsConfirmation: boolean
}

export function summarizeCommitOrchestration(input: CommitOrchestrationInput = {}): CommitOrchestrationSummary {
  const lines: string[] = []
  const warnings: string[] = []
  const goal = input.goal
  const run = input.run
  const scheduler = input.scheduler

  if (goal) {
    const reason = goal.reason ? ` · ${goal.reason}` : ""
    lines.push(`Goal: ${goal.status}${reason}`)
    const audit = completionAuditStatus(goal.completion)
    if (goal.completion) {
      const runs = (goal.completion.runs ?? []).map((item) => `${item.agent}:${item.status}`).join(", ")
      const details = [`round ${goal.completion.rounds}/${goal.completion.maxRounds}`, runs].filter(Boolean).join(" · ")
      lines.push(`Completion audit: ${audit ?? "pending"}${details ? ` · ${details}` : ""}`)
      if (audit === "running" || audit === "blocked" || audit === "failed") {
        warnings.push(`Completion audit is ${audit}.`)
      }
    } else {
      lines.push("Completion audit: not requested")
    }
    if (goal.status !== "complete") warnings.push(`Goal is ${goal.status}.`)
  }

  if (run) {
    const reason = run.reason ? ` · ${run.reason}` : ""
    lines.push(`TaskRun: ${run.status}${reason}`)
    if (run.status !== "complete") warnings.push(`TaskRun is ${run.status}.`)
  }

  if (scheduler) {
    const tasks = scheduler.tasks
    const done = tasks.filter((task) => task.status === "done").length
    const active = tasks.filter((task) => task.status === "active").length
    const pending = tasks.filter((task) => task.status === "pending").length
    const blocked = tasks.filter((task) => task.status === "blocked").length
    const schedulerParts = [`${done}/${tasks.length} done`]
    if (active > 0) schedulerParts.push(`${active} active`)
    if (pending > 0) schedulerParts.push(`${pending} pending`)
    if (blocked > 0) schedulerParts.push(`${blocked} blocked`)
    lines.push(`Scheduler: ${schedulerParts.join(" · ")}`)

    const verificationStatuses = tasks.flatMap((task) => (task.verification ? [task.verification.status] : []))
    const verified = (status: string) => verificationStatuses.filter((value) => value === status).length
    const verifyParts = [
      `passed ${verified("passed")}`,
      `failed ${verified("failed")}`,
      `pending ${verified("pending")}`,
    ]
    if (verified("skipped") > 0) verifyParts.push(`skipped ${verified("skipped")}`)
    const integration = scheduler.integration
    const integrationPart = integration ? ` · integration ${integration.status}` : ""
    lines.push(`Verify: ${verifyParts.join(" · ")}${integrationPart}`)

    const integrationSettled = integration?.status === "passed" || integration?.status === "skipped"
    const unverified = tasks.filter((task) => {
      if (task.status !== "done") return false
      if (task.verification?.status === "passed") return false
      if (integrationSettled) return false
      if (integration === undefined && task.verification?.status === "skipped") return false
      return true
    })
    if (unverified.length > 0) {
      warnings.push(
        `${unverified.length} completed task${unverified.length === 1 ? " remains" : "s remain"} unverified.`,
      )
    }
    const failed = verified("failed") + (integration?.status === "failed" ? 1 : 0)
    if (failed > 0) warnings.push(`Verification failed for ${failed} item${failed === 1 ? "" : "s"}.`)
    if (integration?.status === "pending") warnings.push("Integration verification is pending.")
  }

  const goalComplete = goal?.status === "complete"
  const runComplete = run?.status === "complete"
  const completed = goalComplete || runComplete
  const suggestion = completed && input.hasChanges
    ? `${goalComplete ? "Goal" : "TaskRun"} complete — Commit changes`
    : undefined

  return {
    lines,
    warnings,
    ...(suggestion === undefined ? {} : { suggestion }),
    completed,
    needsConfirmation: warnings.length > 0,
  }
}
