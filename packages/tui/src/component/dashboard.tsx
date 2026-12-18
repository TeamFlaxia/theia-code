import type { SessionInfo, SessionStatsInfo } from "@opencode/client"
import type { Project } from "@opencode/schema/project"
import { TokenUsage } from "@opencode/schema/token-usage"
import type { ResolvedTheme } from "@opencode/theme/tui"
import { TextAttributes } from "@opentui/core"
import { useKeyboard } from "@opentui/solid"
import { useTerminalDimensions } from "../util/terminal-dimensions"
import path from "path"
import { createMemo, createResource, createSignal, For, onCleanup, Show, type JSX } from "solid-js"
import { useClient } from "../context/client"
import { useData } from "../context/data"
import { useLocation } from "../context/location"
import { useTheme } from "../context/theme"
import { useI18n } from "../i18n"
import { useSessionTabs } from "../context/session-tabs"
import {
  dashboardActivityBars,
  dashboardAgentRows,
  dashboardBudgets,
  dashboardModelRows,
  dashboardProjects,
  dashboardRanges,
  dashboardTotals,
  defaultDashboardRange,
  formatCost,
  formatPercent,
  formatTokens,
  loadDashboardStats,
  loadRecentSessions,
  type DashboardBudget,
  type DashboardRange,
} from "../feature-plugins/system/dashboard-data"
import { useDialog } from "../ui/dialog"
import { DialogSelect } from "../ui/dialog-select"
import { tint } from "../theme/color"
import { Locale } from "../util/locale"
import { errorMessage } from "../util/error"
import { DialogProject } from "./dialog-project"

const digits: Record<string, string[]> = {
  "0": ["111", "101", "101", "101", "111"],
  "1": ["010", "110", "010", "010", "111"],
  "2": ["111", "001", "111", "100", "111"],
  "3": ["111", "001", "111", "001", "111"],
  "4": ["101", "101", "111", "001", "001"],
  "5": ["111", "100", "111", "001", "111"],
  "6": ["111", "100", "111", "101", "111"],
  "7": ["111", "001", "010", "010", "010"],
  "8": ["111", "101", "111", "101", "111"],
  "9": ["111", "101", "111", "001", "111"],
  ".": ["0", "0", "0", "0", "1"],
  K: ["101", "110", "100", "110", "101"],
  M: ["10001", "11011", "10101", "10001", "10001"],
  B: ["110", "101", "110", "101", "110"],
  T: ["111", "010", "010", "010", "010"],
}

const fallbackDigit = ["000", "000", "000", "000", "000"]

function HeroDigits(props: { value: string; width: number; theme: ResolvedTheme }) {
  const known = () => Array.from(props.value).every((char) => digits[char] !== undefined)
  const letters = () => Array.from(props.value).map((char) => digits[char] ?? fallbackDigit)
  const large = () =>
    known() && letters().reduce((sum, char) => sum + char[0].length * 2 + 2, -2) <= props.width

  return (
    <Show
      when={large()}
      fallback={
        <text fg={props.theme.text.base} attributes={TextAttributes.BOLD}>
          {props.value}
        </text>
      }
    >
      <box>
        <For each={[0, 1, 2, 3, 4]}>
          {(row) => (
            <text fg={props.theme.text.base} selectable={false}>
              {letters()
                .map((char) => char[row].replaceAll("1", "██").replaceAll("0", "  "))
                .join("  ")}
            </text>
          )}
        </For>
      </box>
    </Show>
  )
}

