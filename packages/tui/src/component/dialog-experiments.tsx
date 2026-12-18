import { createMemo, createSignal } from "solid-js"
import { useConfig, useNewDesigns } from "../config"
import { flagEnabled, flagState } from "../config/flag"
import { useTuiApp } from "../context/runtime"
import { DIALOG_LIST_INSET } from "../ui/dialog"
import { DialogSelect } from "../ui/dialog-select"
import { useTheme } from "../context/theme"
import { useToast } from "../ui/toast"
import { useI18n } from "../i18n"
import { features, type Feature } from "./features"

// In-flight features anyone can opt into. Each entry is temporary: an
// experiment either graduates (delete the entry, make the behavior
// unconditional) or dies (delete the entry and the branch it gated).
export const experiments: Feature[] = [
  ...features,
  {
    id: "session-find",
    title: "Find in session",
    description: "Search the open session's messages with /find or <leader>f",
    keywords: ["find", "search", "session"],
  },
  {
    id: "compaction_fold",
    title: "Fold compactions",
    description: "Show a finished compaction as one line that opens its summary",
  },
  {
    id: "terminal-results",
    title: "Terminal result badges",
    description: "Report unread completions and errors to terminals that support OSC 7501",
  },
  {
    id: "rich_media",
    title: "Rich media",
    description: "Inline video, a fullscreen media viewer and picture-in-picture",
    flag: "rich_media",
  },
]

export function DialogExperiments() {
  const config = useConfig()
  const app = useTuiApp()
  const { t } = useI18n()
  const newDesigns = useNewDesigns()
  const theme = useTheme()
  const toast = useToast()
  const [selected, setSelected] = createSignal<Feature>()
  const [saving, setSaving] = createSignal(false)

  const enabled = (experiment: Feature) =>
    experiment.flag
      ? flagEnabled(experiment.flag, config.data.experimental, app.channel)
      : (config.data.experimental?.[experiment.id] ?? experiment.default ?? false) === true

  const options = createMemo(() =>
    experiments.map((experiment) => ({
      title: t(experiment.title),
      detail: t(experiment.description),
      searchText: [t(experiment.description), ...(experiment.keywords ?? [])].join(" "),
      footer: t(enabled(experiment) ? "on" : "off"),
      value: experiment,
    })),
  )

  // All experiments are booleans, so either direction toggles.
  async function change(experiment = selected()) {
    if (saving()) return
    if (!experiment) return
    if (experiment.flag && flagState(experiment.flag, config.data.experimental, app.channel).source === "env")
      return toast.show({
        message: `OPENCODE_FLAGS sets ${experiment.title}, so this setting cannot change it`,
        variant: "warning",
      })
    const next = !enabled(experiment)
    setSaving(true)
    await config
      .update((draft) => {
        if (!draft.experimental || typeof draft.experimental !== "object") draft.experimental = {}
        draft.experimental[experiment.id] = next
      })
      .catch(toast.error)
      .finally(() => setSaving(false))
  }

  return (
    <DialogSelect
      title={t("Experiments")}
      options={options()}
      renderFilter={experiments.length > 0}
      onMove={(option) => setSelected(option.value)}
      onSelect={(option) => void change(option.value)}
      emptyView={
        <box paddingLeft={DIALOG_LIST_INSET} paddingRight={DIALOG_LIST_INSET}>
          <text fg={theme.text.muted}>{t("No experiments available")}</text>
        </box>
      }
      footerHints={experiments.length > 0 && !newDesigns() ? [{ title: t("change"), label: "←/→" }] : []}
      bindings={
        experiments.length > 0
          ? [
              {
                bind: "left",
                title: t("Previous value"),
                group: t("Experiments"),
                run: () => void change(),
              },
              {
                bind: "right",
                title: t("Next value"),
                group: t("Experiments"),
                run: () => void change(),
              },
            ]
          : []
      }
    />
  )
}
