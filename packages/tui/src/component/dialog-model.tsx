import type { ModelInfo } from "@opencode/client"
import { useRenderer } from "@opentui/solid"
import { createMemo, createSignal, For, onCleanup, Show } from "solid-js"
import { useLocal } from "../context/local"
import { DialogSelect } from "../ui/dialog-select"
import { DIALOG_LIST_INSET, useDialog } from "../ui/dialog"
import { DialogIntegration } from "./dialog-integration"
import { DialogVariant } from "./dialog-variant"
import * as fuzzysort from "fuzzysort"
import { useConnected } from "./use-connected"
import { useData } from "../context/data"
import { modelPreferenceKey } from "../model-preference"
import { useLocation } from "../context/location"
import { useNewDesigns } from "../config"
import { useI18n } from "../i18n"
import { useTheme } from "../context/theme"
import { DialogFreeModels } from "./dialog-model-free"
import { FavoriteMarker, isFreeModel, prioritizeFavorites, sortModelOptions } from "./model-options"
import { Spinner } from "./spinner"

const signInDefaults = new Map([["google-ai-plan", { modelID: "gemini-4-hydrogen", variant: "high" }]])

/** After a sign-in: selects the provider's recommended model, or lists the models the integration just connected. */
export function openAfterSignIn(
  local: ReturnType<typeof useLocal>,
  dialog: ReturnType<typeof useDialog>,
  integrationID?: string,
) {
  const preset = integrationID ? signInDefaults.get(integrationID) : undefined
  const model = integrationID && preset ? { providerID: integrationID, modelID: preset.modelID } : undefined
  if (!preset || !model || !local.model.available(model)) {
    dialog.replace(() => <DialogModel integrationID={integrationID} />)
    return
  }
  local.model.set(model, { recent: true })
  if (local.model.variant.list().includes(preset.variant)) local.model.variant.set(preset.variant)
  dialog.clear()
}

export function DialogModel(props: { integrationID?: string }) {
  const local = useLocal()
  const dialog = useDialog()
  const newDesigns = useNewDesigns()
  const connected = useConnected()

  function select(providerID: string, modelID: string) {
    local.model.set({ providerID, modelID }, { recent: true })
    const list = local.model.variant.list()
    const cur = local.model.variant.current()
    if (cur && list.includes(cur)) {
      dialog.clear()
      return
    }
    if (list.length > 0) {
      dialog.replace(() => <DialogVariant />)
      return
    }
    dialog.clear()
  }

  function connect() {
    dialog.replace(() => (
      <DialogIntegration onConnected={(integrationID) => openAfterSignIn(local, dialog, integrationID)} />
    ))
  }

  return (
    <Show
      when={newDesigns() && !connected() && !props.integrationID}
      fallback={<DialogConnectedModels integrationID={props.integrationID} onSelect={select} onConnect={connect} />}
    >
      <DialogFreeModels onSelect={select} onConnect={connect} />
    </Show>
  )
}

