import { createSignal } from "solid-js"
import { useI18n } from "../i18n"
import { useClient } from "../context/client"
import { useData } from "../context/data"
import { useLocation } from "../context/location"
import { useToast } from "../ui/toast"
import { usableModels, type ConfigPatch } from "./orchestration-helpers"

export function useConfigPatch() {
  const client = useClient()
  const data = useData()
  const location = useLocation()
  const toast = useToast()
  const { t } = useI18n()
  const [saving, setSaving] = createSignal(false)
  const directory = () => location.current?.directory ?? data.location.default().directory
  const models = () => usableModels(data.location.model.list(location.ref) ?? [])

  async function update(
    patch: ConfigPatch,
    options: { success?: string; onApplied?: () => void } = {},
  ) {
    if (saving()) return false
    setSaving(true)
    try {
      await client.api.experimental.config.update({ location: { directory: directory() }, ...patch })
      toast.show({ variant: "success", message: options.success ?? t("Configuration updated") })
      options.onApplied?.()
      return true
    } catch {
      toast.show({ variant: "error", message: t("Failed to update orchestration configuration") })
      setSaving(false)
      return false
    }
  }

  return { client, data, location, directory, models, update, saving, toast }
}
