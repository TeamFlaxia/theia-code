import { useDialog } from "../ui/dialog"
import { DialogSelect } from "../ui/dialog-select"
import { createMemo, createSignal } from "solid-js"
import { useToast } from "../ui/toast"
import { useI18n, type TuiI18n } from "../i18n"
import { Locale } from "../util/locale"
import { Keymap } from "../context/keymap"
import { useTheme } from "../context/theme"
import { usePromptStash, type StashEntry } from "../prompt/stash"

function getRelativeTime(timestamp: number, t: TuiI18n["t"]): string {
  const now = Date.now()
  const diff = now - timestamp
  const seconds = Math.floor(diff / 1000)
  const minutes = Math.floor(seconds / 60)
  const hours = Math.floor(minutes / 60)
  const days = Math.floor(hours / 24)

  if (seconds < 60) return t("just now")
  if (minutes < 60) return t("{{count}}m ago", { count: minutes })
  if (hours < 24) return t("{{count}}h ago", { count: hours })
  if (days < 7) return t("{{count}}d ago", { count: days })
  return Locale.datetime(timestamp)
}

function getStashPreview(input: string, maxLength: number = 50): string {
  const firstLine = input.split("\n")[0].trim()
  return Locale.truncate(firstLine, maxLength)
}

export function DialogStash(props: { onSelect: (entry: StashEntry) => void }) {
  const dialog = useDialog()
  const toast = useToast()
  const stash = usePromptStash()
  const { t } = useI18n()
  const theme = useTheme().surface("dialog")
  const shortcuts = Keymap.useShortcuts()

  const [toDelete, setToDelete] = createSignal<StashEntry>()

  const options = createMemo(() => {
    const entries = stash.list()
    // Show most recent first
    return entries
      .map((entry) => {
        const isDeleting = toDelete() === entry
        const lineCount = (entry.prompt.text.match(/\n/g)?.length ?? 0) + 1
        return {
          title: isDeleting
            ? t("Press {{key}} again to confirm", { key: shortcuts.get("stash.delete") ?? "" })
            : getStashPreview(entry.prompt.text),
          bg: isDeleting ? theme.background.action.destructive.focused : undefined,
          fg: isDeleting ? theme.text.action.destructive.focused : undefined,
          value: entry,
          description: getRelativeTime(entry.timestamp, t),
          footer: lineCount > 1 ? t("~{{count}} lines", { count: lineCount }) : undefined,
        }
      })
      .toReversed()
  })

  return (
    <DialogSelect
      title={t("Stash")}
      options={options()}
      onMove={() => {
        setToDelete(undefined)
      }}
      onSelect={async (option) => {
        const entry = await stash.remove(option.value).catch(toast.error)
        if (entry) props.onSelect(entry)
        dialog.clear()
      }}
      actions={[
        {
          command: "stash.delete",
          title: t("delete"),
          onTrigger: (option) => {
            if (toDelete() === option.value) {
              void stash.remove(option.value).catch(toast.error)
              setToDelete(undefined)
              return
            }
            setToDelete(option.value)
          },
        },
      ]}
    />
  )
}
