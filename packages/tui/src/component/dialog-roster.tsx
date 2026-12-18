import { createMemo, createSignal, onMount, Show } from "solid-js"
import type {
  OrchestrationAgentState,
  OrchestrationPresetState,
  OrchestrationState,
  OrchestrationTaskState,
} from "@opencode/client"
import { useClient } from "../context/client"
import { useTheme } from "../context/theme"
import { useI18n } from "../i18n"
import { DialogConfirm } from "../ui/dialog-confirm"
import { useDialog } from "../ui/dialog"
import { DialogPrompt } from "../ui/dialog-prompt"
import { DialogSelect } from "../ui/dialog-select"
import { useToast } from "../ui/toast"
import { DialogOrchestrationModelPicker } from "./dialog-orchestration-picker"
import { DialogOrchestrationSetup } from "./dialog-orchestration-setup"
import { useConfigPatch } from "./orchestration-config"
import {
  agentModelPatch,
  agentModelsPatch,
  agentSelectionPatch,
  councilModelsPatch,
  councilSynthesizerPatch,
  fallbackPatch,
  ISOLATIONS,
  presetActivePatch,
  presetChoicePatch,
  presetCreatePatch,
  presetDeletePatch,
  refOf,
  schedulerPatch,
  taskDeletePatch,
  taskPatch,
  tierPatch,
  TIERS,
  usableModels,
  VERIFIES,
  type ConfigPatch,
  type IsolationName,
  type Selection,
  type TierChoice,
  type TierName,
  type VerifyName,
} from "./orchestration-helpers"

export { tierPatch }
export type { TierChoice }

function useOrchestration() {
  const client = useClient()
  const { data, location, directory } = useConfigPatch()
  const [state, setState] = createSignal<OrchestrationState>()
  const [error, setError] = createSignal(false)

  async function load() {
    setError(false)
    try {
      setState(await client.api.experimental.orchestration.get({ location: { directory: directory() } }))
    } catch {
      setError(true)
    }
  }

  const models = () => usableModels(data.location.model.list(location.ref) ?? [])

  return { state, setState, error, load, models, client, data, location, directory }
}

export function DialogRoster() {
  const { t } = useI18n()
  const theme = useTheme().surface("dialog.footer")
  const dialog = useDialog()
  const { state, error, load } = useOrchestration()

  onMount(() => {
    void load()
  })

  const options = createMemo(() => {
    const current = state()
    if (!current) return []
    return [
      {
        value: "agents",
        title: t("Agents"),
        description: `${current.agents.length}`,
      },
      {
        value: "presets",
        title: t("Presets"),
        description: `${current.presets.length}`,
      },
      {
        value: "tasks",
        title: t("Tasks & Scheduler"),
        description: `${current.tasks.length}`,
      },
      {
        value: "council",
        title: t("Council & Fallback"),
        description: `${current.fallback.length}/${current.council?.models.length ?? 0}`,
      },
      {
        value: "setup",
        title: t("Configure models"),
      },
    ]
  })

  return (
    <DialogSelect
      title={t("Orchestration")}
      searchInTitle
      titlePlaceholder={t("Search orchestration sections")}
      options={options()}
      emptyView={
        <text fg={theme.text.muted}>{error() ? t("Failed to load orchestration state") : t("Loading…")}</text>
      }
      onSelect={(option) => {
        const current = state()
        if (!current) return
        if (option.value === "agents") dialog.replace(() => <DialogAgents state={current} />)
        if (option.value === "presets") dialog.replace(() => <DialogPresets state={current} />)
        if (option.value === "tasks") dialog.replace(() => <DialogTasks state={current} />)
        if (option.value === "council") dialog.replace(() => <DialogCouncilFallback state={current} />)
        if (option.value === "setup")
          dialog.replace(() => (
            <DialogOrchestrationSetup
              state={current}
              onDone={() => dialog.replace(() => <DialogRoster />)}
            />
          ))
      }}
      footer={
        <Show
          when={state()}
          fallback={
            <text fg={theme.text.muted}>{error() ? t("Failed to load orchestration state") : t("Loading…")}</text>
          }
        >
          {(current) => <OverviewFooter state={current()} />}
        </Show>
      }
    />
  )
}