function ActivityChart(props: { stats: SessionStatsInfo; width: number; wide: boolean; theme: ResolvedTheme }) {
  const { t } = useI18n()
  const axisWidth = 4
  const rows = 6
  const gutter = (value: number) => `${String(value).padStart(axisWidth)} │ `
  const columns = () => Math.max(1, Math.floor((props.wide ? props.width / 2 : props.width) - 6 - axisWidth - 3))
  const bars = createMemo(() => dashboardActivityBars(props.stats, columns()))
  const peak = createMemo(() => Math.max(1, ...bars().map((bar) => bar.steps)))
  const total = createMemo(() => bars().reduce((sum, bar) => sum + bar.steps, 0))
  const levels = createMemo(() =>
    bars().map((bar) =>
      bar.steps === 0 ? 0 : Math.max(1, Math.min(rows, Math.ceil((bar.steps / peak()) * rows))),
    ),
  )
  const ticks = createMemo(() =>
    Array.from({ length: rows }, (_, index) => Math.round((peak() * (rows - 1 - index)) / (rows - 1))),
  )
  const chartRows = createMemo(() =>
    ticks().map((_, index) => {
      const threshold = rows - index
      return levels()
        .map((level, column) => {
          if (level >= threshold) return { text: "█", bar: true }
          if (index === rows - 1 && level === 0) return { text: "▁", bar: true }
          return { text: "·", bar: false }
        })
        .reduce<Array<{ text: string; bar: boolean }>>((segments, cell) => {
          const last = segments.at(-1)
          if (last && last.bar === cell.bar) last.text += cell.text
          else segments.push({ text: cell.text, bar: cell.bar })
          return segments
        }, [])
    }),
  )
  const formatter = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", timeZone: "UTC" })
  const label = (date: string) => formatter.format(new Date(`${date}T00:00:00Z`))
  const footer = createMemo(() => {
    const first = bars()[0]
    const last = bars().at(-1)
    if (!first || !last) return t("No activity in this range.")
    const perBar = first.days
    return [
      `${" ".repeat(axisWidth + 3)}${label(first.date)} – ${label(last.date)}`,
      t("peak {{peak}} steps", { peak: peak() }),
      t("avg {{avg}}", { avg: Math.round(total() / bars().length) }),
      ...(perBar > 1 ? [t("{{days}}d/bar", { days: perBar })] : []),
    ].join(" · ")
  })

  return (
    <box>
      <Show
        when={bars().length > 0 && total() > 0}
        fallback={<text fg={props.theme.text.muted}>{t("No activity in this range.")}</text>}
      >
        <For each={chartRows()}>
          {(segments, index) => (
            <text wrapMode="none" selectable={false}>
              <span style={{ fg: props.theme.text.muted }}>{gutter(ticks()[index()])}</span>
              <For each={segments}>
                {(segment) => (
                  <span
                    style={{
                      fg: segment.bar ? props.theme.categorical[0][200] : props.theme.text.faint,
                    }}
                  >
                    {segment.text}
                  </span>
                )}
              </For>
            </text>
          )}
        </For>
        <text fg={props.theme.text.muted} wrapMode="none" selectable={false}>
          {footer()}
        </text>
      </Show>
    </box>
  )
}

function Card(props: { title: string; theme: ResolvedTheme; children: JSX.Element }) {
  return (
    <box
      flexDirection="column"
      gap={1}
      paddingLeft={1}
      paddingRight={1}
      paddingTop={1}
      paddingBottom={1}
      backgroundColor={props.theme.background.raised.base}
    >
      <text fg={props.theme.text.muted} attributes={TextAttributes.BOLD}>
        {props.title.toUpperCase()}
      </text>
      {props.children}
    </box>
  )
}

function SessionStatusPanel(props: {
  title: string
  count: number
  subCount: number
  hint: string
  grow: boolean
  theme: ResolvedTheme
  onClick?: () => void
}) {
  const { t } = useI18n()
  const [hovered, setHovered] = createSignal(false)
  return (
    <box
      flexDirection="column"
      gap={1}
      flexGrow={props.grow ? 1 : 0}
      minWidth={0}
      paddingLeft={1}
      paddingRight={1}
      paddingTop={1}
      paddingBottom={1}
      backgroundColor={
        hovered() ? props.theme.background.action.primary.focused : props.theme.background.raised.base
      }
      onMouseOver={() => setHovered(true)}
      onMouseOut={() => setHovered(false)}
      onMouseUp={props.onClick}
    >
      <text fg={props.theme.text.muted} attributes={TextAttributes.BOLD} wrapMode="none">
        {props.title.toUpperCase()}
      </text>
      <box flexDirection="row" gap={1} alignItems="flex-end">
        <text fg={props.theme.text.base} attributes={TextAttributes.BOLD} wrapMode="none">
          {String(props.count)}
        </text>
        <text fg={props.theme.text.muted} wrapMode="none">
          {t("Sessions")}
        </text>
      </box>
      <text fg={props.theme.text.muted} wrapMode="none">
        {t("main {{main}} · sub {{sub}}", { main: props.count - props.subCount, sub: props.subCount })}
      </text>
      <text fg={props.theme.text.faint} wrapMode="none">
        {props.hint}
      </text>
    </box>
  )
}

