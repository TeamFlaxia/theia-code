import { createMemo, createSignal, onMount, Show } from "solid-js"
import type { ConfigEntry } from "@opencode/client"
import { useClient } from "../context/client"
import { useData } from "../context/data"
import { useLocation } from "../context/location"
import { formatCost, isProjectConfig } from "../feature-plugins/system/dashboard-data"
import { useI18n } from "../i18n"
import { useDialog } from "../ui/dialog"
import { DialogPrompt } from "../ui/dialog-prompt"
import { DialogSelect, type DialogSelectOption } from "../ui/dialog-select"
import { useToast } from "../ui/toast"
import { errorMessage } from "../util/error"

const MICROCENTS_PER_USD = 100_000_000

type Scope = "global" | "project"
type OnExceed = "ask" | "deny"
type LimitField = "tokens" | "cost" | "maxChildren" | "maxTreeTokens"
type Field =
  | `${Scope}.${"enabled" | "tokens" | "cost" | "on_exceed" | "max_children" | "max_tree_tokens"}`
  | "save"
type Editing = { scope: Scope; field: "tokens" | "cost" | "max_children" | "max_tree_tokens" }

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

type Draft = {
  budget?: Budget
  /** undefined inherits the other scope's flag. */
  flag?: boolean
  dirty: boolean
}

const scopes: Scope[] = ["project", "global"]