function OverviewFooter(props: { state: OrchestrationState }) {
  const { t } = useI18n()
  const theme = useTheme().surface("dialog.footer")
  const tiers = () =>
    (["small", "medium", "strong"] as const)
      .map((tier) => {
        const entry = props.state.tiers[tier]
        return `${t(tier)} → ${entry.resolved ? refOf(entry.resolved) : t("unresolved")} (${entry.source})`
      })
      .join(", ")
  const enabledFlags = () =>
    Object.entries(props.state.flags)
      .filter(([, enabled]) => enabled)
      .map(([key]) => key)
  return (
    <box>
      <text fg={theme.text.muted}>
        {t("Tiers")}: {tiers()}
      </text>
      <text fg={theme.text.muted}>
        {t("Active preset")}: {props.state.activePreset ?? t("none")}
      </text>
      <text fg={theme.text.muted}>
        {t("Flags")}: {enabledFlags().length}/{Object.keys(props.state.flags).length}
        {props.state.configPaths.length > 0 ? ` · ${props.state.configPaths.join(", ")}` : ""}
      </text>
      <text fg={theme.text.muted}>{t("Run /check for configuration diagnostics")}</text>
    </box>
  )
}

function DialogAgents(props: { state: OrchestrationState }) {
  const { t } = useI18n()
  const dialog = useDialog()
  const agents = createMemo(() =>
    [...props.state.agents].toSorted((left, right) => left.id.localeCompare(right.id)),
  )
  const options = createMemo(() =>
    agents().map((agent) => {
      const models = agent.models.map(refOf).filter((ref): ref is string => ref !== undefined)
      const details = [
        `${t("source")}: ${agent.source}${agent.preset ? ` (${agent.preset})` : ""}`,
        ...(agent.hardModel ? [`model: ${refOf(agent.hardModel)}`] : []),
        ...(agent.tier ? [`tier: ${agent.tier}`] : []),
        ...(models.length > 0 ? [`models: ${models.join(", ")}`] : []),
        ...(agent.selection ? [`selection: ${agent.selection}`] : []),
      ]
      return {
        value: agent.id,
        title: agent.name || agent.id,
        description: `${agent.mode} · ${refOf(agent.resolved) ?? t("unresolved")} · ${agent.explanation}`,
        details,
      }
    }),
  )
  return (
    <DialogSelect
      title={t("Agents")}
      searchInTitle
      titlePlaceholder={t("Search agents")}
      options={options()}
      onCancel={() => dialog.replace(() => <DialogRoster />)}
      onSelect={(option) => {
        const agent = agents().find((item) => item.id === option.value)
        if (agent) dialog.replace(() => <DialogAgent state={props.state} agent={agent} />)
      }}
    />
  )
}

function DialogAgent(props: { state: OrchestrationState; agent: OrchestrationAgentState }) {
  const { t } = useI18n()
  const dialog = useDialog()
  const { update, saving } = useConfigPatch()
  const hub = () => dialog.replace(() => <DialogRoster />)
  const back = () => dialog.replace(() => <DialogAgents state={props.state} />)
  const models = () => props.agent.models.map(refOf).filter((ref): ref is string => ref !== undefined)
  const options = createMemo(() => {
    const list = [
      {
        value: "tier",
        title: t("Model tier"),
        description: props.agent.tier ?? t("inherit"),
      },
      {
        value: "model",
        title: t("Model pin"),
        description: refOf(props.agent.hardModel) ?? t("none"),
      },
      {
        value: "models",
        title: t("Candidate models"),
        description: models().length > 0 ? `${models().length}` : t("none"),
      },
    ]
    if (models().length > 0)
      list.push({
        value: "selection",
        title: t("Selection"),
        description: props.agent.selection ?? "ordered",
      })
    if (props.agent.hardModel)
      list.push({
        value: "clear-model",
        title: t("Clear model pin"),
        description: refOf(props.agent.hardModel) ?? t("none"),
      })
    if (models().length > 0)
      list.push({
        value: "clear-models",
        title: t("Clear candidate models"),
        description: `${models().length}`,
      })
    return list
  })

  async function apply(patch: ConfigPatch, success: string) {
    await update(patch, { success, onApplied: hub })
  }

  return (
    <DialogSelect
      title={`${t("Agent")} · ${props.agent.name || props.agent.id}`}
      options={options()}
      locked={saving()}
      onCancel={back}
      onSelect={(option) => {
        if (option.value === "tier") dialog.replace(() => <DialogAgentTier state={props.state} agent={props.agent} />)
        if (option.value === "model") dialog.replace(() => <DialogAgentModel state={props.state} agent={props.agent} />)
        if (option.value === "models")
          dialog.replace(() => <DialogAgentCandidates state={props.state} agent={props.agent} />)
        if (option.value === "selection") {
          const next: Selection = props.agent.selection === "primary" ? "ordered" : "primary"
          void apply(agentSelectionPatch(props.agent.id, next), t("Candidate models updated"))
        }
        if (option.value === "clear-model")
          void apply(agentModelPatch(props.agent.id, null), t("Model updated"))
        if (option.value === "clear-models")
          void apply(agentModelsPatch(props.agent.id, null, null), t("Candidate models updated"))
      }}
    />
  )
}

