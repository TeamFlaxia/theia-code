/** @jsxImportSource @opentui/solid */
import type { Goal } from "@opencode/schema/goal"
import type { TaskScheduler } from "@opencode/schema/task-scheduler"
import type { TaskRun } from "@opencode/schema/task-run"
import { testRender } from "@opentui/solid"
import { expect, test } from "bun:test"
import { onMount, type ParentProps } from "solid-js"
import { ConfigProvider } from "../../src/config"
import { Keymap } from "../../src/context/keymap"
import { ThemeProvider } from "../../src/context/theme"
import { TuiI18nProvider, useI18n } from "../../src/i18n"
import { createCommitFlow, type CommitFlowVcs } from "../../src/component/commit-flow"
import { DialogProvider, useDialog } from "../../src/ui/dialog"
import { ToastProvider, useToast } from "../../src/ui/toast"
import type { CommitOrchestrationInput } from "../../src/util/commit"
import type { VcsCommitOptions, VcsCommitPreview, VcsCommitResult, VcsSummary } from "../../src/util/vcs"
import { emptyThemeSource } from "../fixture/fixture"
import { TestTuiContexts } from "../fixture/tui-environment"
import { createTuiResolvedConfig } from "../fixture/tui-runtime"

const git: VcsSummary = {
  kind: "git",
  label: "main",
  detail: "2 changed files",
  dirty: 2,
  conflict: false,
  files: [
    { file: "src/a.ts", status: "modified", staged: true, unstaged: false },
    { file: "src/b.ts", status: "modified", staged: false, unstaged: true },
  ],
}

const preview: VcsCommitPreview = {
  kind: "git",
  branch: "main",
  head: "abc1234",
  detached: false,
  merge: false,
  rebase: false,
  cherryPick: false,
  conflict: false,
  staged: [{ file: "src/a.ts", status: "modified", staged: true, unstaged: false, untracked: false }],
  unstaged: [{ file: "src/b.ts", status: "modified", staged: false, unstaged: true, untracked: false }],
  untracked: [],
  stagedStat: "1 file changed, 1 insertion(+)",
  unstagedStat: "1 file changed, 1 deletion(-)",
}

const activeGoal: Goal.State = {
  id: "goal_1",
  objective: "Finish the task",
  status: "active",
  reason: "Waiting on verification",
  rounds: 1,
  maxRounds: 10,
  boot: "boot",
  updatedAt: 1,
}

const activeRun: TaskRun.State = {
  id: "run_1",
  objective: "Finish the task",
  status: "active",
  source: "ulw",
  boot: "boot",
  updatedAt: 1,
}

const scheduler: TaskScheduler.State = {
  tasks: [
    {
      id: "task_1",
      title: "Implement commit",
      status: "done",
      dependsOn: [],
      attempts: 1,
    },
  ],
  updatedAt: 1,
}

const completeGoal: Goal.State = {
  ...activeGoal,
  status: "complete",
  reason: "All work verified",
  completion: {
    agents: ["reviewer"],
    rounds: 1,
    maxRounds: 2,
    runs: [{ agent: "reviewer", sessionID: "ses_review", status: "passed" }],
  },
}

type HarnessInput = {
  summary?: VcsSummary
  generate?: (mode: "staged" | "all") => Promise<string>
  orchestration?: CommitOrchestrationInput
  commit?: (options: VcsCommitOptions) => Promise<VcsCommitResult>
}