function BudgetGuardCard(props: {
  budgets: readonly DashboardBudget[]
  usage?: { tokens: number; cost: number }
  width: number
  theme: ResolvedTheme
}) {
  const { t } = useI18n()
  const project = () => props.budgets.some((budget) => budget.scope === "project")
  return (
    <Show
      when={props.budgets.length > 0}
      fallback={<text fg={props.theme.text.muted}>{t("No budget guard configured. Run /budget_guard.")}</text>}
    >
      <box flexDirection="column" gap={1}>
        <text fg={props.theme.text.muted}>{t("Current session")}</text>
        <Show when={props.usage === undefined}>
          <text fg={props.theme.text.muted}>{t("No active session.")}</text>
        </Show>
        <For each={props.budgets}>
          {(budget) => {
            const session = budget.session
            const overridden = budget.scope === "global" && project()
            const hasSession = session?.tokens !== undefined || session?.costMicrocents !== undefined
            return (
              <box flexDirection="column" gap={1}>
                <box flexDirection="row" gap={1}>
                  <text fg={props.theme.text.base} attributes={TextAttributes.BOLD}>
                    {budget.scope === "project" ? t("Project") : t("Global")}
                  </text>
                  <Show when={overridden}>
                    <text fg={props.theme.text.muted}>{t("overridden by project")}</text>
                  </Show>
                </box>
                <Show when={session?.tokens !== undefined}>
                  <BudgetBar
                    label={t("TOKENS")}
                    used={props.usage?.tokens ?? 0}
                    limit={session!.tokens!}
                    width={props.width}
                    format={formatTokens}
                    theme={props.theme}
                  />
                </Show>
                <Show when={session?.costMicrocents !== undefined}>
                  <BudgetBar
                    label={t("COST")}
                    used={props.usage?.cost ?? 0}
                    limit={session!.costMicrocents! / 100_000_000}
                    width={props.width}
                    format={formatCost}
                    theme={props.theme}
                  />
                </Show>
                <Show when={!hasSession}>
                  <text fg={props.theme.text.muted}>{t("No session limits.")}</text>
                </Show>
                <Show when={session?.onExceed}>
                  <text fg={props.theme.text.muted}>
                    {t("On exceed: {{mode}}", {
                      mode: t(session!.onExceed === "deny" ? "deny" : "ask"),
                    })}
                  </text>
                </Show>
                <Show when={budget.fanout}>
                  <text fg={props.theme.text.muted}>
                    {t("Fanout: {{children}} children · {{tokens}} tokens", {
                      children: budget.fanout!.children ?? 3,
                      tokens: budget.fanout!.tokens === undefined ? t("unlimited") : formatTokens(budget.fanout!.tokens),
                    })}
                  </text>
                </Show>
              </box>
            )
          }}
        </For>
      </box>
    </Show>
  )
}

function BudgetBar(props: {
  label: string
  used: number
  limit: number
  width: number
  format: (value: number) => string
  theme: ResolvedTheme
}) {
  const percent = () => (props.limit > 0 ? props.used / props.limit : props.used > 0 ? 1 : 0)
  const filled = () => Math.max(0, Math.min(props.width, Math.round(percent() * props.width)))
  const color = () =>
    percent() >= 1
      ? props.theme.text.feedback.error.base
      : percent() >= 0.75
        ? props.theme.text.feedback.warning.base
        : props.theme.categorical[0][200]
  return (
    <box flexDirection="column">
      <box flexDirection="row" gap={1}>
        <text fg={props.theme.text.muted}>{props.label}</text>
        <text fg={props.theme.text.base}>
          {props.format(props.used)} / {props.format(props.limit)}
        </text>
        <text fg={props.theme.text.muted}>{formatPercent(props.used, props.limit)}</text>
      </box>
      <text fg={color()}>
        {"█".repeat(filled())}
        {"░".repeat(Math.max(0, props.width - filled()))}
      </text>
    </box>
  )
}

export type ProjectDashboardViewProps = {
  theme: ResolvedTheme
  stats?: SessionStatsInfo
  sessions: readonly SessionInfo[]
  activeSessions: readonly SessionInfo[]
  idleSessions: readonly SessionInfo[]
  closedSessions: readonly SessionInfo[]
  range: DashboardRange
  width: number
  loading: boolean
  error?: unknown
  projects?: readonly Project.Info[]
  project?: Project.ID
  currentProject?: { id: Project.ID; canonical: string; name?: string }
  pickerOpen?: boolean
  showChart?: boolean
  /** Project and global budget guard settings, in display order. */
  budgets?: readonly DashboardBudget[]
  /** Usage of the session the dashboard is showing, in session tokens and US dollars. */
  budgetUsage?: { tokens: number; cost: number }
  onRangeChange: (range: DashboardRange) => void
  onRefresh: () => void
  onOpenSessionList?: (kind: "active" | "idle" | "closed") => void
  onProjectChange?: (project: Project.ID | undefined) => void
  onOpenProjectPicker?: () => void
  onClose?: () => void
}