function DialogAgentTier(props: { state: OrchestrationState; agent: OrchestrationAgentState }) {
  const { t } = useI18n()
  const dialog = useDialog()
  const { update, saving } = useConfigPatch()
  const options = TIERS.map((tier) => ({ value: tier, title: t(tier) }))
  return (
    <DialogSelect
      title={`${t("Model tier")} · ${props.agent.name || props.agent.id}`}
      options={options}
      current={props.agent.tier ?? "inherit"}
      locked={saving()}
      onCancel={() => dialog.replace(() => <DialogAgent state={props.state} agent={props.agent} />)}
      onSelect={(option) => {
        const tier = TIERS.find((value) => value === option.value)
        if (!tier) return
        void update(tierPatch(props.agent.id, tier), {
          success: t("Tier updated"),
          onApplied: () => dialog.replace(() => <DialogRoster />),
        })
      }}
    />
  )
}

function DialogAgentModel(props: { state: OrchestrationState; agent: OrchestrationAgentState }) {
  const { t } = useI18n()
  const dialog = useDialog()
  const { update, models } = useConfigPatch()
  return (
    <DialogOrchestrationModelPicker
      title={`${t("Model pin")} · ${props.agent.name || props.agent.id}`}
      models={models()}
      current={refOf(props.agent.hardModel)}
      allowClear={props.agent.hardModel !== undefined}
      onCancel={() => dialog.replace(() => <DialogAgent state={props.state} agent={props.agent} />)}
      onPick={(ref) =>
        void update(agentModelPatch(props.agent.id, ref), {
          success: t("Model updated"),
          onApplied: () => dialog.replace(() => <DialogRoster />),
        })
      }
    />
  )
}

function DialogAgentCandidates(props: { state: OrchestrationState; agent: OrchestrationAgentState }) {
  const { t } = useI18n()
  const dialog = useDialog()
  const { update, saving, models } = useConfigPatch()
  const refs = createMemo(() => props.agent.models.map(refOf).filter((ref): ref is string => ref !== undefined))
  const selection = () => props.agent.selection ?? (refs().length > 0 ? "ordered" : undefined)
  const back = () => dialog.replace(() => <DialogAgent state={props.state} agent={props.agent} />)
  const hub = () => dialog.replace(() => <DialogRoster />)
  const options = createMemo(() => [
    { value: "add", title: t("Add candidate model") },
    ...(refs().length > 0
      ? [
          {
            value: "selection",
            title: t("Selection"),
            description: selection() ?? "ordered",
          },
        ]
      : []),
    ...refs().map((ref) => ({
      value: `remove:${ref}`,
      title: ref,
      description: t("Remove candidate model"),
    })),
    ...(refs().length > 0 ? [{ value: "clear", title: t("Clear candidate models") }] : []),
  ])

  async function apply(patch: ConfigPatch) {
    await update(patch, {
      success: t("Candidate models updated"),
      onApplied: hub,
    })
  }

  return (
    <DialogSelect
      title={`${t("Candidate models")} · ${props.agent.name || props.agent.id}`}
      options={options()}
      locked={saving()}
      onCancel={back}
      onSelect={(option) => {
        if (option.value === "add") {
          dialog.replace(() => (
            <DialogOrchestrationModelPicker
              title={t("Add candidate model")}
              models={models()}
              onCancel={() => dialog.replace(() => <DialogAgentCandidates state={props.state} agent={props.agent} />)}
              onPick={(ref) => {
                if (!ref) return
                const next = [...refs(), ref]
                void apply(agentModelsPatch(props.agent.id, next, selection() ?? "ordered"))
              }}
            />
          ))
          return
        }
        if (option.value === "selection") {
          const next: Selection = selection() === "primary" ? "ordered" : "primary"
          void apply(agentSelectionPatch(props.agent.id, next))
          return
        }
        if (option.value === "clear") {
          void apply(agentModelsPatch(props.agent.id, null, null))
          return
        }
        if (option.value.startsWith("remove:")) {
          const removed = option.value.slice("remove:".length)
          const next = refs().filter((ref) => ref !== removed)
          void apply(
            agentModelsPatch(
              props.agent.id,
              next.length > 0 ? next : null,
              next.length > 0 ? (selection() ?? "ordered") : null,
            ),
          )
        }
      }}
    />
  )
}

