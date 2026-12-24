import type { Plugin } from "@opencode/plugin/tui"
import type { SessionInfo, SessionStatsInfo, UsageLimitsInfo } from "@opencode/client"
import type { AbsolutePath } from "@opencode/schema"
import type { Project } from "@opencode/schema/project"
import { TextAttributes } from "@opentui/core"
import { useKeyboard } from "@opentui/solid"
import { useTerminalDimensions } from "../../../util/terminal-dimensions"
import path from "path"
import { createSignal, For, Show } from "solid-js"
import { ProjectDashboardView } from "../../../component/dashboard"
import { type DashboardBudget, type DashboardRange } from "../dashboard-data"
import { StoryFooter } from "./footer"
import type { Story } from "./index"

const DAY = 86_400_000
const NOW = Date.UTC(2026, 0, 31, 12)

function tokens(input = 0, output = 0, reasoning = 0, read = 0, write = 0) {
  return { input, output, reasoning, cache: { read, write } }
}

const FIXTURE_STATS: SessionStatsInfo = {
  range: { from: NOW - 30 * DAY, to: NOW },
  sessions: 24,
  subagents: 7,
  prompts: 96,
  steps: 184,
  tokens: tokens(1_240_000, 380_000, 90_000, 2_100_000, 45_000),
  cost: 12.84,
  tools: { mode: "summary", totals: { calls: 412, succeeded: 388, failed: 9, unfinished: 15 } },
  activeDays: 18,
  streak: 4,
  activity: Array.from({ length: 30 }, (_, index) => ({
    date: new Date(NOW - (29 - index) * DAY).toISOString().slice(0, 10),
    steps: (index * 7) % 13,
  })),
  models: [
    { model: { id: "sonnet-4-5", providerID: "anthropic" }, steps: 96, tokens: tokens(720_000, 210_000, 60_000, 1_200_000, 20_000), cost: 7.42 },
    { model: { id: "gpt-5", providerID: "openai" }, steps: 52, tokens: tokens(360_000, 110_000, 20_000, 600_000, 15_000), cost: 3.18 },
    { model: { id: "gemini", providerID: "google", variant: "think" }, steps: 24, tokens: tokens(120_000, 42_000, 8_000, 240_000, 6_000), cost: 1.12 },
    { model: { id: "haiku", providerID: "anthropic" }, steps: 12, tokens: tokens(40_000, 18_000, 2_000, 60_000, 4_000), cost: 0.12 },
  ],
  agents: [
    { agent: "build", steps: 118, tokens: tokens(820_000, 260_000, 60_000, 1_400_000, 30_000), cost: 8.4 },
    { agent: "plan", steps: 44, tokens: tokens(300_000, 92_000, 20_000, 520_000, 12_000), cost: 2.55 },
    { agent: "explore", steps: 22, tokens: tokens(120_000, 28_000, 10_000, 180_000, 3_000), cost: 0.89 },
  ],
}

const EMPTY_STATS: SessionStatsInfo = {
  ...FIXTURE_STATS,
  sessions: 0,
  subagents: 0,
  prompts: 0,
  steps: 0,
  tokens: tokens(),
  cost: 0,
  tools: { mode: "none" },
  activeDays: 0,
  streak: 0,
  activity: [],
  models: [],
  agents: [],
}

const FIXTURE_SESSIONS: SessionInfo[] = [
  {
    id: "fixture-dashboard",
    projectID: "theia-code",
    cost: 1.24,
    tokens: tokens(42_000, 12_000, 2_000, 80_000, 1_000),
    time: { created: NOW - 3_600_000, updated: NOW - 600_000 },
    title: "Implement project dashboard",
    location: { directory: "/work/theia-code" },
  },
  {
    id: "fixture-calendar",
    projectID: "theia-code",
    cost: 0.86,
    tokens: tokens(24_000, 8_000, 0, 40_000, 500),
    time: { created: NOW - 86_400_000, updated: NOW - 7_200_000 },
    title: "Fix activity calendar clipping",
    location: { directory: "/work/theia-code" },
  },
  {
    id: "fixture-protocol",
    projectID: "opencode",
    cost: 2.31,
    tokens: tokens(90_000, 30_000, 4_000, 120_000, 2_000),
    time: { created: NOW - 3 * DAY, updated: NOW - 2 * DAY },
    title: "Regenerate SDK after protocol change",
    location: { directory: "/work/opencode" },
  },
  {
    id: "fixture-untitled",
    projectID: "opencode",
    cost: 0.04,
    tokens: tokens(1_200, 400, 0, 2_000, 0),
    time: { created: NOW - 5 * DAY, updated: NOW - 5 * DAY },
    location: { directory: "/work/opencode" },
  },
]