/** Presentational dashboard. All data arrives through props so the storybook renders the real UI. */
export function ProjectDashboardView(props: ProjectDashboardViewProps) {
  const { t } = useI18n()
  const [hoveredModel, setHoveredModel] = createSignal<string>()
  const wide = () => props.width >= 100
  const compact = () => props.width < 140
  const tokenWidth = () => 6
  const costWidth = () => 7
  const percentWidth = () => 4
  // Japanese labels are wider; stack the panels until each column has room for the full text.
  const panelDirection = () => ((wide() ? props.width / 2 : props.width) >= 66 ? "row" : "column")
  const modelShades = createMemo(() =>
    props.theme.categorical.map((scale) => tint(props.theme.background.base, scale[200], 0.9)),
  )
  // In wide mode the MODELS card occupies roughly half the pane; keep room for the name and the numeric columns.
  const barWidth = () => {
    const reserved = tokenWidth() + costWidth() + percentWidth() + 4 + 16
    const available = wide() ? Math.floor(props.width / 2) : props.width
    return Math.max(4, Math.min(compact() ? 8 : 14, available - 8 - reserved))
  }
  const budgetBarWidth = () => {
    const available = wide() ? Math.floor(props.width / 2) : props.width
    return Math.max(6, Math.min(24, available - 34))
  }
  const totals = createMemo(() => (props.stats ? dashboardTotals(props.stats) : undefined))
  const models = createMemo(() => (props.stats ? dashboardModelRows(props.stats).slice(0, 5) : []))
  const agents = createMemo(() => (props.stats ? dashboardAgentRows(props.stats).slice(0, 5) : []))
  const projectName = (value: { canonical: string; name?: string }) => value.name ?? path.basename(value.canonical)
  const folderName = () => (props.currentProject ? projectName(props.currentProject) : t("This folder"))
  // The header reserves room for the range chips and refresh hint, so the name is shortened to keep one line.
  const displayName = createMemo(() => {
    if (!props.project) return folderName()
    const found = props.projects?.find((item) => item.id === props.project)
    if (found) return projectName(found)
    if (props.currentProject?.id === props.project) return folderName()
    return t("Project")
  })
  const shortName = createMemo(() => Locale.truncateMiddle(displayName(), Math.max(6, props.width - 52)))
  const selectFolder = () => {
    if (props.currentProject) props.onProjectChange?.(props.currentProject.id)
    else props.onOpenProjectPicker?.()
  }
  const metrics = createMemo(() => {
    const value = totals()
    if (!value) return []
    return [
      { label: t("Subagents"), value: formatTokens(value.subagents) },
      { label: t("prompts"), value: formatTokens(value.prompts) },
      { label: t("steps"), value: formatTokens(value.steps) },
      { label: t("active days"), value: formatTokens(value.activeDays) },
      { label: t("streak"), value: t("{{count}} days", { count: value.streak }) },
      { label: t("tool calls"), value: formatTokens(value.toolCalls) },
    ]
  })
  const rangeLabels: Record<DashboardRange, string> = {
    "7d": "7d",
    "30d": "30d",
    "90d": "90d",
    all: t("All"),
  }
  const subagentCount = (sessions: readonly SessionInfo[]) =>
    sessions.filter((session) => session.parentID !== undefined).length
  useKeyboard((event) => {
    if (props.pickerOpen) return
    if (event.ctrl || event.meta || event.option || event.super || event.hyper || event.shift) return
    const handled = () => {
      event.preventDefault()
      event.stopPropagation()
    }
    if (event.name === "escape") {
      handled()
      props.onClose?.()
      return
    }
    const rangeIndex = dashboardRanges.findIndex(
      (_, index) => event.name === String(index + 1) || event.sequence === String(index + 1),
    )
    if (rangeIndex >= 0) {
      handled()
      props.onRangeChange(dashboardRanges[rangeIndex])
      return
    }
    if (event.name === "p" || event.sequence === "p") {
      handled()
      props.onOpenProjectPicker?.()
      return
    }
    if (event.name === "r") {
      handled()
      props.onRefresh()
      return
    }
  })

  const header = () => (
    <box flexDirection="row" alignItems="center" gap={2} flexWrap="no-wrap">
      <box flexDirection="row" alignItems="center">
        <box
          backgroundColor={
            props.project ? props.theme.background.raised.base : props.theme.background.action.primary.selected
          }
          onMouseUp={() => props.onProjectChange?.(undefined)}
        >
          <text fg={props.project ? props.theme.text.muted : props.theme.text.action.primary.selected} wrapMode="none">
            {` ${t("All projects")} `}
          </text>
        </box>
        <text fg={props.theme.text.muted} wrapMode="none" onMouseUp={props.onOpenProjectPicker}>
          {" ⇆ "}
        </text>
        <box
          backgroundColor={
            props.project ? props.theme.background.action.primary.selected : props.theme.background.raised.base
          }
          onMouseUp={selectFolder}
        >
          <text fg={props.project ? props.theme.text.action.primary.selected : props.theme.text.muted} wrapMode="none">
            {` ${shortName()} `}
          </text>
        </box>
      </box>
      <box flexGrow={1} />
      <For each={dashboardRanges}>
        {(range) => (
          <box
            backgroundColor={
              props.range === range
                ? props.theme.background.action.primary.selected
                : props.theme.background.raised.base
            }
            onMouseUp={() => props.onRangeChange(range)}
          >
            <text fg={props.range === range ? props.theme.text.action.primary.selected : props.theme.text.muted}>
              {` ${rangeLabels[range]} `}
            </text>
          </box>
        )}
      </For>
      <text fg={props.theme.text.action.secondary.base} onMouseUp={props.onRefresh}>
        {props.loading ? ` ${t("refreshing…")}` : ` r ${t("refresh")} `}
      </text>
    </box>
  )

  return (
    <box
      flexGrow={1}
      minHeight={0}
      flexDirection="column"
      gap={1}
      paddingLeft={2}
      paddingRight={2}
      paddingTop={1}
      backgroundColor={props.theme.background.base}
    >
      {header()}
      <Show when={props.error} fallback={<box flexGrow={1} minHeight={0} />}>
        {(error) => (
          <box flexGrow={1} minHeight={0} alignItems="center" justifyContent="center" flexDirection="column" gap={1}>
            <text fg={props.theme.text.feedback.error.base}>{t("Could not load project statistics.")}</text>
            <text fg={props.theme.text.feedback.error.muted} wrapMode="word">
              {errorMessage(error())}
            </text>
            <text fg={props.theme.text.action.primary.base} onMouseUp={props.onRefresh}>
              {t("retry")}
            </text>
          </box>
        )}
      </Show>
      <Show when={!props.error && props.loading}>
        <box flexGrow={1} minHeight={0} alignItems="center" justifyContent="center">
          <text fg={props.theme.text.feedback.info.base}>{t("Reading project activity…")}</text>
        </box>
      </Show>
      <Show when={!props.error && !props.loading && props.stats && totals() ? props.stats : undefined} keyed>
        {(stats) => (
          <scrollbox flexGrow={1} minHeight={0}>
            <box flexDirection={wide() ? "row" : "column"} gap={2}>
              <box flexDirection="column" gap={1} flexGrow={1} minWidth={0}>
                <Card title={t("Overview")} theme={props.theme}>
                  <box flexDirection="column" alignItems={wide() ? "flex-start" : "center"}>
                    <HeroDigits
                      value={formatTokens(totals()!.tokens)}
                      width={wide() ? 44 : Math.max(12, props.width - 8)}
                      theme={props.theme}
                    />
                    <text fg={props.theme.text.muted}>{t("TOKENS")}</text>
                  </box>
                  <text fg={props.theme.text.base} wrapMode="none" truncate>
                    {formatCost(totals()!.cost)} · {t("{{count}} sessions", { count: formatTokens(totals()!.sessions) })} ·{" "}
                    {t("{{count}} prompts", { count: formatTokens(totals()!.prompts) })} ·{" "}
                    {t("{{count}} steps", { count: formatTokens(totals()!.steps) })}
                  </text>
                </Card>
                <Card title={t("Budget guard")} theme={props.theme}>
                  <BudgetGuardCard
                    budgets={props.budgets ?? []}
                    usage={props.budgetUsage}
                    width={budgetBarWidth()}
                    theme={props.theme}
                  />
                </Card>
                <box flexDirection={panelDirection()} gap={1}>
                  <SessionStatusPanel
                    title={t("Active sessions")}
                    count={props.activeSessions.length}
                    subCount={subagentCount(props.activeSessions)}
                    hint={t("running now ↗")}
                    grow={panelDirection() === "row"}
                    theme={props.theme}
                    onClick={() => props.onOpenSessionList?.("active")}
                  />
                  <SessionStatusPanel
                    title={t("Idle sessions")}
                    count={props.idleSessions.length}
                    subCount={subagentCount(props.idleSessions)}
                    hint={t("open in tabs ↗")}
                    grow={panelDirection() === "row"}
                    theme={props.theme}
                    onClick={() => props.onOpenSessionList?.("idle")}
                  />
                  <SessionStatusPanel
                    title={t("Closed sessions")}
                    count={props.closedSessions.length}
                    subCount={subagentCount(props.closedSessions)}
                    hint={t("not in tabs ↗")}
                    grow={panelDirection() === "row"}
                    theme={props.theme}
                    onClick={() => props.onOpenSessionList?.("closed")}
                  />
                </box>
                <Card title={t("Activity")} theme={props.theme}>
                  <ActivityChart stats={stats} width={props.width} wide={wide()} theme={props.theme} />
                </Card>
                <Card title={t("Metrics")} theme={props.theme}>
                  <box flexDirection="row" flexWrap="wrap" columnGap={2}>
                    <For each={metrics()}>
                      {(metric) => (
                        <text fg={props.theme.text.muted}>
                          <span style={{ fg: props.theme.text.base }}>{metric.value}</span> {metric.label}
                        </text>
                      )}
                    </For>
                  </box>
                </Card>
              </box>
              <box flexDirection="column" gap={1} flexGrow={1} minWidth={0}>
                <Card title={t("Models")} theme={props.theme}>
                  <Show
                    when={models().length > 0}
                    fallback={<text fg={props.theme.text.muted}>{t("No model usage in this range.")}</text>}
                  >
                    <box flexDirection="column" gap={1}>
                      <For each={models()}>
                        {(model, index) => {
                          const filled = () => {
                            const width = barWidth()
                            const share = totals()!.tokens > 0 ? model.tokens / totals()!.tokens : 0
                            return Math.min(width, Math.max(0, Math.round(share * width)))
                          }
                          return (
                            <box flexDirection="column">
                              <Show when={wide() && !compact()}>
                                <text fg={props.theme.text.muted} wrapMode="none">
                                  {model.providerID}
                                </text>
                              </Show>
                              <Show when={compact()}>
                                <text
                                  fg={props.theme.text.base}
                                  wrapMode="none"
                                  truncate
                                  onMouseOver={() => setHoveredModel(model.label)}
                                  onMouseOut={() => setHoveredModel(undefined)}
                                >
                                  {model.label}
                                </text>
                              </Show>
                              <box flexDirection="row" gap={1} alignItems="flex-start">
                                <Show when={!compact()}>
                                  <text
                                    fg={props.theme.text.base}
                                    wrapMode="none"
                                    truncate
                                    flexGrow={1}
                                    minWidth={0}
                                    onMouseOver={() => setHoveredModel(model.label)}
                                    onMouseOut={() => setHoveredModel(undefined)}
                                  >
                                    {wide()
                                      ? Locale.truncateMiddle(
                                          `${model.modelID}${model.variant ? ` (${model.variant})` : ""}`,
                                          16,
                                        )
                                      : Locale.truncateMiddle(model.label, Math.max(14, Math.floor(props.width * 0.3)))}
                                  </text>
                                </Show>
                                <Show when={props.showChart !== false}>
                                  <text
                                    fg={modelShades()[index() % modelShades().length]}
                                    wrapMode="none"
                                    selectable={false}
                                    flexShrink={0}
                                  >
                                    {"█".repeat(filled()) + "░".repeat(barWidth() - filled())}
                                  </text>
                                </Show>
                                <text fg={props.theme.text.base} wrapMode="none" flexShrink={0}>
                                  {model.tokensLabel.padStart(tokenWidth())}
                                </text>
                                <text fg={props.theme.text.base} wrapMode="none" flexShrink={0}>
                                  {model.costLabel.padStart(costWidth())}
                                </text>
                                <text fg={props.theme.text.action.primary.base} wrapMode="none" flexShrink={0}>
                                  {formatPercent(model.tokens, totals()!.tokens).padStart(percentWidth())}
                                </text>
                              </box>
                            </box>
                          )
                        }}
                      </For>
                    </box>
                  </Show>
                  <Show
                    when={hoveredModel()}
                    fallback={
                      <Show when={props.showChart !== false}>
                        <text fg={props.theme.text.faint} wrapMode="none" truncate selectable={false}>
                          {`0 ${"─".repeat(Math.max(1, barWidth()))} 100% · ${t("{{count}} tokens", { count: formatTokens(totals()!.tokens) })}`}
                        </text>
                      </Show>
                    }
                  >
                    {(name) => (
                      <text fg={props.theme.text.muted} wrapMode="none" selectable={false}>
                        {`↳ ${name()}`}
                      </text>
                    )}
                  </Show>
                </Card>
                <Show when={agents().length > 0}>
                  <Card title={t("Agents")} theme={props.theme}>
                    <box flexDirection="column" gap={1}>
                      <For each={agents()}>
                        {(agent, index) => (
                          <box flexDirection="row" gap={1} alignItems="flex-start">
                            <text
                              fg={modelShades()[index() % modelShades().length]}
                              wrapMode="none"
                              selectable={false}
                              flexShrink={0}
                            >
                              {String(agent.steps).padStart(3)}
                            </text>
                            <text fg={props.theme.text.base} wrapMode="none" truncate flexGrow={1} minWidth={0}>
                              {Locale.truncateMiddle(agent.label, Math.max(12, Math.floor(props.width * 0.3)))}
                            </text>
                            <text fg={props.theme.text.base} wrapMode="none" flexShrink={0}>
                              {agent.tokensLabel.padStart(tokenWidth())}
                            </text>
                            <text fg={props.theme.text.base} wrapMode="none" flexShrink={0}>
                              {agent.costLabel.padStart(costWidth())}
                            </text>
                            <text fg={props.theme.text.action.primary.base} wrapMode="none" flexShrink={0}>
                              {formatPercent(agent.cost, totals()!.cost).padStart(percentWidth())}
                            </text>
                          </box>
                        )}
                      </For>
                      <text fg={props.theme.text.faint} wrapMode="none" truncate selectable={false}>
                        {t("steps · tokens · cost · share of cost")}
                      </text>
                    </box>
                  </Card>
                </Show>
                <Show when={totals()!.tokens === 0 && props.sessions.length === 0}>
                  <text fg={props.theme.text.feedback.info.muted}>
                    {t("No activity in this range. Start a session or pick a longer range.")}
                  </text>
                </Show>
              </box>
            </box>
          </scrollbox>
        )}
      </Show>
    </box>
  )
}

