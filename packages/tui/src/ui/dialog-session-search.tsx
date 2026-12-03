import { createMemo, createSignal, onCleanup } from "solid-js"
import { isServiceUnavailableError, type SessionSearchSearchResult } from "@opencode/client"
import { useClient } from "../context/client"
import { useRoute } from "../context/route"
import { useTheme } from "../context/theme"
import { useI18n } from "../i18n"
import { DIALOG_LIST_INSET, useDialog } from "./dialog"
import { DialogSelect } from "./dialog-select"

const SEARCH_LIMIT = 20
const SEARCH_DEBOUNCE_MS = 200

type SearchStatus = "idle" | "loading" | "ready" | "unavailable" | "error"

/** Session history search through the local full-text index, gated by the `tui_history_search` flag. */
export function DialogSessionSearch() {
  const dialog = useDialog()
  const client = useClient()
  const route = useRoute()
  const theme = useTheme().surface("dialog")
  const { t } = useI18n()
  const [query, setQuery] = createSignal("")
  const [results, setResults] = createSignal<SessionSearchSearchResult[]>([])
  const [status, setStatus] = createSignal<SearchStatus>("idle")
  let timer: ReturnType<typeof setTimeout> | undefined
  let generation = 0
  onCleanup(() => {
    if (timer) clearTimeout(timer)
  })

  function search(text: string) {
    setQuery(text)
    if (timer) clearTimeout(timer)
    if (!text.trim()) {
      generation++
      setResults([])
      setStatus("idle")
      return
    }
    setStatus("loading")
    const current = ++generation
    timer = setTimeout(() => {
      client.api.experimental.session
        .search({ query: text.trim(), limit: SEARCH_LIMIT })
        .then((response) => {
          if (current !== generation) return
          setResults(response.results ?? [])
          setStatus("ready")
        })
        .catch((error: unknown) => {
          if (current !== generation) return
          setResults([])
          setStatus(isUnavailable(error) ? "unavailable" : "error")
        })
    }, SEARCH_DEBOUNCE_MS)
  }

  const snippet = (result: SessionSearchSearchResult) =>
    (result.matches[0]?.snippet ?? "").replace(/\s+/g, " ").trim()

  const options = createMemo(() =>
    results().map((result) => ({
      title: result.title || t("Untitled session"),
      value: result.sessionID,
      description: snippet(result),
      searchText: [result.title, result.directory, ...result.matches.map((match) => match.snippet)].join(" "),
    })),
  )

  const message = () => {
    if (status() === "unavailable")
      return t("Session history search is unavailable. Enable the full-text index with the sqlite_fts flag.")
    if (status() === "error") return t("Searching session history failed.")
    if (status() === "loading") return t("Searching session history…")
    if (!query().trim()) return t("Type to search session history")
    return t("No matching sessions")
  }

  return (
    <DialogSelect
      title={t("Search session history")}
      searchInTitle
      titlePlaceholder={t("Search session history")}
      skipFilter
      options={options()}
      onFilter={search}
      emptyView={
        <box paddingLeft={DIALOG_LIST_INSET} paddingRight={DIALOG_LIST_INSET}>
          <text fg={theme.text.muted}>{message()}</text>
        </box>
      }
      noMatchView={
        <box paddingLeft={DIALOG_LIST_INSET} paddingRight={DIALOG_LIST_INSET}>
          <text fg={theme.text.muted}>{message()}</text>
        </box>
      }
      onSelect={(option) => {
        dialog.clear()
        route.navigate({ type: "session", sessionID: option.value })
      }}
    />
  )
}

/** The search route reports an index that is not available as a 503 ServiceUnavailableError. */
function isUnavailable(error: unknown) {
  if (isServiceUnavailableError(error)) return true
  if (!(error instanceof Error)) return false
  if ("status" in error && (error as { status?: unknown }).status === 503) return true
  return error.message.includes("503")
}
