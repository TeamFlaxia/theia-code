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
import { useToast } from "../ui/toast"

const modelRef = (model: NonNullable<Extract<ConfigEntry, { type: "document" }>["info"]["fallback"]>[number]) =>
  typeof model === "string" ? model : `${model.providerID}/${model.model}${model.variant ? "#" + model.variant : ""}`

const TIERS = ["inherit", "small", "medium", "strong"] as const
export type TierChoice = (typeof TIERS)[number]

/** Config patch for one agent's tier. Inherit omits the field so the agent falls back to its provider. */
export function tierPatch(id: string, tier: TierChoice) {
  return { agents: { [id]: tier === "inherit" ? {} : { tier } } }
}

export function DialogRoster() {
  const client = useClient()
  const data = useData()
  const location = useLocation()
  const dialog = useDialog()
  const theme = useTheme().surface("dialog.footer")
  const { t } = useI18n()

  const [council, setCouncil] = createSignal<boolean>()
  const [councilModels, setCouncilModels] = createSignal<string[]>()
  const [fallback, setFallback] = createSignal<string[]>()

  onMount(() => {
    void client.api.experimental.flag
      .list()
      .then((response) => setCouncil(response.data.flags.council?.enabled ?? false))
      .catch(() => setCouncil(undefined))
    void client.api.config
      .get({ location: { directory: location.current?.directory ?? data.location.default().directory } })
      .then((entries) => {
        const documents = entries.flatMap((entry) => (entry.type === "document" ? [entry.info] : []))
        const chain = documents.flatMap((info) => (info.fallback === undefined ? [] : [info.fallback])).at(-1)
        setFallback(chain?.map(modelRef))
        // The council's models and synthesizer are config references too, so the roster checks them like agent models.
        const council = documents.flatMap((info) => (info.council === undefined ? [] : [info.council])).at(-1)
        setCouncilModels([
          ...(council?.models ?? []).map(modelRef),
          ...(council?.synthesizer === undefined ? [] : [modelRef(council.synthesizer)]),
        ])
      })
      .catch(() => setFallback(undefined))
  })

  const available = createMemo(
    () =>
      new Set(
        (data.location.model.list(location.ref) ?? []).map((model) => `${model.providerID}/${model.id}`),
      ),
  )

  const withAvailability = (ref: string) =>
    available().has(ref.replace(/#.*$/u, "")) ? ref : `${ref} · ${t("unavailable")}`

  const options = createMemo(() =>
    pipe(
      data.location.agent.list(location.ref) ?? [],
      sortBy((agent) => agent.id),
      map((agent) => {
        const model = agent.model
          ? `${agent.model.providerID}/${agent.model.id}${agent.model.variant ? "#" + agent.model.variant : ""}`
          : agent.tier
            ? `@${agent.tier}`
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
      onSelect={(option) => {
        const info = (data.location.agent.list(location.ref) ?? []).find((agent) => agent.id === option.value)
        dialog.replace(() => (
          <DialogRosterTier id={option.value} name={info?.name ?? option.value} current={info?.tier} />
        ))
      }}
      footer={
        <box>
          <text fg={theme.text.muted}>{t("Edit agents in opencode.json")}</text>
          <Show when={council() !== undefined}>
            <text fg={theme.text.muted}>
              {t("council")}: {council() ? t("on") : t("off")}
              {councilModels()?.length ? ` · ${councilModels()!.map(withAvailability).join(", ")}` : ""}
            </text>
          </Show>
          <Show when={fallback() !== undefined}>
            <text fg={theme.text.muted}>
              {t("fallback")}: {fallback()?.length ? fallback()!.map(withAvailability).join(" → ") : t("none")}
            </text>
          </Show>
        </box>
      }
    />
  )
}

function DialogRosterTier(props: {
  id: string
  name: string
  current?: "small" | "medium" | "strong"
}) {
  const client = useClient()
  const data = useData()
  const location = useLocation()
  const dialog = useDialog()
  const toast = useToast()
  const { t } = useI18n()
  const [saving, setSaving] = createSignal(false)

  const options: { value: TierChoice; title: string }[] = TIERS.map((tier) => ({ value: tier, title: t(tier) }))

  async function choose(tier: TierChoice) {
    if (saving()) return
    setSaving(true)
    try {
      await client.api.experimental.config.update({
        location: { directory: location.current?.directory ?? data.location.default().directory },
        ...tierPatch(props.id, tier),
      })
      toast.show({ variant: "success", message: t("Tier updated") })
      dialog.clear()
    } catch {
      toast.show({ variant: "error", message: t("Failed to update tier") })
      setSaving(false)
    }
  }

  return (
    <DialogSelect
      title={`${t("Model tier")} · ${props.name}`}
      options={options}
      current={props.current ?? "inherit"}
      onSelect={(option) => {
        const tier = TIERS.find((value) => value === option.value)
        if (tier) void choose(tier)
      }}
    />
  )
}