/** Container: loads projects, stats and recent sessions for the selected range and project. */
export function ProjectDashboard(props: {
  currentSessionID?: string
  onOpenSession?: (sessionID: string) => void
  onClose?: () => void
}) {
  const { t } = useI18n()
  const client = useClient()
  const theme = useTheme()
  const dimensions = useTerminalDimensions()
  const location = useLocation()
  const dialog = useDialog()
  const data = useData()
  const sessionTabs = useSessionTabs()
  const [range, setRange] = createSignal<DashboardRange>(defaultDashboardRange)
  const [project, setProject] = createSignal<Project.ID | undefined>(undefined)
  const [pickerOpen, setPickerOpen] = createSignal(false)
  const [sessionListOpen, setSessionListOpen] = createSignal(false)
  const [refresh, setRefresh] = createSignal(0)
  const [projects] = createResource(() => dashboardProjects(client.api))
  const [stats, { refetch: refetchStats }] = createResource(
    () => ({ range: range(), project: project(), refresh: refresh() }),
    ({ range, project }) => loadDashboardStats(client.api, { range, project }),
  )
  const [sessions, { refetch: refetchSessions }] = createResource(
    () => ({ project: project(), refresh: refresh() }),
    ({ project }) => loadRecentSessions(client.api, 100, project),
  )
  const directory = createMemo(
    () => location.current?.directory ?? location.ref?.directory ?? data.location.default().directory,
  )
  const selectedProject = createMemo(() =>
    project() ? projects()?.find((item) => item.id === project()) : undefined,
  )
  const projectDirectory = createMemo(
    () => selectedProject()?.canonical ?? location.current?.project.directory ?? directory(),
  )
  const [configEntries, { refetch: refetchConfig }] = createResource(
    () => ({ directory: projectDirectory(), refresh: refresh() }),
    ({ directory }) => client.api.config.get({ location: { directory } }),
  )
  onCleanup(client.event.on("config.updated", () => void refetchConfig()))
  const budgets = createMemo(() => dashboardBudgets(configEntries() ?? [], projectDirectory()))
  const openTabSessionIDs = createMemo(
    () => new Set(sessionTabs.enabled() ? sessionTabs.tabs().map((tab) => tab.sessionID) : []),
  )
  const isRunning = (session: SessionInfo) =>
    data.session.status(session.id) === "running" ||
    (session.time.busy !== undefined && (session.time.idle === undefined || session.time.busy > session.time.idle))
  const isInTab = (session: SessionInfo) => openTabSessionIDs().has(data.session.root(session.id))
  const activeSessions = createMemo(() => (sessions() ?? []).filter(isRunning))
  const idleSessions = createMemo(() => (sessions() ?? []).filter((session) => !isRunning(session) && isInTab(session)))
  const closedSessions = createMemo(() =>
    (sessions() ?? []).filter((session) => !isRunning(session) && !isInTab(session)),
  )
  const budgetSession = createMemo(() => {
    if (props.currentSessionID && (!project() || project() === location.current?.project.id)) {
      const session = data.session.get(props.currentSessionID)
      if (session) return session
    }
    return activeSessions()[0] ?? sessions()?.[0]
  })
  const budgetUsage = createMemo(() => {
    const session = budgetSession()
    if (!session) return
    return { tokens: TokenUsage.total(session.tokens), cost: session.cost }
  })
  const refreshAll = () => {
    setRefresh((value) => value + 1)
    void refetchStats()
    void refetchSessions()
    void refetchConfig()
  }
  // The location's project is a lightweight descriptor; reconcile it with the loaded project info when possible.
  const folderProject = createMemo(() => {
    const info = location.current?.project
    if (!info) return undefined
    const found = projects()?.find((item) => item.id === info.id)
    if (found) return found
    return { id: info.id as Project.ID, canonical: info.canonical }
  })
  const openProjectPicker = () => {
    setPickerOpen(true)
    dialog.replace(() => (
      <DialogProject
        projects={projects() ?? []}
        project={project()}
        onCancel={() => setPickerOpen(false)}
        onSelect={(value) => {
          setProject(value)
          setPickerOpen(false)
        }}
      />
    ))
  }
  const openSessionList = (kind: "active" | "idle" | "closed") => {
    setSessionListOpen(true)
    const titles = {
      active: t("Active sessions"),
      idle: t("Idle sessions"),
      closed: t("Closed sessions"),
    }
    const groups = {
      active: activeSessions(),
      idle: idleSessions(),
      closed: closedSessions(),
    }
    const list = groups[kind]
    dialog.replace(
      () => (
        <DialogSelect
          title={titles[kind]}
          options={list.map((session) => ({
            title: session.title ?? t("(untitled)"),
            value: session.id,
            description: path.basename(session.location.directory),
            footer: formatCost(session.cost),
            category: session.parentID === undefined ? t("Main sessions") : t("Subagents"),
          }))}
          onCancel={() => dialog.clear()}
          onSelect={(option) => {
            dialog.clear()
            props.onOpenSession?.(option.value)
          }}
          emptyView={
            <text fg={theme.text.muted}>
              {kind === "active"
                ? t("No active sessions.")
                : kind === "idle"
                  ? t("No idle sessions.")
                  : t("No closed sessions.")}
            </text>
          }
        />
      ),
      () => setSessionListOpen(false),
      { size: "large" },
    )
  }

  return (
    <ProjectDashboardView
      theme={theme}
      stats={stats()}
      sessions={sessions() ?? []}
      activeSessions={activeSessions()}
      idleSessions={idleSessions()}
      closedSessions={closedSessions()}
      range={range()}
      width={dimensions().width}
      loading={stats.loading || sessions.loading || projects.loading || configEntries.loading}
      error={stats.error ?? sessions.error ?? projects.error ?? configEntries.error}
      projects={projects() ?? []}
      project={project()}
      currentProject={folderProject()}
      pickerOpen={pickerOpen() || sessionListOpen()}
      budgets={budgets()}
      budgetUsage={budgetUsage()}
      onProjectChange={setProject}
      onOpenProjectPicker={openProjectPicker}
      onRangeChange={setRange}
      onRefresh={refreshAll}
      onOpenSessionList={openSessionList}
      onClose={props.onClose}
    />
  )
}