function DialogPresets(props: { state: OrchestrationState }) {
  const { t } = useI18n()
  const dialog = useDialog()
  const presets = createMemo(() =>
    [...props.state.presets].toSorted((left, right) => left.name.localeCompare(right.name)),
  )
  const options = createMemo(() => [
    ...presets().map((preset) => ({
      value: preset.name,
      title: preset.name,
      description:
        props.state.activePreset === preset.name
          ? t("active")
          : t("{{count}} choices", { count: preset.choices.length }),
      current: props.state.activePreset === preset.name,
    })),
    { value: "__create__", title: t("Create preset") },
  ])
  return (
    <DialogSelect
      title={t("Presets")}
      searchInTitle
      titlePlaceholder={t("Search presets")}
      options={options()}
      onCancel={() => dialog.replace(() => <DialogRoster />)}
      onSelect={(option) => {
        if (option.value === "__create__") {
          dialog.replace(() => <DialogPresetCreate state={props.state} />)
          return
        }
        const preset = presets().find((item) => item.name === option.value)
        if (preset) dialog.replace(() => <DialogPreset state={props.state} preset={preset} />)
      }}
    />
  )
}

function DialogPresetCreate(props: { state: OrchestrationState }) {
  const { t } = useI18n()
  const dialog = useDialog()
  const toast = useToast()
  const { update } = useConfigPatch()
  const back = () => dialog.replace(() => <DialogPresets state={props.state} />)
  return (
    <DialogPrompt
      title={t("Create preset")}
      placeholder={t("Preset name")}
      onCancel={back}
      onConfirm={(value) => {
        const name = value.trim()
        if (!name) {
          toast.show({ variant: "error", message: t("Preset name is required") })
          return
        }
        if (props.state.presets.some((preset) => preset.name === name)) {
          toast.show({ variant: "error", message: t("Preset already exists") })
          return
        }
        void update(presetCreatePatch(name), {
          success: t("Preset created"),
          onApplied: () => dialog.replace(() => <DialogRoster />),
        })
      }}
    />
  )
}

function DialogPreset(props: { state: OrchestrationState; preset: OrchestrationPresetState }) {
  const { t } = useI18n()
  const dialog = useDialog()
  const { update, saving } = useConfigPatch()
  const active = () => props.state.activePreset === props.preset.name
  const back = () => dialog.replace(() => <DialogPresets state={props.state} />)
  const hub = () => dialog.replace(() => <DialogRoster />)
  const choices = createMemo(() =>
    [...props.preset.choices].toSorted((left, right) => left.agent.localeCompare(right.agent)),
  )
  const options = createMemo(() => [
    ...(!active() ? [{ value: "activate", title: t("Set active"), description: props.preset.name }] : []),
    ...(active() ? [{ value: "deactivate", title: t("Deactivate"), description: props.preset.name }] : []),
    ...choices().map((choice) => ({
      value: `choice:${choice.agent}`,
      title: choice.agent,
      description:
        choice.model ??
        (choice.tier ? `@${choice.tier}` : t("inherit")),
    })),
    { value: "add", title: t("Set agent choice") },
    { value: "delete", title: t("Delete preset") },
  ])

  return (
    <DialogSelect
      title={`${t("Preset")} · ${props.preset.name}`}
      options={options()}
      locked={saving()}
      onCancel={back}
      onSelect={(option) => {
        if (option.value === "activate") {
          void update(presetActivePatch(props.preset.name), {
            success: t("Preset activated"),
            onApplied: hub,
          })
        }
        if (option.value === "deactivate") {
          void update(presetActivePatch(null), {
            success: t("Preset deactivated"),
            onApplied: hub,
          })
        }
        if (option.value === "add") {
          dialog.replace(() => <DialogPresetAgentPick state={props.state} preset={props.preset} />)
        }
        if (option.value === "delete") {
          dialog.replace(() => <DialogPresetDelete state={props.state} preset={props.preset} />)
        }
        if (option.value.startsWith("choice:")) {
          const agent = option.value.slice("choice:".length)
          dialog.replace(() => <DialogPresetChoice state={props.state} preset={props.preset} agent={agent} />)
        }
      }}
    />
  )
}

function DialogPresetDelete(props: { state: OrchestrationState; preset: OrchestrationPresetState }) {
  const { t } = useI18n()
  const dialog = useDialog()
  const { update } = useConfigPatch()
  return (
    <DialogConfirm
      title={t("Delete preset")}
      message={t("Delete preset {{name}}?", { name: props.preset.name })}
      onCancel={() => dialog.replace(() => <DialogPreset state={props.state} preset={props.preset} />)}
      onConfirm={() =>
        void update(presetDeletePatch(props.preset.name), {
          success: t("Preset deleted"),
          onApplied: () => dialog.replace(() => <DialogRoster />),
        })
      }
    />
  )
}

