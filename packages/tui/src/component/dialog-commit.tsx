import { TextareaRenderable } from "@opentui/core"
import { createMemo, createSignal, For, onMount, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { useConfig } from "../config"
import { Keymap } from "../context/keymap"
import { useTheme } from "../context/theme"
import { useI18n } from "../i18n"
import { errorMessage } from "../util/error"
import { getScrollAcceleration } from "../util/scroll"
import { summarizeCommitOrchestration, type CommitOrchestrationInput } from "../util/commit"
import type { VcsCommitFile, VcsCommitMode, VcsCommitPreview } from "../util/vcs"
import {
  DIALOG_INSET,
  DialogBleed,
  DialogHeader,
  DialogLayout,
  dialogWidth,
  useDialog,
  type DialogContext,
} from "../ui/dialog"
import { FilePath } from "../ui/file-path"

export type DialogCommitResult = {
  readonly message: string
  readonly mode: VcsCommitMode
  readonly amend: boolean
  readonly signoff: boolean
  readonly push: boolean
}

export type DialogCommitProps = {
  preview: VcsCommitPreview
  mode: VcsCommitMode
  message?: string
  generateMessage?: () => string | Promise<string>
  orchestration?: CommitOrchestrationInput
  amend?: boolean
  signoff?: boolean
  push?: boolean
  onConfirm: (result: DialogCommitResult) => void
  onCancel: () => void
}

function marker(file: VcsCommitFile) {
  if (file.conflict) return "!"
  if (file.untracked) return "?"
  if (file.status === "added") return "A"
  if (file.status === "deleted") return "D"
  return "M"
}

export function DialogCommit(props: DialogCommitProps) {
  const dialog = useDialog()
  const theme = useTheme().surface("dialog")
  const { t } = useI18n()
  const config = useConfig().data
  const scrollAcceleration = createMemo(() => getScrollAcceleration(config))
  const [error, setError] = createSignal("")
  const [generating, setGenerating] = createSignal(false)
  const [store, setStore] = createStore({
    amend: props.amend === true,
    signoff: props.signoff === true,
    push: props.push === true,
  })
  let textarea: TextareaRenderable | undefined

  const preview = () => props.preview
  const orchestration = createMemo(() => summarizeCommitOrchestration(props.orchestration))
  const changeCount = () => preview().staged.length + preview().unstaged.length + preview().untracked.length
  const sections = createMemo(() => [
    { key: "staged", title: t("Staged"), files: preview().staged },
    { key: "unstaged", title: t("Unstaged"), files: preview().unstaged },
    { key: "untracked", title: t("Untracked"), files: preview().untracked },
  ])
  const warnings = createMemo(() =>
    [
      preview().detached ? t("Detached HEAD: new commits will not belong to a branch.") : undefined,
      preview().merge ? t("Merge in progress.") : undefined,
      preview().rebase ? t("Rebase in progress; prefer git rebase --continue.") : undefined,
      preview().cherryPick ? t("Cherry-pick in progress.") : undefined,
      preview().conflict ? t("Conflicts detected; resolve them before committing.") : undefined,
      props.mode === "all" ? t("Commit all also stages untracked files.") : undefined,
      ...orchestration().warnings,
    ].filter((warning): warning is string => Boolean(warning)),
  )
  const stats = createMemo(() =>
    [
      preview().stagedStat ? `${t("Staged")}: ${preview().stagedStat}` : undefined,
      preview().unstagedStat ? `${t("Unstaged")}: ${preview().unstagedStat}` : undefined,
    ].filter((stat): stat is string => Boolean(stat)),
  )
  const fileHeight = () =>
    Math.max(
      1,
      Math.min(
        sections().reduce((total, section) => total + section.files.length + 1, 0),
        6,
      ),
    )
  const nameWidth = () => Math.max(8, dialogWidth("medium") - DIALOG_INSET * 2 - 6)

  const toggleAmend = () => setStore("amend", (value) => !value)
  const toggleSignoff = () => setStore("signoff", (value) => !value)
  const togglePush = () => setStore("push", (value) => !value)

  const generate = () => {
    if (!props.generateMessage || generating()) return
    setGenerating(true)
    setError("")
    void Promise.resolve()
      .then(() => props.generateMessage!())
      .then(
        (message) => {
          const value = message.trim()
          if (!textarea || textarea.isDestroyed || !value) return
          textarea.setText(value)
          textarea.gotoLineEnd()
        },
        (cause) => setError(errorMessage(cause)),
      )
      .finally(() => setGenerating(false))
  }

  const submit = () => {
    if (generating()) return
    const message = (textarea?.plainText ?? "").trim()
    if (!message) return setError(t("A commit message is required."))
    if (preview().conflict) return setError(t("Resolve conflicts before committing."))
    if (props.mode === "staged" && !store.amend && preview().staged.length === 0) {
      return setError(t("No staged changes to commit."))
    }
    if (props.mode === "all" && !store.amend && changeCount() === 0) {
      return setError(t("No changes to commit."))
    }
    props.onConfirm({
      message,
      mode: props.mode,
      amend: store.amend,
      signoff: store.signoff,
      push: store.push,
    })
  }

  Keymap.createLayer(() => ({
    mode: "modal",
    enabled: !generating(),
    priority: 2,
    commands: [
      { bind: "return", title: "Commit", group: "Dialog", run: submit },
      { bind: "escape", title: "Cancel", group: "Dialog", run: () => props.onCancel() },
      { bind: "ctrl+a", title: "Toggle amend", group: "Dialog", run: toggleAmend },
      { bind: "ctrl+s", title: "Toggle signoff", group: "Dialog", run: toggleSignoff },
      { bind: "ctrl+p", title: "Toggle push", group: "Dialog", run: togglePush },
      ...(props.generateMessage
        ? [{ bind: "ctrl+g", title: "Generate commit message", group: "Dialog", run: generate }]
        : []),
    ],
  }))

  onMount(() => {
    dialog.setSize("medium")
    dialog.setFit(true)
    setTimeout(() => {
      if (!textarea || textarea.isDestroyed) return
      if (generating()) return
      textarea.focus()
      if (!props.message?.trim() && props.generateMessage) generate()
    }, 1)
  })

  return (
    <DialogLayout
      header={
        <DialogHeader
          title={props.mode === "all" ? t("Commit all changes") : t("Commit staged changes")}
          onClose={props.onCancel}
        />
      }
      footer={{
        actions: {
          ...(props.generateMessage
            ? {
                secondary: [{ title: t("generate"), key: "ctrl+g", onTrigger: generate, disabled: generating() }],
              }
            : {}),
          primary: [
            { title: t("commit"), key: "enter", onTrigger: submit },
            { title: t("cancel"), key: "esc", onTrigger: props.onCancel },
          ],
        },
      }}
    >
      <box>
        <text fg={theme.text.muted} wrapMode="none" truncate>
          {t("Branch")}: {preview().branch}
          {" · "}
          HEAD: {preview().head ?? t("none")}
        </text>
        <Show when={orchestration().lines.length > 0}>
          <For each={orchestration().lines}>
            {(line) => (
              <text fg={theme.text.muted} wrapMode="none" truncate>
                {line}
              </text>
            )}
          </For>
        </Show>
        <Show when={orchestration().suggestion}>
          {(suggestion) => (
            <text fg={theme.text.feedback.success.base} wrapMode="none" truncate>
              {suggestion()}
            </text>
          )}
        </Show>
        <For each={warnings()}>
          {(warning) => (
            <text
              fg={
                preview().conflict && warning.startsWith(t("Conflicts"))
                  ? theme.text.feedback.error.base
                  : theme.text.feedback.warning.base
              }
              wrapMode="word"
            >
              {warning}
            </text>
          )}
        </For>
        <DialogBleed>
          <scrollbox
            height={fileHeight()}
            backgroundColor={theme.background.raised.high}
            scrollX={false}
            scrollbarOptions={{ visible: false }}
            scrollAcceleration={scrollAcceleration()}
          >
            <For each={sections()}>
              {(section) => (
                <box>
                  <box paddingLeft={DIALOG_INSET} paddingRight={DIALOG_INSET}>
                    <text fg={theme.text.muted}>
                      <b>
                        {section.title} · {section.files.length}
                      </b>
                    </text>
                  </box>
                  <For each={section.files}>
                    {(file) => (
                      <box flexDirection="row" paddingLeft={DIALOG_INSET} paddingRight={DIALOG_INSET} gap={1}>
                        <box width={2} flexShrink={0}>
                          <text fg={file.conflict ? theme.text.feedback.error.base : theme.text.muted}>
                            {marker(file)}
                          </text>
                        </box>
                        <FilePath value={file.file} maxWidth={nameWidth()} fg={theme.text.muted} />
                      </box>
                    )}
                  </For>
                </box>
              )}
            </For>
          </scrollbox>
        </DialogBleed>
        <Show when={stats().length > 0}>
          <For each={stats()}>
            {(stat) => (
              <text fg={theme.text.muted} wrapMode="none" truncate>
                {stat}
              </text>
            )}
          </For>
        </Show>
        <textarea
          height={2}
          wrapMode="word"
          ref={(value: TextareaRenderable) => {
            textarea = value
          }}
          initialValue={props.message ?? ""}
          placeholder={t("Commit message")}
          placeholderColor={theme.text.muted}
          textColor={generating() ? theme.text.formfield.disabled : theme.text.formfield.base}
          focusedTextColor={generating() ? theme.text.formfield.disabled : theme.text.formfield.base}
          cursorColor={theme.background.formfield.disabled}
          onContentChange={() => {
            if (error()) setError("")
          }}
        />
        <box flexDirection="row" gap={1} flexWrap="wrap">
          <text fg={store.amend ? theme.text.feedback.success.base : theme.text.muted} onMouseUp={toggleAmend}>
            {store.amend ? "[x]" : "[ ]"} {t("amend")} ctrl+a
          </text>
          <text fg={store.signoff ? theme.text.feedback.success.base : theme.text.muted} onMouseUp={toggleSignoff}>
            {store.signoff ? "[x]" : "[ ]"} {t("signoff")} ctrl+s
          </text>
          <text fg={store.push ? theme.text.feedback.success.base : theme.text.muted} onMouseUp={togglePush}>
            {store.push ? "[x]" : "[ ]"} {t("push")} ctrl+p
          </text>
        </box>
        <Show when={generating()}>
          <text fg={theme.text.muted}>{t("Generating commit message…")}</text>
        </Show>
        <Show when={error()}>{(message) => <text fg={theme.text.feedback.error.base}>{message()}</text>}</Show>
      </box>
    </DialogLayout>
  )
}

DialogCommit.show = (
  dialog: DialogContext,
  options: {
    preview: VcsCommitPreview
    mode: VcsCommitMode
    message?: string
    generateMessage?: () => string | Promise<string>
    orchestration?: CommitOrchestrationInput
    amend?: boolean
    signoff?: boolean
    push?: boolean
  },
) =>
  new Promise<DialogCommitResult | undefined>((resolve) => {
    dialog.replace(
      () => (
        <DialogCommit
          preview={options.preview}
          mode={options.mode}
          message={options.message}
          generateMessage={options.generateMessage}
          orchestration={options.orchestration}
          amend={options.amend}
          signoff={options.signoff}
          push={options.push}
          onConfirm={(result) => {
            resolve(result)
            dialog.clear()
          }}
          onCancel={() => {
            resolve(undefined)
            dialog.clear()
          }}
        />
      ),
      () => resolve(undefined),
    )
  })

export function DialogCommitNotice(props: {
  title: string
  message: string
  commands?: readonly string[]
  details?: string
  onClose: () => void
}) {
  const theme = useTheme().surface("dialog")
  const { t } = useI18n()
  const close = () => props.onClose()
  Keymap.createLayer(() => ({
    mode: "modal",
    priority: 1,
    commands: [
      { bind: "return", title: "Close", group: "Dialog", run: close },
      { bind: "escape", title: "Close", group: "Dialog", run: close },
    ],
  }))
  return (
    <DialogLayout
      header={<DialogHeader title={props.title} onClose={close} />}
      footer={{
        actions: {
          primary: [{ title: t("close"), key: "enter", onTrigger: close }],
          secondary: [{ title: t("cancel"), key: "esc", onTrigger: close }],
        },
      }}
    >
      <box gap={1}>
        <text fg={theme.text.base} wrapMode="word">
          {props.message}
        </text>
        <Show when={props.commands && props.commands.length > 0}>
          <For each={props.commands}>
            {(command) => (
              <text fg={theme.text.muted} wrapMode="word">
                {command}
              </text>
            )}
          </For>
        </Show>
        <Show when={props.details}>
          {(details) => (
            <scrollbox maxHeight={10} scrollbarOptions={{ visible: false }}>
              <text fg={theme.text.muted} wrapMode="word">
                {details()}
              </text>
            </scrollbox>
          )}
        </Show>
      </box>
    </DialogLayout>
  )
}
