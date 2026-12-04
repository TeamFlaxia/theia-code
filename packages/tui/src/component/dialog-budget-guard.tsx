import { createMemo, createSignal, onMount, Show } from "solid-js"
import { useClient } from "../context/client"
import { useData } from "../context/data"
import { useLocation } from "../context/location"
import { useI18n } from "../i18n"
import { useDialog } from "../ui/dialog"
import { DialogPrompt } from "../ui/dialog-prompt"
import { DialogSelect, type DialogSelectOption } from "../ui/dialog-select"
import { useToast } from "../ui/toast"
import { errorMessage } from "../util/error"

const MICROCENTS_PER_USD = 100_000_000

type Scope = "global" | "project"
type OnExceed = "ask" | "deny"
type Field = "scope" | "enabled" | "tokens" | "cost" | "on_exceed" | "max_children" | "max_tree_tokens" | "save" | "clear"
type Editing = "tokens" | "cost" | "max_children" | "max_tree_tokens"
type LimitField = "tokens" | "cost" | "maxChildren" | "maxTreeTokens"

type Budget = {
  tokens?: number
  /** Microcents of a US dollar. */
  cost?: number
  onExceed: OnExceed
  maxChildren?: number
  maxTreeTokens?: number
}

type BudgetConfig = {
  session?: {
    tokens?: number
    cost_microcents?: number
    on_exceed?: OnExceed
  }
  fanout?: {
    max_children?: number
    max_tree_tokens?: number
  }
}

type BudgetPatch = {
  budget: BudgetConfig | null
  experimental?: Record<string, boolean>
}