function DialogPresetAgentPick(props: { state: OrchestrationState; preset: OrchestrationPresetState }) {
  const { t } = useI18n()
  const dialog = useDialog()
  const agents = createMemo(() =>
    [...props.state.agents].toSorted((left, right) => left.id.localeCompare(right.id)),
  )
  return (
    <DialogSelect
      title={t("Choose agent")}
      searchInTitle
      titlePlaceholder={t("Search agents")}
      options={agents().map((agent) => ({ value: agent.id, title: agent.name || agent.id }))}
      onCancel={() => dialog.replace(() => <DialogPreset state={props.state} preset={props.preset} />)}
      onSelect={(option) =>
        dialog.replace(() => (
          <DialogPresetChoice state={props.state} preset={props.preset} agent={option.value} />
        ))
      }
    />
  )
}

function DialogPresetChoice(props: {
  state: OrchestrationState
  preset: OrchestrationPresetState
  agent: string
}) {
  const { t } = useI18n()
  const dialog = useDialog()
  const { update, saving, models } = useConfigPatch()
  const current = () => props.preset.choices.find((choice) => choice.agent === props.agent)
  const back = () => dialog.replace(() => <DialogPreset state={props.state} preset={props.preset} />)
  const hub = () => dialog.replace(() => <DialogRoster />)
  const options = [
    { value: "inherit", title: t("Inherit (clear override)") },
    { value: "model", title: t("Use model") },
    ...(["small", "medium", "strong"] as const).map((tier) => ({
      value: `tier:${tier}`,
      title: `${t("Use tier")} · ${t(tier)}`,
    })),
  ]
  return (
    <DialogSelect
      title={`${t("Preset choice")} · ${props.agent}`}
      options={options}
      locked={saving()}
      onCancel={back}
      onSelect={(option) => {
        if (option.value === "inherit") {
          void update(presetChoicePatch(props.preset.name, props.agent, null), {
            success: t("Preset choice updated"),
            onApplied: hub,
          })
          return
        }
        if (option.value === "model") {
          dialog.replace(() => (
            <DialogOrchestrationModelPicker
              title={`${t("Choose a model")} · ${props.agent}`}
              models={models()}
              current={current()?.model}
              onCancel={() => dialog.replace(() => <DialogPresetChoice state={props.state} preset={props.preset} agent={props.agent} />)}
              onPick={(ref) => {
                if (!ref) return
                void update(presetChoicePatch(props.preset.name, props.agent, { model: ref, tier: null }), {
                  success: t("Preset choice updated"),
                  onApplied: hub,
                })
              }}
            />
          ))
          return
        }
        if (option.value.startsWith("tier:")) {
          const tier = option.value.slice("tier:".length) as TierName
          void update(
            presetChoicePatch(props.preset.name, props.agent, { tier, model: null }),
            { success: t("Preset choice updated"), onApplied: hub },
          )
        }
      }}
    />
  )
}

function DialogTasks(props: { state: OrchestrationState }) {
  const { t } = useI18n()
  const dialog = useDialog()
  const tasks = createMemo(() => [...props.state.tasks].toSorted((left, right) => left.name.localeCompare(right.name)))
  const options = createMemo(() => [
    ...tasks().map((task) => ({
      value: task.name,
      title: task.name,
      description: `${task.source} · ${task.agent ?? "general"} · ${
        task.tier ? `@${task.tier}` : task.model ?? t("inherit")
      } · ${task.verify ?? t("inherit")}`,
    })),
    {
      value: "__scheduler__",
      title: t("Scheduler settings"),
      description: `${props.state.scheduler.isolation} · ${t("Max concurrent tasks")}: ${props.state.scheduler.max_concurrent}`,
    },
  ])
  return (
    <DialogSelect
      title={t("Tasks & Scheduler")}
      searchInTitle
      titlePlaceholder={t("Search tasks")}
      options={options()}
      onCancel={() => dialog.replace(() => <DialogRoster />)}
      onSelect={(option) => {
        if (option.value === "__scheduler__") {
          dialog.replace(() => <DialogScheduler state={props.state} />)
          return
        }
        const task = tasks().find((item) => item.name === option.value)
        if (task) dialog.replace(() => <DialogTask state={props.state} task={task} />)
      }}
    />
  )
}

