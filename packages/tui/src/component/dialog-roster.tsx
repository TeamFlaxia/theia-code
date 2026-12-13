import { createMemo, createSignal, onMount, Show } from "solid-js"
import { map, pipe, sortBy } from "remeda"
import type { ConfigEntry } from "@opencode/client"
import { useClient } from "../context/client"
import { useData } from "../context/data"
import { useLocation } from "../context/location"
import { useI18n } from "../i18n"
import { useTheme } from "../context/theme"
import { DialogSelect } from "../ui/dialog-select"
import { useDialog } from "../ui/dialog"

const modelRef = (model: NonNullable<Extract<ConfigEntry, { type: "document" }>["info"]["fallback"]>[number]) =>
  typeof model === "string" ? model : `${model.providerID}/${model.model}${model.variant ? "#" + model.variant : ""}`

export function DialogRoster() {
  const client = useClient()
  const data = useData()
  const location = useLocation()
  const dialog = useDialog()
  const theme = useTheme().surface("dialog.footer")
  const { t } = useI18n()

  const [council, setCouncil] = createSignal<boolean>()
  const [fallback, setFallback] = createSignal<string[]>()

  onMount(() => {
    void client.api.experimental.flag
      .list()
      .then((response) => setCouncil(response.data.flags.council?.enabled ?? false))
      .catch(() => setCouncil(undefined))
    void client.api.config
      .get({ location: { directory: location.current?.directory ?? data.location.default().directory } })
      .then((entries) => {
        const chain = entries
          .flatMap((entry) => (entry.type === "document" ? [entry.info.fallback] : []))
          .filter((value): value is NonNullable<typeof value> => value !== undefined)
          .at(-1)
        setFallback(chain?.map(modelRef))
      })
      .catch(() => setFallback(undefined))
  })

  const available = createMemo(
    () =>
      new Set(
        (data.location.model.list(location.ref) ?? []).map((model) => `${model.providerID}/${model.id}`),
      ),
  )

  const options = createMemo(() =>
    pipe(
      data.location.agent.list(location.ref) ?? [],
      sortBy((agent) => agent.id),
      map((agent) => {
        const model = agent.model
          ? `${agent.model.providerID}/${agent.model.id}${agent.model.variant ? "#" + agent.model.variant : ""}`
          : t("inherits session model")
        const unavailable = agent.model && !available().has(`${agent.model.providerID}/${agent.model.id}`)
        const steps = agent.steps ? ` · ${t("{{count}} steps", { count: agent.steps })}` : ""
        return {
          value: agent.id,
          title: agent.name,
          description: `${agent.mode} · ${model}${unavailable ? ` · ${t("unavailable")}` : ""}${steps}`,
        }
      }),
    ),
  )

  return (
    <DialogSelect
      title={t("Agent roster")}
      searchInTitle
      titlePlaceholder={t("Search agents")}
      options={options()}
      onSelect={() => dialog.clear()}
      footer={
        <box>
          <text fg={theme.text.muted}>{t("Edit agents in opencode.json")}</text>
          <Show when={council() !== undefined}>
            <text fg={theme.text.muted}>
              {t("council")}: {council() ? t("on") : t("off")}
            </text>
          </Show>
          <Show when={fallback() !== undefined}>
            <text fg={theme.text.muted}>
              {t("fallback")}: {fallback()?.length ? fallback()!.join(" → ") : t("none")}
            </text>
          </Show>
        </box>
      }
    />
  )
}
