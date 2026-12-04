import { ConfigFlag } from "@opencode/schema/config/flag"
import { createMemo, createSignal, onMount } from "solid-js"
import { useClient } from "../context/client"
import { useTheme } from "../context/theme"
import { DIALOG_LIST_INSET, useDialog } from "../ui/dialog"
import { DialogConfirm } from "../ui/dialog-confirm"
import { DialogSelect } from "../ui/dialog-select"
import { useToast } from "../ui/toast"

type FlagState = { enabled: boolean; source: "env" | "config" | "default" }

const isLocalChannel = (channel: string | undefined) => channel === "local" || channel === "dev"

export function DialogFeatureFlags() {
  const client = useClient()
  const dialog = useDialog()
  const theme = useTheme()
  const toast = useToast()
  const [channel, setChannel] = createSignal<string>()
  const [flags, setFlags] = createSignal<Record<string, FlagState>>()
  const [selected, setSelected] = createSignal<ConfigFlag.Key>()
  const [saving, setSaving] = createSignal<ConfigFlag.Key>()

  async function refresh() {
    const response = await client.api.experimental.flag.list()
    setChannel(response.data.channel)
    setFlags(response.data.flags)
  }

  onMount(() => {
    void refresh().catch(toast.error)
  })

  const keys = Object.keys(ConfigFlag.registry) as ConfigFlag.Key[]
  const info = (key: ConfigFlag.Key) => flags()?.[key] ?? { enabled: false, source: "default" as const }
  const unavailable = (key: ConfigFlag.Key) => ConfigFlag.localOnly.has(key) && !isLocalChannel(channel())

  async function write(key: ConfigFlag.Key, value: boolean | null) {
    if (saving()) return
    if (unavailable(key)) {
      toast.show({ variant: "error", message: `${key} is unavailable in ${channel() ?? "this"} builds` })
      return
    }
    const previous = info(key)
    setSaving(key)
    try {
      await client.api.experimental.config.update({ experimental: { [key]: value } })
      await refresh()
      if (previous.source === "env")
        toast.show({
          variant: "warning",
          message: `${key} stays ${previous.enabled ? "on" : "off"}: OPENCODE_FLAGS overrides the config file`,
        })
    } catch (error) {
      toast.error(error)
    } finally {
      setSaving(undefined)
    }
  }

  function enable(key = selected()) {
    if (!key) return
    if (!ConfigFlag.optInOnly.has(key)) return void write(key, true)
    dialog.replace(() => (
      <DialogConfirm
        title={`Enable ${key}?`}
        message={`${ConfigFlag.registry[key]} It enables model-facing behavior; toggling it back off stays your decision.`}
        onConfirm={() => void write(key, true)}
      />
    ))
  }

  const options = createMemo(() => {
    const list = keys.map((key) => {
      const state = info(key)
      return {
        title: key,
        value: key,
        searchText: `${key} ${ConfigFlag.registry[key]}`,
        description: ConfigFlag.registry[key],
        footer: `${state.enabled ? "on" : "off"} · ${state.source}${saving() === key ? " · saving" : ""}`,
        disabled: unavailable(key),
      }
    })
    return list
  })

  return (
    <DialogSelect
      title={channel() === undefined ? "Feature flags" : `Feature flags (${channel()})`}
      options={options()}
      renderFilter={options().length > 0}
      onMove={(option) => setSelected(option.value)}
      onSelect={(option) => (info(option.value).enabled ? void write(option.value, false) : enable(option.value))}
      emptyView={
        <box paddingLeft={DIALOG_LIST_INSET} paddingRight={DIALOG_LIST_INSET}>
          <text fg={theme.text.muted}>Loading feature flags…</text>
        </box>
      }
      footerHints={
        options().length > 0
          ? [
              { title: "on/off", label: "←/→" },
              { title: "reset", label: "r" },
            ]
          : []
      }
      bindings={
        options().length > 0
          ? [
              {
                bind: "left",
                title: "Disable feature flag",
                group: "Feature flags",
                run: () => {
                  const key = selected()
                  if (key) void write(key, false)
                },
              },
              {
                bind: "right",
                title: "Enable feature flag",
                group: "Feature flags",
                run: () => enable(),
              },
              {
                bind: "r",
                title: "Reset feature flag to default",
                group: "Feature flags",
                run: () => {
                  const key = selected()
                  if (key) void write(key, null)
                },
              },
            ]
          : []
      }
    />
  )
}