function DialogTask(props: { state: OrchestrationState; task: OrchestrationTaskState }) {
  const { t } = useI18n()
  const dialog = useDialog()
  const { update, saving, models } = useConfigPatch()
  const back = () => dialog.replace(() => <DialogTasks state={props.state} />)
  const hub = () => dialog.replace(() => <DialogRoster />)
  const options = createMemo(() => {
    const list = [
      { value: "agent", title: t("Agent"), description: props.task.agent ?? "general" },
      {
        value: "tier",
        title: t("Model tier"),
        description: props.task.tier ?? t("inherit"),
      },
      {
        value: "verify",
        title: t("Verification"),
        description: props.task.verify ?? t("inherit"),
      },
      {
        value: "model",
        title: t("Model pin"),
        description: props.task.model ?? t("none"),
      },
    ]
    if (props.task.source !== "builtin")
      list.push({
        value: "delete",
        title: props.task.source === "overridden" ? t("Reset to built-in") : t("Delete custom profile"),
        description: props.task.name,
      })
    return list
  })

  return (
    <DialogSelect
      title={`${t("Task")} · ${props.task.name}`}
      options={options()}
      locked={saving()}
      onCancel={back}
      onSelect={(option) => {
        if (option.value === "agent") {
          dialog.replace(() => <DialogTaskAgentPick state={props.state} task={props.task} />)
          return
        }
        if (option.value === "tier") {
          dialog.replace(() => <DialogTaskTier state={props.state} task={props.task} />)
          return
        }
        if (option.value === "verify") {
          dialog.replace(() => <DialogTaskVerify state={props.state} task={props.task} />)
          return
        }
        if (option.value === "model") {
          dialog.replace(() => (
            <DialogOrchestrationModelPicker
              title={`${t("Model pin")} · ${props.task.name}`}
              models={models()}
              current={props.task.model}
              allowClear={props.task.model !== undefined}
              onCancel={() => dialog.replace(() => <DialogTask state={props.state} task={props.task} />)}
              onPick={(ref) =>
                void update(taskPatch(props.task.name, { model: ref }), {
                  success: t("Task updated"),
                  onApplied: hub,
                })
              }
            />
          ))
          return
        }
        if (option.value === "delete") {
          void update(taskDeletePatch(props.task.name), {
            success: t("Task updated"),
            onApplied: hub,
          })
        }
      }}
    />
  )
}

function DialogTaskAgentPick(props: { state: OrchestrationState; task: OrchestrationTaskState }) {
  const { t } = useI18n()
  const dialog = useDialog()
  const { update, saving } = useConfigPatch()
  const agents = createMemo(() =>
    [...props.state.agents].toSorted((left, right) => left.id.localeCompare(right.id)),
  )
  return (
    <DialogSelect
      title={`${t("Agent")} · ${props.task.name}`}
      searchInTitle
      titlePlaceholder={t("Search agents")}
      options={agents().map((agent) => ({ value: agent.id, title: agent.name || agent.id }))}
      locked={saving()}
      onCancel={() => dialog.replace(() => <DialogTask state={props.state} task={props.task} />)}
      onSelect={(option) =>
        void update(taskPatch(props.task.name, { agent: option.value }), {
          success: t("Task updated"),
          onApplied: () => dialog.replace(() => <DialogRoster />),
        })
      }
    />
  )
}

function DialogTaskTier(props: { state: OrchestrationState; task: OrchestrationTaskState }) {
  const { t } = useI18n()
  const dialog = useDialog()
  const { update, saving } = useConfigPatch()
  const options = TIERS.map((tier) => ({ value: tier, title: t(tier) }))
  return (
    <DialogSelect
      title={`${t("Model tier")} · ${props.task.name}`}
      options={options}
      current={props.task.tier ?? "inherit"}
      locked={saving()}
      onCancel={() => dialog.replace(() => <DialogTask state={props.state} task={props.task} />)}
      onSelect={(option) => {
        const tier = TIERS.find((value) => value === option.value)
        if (!tier) return
        void update(
          taskPatch(props.task.name, { tier: tier === "inherit" ? null : tier }),
          { success: t("Task updated"), onApplied: () => dialog.replace(() => <DialogRoster />) },
        )
      }}
    />
  )
}

function DialogTaskVerify(props: { state: OrchestrationState; task: OrchestrationTaskState }) {
  const { t } = useI18n()
  const dialog = useDialog()
  const { update, saving } = useConfigPatch()
  const options = ["inherit", ...VERIFIES].map((verify) => ({
    value: verify,
    title: verify === "inherit" ? t("inherit") : verify,
  }))
  return (
    <DialogSelect
      title={`${t("Verification")} · ${props.task.name}`}
      options={options}
      current={props.task.verify ?? "inherit"}
      locked={saving()}
      onCancel={() => dialog.replace(() => <DialogTask state={props.state} task={props.task} />)}
      onSelect={(option) =>
        void update(
          taskPatch(props.task.name, {
            verify: option.value === "inherit" ? null : (option.value as VerifyName),
          }),
          { success: t("Task updated"), onApplied: () => dialog.replace(() => <DialogRoster />) },
        )
      }
    />
  )
}