function fixtureProject(id: string, canonical: string, name?: string): Project.Info {
  return {
    id: id as Project.ID,
    canonical: canonical as AbsolutePath,
    name,
    time: { created: NOW - 90 * DAY, updated: NOW - DAY, active: NOW },
    sandboxes: [],
  }
}

const FIXTURE_PROJECTS: Project.Info[] = [
  fixtureProject("theia-code", "/work/theia-code", "Theia Code"),
  fixtureProject("opencode", "/work/opencode", "OpenCode"),
  fixtureProject("unnamed-playground", "/work/unnamed-playground"),
]

const FIXTURE_BUDGETS: DashboardBudget[] = [
  {
    scope: "project",
    session: { tokens: 500_000, costMicrocents: 500_000_000, onExceed: "ask" },
    fanout: { children: 2, tokens: 1_000_000 },
  },
  {
    scope: "global",
    session: { tokens: 2_000_000, costMicrocents: 2_000_000_000, onExceed: "deny" },
  },
]

const FIXTURE_BUDGET_USAGE = { tokens: 137_000, cost: 1.24 }

const FIXTURE_USAGE: UsageLimitsInfo = {
  workspace: {
    id: "wrk_theia",
    name: "Theia Co",
    usageURL: "https://opencode.ai/wrk_theia/activity/overview",
  },
  go: {
    rolling: { percent: 47, limited: false, resetsAt: NOW + 2 * 3_600_000 },
    weekly: { percent: 68, limited: false, resetsAt: NOW + 3 * DAY },
    monthly: { percent: 100, limited: true, resetsAt: NOW + 12 * DAY },
  },
  budgets: [
    {
      id: "all",
      limit: 100,
      spent: 42,
      scope: "combined",
      per: "set",
      coverage: "all",
      models: [],
      vendors: [],
      picked: false,
      shared: true,
      resetsAt: NOW + 12 * DAY,
    },
    {
      id: "openai",
      limit: 50,
      spent: 44,
      scope: "each",
      per: "set",
      coverage: "models",
      models: [],
      vendors: ["OpenAI"],
      picked: false,
      shared: false,
      resetsAt: NOW + 12 * DAY,
    },
    {
      id: "selected",
      limit: 25,
      spent: 10,
      scope: "each",
      per: "set",
      coverage: "models",
      models: [{ providerID: "anthropic", modelID: "sonnet-4-5", name: "Sonnet 4.5" }],
      vendors: [],
      picked: true,
      shared: false,
      resetsAt: NOW + 12 * DAY,
    },
  ],
  commandcode: {
    plan: { id: "individual-pro", status: "active", renewsAt: NOW + 12 * DAY, cancelAtPeriodEnd: false },
    credits: { monthly: 8.5, purchased: 2, free: 1.5, remaining: 12 },
    fiveHour: { used: 3.25, cap: 5, percent: 65, resetsAt: NOW + 2 * 3_600_000 },
    weekly: { used: 8, cap: 10, percent: 80, resetsAt: NOW + 3 * DAY, exceeded: false },
    monthly: { used: 4.5, cap: 10, percent: 45, resetsAt: NOW + 12 * DAY },
    limited: false,
  },
}

type StoryMode = "normal" | "loading" | "empty" | "error"
type UsageMode = "populated" | "commandcode" | "unsigned" | "error"
const usageModes: UsageMode[] = ["populated", "commandcode", "unsigned", "error"]