function DialogConnectedModels(props: {
  // Lists only the models of this integration's providers, such as OpenCode's workspace and OpenCode Go.
  integrationID?: string
  onSelect: (providerID: string, modelID: string) => void
  onConnect: () => void
}) {
  const local = useLocal()
  const newDesigns = useNewDesigns()
  const data = useData()
  const location = useLocation()
  const { t } = useI18n()
  const [query, setQuery] = createSignal("")
  // Under new designs, favoriting does not reorder the list until the dialog is reopened.
  const favoritesAtOpen = [...local.model.favorite()]
  const favoritePriority = new Set(favoritesAtOpen.map(modelPreferenceKey))
  const isFavorite = (value: { providerID: string; modelID: string } | undefined) =>
    value !== undefined &&
    local.model.favorite().some((item) => item.providerID === value.providerID && item.modelID === value.modelID)
  // Under new designs the detail row shows the price, so the trailing slot only marks favorites.
  const trailing = (model: ModelInfo, favorite: boolean) => {
    if (newDesigns()) return favorite ? <FavoriteMarker /> : undefined
    return isFreeModel(model) ? "Free" : undefined
  }
  // OpenCode's own free models get their own group at the end of the list instead of joining "OpenCode".
  const freeGroup = (model: ModelInfo) =>
    newDesigns() && !integrationID() && model.providerID === "opencode" && isFreeModel(model)

  const connected = useConnected()
  const providers = createMemo(
    () => new Map((data.location.provider.list(location.ref) ?? []).map((item) => [item.id, item])),
  )
  const models = createMemo(() => data.location.model.list(location.ref) ?? [])

  // Right after a sign-in, some providers are still discovering their models, such as a LiteLLM proxy's deployments,
  // so an empty list says it is loading for a while before saying it is empty. A gateway such as LiteLLM adds its
  // provider only once it has discovered them, so an integration still without one by then, such as a web search
  // key, lists every model instead.
  const renderer = useRenderer()
  const [discovering, setDiscovering] = createSignal(props.integrationID !== undefined)
  const [integrationID, setIntegrationID] = createSignal(props.integrationID)
  if (props.integrationID) {
    const id = props.integrationID
    const timer = renderer.clock.setTimeout(() => {
      setDiscovering(false)
      if (![...providers().values()].some((provider) => provider.integrationID === id || provider.id === id))
        setIntegrationID(undefined)
    }, 10_000)
    onCleanup(() => renderer.clock.clearTimeout(timer))
  }

  const showExtra = createMemo(() => connected() && !integrationID())

  // Built apart from the query so that typing reuses the same options and the list keeps its rows instead of
  // rebuilding one per model on every key.
  const modelOptions = createMemo(() =>
    sortModelOptions(
      models()
        .filter((model) => model.status !== "deprecated")
        .filter(
          (model) =>
            !integrationID() ||
            model.providerID === integrationID() ||
            providers().get(model.providerID)?.integrationID === integrationID(),
        )
        .map((model) => {
          const provider = providers().get(model.providerID)
          const value = { providerID: model.providerID, modelID: model.id }
          const favorite = isFavorite(value)
          return {
            value,
            providerID: model.providerID,
            providerName: provider?.name ?? model.providerID,
            title: model.name,
            releaseDate: model.time.released,
            description: newDesigns() ? undefined : favorite ? "(Favorite)" : undefined,
            category: connected() ? (freeGroup(model) ? "Free" : (provider?.name ?? model.providerID)) : undefined,
            footer: trailing(model, favorite),
            detail: () => <ModelFacts model={model} />,
            // Search matches model IDs, providers, modalities, reasoning, and free pricing in addition to names.
            searchText: [
              model.id,
              model.family,
              provider?.name,
              ...model.capabilities.input,
              ...(model.capabilities.input.includes("image") ? ["vision"] : []),
              ...(model.variants.length > 0 ? ["reasoning"] : []),
              ...(isFreeModel(model) ? ["free"] : []),
            ]
              .filter(Boolean)
              .join(" "),
            // Search results name the provider inline. The trailing slot keeps the favorite marker instead of
            // falling back to the provider name.
            searchDescription: newDesigns() ? (provider?.name ?? model.providerID) : undefined,
            searchFooter: newDesigns() ? (trailing(model, favorite) ?? "") : undefined,
            free: isFreeModel(model),
            onSelect() {
              props.onSelect(model.providerID, model.id)
            },
          }
        }),
      connected(),
    ),
  )

  const options = createMemo(() => {
    const needle = query().trim()
    if (needle)
      return prioritizeFavorites(
        sortModelOptions(
          fuzzysort.go(needle, modelOptions(), { keys: ["title", "category", "searchText"] }).map((item) => item.obj),
          false,
        ),
        favoritePriority,
      )

    const showSections = showExtra()
    const favorites = connected() ? (newDesigns() ? favoritesAtOpen : local.model.favorite()) : []
    const recents = local.model.recent()

    function toOptions(items: typeof favorites, category: string) {
      if (!showSections) return []
      return items.flatMap((item) => {
        const model = models().find((model) => model.providerID === item.providerID && model.id === item.modelID)
        if (!model) return []
        const provider = providers().get(model.providerID)
        return [
          {
            key: item,
            value: { providerID: model.providerID, modelID: model.id },
            title: model.name,
            releaseDate: model.time.released,
            description: provider?.name ?? model.providerID,
            category,
            footer: trailing(model, isFavorite(item)),
            detail: () => <ModelFacts model={model} />,
            onSelect: () => {
              props.onSelect(model.providerID, model.id)
            },
          },
        ]
      })
    }

    const favoriteOptions = toOptions(favorites, "Favorites")
    const recentOptions = toOptions(
      recents.filter(
        (item) => !favorites.some((fav) => fav.providerID === item.providerID && fav.modelID === item.modelID),
      ),
      "Recent",
    )

    const listed = modelOptions().filter((option) => {
      if (!showSections) return true
      if (
        favorites.some((item) => item.providerID === option.value.providerID && item.modelID === option.value.modelID)
      )
        return false
      if (recents.some((item) => item.providerID === option.value.providerID && item.modelID === option.value.modelID))
        return false
      return true
    })

    if (!connected()) return prioritizeFavorites(listed, favoritePriority)

    return [
      ...favoriteOptions,
      ...recentOptions,
      ...listed.filter((option) => option.category !== "Free"),
      ...listed.filter((option) => option.category === "Free"),
    ]
  })

  const title = createMemo(
    () =>
      (integrationID() &&
        data.location.integration.list(location.ref)?.find((item) => item.id === integrationID())?.name) ||
      t("Select model"),
  )

  return (
    <DialogSelect<ReturnType<typeof options>[number]["value"]>
      searchInTitle
      titlePlaceholder={t("Search models")}
      options={options()}
      actions={[
        {
          command: "model.dialog.provider",
          title: newDesigns()
            ? connected()
              ? t("connect integration")
              : t("view all integrations")
            : connected()
              ? t("Connect an integration")
              : t("View all integrations"),
          selection: "none",
          onTrigger: props.onConnect,
        },
        {
          command: "model.dialog.favorite",
          title: newDesigns()
            ? (option) => (isFavorite(option?.value) ? t("unfavorite") : t("favorite"))
            : t("Favorite"),
          onTrigger: (option) => {
            local.model.toggleFavorite(option.value as { providerID: string; modelID: string })
          },
        },
      ]}
      onFilter={setQuery}
      emptyView={
        discovering() ? (
          <box paddingLeft={DIALOG_LIST_INSET} paddingRight={DIALOG_LIST_INSET}>
            <Spinner>Loading models…</Spinner>
          </box>
        ) : undefined
      }
      flat={true}
      skipFilter={true}
      title={title()}
      current={local.model.current()}
    />
  )
}