function DialogScheduler(props: { state: OrchestrationState }) {
  const { t } = useI18n()
  const theme = useTheme().surface("dialog.footer")
  const dialog = useDialog()
  const toast = useToast()
  const { update, saving } = useConfigPatch()
  const back = () => dialog.replace(() => <DialogTasks state={props.state} />)
  const options = createMemo(() => [
    {
      value: "isolation",
      title: t("Isolation"),
      description: props.state.scheduler.isolation,
    },
    {
      value: "concurrent",
      title: t("Max concurrent tasks"),
      description: `${props.state.scheduler.max_concurrent}`,
    },
    {
      value: "verification",
      title: t("Default verification"),
      description: props.state.scheduler.verification,
    },
  ])
  return (
    <DialogSelect
      title={t("Scheduler settings")}
      options={options()}
      locked={saving()}
      onCancel={back}
      onSelect={(option) => {
        if (option.value === "isolation") {
          dialog.replace(() => <DialogSchedulerIsolation state={props.state} />)
          return
        }
        if (option.value === "verification") {
          dialog.replace(() => <DialogSchedulerVerify state={props.state} />)
          return
        }
        if (option.value === "concurrent") {
          dialog.replace(() => (
            <DialogPrompt
              title={t("Max concurrent tasks")}
              subtitle={`${t("Current")}: ${props.state.scheduler.max_concurrent}`}
              placeholder={t("Enter a positive number")}
              onCancel={() => dialog.replace(() => <DialogScheduler state={props.state} />)}
              onConfirm={(value) => {
                const parsed = Number(value.trim())
                if (value.trim() !== "" && (!Number.isInteger(parsed) || parsed <= 0)) {
                  toast.show({ variant: "error", message: t("Enter a positive number") })
                  return
                }
                void update(
                  schedulerPatch({ max_concurrent: value.trim() === "" ? null : parsed }),
                  {
                    success: t("Scheduler updated"),
                    onApplied: () => dialog.replace(() => <DialogRoster />),
                  },
                )
              }}
            />
          ))
        }
      }}
      footer={
        <text fg={theme.text.muted}>{t("Workspace isolation needs the agent_workspaces flag")}</text>
      }
    />
  )
}

function DialogSchedulerIsolation(props: { state: OrchestrationState }) {
  const { t } = useI18n()
  const dialog = useDialog()
  const { update, saving } = useConfigPatch()
  const options = ISOLATIONS.map((isolation) => ({ value: isolation, title: isolation }))
  return (
    <DialogSelect
      title={t("Isolation")}
      options={options}
      current={props.state.scheduler.isolation}
      locked={saving()}
      onCancel={() => dialog.replace(() => <DialogScheduler state={props.state} />)}
      onSelect={(option) => {
        const isolation = ISOLATIONS.find((value) => value === option.value)
        if (!isolation) return
        void update(schedulerPatch({ isolation: isolation as IsolationName }), {
          success: t("Scheduler updated"),
          onApplied: () => dialog.replace(() => <DialogRoster />),
        })
      }}
    />
  )
}

function DialogSchedulerVerify(props: { state: OrchestrationState }) {
  const { t } = useI18n()
  const dialog = useDialog()
  const { update, saving } = useConfigPatch()
  const options = VERIFIES.map((verify) => ({ value: verify, title: verify }))
  return (
    <DialogSelect
      title={t("Default verification")}
      options={options}
      current={props.state.scheduler.verification}
      locked={saving()}
      onCancel={() => dialog.replace(() => <DialogScheduler state={props.state} />)}
      onSelect={(option) => {
        const verify = VERIFIES.find((value) => value === option.value)
        if (!verify) return
        void update(schedulerPatch({ verification: verify as VerifyName }), {
          success: t("Scheduler updated"),
          onApplied: () => dialog.replace(() => <DialogRoster />),
        })
      }}
    />
  )
}

function DialogCouncilFallback(props: { state: OrchestrationState }) {
  const { t } = useI18n()
  const dialog = useDialog()
  const options = createMemo(() => [
    {
      value: "fallback",
      title: t("Fallback chain"),
      description: props.state.fallback.length > 0 ? props.state.fallback.join(" → ") : t("none"),
    },
    {
      value: "council",
      title: t("Council models"),
      description:
        (props.state.council?.models.length ?? 0) > 0 ? props.state.council!.models.join(", ") : t("none"),
    },
  ])
  return (
    <DialogSelect
      title={t("Council & Fallback")}
      options={options()}
      onCancel={() => dialog.replace(() => <DialogRoster />)}
      onSelect={(option) => {
        if (option.value === "fallback") dialog.replace(() => <DialogFallback state={props.state} />)
        if (option.value === "council") dialog.replace(() => <DialogCouncil state={props.state} />)
      }}
    />
  )
}

