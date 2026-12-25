import type { OrchestrationPlan, OrchestrationState } from "@opencode/client"
import { createMemo, createSignal, onMount, Show } from "solid-js"
import { useTheme } from "../context/theme"
import { useI18n } from "../i18n"
import { useDialog } from "../ui/dialog"
import { DialogSelect } from "../ui/dialog-select"
import { useToast } from "../ui/toast"
import { Locale } from "../util/locale"
import { DialogOrchestrationModelPicker } from "./dialog-orchestration-picker"
import { useConfigPatch } from "./orchestration-config"
import type { TierName } from "./orchestration-helpers"

type Draft = Partial<Record<TierName, string>>

const TIERS: readonly TierName[] = ["small", "medium", "strong"]

export function DialogOrchestrationSetup(props: {
  state: OrchestrationState
  draft?: Draft
  onDone: () => void
}) {
  const { t } = useI18n()
  const theme = useTheme().surface("dialog.footer")
  const toast = useToast()
  const { client, directory, models } = useConfigPatch()
  const dialog = useDialog()
  const [draft, setDraft] = createSignal<Draft>(
    props.draft ?? {
      ...(props.state.orchestration.tiers.small ? { small: props.state.orchestration.tiers.small } : {}),
      ...(props.state.orchestration.tiers.medium ? { medium: props.state.orchestration.tiers.medium } : {}),
      ...(props.state.orchestration.tiers.strong ? { strong: props.state.orchestration.tiers.strong } : {}),
    },
  )
  const [loading, setLoading] = createSignal(false)

  onMount(() => {
    if (props.draft !== undefined) return
    void client.api.experimental.orchestration
      .plan({ location: { directory: directory() } })
      .then((result) => {
        setDraft((current) => {
          const next = { ...current }
          for (const entry of result.tiers) {
            if (!next[entry.tier] && entry.selection) next[entry.tier] = entry.selection
          }
          return next
        })
      })
      .catch(() => {})
  })

  const options = createMemo(() => [
    ...TIERS.map((tier) => ({
      value: tier,
      title: t(tier),
      description: draft()[tier] ?? t("Automatic"),
    })),
    {
      value: "__preview__",
      title: t("Preview & apply"),
      description: loading() ? t("Loading…") : undefined,
    },
  ])

  async function preview() {
    if (loading()) return
    setLoading(true)
    try {
      const current = draft()
      const result = await client.api.experimental.orchestration.plan({
        location: { directory: directory() },
        ...(current.small === undefined ? {} : { small: current.small }),
        ...(current.medium === undefined ? {} : { medium: current.medium }),
        ...(current.strong === undefined ? {} : { strong: current.strong }),
      })
      dialog.replace(() => (
        <DialogOrchestrationPreview
          plan={result}
          onDone={props.onDone}
          onBack={() =>
            dialog.replace(() => (
              <DialogOrchestrationSetup state={props.state} draft={current} onDone={props.onDone} />
            ))
          }
        />
      ))
    } catch {
      toast.show({ variant: "error", message: t("Plan request failed") })
      setLoading(false)
    }
  }

  return (
    <DialogSelect
      title={t("Configure models")}
      options={options()}
      locked={loading()}
      onCancel={props.onDone}
      onSelect={(option) => {
        if (option.value === "__preview__") {
          void preview()
          return
        }
        const tier = TIERS.find((value) => value === option.value)
        if (!tier) return
        dialog.replace(() => (
          <DialogOrchestrationModelPicker
            title={`${t(tier)} · ${t("Configure models")}`}
            models={models()}
            current={draft()[tier]}
            onCancel={() =>
              dialog.replace(() => (
                <DialogOrchestrationSetup state={props.state} draft={draft()} onDone={props.onDone} />
              ))
            }
            onPick={(ref) => {
              if (!ref) return
              const next = { ...draft(), [tier]: ref }
              dialog.replace(() => (
                <DialogOrchestrationSetup state={props.state} draft={next} onDone={props.onDone} />
              ))
            }}
          />
        ))
      }}
      footer={<text fg={theme.text.muted}>{t("Pick a model for each tier, then preview before applying. Existing settings stay unless you overwrite them; council is generated when at least two models are available.")}</text>}
    />
  )
}

function DialogOrchestrationPreview(props: {
  plan: OrchestrationPlan
  onDone: () => void
  onBack: () => void
}) {
  const { t } = useI18n()
  const theme = useTheme().surface("dialog.footer")
  const { update, saving } = useConfigPatch()
  const blocked = () => props.plan.diagnostics.some((diagnostic) => diagnostic.code === "no-usable-model")
  const diagnostics = () => props.plan.diagnostics.map((diagnostic) => diagnostic.message).join("; ")
  const patchPreview = () => Locale.truncateMiddle(JSON.stringify(props.plan.patch), 200)
  const options = createMemo(() => [
    ...(!blocked() ? [{ value: "apply", title: t("Apply configuration") }] : []),
    { value: "back", title: t("Back to edit") },
  ])
  return (
    <DialogSelect
      title={t("Setup preview")}
      options={options()}
      locked={saving()}
      onCancel={props.onBack}
      onSelect={(option) => {
        if (option.value === "back") {
          props.onBack()
          return
        }
        void update(props.plan.patch, {
          success: t("Configuration applied"),
          onApplied: props.onDone,
        })
      }}
      footer={
        <box>
          <text fg={theme.text.muted}>{props.plan.summary}</text>
          <Show when={props.plan.diagnostics.length > 0}>
            <text fg={theme.text.muted}>
              {t("Diagnostics")}: {diagnostics()}
            </text>
          </Show>
          <text fg={theme.text.muted}>
            {t("Patch preview")}: {patchPreview()}
          </text>
          <text fg={theme.text.muted}>
            {t("Newly enabling agent_roster may require a restart")}
          </text>
        </box>
      }
    />
  )
}