function ProjectDashboardStory(props: { context: Plugin.Context }) {
  const dimensions = useTerminalDimensions()
  const theme = props.context.theme
  const [range, setRange] = createSignal<DashboardRange>("30d")
  const [mode, setMode] = createSignal<StoryMode>("normal")
  const [wide, setWide] = createSignal(true)
  const [project, setProject] = createSignal<Project.ID | undefined>(undefined)
  const [currentFolder, setCurrentFolder] = createSignal<Project.Info | undefined>(FIXTURE_PROJECTS[0])
  const [pickerOpen, setPickerOpen] = createSignal(false)
  const [pickerIndex, setPickerIndex] = createSignal(0)
  const [chart, setChart] = createSignal(true)
  const [usageMode, setUsageMode] = createSignal<UsageMode>("populated")
  const [message, setMessage] = createSignal("fixture data · no network requests")

  const stats = () => (mode() === "empty" ? EMPTY_STATS : FIXTURE_STATS)
  const sessions = () => (mode() === "empty" ? [] : FIXTURE_SESSIONS)
  const usage = () => {
    switch (usageMode()) {
      case "populated":
        return FIXTURE_USAGE
      case "commandcode":
        return { budgets: [], commandcode: FIXTURE_USAGE.commandcode } satisfies UsageLimitsInfo
      case "unsigned":
        return null
      case "error":
        return undefined
    }
  }
  const usageError = () => (usageMode() === "error" ? "fixture: usage limits unavailable" : undefined)
  const projectLabel = (id: Project.ID | undefined) => {
    const found = FIXTURE_PROJECTS.find((item) => item.id === id)
    return found ? (found.name ?? path.basename(found.canonical)) : "All projects"
  }
  const folderLabel = () => (currentFolder() ? projectLabel(currentFolder()!.id) : "none")
  const pickerOptions = () => [undefined, ...FIXTURE_PROJECTS]
  const openPicker = () => {
    setPickerIndex(project() ? pickerOptions().findIndex((item) => item?.id === project()) : 0)
    setPickerOpen(true)
    setMessage("project picker (fixture) · ↑/↓ then enter")
  }
  const chooseProject = (value: Project.ID | undefined) => {
    setProject(value)
    setPickerOpen(false)
    setMessage(`project ${projectLabel(value)}`)
  }

  const reset = () => {
    setRange("30d")
    setMode("normal")
    setWide(true)
    setProject(undefined)
    setCurrentFolder(FIXTURE_PROJECTS[0])
    setPickerOpen(false)
    setChart(true)
    setUsageMode("populated")
    setMessage("reset to the default 30-day view")
  }

  // The view's keyboard handler is gated while the fixture picker is open, so these keys reach the picker only.
  useKeyboard((event) => {
    if (!pickerOpen()) return
    if (event.ctrl || event.meta || event.option || event.super || event.hyper || event.shift) return
    const count = pickerOptions().length
    if (event.name === "p" || event.sequence === "p") {
      event.preventDefault()
      event.stopPropagation()
      setPickerOpen(false)
      setMessage("project picker closed")
      return
    }
    if (event.name === "up" || event.name === "down") {
      event.preventDefault()
      event.stopPropagation()
      setPickerIndex((index) => (index + (event.name === "down" ? 1 : count - 1)) % count)
      return
    }
    if (event.name === "return") {
      event.preventDefault()
      event.stopPropagation()
      chooseProject(pickerOptions()[pickerIndex()]?.id)
      return
    }
    if (event.name === "escape") {
      event.preventDefault()
      event.stopPropagation()
      setPickerOpen(false)
      setMessage("project picker closed")
    }
  })

  props.context.keymap.layer(() => ({
    commands: [
      {
        bind: "f",
        title: "Toggle current-folder project",
        group: "Storybook",
        run() {
          const next = currentFolder() ? undefined : FIXTURE_PROJECTS[0]
          setCurrentFolder(next)
          setMessage(`current folder ${folderLabel()}`)
        },
      },
      {
        bind: "c",
        title: "Toggle token usage chart",
        group: "Storybook",
        run() {
          const next = !chart()
          setChart(next)
          setMessage(`chart ${next ? "shown" : "hidden"}`)
        },
      },
      {
        bind: "l",
        title: "Toggle loading state",
        group: "Storybook",
        run() {
          const next = mode() === "loading" ? "normal" : "loading"
          setMode(next)
          setMessage(`state ${next}`)
        },
      },
      {
        bind: "e",
        title: "Toggle empty state",
        group: "Storybook",
        run() {
          const next = mode() === "empty" ? "normal" : "empty"
          setMode(next)
          setMessage(`state ${next}`)
        },
      },
      {
        bind: "x",
        title: "Toggle error state",
        group: "Storybook",
        run() {
          const next = mode() === "error" ? "normal" : "error"
          setMode(next)
          setMessage(`state ${next}`)
        },
      },
      {
        bind: "w",
        title: "Toggle narrow or wide layout",
        group: "Storybook",
        run() {
          setWide((value) => !value)
          setMessage(wide() ? "wide two-column layout" : "narrow stacked layout")
        },
      },
      {
        bind: "u",
        title: "Cycle usage card state",
        group: "Storybook",
        run() {
          const next = usageModes[(usageModes.indexOf(usageMode()) + 1) % usageModes.length]
          setUsageMode(next)
          setMessage(`usage ${next}`)
        },
      },
      {
        bind: "shift+r",
        title: "Reset story",
        group: "Storybook",
        run: reset,
      },
    ],
  }))

  return (
    <box
      width={dimensions().width}
      height={dimensions().height}
      flexDirection="column"
      backgroundColor={theme.background.base}
    >
      <ProjectDashboardView
        theme={theme}
        stats={stats()}
        sessions={sessions()}
        activeSessions={sessions().slice(0, 1)}
        idleSessions={sessions().slice(1, 3)}
        closedSessions={sessions().slice(3)}
        range={range()}
        width={wide() ? 120 : 76}
        loading={mode() === "loading"}
        error={mode() === "error" ? "fixture: statistics unavailable" : undefined}
        projects={FIXTURE_PROJECTS}
        project={project()}
        currentProject={currentFolder()}
        pickerOpen={pickerOpen()}
        budgets={mode() === "empty" ? [] : FIXTURE_BUDGETS}
        budgetUsage={FIXTURE_BUDGET_USAGE}
        usage={usage()}
        usageError={usageError()}
        onRefreshUsage={() => setMessage("refreshed usage fixture data (no network)")}
        onOpenProjectPicker={openPicker}
        showChart={chart()}
        onRangeChange={(value) => {
          setRange(value)
          setMessage(`range ${value}`)
        }}
        onRefresh={() => setMessage("refreshed fixture data (no network)")}
        onOpenSessionList={(kind) => setMessage(`opened ${kind} sessions`)}
        onProjectChange={(value) => {
          setProject(value)
          setMessage(`project ${projectLabel(value)}`)
        }}
        onClose={() => props.context.ui.router.navigate({ type: "plugin", name: "storybook" })}
      />
      <Show when={pickerOpen()}>
        <box
          position="absolute"
          left={6}
          top={3}
          width={44}
          flexDirection="column"
          paddingLeft={1}
          paddingRight={1}
          paddingTop={1}
          paddingBottom={1}
          backgroundColor={theme.background.raised.base}
        >
          <text fg={theme.text.muted} attributes={TextAttributes.BOLD}>
            Project
          </text>
          <For each={pickerOptions()}>
            {(option, index) => (
              <box
                backgroundColor={
                  pickerIndex() === index() ? theme.background.action.primary.focused : theme.background.raised.base
                }
                onMouseUp={() => chooseProject(option?.id)}
              >
                <text
                  fg={pickerIndex() === index() ? theme.text.action.primary.focused : theme.text.base}
                  wrapMode="none"
                >
                  {` ${projectLabel(option?.id)}${project() === option?.id ? " ●" : ""}`}
                </text>
              </box>
            )}
          </For>
        </box>
      </Show>
      <StoryFooter
        context={props.context}
        title="storybook / project dashboard"
        details={[
          `range ${range()}`,
          mode(),
          `project ${projectLabel(project())}`,
          `folder ${folderLabel()}`,
          `chart ${chart() ? "on" : "off"}`,
          `usage ${usageMode()}`,
          wide() ? "wide" : "narrow",
          `width ${wide() ? 120 : 76}`,
        ]}
        message={message()}
        controls={[
          { shortcut: "1-4", label: "range" },
          { shortcut: "p", label: "project picker" },
          { shortcut: "f", label: "current folder" },
          { shortcut: "c", label: "chart" },
          { shortcut: "l", label: "loading" },
          { shortcut: "e", label: "empty" },
          { shortcut: "x", label: "error" },
          { shortcut: "w", label: "narrow/wide" },
          { shortcut: "u", label: "usage state" },
          { shortcut: "r", label: "refresh" },
          { shortcut: "shift+r", label: "reset" },
          { shortcut: "esc", label: "back" },
        ]}
      />
    </box>
  )
}

export const projectDashboardStory: Story = {
  id: "project-dashboard",
  title: "Project dashboard",
  render: (context) => <ProjectDashboardStory context={context} />,
}