async function renderFlow(input: HarnessInput = {}) {
  const commits: VcsCommitOptions[] = []
  const generated: string[] = []
  let refreshes = 0
  let opened: Promise<boolean> | undefined
  let flow: ReturnType<typeof createCommitFlow> | undefined
  const deps: CommitFlowVcs = {
    summary: () => input.summary ?? git,
    commitPreview: async () => preview,
    commit: async (options) => {
      commits.push(options)
      return input.commit ? input.commit(options) : { ok: true }
    },
    generateCommitMessage: async (mode) => {
      const value = input.generate ? await input.generate(mode) : "feat: generated message"
      generated.push(value)
      return value
    },
    refresh: () => {
      refreshes++
    },
  }

  function Open() {
    const dialog = useDialog()
    const toast = useToast()
    const { t } = useI18n()
    onMount(() => {
      flow = createCommitFlow({
        dialog,
        toast,
        t,
        vcs: deps,
        orchestration: () => input.orchestration,
      })
    })
    return <box />
  }

  function Providers(props: ParentProps) {
    return (
      <TestTuiContexts>
        <ConfigProvider config={createTuiResolvedConfig()}>
          <TuiI18nProvider>
            <Keymap.Provider>
              <ThemeProvider mode="dark" source={emptyThemeSource}>
                <ToastProvider>
                  <DialogProvider>{props.children}</DialogProvider>
                </ToastProvider>
              </ThemeProvider>
            </Keymap.Provider>
          </TuiI18nProvider>
        </ConfigProvider>
      </TestTuiContexts>
    )
  }

  const app = await testRender(
    () => (
      <Providers>
        <Open />
      </Providers>
    ),
    { width: 100, height: 40, kittyKeyboard: true },
  )
  app.renderer.start()
  await app.waitFor(() => Boolean(flow))
  const activeFlow = flow!
  return {
    app,
    commits,
    generated,
    get refreshes() {
      return refreshes
    },
    open(options: Parameters<typeof activeFlow.open>[0] = {}) {
      opened = activeFlow.open(options)
      return opened
    },
    result() {
      return opened
    },
    dispose() {
      app.renderer.destroy()
    },
  }
}

test("auto-generates an editable commit message, commits staged changes, and refreshes without pushing", async () => {
  const harness = await renderFlow()
  try {
    void harness.open()
    await harness.app.waitForFrame(
      (frame) => frame.includes("Commit staged changes") && frame.includes("feat: generated message"),
    )
    expect(harness.generated).toEqual(["feat: generated message"])
    expect(harness.commits).toHaveLength(0)
    harness.app.mockInput.typeText(" edited")
    await harness.app.waitForFrame((frame) => frame.includes("feat: generated message edited"))
    harness.app.mockInput.pressEnter()
    await harness.app.waitFor(() => harness.commits.length === 1)
    expect(harness.commits[0]).toEqual({
      message: "feat: generated message edited",
      mode: "staged",
      amend: false,
      signoff: false,
      push: false,
    })
    expect(harness.refreshes).toBe(1)
    expect(await harness.result()).toBe(true)
  } finally {
    harness.dispose()
  }
})

test("uses --message without generating and confirms push separately", async () => {
  const harness = await renderFlow()
  try {
    void harness.open({ message: "fix: explicit message", push: true })
    await harness.app.waitForFrame(
      (frame) => frame.includes("fix: explicit message") && frame.includes("[x] push ctrl+p"),
    )
    expect(harness.generated).toEqual([])
    harness.app.mockInput.pressEnter()
    await harness.app.waitForFrame((frame) => frame.includes("Push after commit?"))
    expect(harness.commits).toHaveLength(0)
    harness.app.mockInput.pressEnter()
    await harness.app.waitFor(() => harness.commits.length === 1)
    expect(harness.commits[0]).toEqual({
      message: "fix: explicit message",
      mode: "staged",
      amend: false,
      signoff: false,
      push: true,
    })
    expect(harness.refreshes).toBe(1)
  } finally {
    harness.dispose()
  }
})

test("cancelling the push confirmation or the commit dialog never commits", async () => {
  const first = await renderFlow()
  try {
    void first.open({ message: "fix: no push", push: true })
    await first.app.waitForFrame((frame) => frame.includes("fix: no push"))
    first.app.mockInput.pressEnter()
    await first.app.waitForFrame((frame) => frame.includes("Push after commit?"))
    first.app.mockInput.pressEscape()
    await first.app.waitForFrame((frame) => !frame.includes("Push after commit?"))
    expect(await first.result()).toBe(false)
    expect(first.commits).toEqual([])
    expect(first.refreshes).toBe(0)
  } finally {
    first.dispose()
  }

  const second = await renderFlow()
  try {
    void second.open({ message: "fix: cancel dialog" })
    await second.app.waitForFrame((frame) => frame.includes("Commit staged changes"))
    second.app.mockInput.pressEscape()
    await second.app.waitForFrame((frame) => !frame.includes("Commit staged changes"))
    expect(await second.result()).toBe(false)
    expect(second.commits).toEqual([])
  } finally {
    second.dispose()
  }
})

