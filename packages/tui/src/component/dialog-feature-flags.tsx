import { ConfigFlag } from "@opencode/schema/config/flag"
import { createMemo, createSignal, onMount } from "solid-js"
import { useClient } from "../context/client"
import { useTheme } from "../context/theme"
import { useI18n } from "../i18n"
import { DIALOG_LIST_INSET } from "../ui/dialog"
import { DialogSelect } from "../ui/dialog-select"
import { useToast } from "../ui/toast"

type FlagState = { enabled: boolean; source: "env" | "config" | "default" }

const isLocalChannel = (channel: string | undefined) => channel === "local" || channel === "dev"

export function DialogFeatureFlags() {
  const client = useClient()
  const theme = useTheme()
  const toast = useToast()
  const { t } = useI18n()
  const keys = Object.keys(ConfigFlag.registry) as ConfigFlag.Key[]
  // Fork flags first, then upstream flags, each in registry order, so the categories stay contiguous.
  const orderedKeys = [
    ...keys.filter((key) => ConfigFlag.forkOnly.has(key)),
    ...keys.filter((key) => !ConfigFlag.forkOnly.has(key)),
  ]
  const [channel, setChannel] = createSignal<string>()
  const [flags, setFlags] = createSignal<Record<string, FlagState>>()
  const [selected, setSelected] = createSignal<ConfigFlag.Key | undefined>(orderedKeys[0])
  const [confirming, setConfirming] = createSignal<ConfigFlag.Key>()
  const [saving, setSaving] = createSignal<ConfigFlag.Key>()

  async function refresh() {
    const response = await client.api.experimental.flag.list()
    setChannel(response.data.channel)
    setFlags(response.data.flags)
  }

  onMount(() => {
    void refresh().catch(toast.error)
  })

  const info = (key: ConfigFlag.Key) => flags()?.[key] ?? { enabled: false, source: "default" as const }
  const unavailable = (key: ConfigFlag.Key) => ConfigFlag.localOnly.has(key) && !isLocalChannel(channel())

  async function write(key: ConfigFlag.Key, value: boolean | null) {
    if (saving()) return
    if (unavailable(key)) {
      toast.show({
        variant: "error",
        message: channel()
          ? t("{{key}} is unavailable in {{channel}} builds", { key, channel: channel() ?? "" })
          : t("{{key}} is unavailable in this build", { key }),
      })
      return
    }
    const previous = info(key)
    setConfirming(undefined)
    setSaving(key)
    try {
      await client.api.experimental.config.update({ experimental: { [key]: value } })
      // Show the change immediately; the server re-resolves flags asynchronously from its config watcher.
      if (value !== null)
        setFlags((current) =>
          current === undefined
            ? current
            : {
                ...current,
                [key]: previous.source === "env"
                  ? previous
                  : { enabled: value, source: "config" as const },
              },
        )
      if (previous.source === "env")
        toast.show({
          variant: "warning",
          message: t("{{key}} stays {{state}}: OPENCODE_FLAGS overrides the config file", {
            key,
            state: t(previous.enabled ? "on" : "off"),
          }),
        })
      // Reconcile with the server after the config reload; reset needs this because it restores the build default.
      setTimeout(() => void refresh().catch(toast.error), 200).unref()
    } catch (error) {
      toast.error(error)
    } finally {
      setSaving(undefined)
    }
  }

  function enable(key = selected()) {
    if (!key) return
    if (!ConfigFlag.optInOnly.has(key)) return void write(key, true)
    if (confirming() !== key) return setConfirming(key)
    void write(key, true)
  }

  const options = createMemo(() => {
    const list = orderedKeys.map((key) => {
      const state = info(key)
      const description = t(ConfigFlag.registry[key])
      return {
        title: key,
        value: key,
        category: ConfigFlag.forkOnly.has(key) ? "Theia Code" : "OpenCode",
        searchText: `${key} ${ConfigFlag.registry[key]} ${description}`,
        detail: description,
        footer:
          confirming() === key
            ? t("Press {{key}} again to confirm", { key: "Enter" })
            : `${t(state.enabled ? "on" : "off")} · ${t(state.source)}${saving() === key ? ` · ${t("saving")}` : ""}`,
        disabled: unavailable(key),
      }
    })
    return list
  })

  return (
    <DialogSelect
      title={
        channel() === undefined
          ? t("Feature flags")
          : t("Feature flags ({{channel}})", { channel: channel() ?? "" })
      }
      description={t("←/→ toggles a flag, r resets it to its build default")}
      options={options()}
      renderFilter={options().length > 0}
      onMove={(option) => {
        setSelected(option.value)
        if (option.value !== confirming()) setConfirming(undefined)
      }}
      onSelect={(option) => (info(option.value).enabled ? void write(option.value, false) : enable(option.value))}
      emptyView={
        <box paddingLeft={DIALOG_LIST_INSET} paddingRight={DIALOG_LIST_INSET}>
          <text fg={theme.text.muted}>{t("Loading feature flags…")}</text>
        </box>
      }
      footerHints={
        options().length > 0
          ? [
              { title: t("on/off"), label: "←/→" },
              { title: t("reset"), label: "r" },
            ]
          : []
      }
      bindings={
        options().length > 0
          ? [
              {
                bind: "left",
                title: t("Disable feature flag"),
                group: "Feature flags",
                run: () => {
                  const key = selected()
                  if (key) void write(key, false)
                },
              },
              {
                bind: "right",
                title: t("Enable feature flag"),
                group: "Feature flags",
                run: () => enable(),
              },
              {
                bind: "r",
                title: t("Reset feature flag to default"),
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
