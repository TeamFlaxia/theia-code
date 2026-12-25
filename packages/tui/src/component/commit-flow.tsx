import type { DialogContext } from "../ui/dialog"
import type { ToastContext } from "../ui/toast"
import { DialogConfirm } from "../ui/dialog-confirm"
import {
  commitGuidance,
  detectHookFailure,
  type VcsCommitMode,
  type VcsCommitOptions,
  type VcsCommitPreview,
  type VcsCommitResult,
  type VcsMutation,
  type VcsSummary,
} from "../util/vcs"
import {
  commitPreviewFromSummary,
  summarizeCommitOrchestration,
  type CommitOrchestrationInput,
} from "../util/commit"
import { errorMessage } from "../util/error"
import { DialogCommit, DialogCommitNotice } from "./dialog-commit"

type Translate = (source: string, params?: Record<string, string | number | boolean>) => string

export type CommitFlowVcs = {
  readonly summary: () => VcsSummary | undefined
  readonly commitPreview?: () => Promise<VcsCommitPreview | undefined>
  readonly commit?: (options: VcsCommitOptions) => Promise<VcsCommitResult>
  readonly generateCommitMessage?: (mode: VcsCommitMode) => string | Promise<string>
  readonly refresh: () => Promise<void> | void
  readonly execute?: (
    action: VcsMutation,
    input?: string,
    paths?: readonly string[],
    remote?: string,
  ) => Promise<void> | void
  readonly gitPush?: (branch?: string, remote?: string) => Promise<void> | void
}

export type CommitFlowOptions = {
  readonly mode?: VcsCommitMode
  readonly amend?: boolean
  readonly signoff?: boolean
  readonly push?: boolean
  readonly message?: string
}

export function createCommitFlow(input: {
  readonly dialog: DialogContext
  readonly toast?: Pick<ToastContext, "show">
  readonly t: Translate
  readonly vcs: CommitFlowVcs
  readonly orchestration?: () => CommitOrchestrationInput | undefined
}) {
  const { dialog, toast, t, vcs } = input

  const confirmDialog = (title: string, message: string, label?: { confirm?: string; cancel?: string }) =>
    new Promise<boolean>((resolve) => {
      dialog.replace(
        () => (
          <DialogConfirm
            title={title}
            message={message}
            label={label}
            onConfirm={() => resolve(true)}
            onCancel={() => resolve(false)}
          />
        ),
        () => resolve(false),
      )
    })

  const showNotice = (
    title: string,
    message: string,
    options: { commands?: readonly string[]; details?: string } = {},
  ) => {
    dialog.replace(() => (
      <DialogCommitNotice
        title={title}
        message={message}
        commands={options.commands}
        details={options.details}
        onClose={() => dialog.clear()}
      />
    ))
  }

  const showCommitFailure = (result: Extract<VcsCommitResult, { ok: false }>) => {
    if (result.kind === "guidance") {
      showNotice(result.guidance?.title ?? t("Commit guidance"), result.message, {
        commands: result.guidance?.commands,
      })
      return
    }
    if (result.kind === "hook" || result.hook) {
      const details = result.hook && !result.message.includes(result.hook) ? result.hook : undefined
      showNotice(t("Commit blocked by hook"), result.message, { details })
      return
    }
    showNotice(t("Commit failed"), result.message)
  }

  const showCommitError = (error: unknown) => {
    const message = errorMessage(error)
    const hook = detectHookFailure(message)
    if (hook) showNotice(t("Commit blocked by hook"), message, { details: hook })
    else showNotice(t("Commit failed"), message)
  }

  const open = async (options: CommitFlowOptions = {}) => {
    const currentSummary = vcs.summary()
    if (!currentSummary) {
      showNotice(t("Commit failed"), t("No repository is selected."))
      return false
    }
    if (currentSummary.kind !== "git") {
      const guidance = commitGuidance(currentSummary.kind)
      if (guidance) showNotice(guidance.title, guidance.message, { commands: guidance.commands })
      else showNotice(t("Commit failed"), t("This repository cannot be committed from here."))
      return false
    }
    const mode = options.mode ?? "staged"
    if (mode === "all") {
      const proceed = await confirmDialog(
        t("Commit all changes?"),
        t("This stages and commits every tracked and untracked change. Staged-only is the default."),
        { confirm: t("continue"), cancel: t("cancel") },
      )
      if (!proceed) return false
    }

    let preview: VcsCommitPreview | undefined
    try {
      preview = vcs.commitPreview ? await vcs.commitPreview() : commitPreviewFromSummary(currentSummary)
    } catch (error) {
      showCommitError(error)
      return false
    }
    const resolved = preview ?? commitPreviewFromSummary(currentSummary)
    const changed = resolved.staged.length + resolved.unstaged.length + resolved.untracked.length > 0
    const orchestrationInput: CommitOrchestrationInput = {
      ...(input.orchestration?.() ?? {}),
      hasChanges: (currentSummary.dirty ?? 0) > 0 || changed,
    }
    const orchestrationSummary = summarizeCommitOrchestration(orchestrationInput)
    const explicitMessage = options.message?.trim()
    const generateMessage = explicitMessage
      ? undefined
      : vcs.generateCommitMessage
        ? () => vcs.generateCommitMessage!(mode)
        : undefined

    const selection = await DialogCommit.show(dialog, {
      preview: resolved,
      mode,
      ...(options.message === undefined ? {} : { message: options.message }),
      ...(generateMessage === undefined ? {} : { generateMessage }),
      orchestration: orchestrationInput,
      amend: options.amend,
      signoff: options.signoff,
      push: options.push,
    })
    if (!selection) return false

    if (selection.push) {
      const proceed = await confirmDialog(
        t("Push after commit?"),
        t("Push {{branch}} after committing?", { branch: resolved.detached ? "HEAD" : resolved.branch }),
        { confirm: t("commit and push"), cancel: t("cancel") },
      )
      if (!proceed) return false
    }
    if (orchestrationSummary.needsConfirmation) {
      const proceed = await confirmDialog(
        t("Commit with orchestration warnings?"),
        `${orchestrationSummary.warnings.join(" ")} ${t("Commit anyway?")}`,
        { confirm: t("commit anyway"), cancel: t("cancel") },
      )
      if (!proceed) return false
    }

    const commitOptions: VcsCommitOptions = {
      message: selection.message,
      mode: selection.mode,
      amend: selection.amend,
      signoff: selection.signoff,
      push: selection.push,
    }
    try {
      if (vcs.commit) {
        const result = await vcs.commit(commitOptions)
        if (result && result.ok === false) {
          showCommitFailure(result)
          return false
        }
        await vcs.refresh()
        toast?.show({
          variant: "success",
          message: selection.push ? t("Version control: committed and pushed") : t("Version control: committed"),
        })
        if (result && result.pushError) {
          toast?.show({ variant: "error", title: t("Push failed"), message: result.pushError })
        }
        return true
      }
      if (vcs.execute) {
        await vcs.execute(selection.mode === "all" ? "commit_all" : "commit", selection.message)
        if (selection.push) {
          const branch = resolved.detached ? undefined : resolved.branch
          await (vcs.gitPush?.(branch) ?? vcs.execute("push", branch, [], undefined))
        }
        await vcs.refresh()
        toast?.show({
          variant: "success",
          message: selection.push ? t("Version control: committed and pushed") : t("Version control: committed"),
        })
        return true
      }
      showNotice(t("Commit failed"), t("This repository cannot be committed from here."))
      return false
    } catch (error) {
      showCommitError(error)
      return false
    }
  }

  return { open, showNotice }
}
