import { describe, expect, test } from "bun:test"
import {
  buildCommitMessagePrompt,
  cleanCommitMessage,
  COMMIT_PROMPT_MAX_DIFF,
  COMMIT_USAGE,
  completionAuditStatus,
  parseCommitCommand,
  summarizeCommitOrchestration,
  type CommitOrchestrationInput,
} from "../../src/util/commit"

const goal = (
  status: "active" | "paused" | "complete",
  overrides: Partial<NonNullable<CommitOrchestrationInput["goal"]>> = {},
): NonNullable<CommitOrchestrationInput["goal"]> => ({
  id: "goal_1",
  objective: "Ship the commit command",
  status,
  rounds: 1,
  maxRounds: 10,
  boot: "boot",
  updatedAt: 1,
  ...overrides,
})

const run = (
  status: "active" | "paused" | "complete",
  overrides: Partial<NonNullable<CommitOrchestrationInput["run"]>> = {},
): NonNullable<CommitOrchestrationInput["run"]> => ({
  id: "run_1",
  objective: "Ship the commit command",
  status,
  source: "ulw",
  boot: "boot",
  updatedAt: 1,
  ...overrides,
})

const schedulerTask = (
  status: "pending" | "active" | "done" | "blocked" | "cancelled",
  verification?: "pending" | "passed" | "failed" | "skipped",
): NonNullable<NonNullable<CommitOrchestrationInput["scheduler"]>["tasks"][number]> => ({
  id: "task_1",
  title: "Implement commit",
  status,
  dependsOn: [],
  attempts: 1,
  ...(verification === undefined ? {} : { verification: { status: verification } }),
})

const scheduler = (
  tasks: ReadonlyArray<NonNullable<NonNullable<CommitOrchestrationInput["scheduler"]>["tasks"][number]>>,
  integration?: "pending" | "passed" | "failed" | "skipped",
): NonNullable<CommitOrchestrationInput["scheduler"]> => ({
  tasks: [...tasks],
  ...(integration === undefined ? {} : { integration: { status: integration } }),
  updatedAt: 1,
})

describe("parseCommitCommand", () => {
  test("reads flags and defaults to a staged-only commit without a message", () => {
    expect(parseCommitCommand("")).toEqual({
      ok: true,
      options: { all: false, amend: false, signoff: false, push: false },
    })
    expect(parseCommitCommand("--all --amend --signoff --push")).toEqual({
      ok: true,
      options: { all: true, amend: true, signoff: true, push: true },
    })
  })

  test("parses quoted and unquoted --message values", () => {
    expect(parseCommitCommand('--message "feat: add /commit flow" --push')).toEqual({
      ok: true,
      options: { all: false, amend: false, signoff: false, push: true, message: "feat: add /commit flow" },
    })
    expect(parseCommitCommand('--message="feat: explicit" --signoff')).toEqual({
      ok: true,
      options: { all: false, amend: false, signoff: true, push: false, message: "feat: explicit" },
    })
    expect(parseCommitCommand("--message fix typo --push")).toEqual({
      ok: true,
      options: { all: false, amend: false, signoff: false, push: true, message: "fix typo" },
    })
  })

  test("reports missing message values, unclosed quotes, and unknown arguments", () => {
    for (const input of ["--message", "--message --all", '--message "unterminated']) {
      const parsed = parseCommitCommand(input)
      expect(parsed.ok).toBe(false)
      if (!parsed.ok) expect(parsed.message).toContain(COMMIT_USAGE)
    }
    const unknown = parseCommitCommand("--force")
    expect(unknown.ok).toBe(false)
    if (!unknown.ok) expect(unknown.message).toContain("Unknown /commit option: --force")
  })
})