function ModelFacts(props: { model: ModelInfo }) {
  const { t } = useI18n()
  const theme = useTheme().surface("dialog")
  const price = () => {
    if (isFreeModel(props.model)) return t("Free")
    const cost = props.model.cost[0]
    if (!cost) return ""
    return `$${dollars(cost.input)}/$${dollars(cost.output)}`
  }
  const modality = (value: string) => {
    if (value === "text") return t("Text")
    if (value === "image") return t("Image")
    if (value === "audio") return t("Audio")
    if (value === "video") return t("Video")
    if (value === "pdf") return t("PDF")
    return value.charAt(0).toUpperCase() + value.slice(1)
  }
  const facts = () => {
    const modalities = props.model.capabilities.input.map(modality)
    return [
      ...(modalities.length > 0 ? [modalities.join(", ")] : []),
      t("{{tokens}} context", { tokens: tokens(props.model.limit.context) }),
      ...(props.model.limit.input ? [t("{{tokens}} input", { tokens: tokens(props.model.limit.input) })] : []),
      ...(props.model.variants.length > 0 ? [t("Reasoning")] : []),
      ...(!props.model.capabilities.tools ? [t("No tools")] : []),
    ]
  }
  return (
    <box flexDirection="row" justifyContent="space-between" gap={2}>
      <text fg={theme.text.muted} wrapMode="none" flexShrink={0}>
        {price()}
      </text>
      <text fg={theme.text.muted} wrapMode="none" flexShrink={0}>
        <For each={facts()}>
          {(fact, index) => (
            <>
              {index() > 0 && <span style={{ fg: theme.hue.neutral[400] }}> · </span>}
              {fact}
            </>
          )}
        </For>
      </text>
    </box>
  )
}

function dollars(value: number) {
  return String(Number(value.toFixed(2)))
}

function tokens(value: number) {
  if (value >= 1_000_000) return `${Number((value / 1_000_000).toFixed(1))}M`
  if (value >= 1_000) return `${Math.round(value / 1_000)}K`
  return String(value)
}
