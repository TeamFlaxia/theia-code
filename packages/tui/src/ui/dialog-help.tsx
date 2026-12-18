import { createMemo } from "solid-js"
import { useConfig } from "../config"
import { TuiKeybind } from "../config/keybind"
import { Keymap } from "../context/keymap"
import { useI18n } from "../i18n"
import { DialogSelect } from "./dialog-select"

const categoryByPrefix: Record<string, string> = {
  app: "Application",
  command: "System",
  help: "System",
  docs: "System",
  opencode: "System",
  server: "System",
  service: "System",
  location: "System",
  theme: "System",
  diff: "Diff",
  vcs: "Version control",
  taskgraph: "Tasks",
  dashboard: "Tasks",
  prompt: "Prompt",
  input: "Input",
  composer: "Composer",
  session: "Session",
  messages: "Session",
  queued_prompt: "Prompt",
  stash: "Prompt",
  model: "Model",
  agent: "Agent",
  variant: "Model",
  speed: "Model",
  mcp: "System",
  usage: "System",
  provider: "System",
  dialog: "Dialog",
  permission: "Permissions",
  plugins: "System",
  terminal: "Terminal",
  "which-key": "Which-key",
  leader: "System",
}

function categoryFor(id: string) {
  const prefix = id.split(".")[0] ?? id
  return categoryByPrefix[prefix] ?? "System"
}

function formatKeyStroke(key: unknown): string | undefined {
  if (typeof key === "string") return key
  if (!key || typeof key !== "object") return undefined
  const stroke = key as Record<string, unknown>
  if (typeof stroke.name !== "string") return undefined
  const modifiers = ["ctrl", "shift", "meta", "super", "hyper"].filter((modifier) => stroke[modifier] === true)
  return [...modifiers, stroke.name].join("+")
}

function formatSequence(value: string, leader: string | undefined) {
  return value
    .split(",")
    .map((part) => {
      const trimmed = part.trim().replace(/<leader>/g, leader ? `${leader} ` : "<leader>")
      return trimmed.trim()
    })
    .filter(Boolean)
    .join(", ")
}

export function DialogHelp() {
  const { t } = useI18n()
  const config = useConfig().data
  const shortcuts = Keymap.useShortcuts()
  const leader = formatKeyStroke(config.keybinds.get("leader")?.[0]?.key) ?? TuiKeybind.LeaderDefault

  const bindingLabel = (id: string) => {
    const active = shortcuts.list(id)
    if (active.length > 0) return active.join(", ")
    const configured = config.keybinds.get(id)
    const labels = configured.flatMap((binding) => {
      const key = binding.key
      if (typeof key === "string") return formatSequence(key, leader)
      const formatted = formatKeyStroke(key)
      return formatted ? formatSequence(formatted, leader) : []
    })
    return labels.length > 0 ? labels.join(", ") : undefined
  }

  const options = createMemo(() =>
    Object.entries(TuiKeybind.Definitions).flatMap(([id, definition]) => {
      if (definition.description.startsWith("Deprecated:")) return []
      const binding = bindingLabel(id)
      const category = t(categoryFor(id))
      return [
        {
          title: t(definition.description),
          description: id,
          category,
          searchText: [id, definition.description, binding, category].filter(Boolean).join(" "),
          searchFooter: [category, binding ?? t("Unbound")].join(" · "),
          footer: binding ?? t("Unbound"),
          value: id,
        },
      ]
    }),
  )

  return (
    <DialogSelect
      title={t("Help")}
      titlePlaceholder={t("Search keybindings")}
      placeholder={t("Search keybindings")}
      searchInTitle
      options={options()}
      noMatchView={<text>{t("No matching keybindings")}</text>}
    />
  )
}