describe("commit message helpers", () => {
  test("builds a prompt with conventional rules, AGENTS.md, log, and diff", () => {
    const prompt = buildCommitMessagePrompt({
      diff: "diff --git a/a.ts b/a.ts\n+new line",
      log: "feat: previous",
      agents: "Use conventional commits and one scope.",
      status: "M  a.ts",
    })
    expect(prompt).toContain("type(scope): summary")
    expect(prompt).toContain("feat, fix, docs, chore, refactor, test")
    expect(prompt).toContain("Use conventional commits and one scope.")
    expect(prompt).toContain("Recent commits:\nfeat: previous")
    expect(prompt).toContain("Git status:\nM  a.ts")
    expect(prompt).toContain("diff --git a/a.ts b/a.ts")
    expect(prompt.toLowerCase()).not.toContain("kimi")
  })

  test("truncates a huge staged diff", () => {
    const prompt = buildCommitMessagePrompt({ diff: "x".repeat(COMMIT_PROMPT_MAX_DIFF + 500) })
    expect(prompt).toContain("… (truncated)")
  })

  test("cleans code fences, prefixes, surrounding quotes, and trailing whitespace", () => {
    expect(cleanCommitMessage('```text\nfeat(tui): add commit  \n\n"body"\n```')).toBe(
      'feat(tui): add commit\n\n"body"',
    )
    expect(cleanCommitMessage('Commit message: "fix: quoting"\n')).toBe("fix: quoting")
    expect(cleanCommitMessage('"fix: quotes"')).toBe("fix: quotes")
  })
})

describe("summarizeCommitOrchestration", () => {
  test("reports goal, run, scheduler, verify, and completion audit status", () => {
    const summary = summarizeCommitOrchestration({
      goal: goal("active", {
        completion: {
          agents: ["reviewer", "security"],
          rounds: 1,
          maxRounds: 2,
          runs: [
            { agent: "reviewer", sessionID: "ses_reviewer", status: "passed" },
            { agent: "security", sessionID: "ses_security", status: "running" },
          ],
        },
      }),
      run: run("active"),
      scheduler: scheduler([schedulerTask("done", "pending"), schedulerTask("active")], "pending"),
      hasChanges: true,
    })
    expect(summary.lines).toContain("Goal: active")
    expect(summary.lines.join("\n")).toContain("Completion audit: running · round 1/2")
    expect(summary.lines).toContain("TaskRun: active")
    expect(summary.lines.join("\n")).toContain("Scheduler: 1/2 done · 1 active")
    expect(summary.lines.join("\n")).toContain("Verify: passed 0 · failed 0 · pending 1 · integration pending")
    expect(summary.warnings).toEqual(
      expect.arrayContaining([
        "Completion audit is running.",
        "Goal is active.",
        "TaskRun is active.",
        "1 completed task remains unverified.",
        "Integration verification is pending.",
      ]),
    )
    expect(summary.needsConfirmation).toBe(true)
    expect(summary.completed).toBe(false)
    expect(summary.suggestion).toBeUndefined()
  })

  test("does not warn once the goal and tasks are complete, verified, and the audit passed", () => {
    const summary = summarizeCommitOrchestration({
      goal: goal("complete", {
        completion: {
          agents: ["reviewer"],
          rounds: 1,
          maxRounds: 2,
          runs: [{ agent: "reviewer", sessionID: "ses_reviewer", status: "passed" }],
        },
      }),
      scheduler: scheduler([schedulerTask("done", "passed")], "passed"),
      hasChanges: true,
    })
    expect(summary.warnings).toEqual([])
    expect(summary.needsConfirmation).toBe(false)
    expect(summary.completed).toBe(true)
    expect(summary.suggestion).toBe("Goal complete — Commit changes")
  })

  test("suggests committing when a task run completes with uncommitted changes", () => {
    const summary = summarizeCommitOrchestration({
      run: run("complete"),
      hasChanges: true,
    })
    expect(summary.completed).toBe(true)
    expect(summary.suggestion).toBe("TaskRun complete — Commit changes")
    expect(summary.warnings).toEqual([])
  })

  test("classifies completion audit runs", () => {
    expect(completionAuditStatus(undefined)).toBeUndefined()
    expect(
      completionAuditStatus({ agents: ["reviewer"], rounds: 0, maxRounds: 2, runs: [] }),
    ).toBe("pending")
    expect(
      completionAuditStatus({
        agents: ["reviewer"],
        rounds: 1,
        maxRounds: 2,
        runs: [{ agent: "reviewer", sessionID: "ses", status: "blocked", report: "needs work" }],
      }),
    ).toBe("blocked")
    expect(
      completionAuditStatus({
        agents: ["reviewer", "security"],
        rounds: 1,
        maxRounds: 2,
        runs: [
          { agent: "reviewer", sessionID: "ses_1", status: "passed" },
          { agent: "security", sessionID: "ses_2", status: "failed" },
        ],
      }),
    ).toBe("failed")
  })
})