function DialogFallback(props: { state: OrchestrationState }) {
  const { t } = useI18n()
  const dialog = useDialog()
  const { update, saving, models } = useConfigPatch()
  const back = () => dialog.replace(() => <DialogCouncilFallback state={props.state} />)
  const hub = () => dialog.replace(() => <DialogRoster />)
  const options = createMemo(() => [
    { value: "add", title: t("Add fallback model") },
    ...props.state.fallback.map((ref) => ({
      value: `remove:${ref}`,
      title: ref,
      description: t("Remove from fallback"),
    })),
    ...(props.state.fallback.length > 0 ? [{ value: "clear", title: t("Clear fallback") }] : []),
  ])
  return (
    <DialogSelect
      title={t("Fallback chain")}
      options={options()}
      locked={saving()}
      onCancel={back}
      onSelect={(option) => {
        if (option.value === "add") {
          dialog.replace(() => (
            <DialogOrchestrationModelPicker
              title={t("Add fallback model")}
              models={models()}
              onCancel={() => dialog.replace(() => <DialogFallback state={props.state} />)}
              onPick={(ref) => {
                if (!ref) return
                void update(fallbackPatch([...props.state.fallback, ref]), {
                  success: t("Fallback updated"),
                  onApplied: hub,
                })
              }}
            />
          ))
          return
        }
        if (option.value === "clear") {
          void update(fallbackPatch([]), { success: t("Fallback updated"), onApplied: hub })
          return
        }
        if (option.value.startsWith("remove:")) {
          const removed = option.value.slice("remove:".length)
          void update(
            fallbackPatch(props.state.fallback.filter((ref) => ref !== removed)),
            { success: t("Fallback updated"), onApplied: hub },
          )
        }
      }}
    />
  )
}

function DialogCouncil(props: { state: OrchestrationState }) {
  const { t } = useI18n()
  const dialog = useDialog()
  const { update, saving, models } = useConfigPatch()
  const back = () => dialog.replace(() => <DialogCouncilFallback state={props.state} />)
  const hub = () => dialog.replace(() => <DialogRoster />)
  const councilModels = () => props.state.council?.models ?? []
  const synthesizer = () => props.state.council?.synthesizer
  const options = createMemo(() => [
    { value: "add", title: t("Add council model") },
    ...councilModels().map((ref) => ({
      value: `remove:${ref}`,
      title: ref,
      description: t("Remove council model"),
    })),
    { value: "synth", title: t("Set synthesizer"), description: synthesizer() ?? t("none") },
    ...(synthesizer() !== undefined ? [{ value: "clear-synth", title: t("Clear synthesizer") }] : []),
    ...(councilModels().length > 0 ? [{ value: "clear", title: t("Clear council models") }] : []),
  ])
  return (
    <DialogSelect
      title={t("Council models")}
      options={options()}
      locked={saving()}
      onCancel={back}
      onSelect={(option) => {
        if (option.value === "add") {
          dialog.replace(() => (
            <DialogOrchestrationModelPicker
              title={t("Add council model")}
              models={models()}
              onCancel={() => dialog.replace(() => <DialogCouncil state={props.state} />)}
              onPick={(ref) => {
                if (!ref) return
                void update(councilModelsPatch([...councilModels(), ref]), {
                  success: t("Council updated"),
                  onApplied: hub,
                })
              }}
            />
          ))
          return
        }
        if (option.value === "synth") {
          dialog.replace(() => (
            <DialogOrchestrationModelPicker
              title={t("Set synthesizer")}
              models={models()}
              current={synthesizer()}
              onCancel={() => dialog.replace(() => <DialogCouncil state={props.state} />)}
              onPick={(ref) => {
                if (!ref) return
                void update(councilSynthesizerPatch(ref), {
                  success: t("Council updated"),
                  onApplied: hub,
                })
              }}
            />
          ))
          return
        }
        if (option.value === "clear-synth") {
          void update(councilSynthesizerPatch(null), { success: t("Council updated"), onApplied: hub })
          return
        }
        if (option.value === "clear") {
          void update(councilModelsPatch([]), { success: t("Council updated"), onApplied: hub })
          return
        }
        if (option.value.startsWith("remove:")) {
          const removed = option.value.slice("remove:".length)
          void update(
            councilModelsPatch(councilModels().filter((ref) => ref !== removed)),
            { success: t("Council updated"), onApplied: hub },
          )
        }
      }}
    />
  )
}

export { OverviewFooter }