export function DialogBudgetGuard() {
  const client = useClient()
  const data = useData()
  const location = useLocation()
  const dialog = useDialog()
  const toast = useToast()
  const { t } = useI18n()

  const directory = () => location.current?.directory ?? location.ref?.directory ?? data.location.default().directory
  const projectRoot = () => location.current?.project.directory ?? directory()

  const [project, setProject] = createSignal<Draft>({ dirty: false })
  const [global, setGlobal] = createSignal<Draft>({ dirty: false })
  const [editing, setEditing] = createSignal<Editing>()
  const [selected, setSelected] = createSignal<Field>("project.enabled")
  const [saving, setSaving] = createSignal(false)
  const [loading, setLoading] = createSignal(true)

  const draft = (scope: Scope) => (scope === "project" ? project() : global())
  const setDraft = (scope: Scope, update: (current: Draft) => Draft) =>
    scope === "project" ? setProject(update) : setGlobal(update)

  const scopeOf = (entry: ConfigEntry, root: string): Scope =>
    entry.type === "document" && entry.path && isProjectConfig(entry.path, root) ? "project" : "global"

  const scopeLabel = (scope: Scope) => (scope === "project" ? t("Project") : t("Global"))

  onMount(() => {
    const root = projectRoot()
    void client.api.config
      .get({ location: { directory: directory() } })
      .then((entries) => {
        const loadScope = (scope: Scope, root: string): Draft => {
          const budget = entries
            .flatMap((entry) => {
              if (scopeOf(entry, root) !== scope || entry.type !== "document") return []
              const value = entry.info.experimental?.budget
              return value
                ? [
                    {
                      tokens: value.session?.tokens,
                      cost: value.session?.cost_microcents,
                      onExceed: value.session?.on_exceed ?? ("ask" as const),
                      maxChildren: value.fanout?.max_children,
                      maxTreeTokens: value.fanout?.max_tree_tokens,
                    },
                  ]
                : []
            })
            .at(-1)
          const flag = entries
            .flatMap((entry) => {
              const value =
                scopeOf(entry, root) === scope && entry.type === "document"
                  ? entry.info.experimental?.budget_guard
                  : undefined
              return value === undefined ? [] : [value]
            })
            .at(-1)
          return { budget, flag, dirty: false }
        }
        setProject(loadScope("project", root))
        setGlobal(loadScope("global", root))
      })
      .catch(toast.error)
      .finally(() => setLoading(false))
  })

  const setLimit = (scope: Scope, key: LimitField, value: number | undefined) =>
    setDraft(scope, (current) => {
      const budget = current.budget ?? { onExceed: "ask" }
      const next = { ...budget }
      if (value === undefined) delete next[key]
      else next[key] = value
      return { ...current, budget: next, dirty: true }
    })

  const toggleFlag = (scope: Scope) =>
    setDraft(scope, (current) => ({
      ...current,
      flag: current.flag === undefined ? true : current.flag ? false : undefined,
      dirty: true,
    }))

  const toggleExceed = (scope: Scope) =>
    setDraft(scope, (current) => {
      const budget = current.budget ?? { onExceed: "ask" }
      return {
        ...current,
        budget: { ...budget, onExceed: budget.onExceed === "ask" ? "deny" : "ask" },
        dirty: true,
      }
    })

  const clear = (scope: Scope) =>
    setDraft(scope, (current) => ({ ...current, budget: undefined, dirty: true }))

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
    const edit = editing()
    if (!edit) return
    const current = draft(edit.scope).budget ?? { onExceed: "ask" as const }
    const invalid = () => toast.show({ variant: "error", message: t("Invalid number") })
    if (edit.field === "tokens")
      return {
        title: `${scopeLabel(edit.scope)} · ${t("Session token limit")}`,
        value: current.tokens === undefined ? "" : String(current.tokens),
        onConfirm: (input: string) => {
          const result = wholeNumber(input)
          if ("invalid" in result) return invalid()
          setLimit(edit.scope, "tokens", result.value)
          setEditing(undefined)
        },
      }
    if (edit.field === "cost")
      return {
        title: `${scopeLabel(edit.scope)} · ${t("Session cost limit (USD)")}`,
        value: current.cost === undefined ? "" : String(current.cost / MICROCENTS_PER_USD),
        onConfirm: (input: string) => {
          const result = dollars(input)
          if ("invalid" in result) return invalid()
          setLimit(edit.scope, "cost", result.value)
          setEditing(undefined)
        },
      }
    if (edit.field === "max_children")
      return {
        title: `${scopeLabel(edit.scope)} · ${t("Fanout max children")}`,
        value: current.maxChildren === undefined ? "" : String(current.maxChildren),
        onConfirm: (input: string) => {
          const result = wholeNumber(input)
          if ("invalid" in result) return invalid()
          setLimit(edit.scope, "maxChildren", result.value)
          setEditing(undefined)
        },
      }
    return {
      title: `${scopeLabel(edit.scope)} · ${t("Fanout max tree tokens")}`,
      value: current.maxTreeTokens === undefined ? "" : String(current.maxTreeTokens),
      onConfirm: (input: string) => {
        const result = wholeNumber(input)
        if ("invalid" in result) return invalid()
        setLimit(edit.scope, "maxTreeTokens", result.value)
        setEditing(undefined)
      },
    }
  })

  const flagFooter = (scope: Scope) => {
    const flag = draft(scope).flag
    return flag === undefined ? t("Inherit") : flag ? t("on") : t("off")
  }
  const limitFooter = (scope: Scope, key: "tokens" | "cost" | "max_children" | "max_tree_tokens") => {
    const budget = draft(scope).budget
    if (!budget) return t("Not set")
    if (key === "tokens") return budget.tokens === undefined ? t("unlimited") : String(budget.tokens)
    if (key === "cost")
      return budget.cost === undefined ? t("unlimited") : formatCost(budget.cost / MICROCENTS_PER_USD)
    if (key === "max_children")
      return budget.maxChildren === undefined ? t("default ({{value}})", { value: 3 }) : String(budget.maxChildren)
    return budget.maxTreeTokens === undefined ? t("unlimited") : String(budget.maxTreeTokens)
  }

  const options = createMemo<DialogSelectOption<Field>[]>(() => {
    const rows: DialogSelectOption<Field>[] = []
    for (const scope of scopes) {
      rows.push(
        {
          title: t("Enabled"),
          value: `${scope}.enabled`,
          category: scopeLabel(scope),
          footer: flagFooter(scope),
        },
        {
          title: t("Session token limit"),
          value: `${scope}.tokens`,
          category: scopeLabel(scope),
          footer: limitFooter(scope, "tokens"),
        },
        {
          title: t("Session cost limit (USD)"),
          value: `${scope}.cost`,
          category: scopeLabel(scope),
          footer: limitFooter(scope, "cost"),
        },
        {
          title: t("On exceed"),
          value: `${scope}.on_exceed`,
          category: scopeLabel(scope),
          footer: t(draft(scope).budget?.onExceed ?? "ask"),
        },
        {
          title: t("Fanout max children"),
          value: `${scope}.max_children`,
          category: scopeLabel(scope),
          footer: limitFooter(scope, "max_children"),
        },
        {
          title: t("Fanout max tree tokens"),
          value: `${scope}.max_tree_tokens`,
          category: scopeLabel(scope),
          footer: limitFooter(scope, "max_tree_tokens"),
        },
      )
    }
    rows.push({ title: t("Save"), value: "save" })
    return rows
  })

  const change = (_direction: number) => {
    if (saving() || loading() || selected() === "save") return
    const [scope, field] = selected().split(".") as [Scope, string]
    if (field === "enabled") toggleFlag(scope)
    if (field === "on_exceed") toggleExceed(scope)
  }

  const toConfig = (budget: Budget | undefined): BudgetConfig | null => {
    if (!budget) return null
    return {
      session: {
        ...(budget.tokens === undefined ? {} : { tokens: budget.tokens }),
        ...(budget.cost === undefined ? {} : { cost_microcents: budget.cost }),
        on_exceed: budget.onExceed,
      },
      fanout: {
        ...(budget.maxChildren === undefined ? {} : { max_children: budget.maxChildren }),
        ...(budget.maxTreeTokens === undefined ? {} : { max_tree_tokens: budget.maxTreeTokens }),
      },
    }
  }

  const save = async () => {
    if (saving() || loading()) return
    const writes = scopes.filter((scope) => draft(scope).dirty)
    if (writes.length === 0) return dialog.clear()
    setSaving(true)
    try {
      for (const scope of writes) {
        const current = draft(scope)
        await client.api.experimental.config.update({
          location: { directory: directory() },
          scope,
          budget: toConfig(current.budget),
          experimental: { budget_guard: current.flag ?? null },
        })
      }
      toast.show({ variant: "success", message: t("Budget guard saved") })
      dialog.clear()
    } catch (error) {
      toast.show({ variant: "error", message: t("Failed to update budget guard: {{error}}", { error: errorMessage(error) }) })
    } finally {
      setSaving(false)
    }
  }

  const select = (option: DialogSelectOption<Field>) => {
    if (option.value === "save") return void save()
    if (saving() || loading()) return
    const [scope, field] = option.value.split(".") as [Scope, string]
    if (field === "enabled") return toggleFlag(scope)
    if (field === "on_exceed") return toggleExceed(scope)
    setEditing({ scope, field: field as Editing["field"] })
  }

  return (
    <Show
      when={prompt()}
      fallback={
        <DialogSelect
          title={t("Budget guard")}
          options={options()}
          renderFilter={false}
          onMove={(option) => setSelected(option.value)}
          onSelect={select}
          footerHints={[
            { title: t("change"), label: "←/→" },
            { title: t("edit"), label: "enter" },
            { title: t("clear"), label: "c" },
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
            {
              bind: "c",
              title: t("Clear budget"),
              group: t("Budget guard"),
              run: () => {
                if (saving() || loading() || selected() === "save") return
                const [scope] = selected().split(".") as [Scope, string]
                clear(scope)
              },
            },
          ]}
        />
      }
    >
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