test("falls back to manual entry when commit message generation fails", async () => {
  const harness = await renderFlow({
    generate: async () => {
      throw new Error("model unavailable")
    },
  })
  try {
    void harness.open()
    await harness.app.waitForFrame((frame) => frame.includes("model unavailable"))
    expect(harness.commits).toHaveLength(0)
    harness.app.mockInput.typeText("fix: manual fallback")
    harness.app.mockInput.pressEnter()
    await harness.app.waitFor(() => harness.commits.length === 1)
    expect(harness.commits[0]).toMatchObject({ message: "fix: manual fallback", push: false })
    expect(harness.refreshes).toBe(1)
  } finally {
    harness.dispose()
  }
})

test("requires confirm all before opening the commit dialog", async () => {
  const harness = await renderFlow()
  try {
    void harness.open({ mode: "all", message: "feat: all changes" })
    await harness.app.waitForFrame(
      (frame) => frame.includes("Commit all changes?") && frame.includes("Staged-only is the default"),
    )
    expect(harness.commits).toHaveLength(0)
    harness.app.mockInput.pressEnter()
    await harness.app.waitForFrame(
      (frame) => frame.includes("Commit all changes") && frame.includes("feat: all changes"),
    )
    expect(harness.commits).toHaveLength(0)
    harness.app.mockInput.pressEnter()
    await harness.app.waitFor(() => harness.commits.length === 1)
    expect(harness.commits[0]).toMatchObject({ message: "feat: all changes", mode: "all", push: false })
  } finally {
    harness.dispose()
  }
})

test("shows orchestration status and requires confirmation for active orchestration and unverified tasks", async () => {
  const harness = await renderFlow({
    orchestration: {
      goal: activeGoal,
      run: activeRun,
      scheduler,
      hasChanges: true,
    },
  })
  try {
    void harness.open({ message: "feat: warning" })
    await harness.app.waitForFrame(
      (frame) =>
        frame.includes("Goal: active") &&
        frame.includes("TaskRun: active") &&
        frame.includes("Scheduler: 1/1 done") &&
        frame.includes("Verify: passed 0") &&
        frame.includes("1 completed task remains unverified."),
    )
    harness.app.mockInput.pressEnter()
    await harness.app.waitForFrame(
      (frame) => frame.includes("Commit with orchestration warnings?") && frame.includes("Commit anyway?"),
    )
    expect(harness.commits).toHaveLength(0)
    harness.app.mockInput.pressEnter()
    await harness.app.waitFor(() => harness.commits.length === 1)
    expect(harness.commits[0]).toMatchObject({ message: "feat: warning", push: false })
  } finally {
    harness.dispose()
  }
})

test("offers Commit changes for a completed goal with uncommitted changes and commits only after confirmation", async () => {
  const harness = await renderFlow({
    orchestration: {
      goal: completeGoal,
      hasChanges: true,
    },
  })
  try {
    void harness.open({ message: "docs: finalize" })
    await harness.app.waitForFrame(
      (frame) =>
        frame.includes("Completion audit: passed") &&
        frame.includes("Goal complete — Commit changes") &&
        frame.includes("docs: finalize"),
    )
    expect(harness.commits).toHaveLength(0)
    harness.app.mockInput.pressEnter()
    await harness.app.waitFor(() => harness.commits.length === 1)
    expect(harness.commits[0]).toMatchObject({ message: "docs: finalize", push: false })
  } finally {
    harness.dispose()
  }
})