export function DialogBudgetGuard() {
  const client = useClient()
  const data = useData()
  const location = useLocation()
  const dialog = useDialog()
  const toast = useToast()
  const { t } = useI18n()

  const directory = () => location.current?.directory ?? location.ref?.directory ?? data.location.default().directory

  const [scope, setScope] = createSignal<Scope>("project")
  const [enabled, setEnabled] = createSignal(false)
  const [budget, setBudget] = createSignal<Budget>({ onExceed: "ask" })
  const [editing, setEditing] = createSignal<Editing>()
  const [selected, setSelected] = createSignal<Field>("scope")
  const [saving, setSaving] = createSignal(false)
  const [loading, setLoading] = createSignal(true)

  onMount(() => {
    void client.api.config
      .get({ location: { directory: directory() } })
      .then((entries) => {
        const effective = entries
          .flatMap((entry) =>
            entry.type === "document" && entry.info.experimental?.budget ? [entry.info.experimental.budget] : [],
          )
          .at(-1)
        const guard = entries
          .flatMap((entry) => {
            const value = entry.type === "document" ? entry.info.experimental?.budget_guard : undefined
            return value === undefined ? [] : [value]
          })
          .at(-1)
        setEnabled(guard ?? false)
        setBudget({
          tokens: effective?.session?.tokens,
          cost: effective?.session?.cost_microcents,
          onExceed: effective?.session?.on_exceed ?? "ask",
          maxChildren: effective?.fanout?.max_children,
          maxTreeTokens: effective?.fanout?.max_tree_tokens,
        })
      })
      .catch(toast.error)
      .finally(() => setLoading(false))
  })

  const setLimit = (key: LimitField, value: number | undefined) =>
    setBudget((current) => {
      const next = { ...current }
      if (value === undefined) delete next[key]
      else next[key] = value
      return next
    })

  const wholeNumber = (input: string): { value?: number; invalid?: true } => {
    const text = input.trim().replaceAll(",", "")
    if (!text) return {}
    const value = Number(text)
    if (!Number.isSafeInteger(value) || value < 0) return { invalid: true }
    return { value }
  }

  const dollars = (input: string): { value?: number; invalid?: true } => {
    const text = input.trim().replaceAll(",", "")
    if (!text) return {}
    const value = Number(text)
    if (!Number.isFinite(value) || value < 0 || value * MICROCENTS_PER_USD > Number.MAX_SAFE_INTEGER)
      return { invalid: true }
    return { value: Math.round(value * MICROCENTS_PER_USD) }
  }

  const prompt = createMemo(() => {
    const field = editing()
    if (!field) return
    const current = budget()
    const invalid = () => toast.show({ variant: "error", message: t("Invalid number") })
    if (field === "tokens")
      return {
        title: t("Session token limit"),
        value: current.tokens === undefined ? "" : String(current.tokens),
        onConfirm: (input: string) => {
          const result = wholeNumber(input)
          if ("invalid" in result) return invalid()
          setLimit("tokens", result.value)
          setEditing(undefined)
        },
      }
    if (field === "cost")
      return {
        title: t("Session cost limit (USD)"),
        value: current.cost === undefined ? "" : String(current.cost / MICROCENTS_PER_USD),
        onConfirm: (input: string) => {
          const result = dollars(input)
          if ("invalid" in result) return invalid()
          setLimit("cost", result.value)
          setEditing(undefined)
        },
      }
    if (field === "max_children")
      return {
        title: t("Fanout max children"),
        value: current.maxChildren === undefined ? "" : String(current.maxChildren),
        onConfirm: (input: string) => {
          const result = wholeNumber(input)
          if ("invalid" in result) return invalid()
          setLimit("maxChildren", result.value)
          setEditing(undefined)
        },
      }
    return {
      title: t("Fanout max tree tokens"),
      value: current.maxTreeTokens === undefined ? "" : String(current.maxTreeTokens),
      onConfirm: (input: string) => {
        const result = wholeNumber(input)
        if ("invalid" in result) return invalid()
        setLimit("maxTreeTokens", result.value)
        setEditing(undefined)
      },
    }
  })

  const options = createMemo<DialogSelectOption<Field>[]>(() => {
    const current = budget()
    return [
      {
        title: t("Scope"),
        value: "scope",
        footer: scope() === "project" ? t("Project") : t("global"),
      },
      {
        title: t("Enabled"),
        value: "enabled",
        footer: enabled() ? t("on") : t("off"),
      },
      {
        title: t("Session token limit"),
        value: "tokens",
        footer: current.tokens === undefined ? t("unlimited") : String(current.tokens),
      },
      {
        title: t("Session cost limit (USD)"),
        value: "cost",
        footer: current.cost === undefined ? t("unlimited") : `$${(current.cost / MICROCENTS_PER_USD).toFixed(2)}`,
      },
      {
        title: t("On exceed"),
        value: "on_exceed",
        footer: t(current.onExceed),
      },
      {
        title: t("Fanout max children"),
        value: "max_children",
        footer: current.maxChildren === undefined ? t("default ({{value}})", { value: 3 }) : String(current.maxChildren),
      },
      {
        title: t("Fanout max tree tokens"),
        value: "max_tree_tokens",
        footer: current.maxTreeTokens === undefined ? t("unlimited") : String(current.maxTreeTokens),
      },
      {
        title: t("Save"),
        value: "save",
      },
      {
        title: t("Clear budget"),
        value: "clear",
      },
    ]
  })

  const change = (direction: number) => {
    if (saving()) return
    if (selected() === "scope") {
      setScope(scope() === "project" ? "global" : "project")
      return
    }
    if (selected() === "enabled") {
      setEnabled(!enabled())
      return
    }
    if (selected() === "on_exceed")
      setBudget((current) => ({ ...current, onExceed: current.onExceed === "ask" ? "deny" : "ask" }))
  }

  const write = async (patch: BudgetPatch) => {
    if (saving() || loading()) return
    setSaving(true)
    try {
      await client.api.experimental.config.update({
        location: { directory: directory() },
        scope: scope(),
        ...patch,
      })
      return true
    } catch (error) {
      toast.show({ variant: "error", message: t("Failed to update budget guard: {{error}}", { error: errorMessage(error) }) })
    } finally {
      setSaving(false)
    }
  }

  const save = async () => {
    const current = budget()
    const limits =
      current.tokens !== undefined ||
      current.cost !== undefined ||
      current.maxChildren !== undefined ||
      current.maxTreeTokens !== undefined
    const nextBudget = limits
      ? {
          session: {
            ...(current.tokens === undefined ? {} : { tokens: current.tokens }),
            ...(current.cost === undefined ? {} : { cost_microcents: current.cost }),
            on_exceed: current.onExceed,
          },
          fanout: {
            ...(current.maxChildren === undefined ? {} : { max_children: current.maxChildren }),
            ...(current.maxTreeTokens === undefined ? {} : { max_tree_tokens: current.maxTreeTokens }),
          },
        }
      : null
    if (!(await write({ budget: nextBudget, experimental: { budget_guard: enabled() } }))) return
    toast.show({ variant: "success", message: t("Budget guard saved") })
    dialog.clear()
  }

  const clear = async () => {
    if (!(await write({ budget: null }))) return
    toast.show({ variant: "success", message: t("Budget cleared") })
    dialog.clear()
  }

  const select = (option: DialogSelectOption<Field>) => {
    const value = option.value
    if (value === "scope" || value === "enabled" || value === "on_exceed") return change(1)
    if (value === "save") return void save()
    if (value === "clear") return void clear()
    setEditing(value)
  }

  return (
    <Show when={prompt()} fallback={
      <DialogSelect
        title={t("Budget guard")}
        options={options()}
        renderFilter={false}
        onMove={(option) => setSelected(option.value)}
        onSelect={select}
        footerHints={[
          { title: t("change"), label: "←/→" },
          { title: t("edit"), label: "enter" },
        ]}
        bindings={[
          {
            bind: "left",
            title: t("Previous value"),
            group: t("Budget guard"),
            run: () => change(-1),
          },
          {
            bind: "right",
            title: t("Next value"),
            group: t("Budget guard"),
            run: () => change(1),
          },
        ]}
      />
    }>
      {(current) => (
        <DialogPrompt
          title={current().title}
          value={current().value}
          placeholder={t("unlimited")}
          onConfirm={current().onConfirm}
          onCancel={() => setEditing(undefined)}
        />
      )}
    </Show>
  )
}
