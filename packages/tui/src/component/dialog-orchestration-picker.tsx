import type { ModelInfo } from "@opencode/client"
import { createMemo } from "solid-js"
import { useI18n } from "../i18n"
import { DialogSelect } from "../ui/dialog-select"
import { modelRef } from "./orchestration-helpers"

export function DialogOrchestrationModelPicker(props: {
  title: string
  models: readonly ModelInfo[]
  current?: string | null
  allowClear?: boolean
  clearTitle?: string
  onPick: (ref: string | null) => void
  onCancel?: () => void
}) {
  const { t } = useI18n()
  const options = createMemo(() => [
    ...(props.allowClear
      ? [
          {
            value: "__clear__",
            title: props.clearTitle ?? t("Clear model"),
            description: t("Use the inherited model"),
          },
        ]
      : []),
    ...props.models.map((model) => {
      const ref = modelRef(model)
      return { value: ref, title: ref, description: model.name }
    }),
  ])
  return (
    <DialogSelect
      title={props.title}
      searchInTitle
      titlePlaceholder={t("Search models")}
      options={options()}
      current={props.current ?? undefined}
      onCancel={props.onCancel}
      onSelect={(option) => props.onPick(option.value === "__clear__" ? null : option.value)}
    />
  )
}
