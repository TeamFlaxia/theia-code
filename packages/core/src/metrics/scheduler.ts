import { appendFile, mkdir } from "node:fs/promises"
import os from "node:os"
import path from "node:path"

/**
 * Lightweight, append-only scheduler measurements. Kept dependency-free and outside the Effect runtime so
 * the `script/metrics.ts` harness can read the same file the tools write.
 *
 * Records go to `$OPENCODE_METRICS_DIR/scheduler.jsonl`, or `<data>/opencode/metrics/scheduler.jsonl`.
 * Tests set `OPENCODE_TEST_HOME`, and record() then writes nothing so a test run never pollutes the real
 * data dir.
 */
export type TaskEvent = "started" | "completed" | "failed" | "retried" | "blocked" | "cancelled"
export type SelectionSource = "primary" | "ordered" | "explicit" | "fallback" | "tier"
export type VerifyMode = "off" | "typecheck" | "task" | "integration"
export type VerifyStatus = "passed" | "failed" | "skipped"
export type JudgeKind = "called" | "skipped"
export type WorkspaceAction =
  | "created"
  | "finalized"
  | "integrated"
  | "conflict"
  | "target-dirty"
  | "removed"
  | "cleanup-failed"
  | "orphan-removed"
  | "setup-failed"
export type WorkspaceKind = "git-worktree" | "jj-workspace"

export type Event =
  | {
      readonly type: "task"
      readonly at: number
      readonly event: TaskEvent
      readonly taskId?: string
      readonly sessionID?: string
      readonly agent?: string
      readonly model?: string
      readonly profile?: string
      readonly selection?: SelectionSource
      readonly fallbackFrom?: string
      readonly modelReason?: string
      readonly attempts?: number
      readonly ms?: number
      readonly cost?: number
      readonly tokens?: number
    }
  | {
      readonly type: "verify"
      readonly at: number
      readonly mode: VerifyMode
      readonly status: VerifyStatus
      readonly ms?: number
      readonly taskId?: string
    }
  | { readonly type: "judge"; readonly at: number; readonly kind: JudgeKind; readonly reason?: string; readonly ms?: number }
  | {
      readonly type: "spawn"
      readonly at: number
      readonly ok: boolean
      readonly ms?: number
      readonly agent?: string
      readonly model?: string
      readonly taskId?: string
    }
  | {
      readonly type: "workspace"
      readonly at: number
      readonly action: WorkspaceAction
      readonly kind?: WorkspaceKind
      readonly taskId?: string
      readonly ok?: boolean
      readonly ms?: number
      readonly reason?: string
    }

export interface VerifySummary {
  readonly total: number
  readonly passed: number
  readonly failed: number
  readonly skipped: number
  readonly medianMs: number | undefined
  readonly p90Ms: number | undefined
  readonly byMode: Record<VerifyMode, { readonly passed: number; readonly failed: number; readonly skipped: number }>
}

export interface AgentModelSummary {
  readonly agent?: string
  readonly model?: string
  readonly started: number
  readonly completed: number
  readonly failed: number
  readonly retried: number
  readonly blocked: number
  readonly cancelled: number
  readonly tokens: number
  readonly cost: number
  readonly medianMs: number | undefined
  readonly p90Ms: number | undefined
}

export interface SelectionSummary {
  readonly primary: number
  readonly ordered: number
  readonly explicit: number
  readonly fallback: number
  readonly tier: number
  readonly unknown: number
}

export interface Summary {
  readonly started: number
  readonly completed: number
  readonly failed: number
  readonly retried: number
  readonly blocked: number
  readonly cancelled: number
  readonly completionRate: number | undefined
  readonly failureRate: number | undefined
  readonly retryRate: number | undefined
  readonly taskMedianMs: number | undefined
  readonly taskP90Ms: number | undefined
  readonly tokens: number
  readonly cost: number
  readonly selection: SelectionSummary
  readonly agentModels: readonly AgentModelSummary[]
  readonly verify: VerifySummary
  readonly judge: {
    readonly called: number
    readonly skipped: number
    readonly medianMs: number | undefined
    readonly p90Ms: number | undefined
  }
  readonly spawn: {
    readonly total: number
    readonly ok: number
    readonly failed: number
    readonly successRate: number | undefined
    readonly medianMs: number | undefined
    readonly p90Ms: number | undefined
  }
  readonly workspace: {
    readonly total: number
    readonly created: number
    readonly finalized: number
    readonly integrated: number
    readonly conflict: number
    readonly targetDirty: number
    readonly removed: number
    readonly cleanupFailed: number
    readonly orphanRemoved: number
    readonly setupFailed: number
    readonly ok: number
    readonly failed: number
    readonly successRate: number | undefined
    readonly medianMs: number | undefined
    readonly p90Ms: number | undefined
  }
}

export function metricsFile(): string | undefined {
  const explicit = process.env.OPENCODE_METRICS_DIR
  if (explicit !== undefined && explicit !== "") return path.join(explicit, "scheduler.jsonl")
  // A test run must not write into the developer's real data directory.
  if (process.env.OPENCODE_TEST_HOME !== undefined) return undefined
  const dataHome = process.env.XDG_DATA_HOME ?? path.join(os.homedir(), ".local", "share")
  return path.join(dataHome, "opencode", "metrics", "scheduler.jsonl")
}

export async function append(file: string, event: Event) {
  await mkdir(path.dirname(file), { recursive: true })
  await appendFile(file, `${JSON.stringify(event)}\n`)
}

/** Fire-and-forget: measurement must never fail or slow down the scheduler or tool that reports it. */
export function record(event: WithoutAt<Event>) {
  const file = metricsFile()
  if (file === undefined) return
  void append(file, { ...event, at: Date.now() } as Event).catch(() => {})
}

type WithoutAt<T> = T extends Event ? Omit<T, "at"> : never

export async function read(file: string): Promise<Event[]> {
  const text = await Bun.file(file)
    .text()
    .catch(() => "")
  return text
    .split("\n")
    .flatMap((line) => {
      if (line.trim() === "") return []
      try {
        const value: unknown = JSON.parse(line)
        if (typeof value !== "object" || value === null) return []
        if (!("type" in value) || !("at" in value)) return []
        return [value as Event]
      } catch {
        return []
      }
    })
}

const percentile = (values: readonly number[], fraction: number) => {
  if (values.length === 0) return undefined
  const sorted = [...values].sort((a, b) => a - b)
  // Nearest-rank: the p90 of three samples is the largest, not the middle one.
  return sorted[Math.min(sorted.length - 1, Math.ceil((sorted.length - 1) * fraction))]
}

const numbers = (values: readonly (number | undefined)[]) =>
  values.filter((value): value is number => typeof value === "number" && Number.isFinite(value))

const rate = (numerator: number, denominator: number) => (denominator === 0 ? undefined : numerator / denominator)

export function summarize(events: readonly Event[]): Summary {
  const tasks = events.filter((event): event is Extract<Event, { type: "task" }> => event.type === "task")
  const verifies = events.filter((event): event is Extract<Event, { type: "verify" }> => event.type === "verify")
  const judges = events.filter((event): event is Extract<Event, { type: "judge" }> => event.type === "judge")
  const spawns = events.filter((event): event is Extract<Event, { type: "spawn" }> => event.type === "spawn")
  const workspaces = events.filter((event): event is Extract<Event, { type: "workspace" }> => event.type === "workspace")

  const countTask = (name: TaskEvent) => tasks.filter((event) => event.event === name).length
  const started = countTask("started")
  const completed = countTask("completed")
  const failed = countTask("failed")
  const retried = countTask("retried")
  const taskMs = numbers(tasks.map((event) => event.ms))

  const selection: Record<keyof SelectionSummary, number> = {
    primary: 0,
    ordered: 0,
    explicit: 0,
    fallback: 0,
    tier: 0,
    unknown: 0,
  }
  for (const event of tasks) {
    const source = event.selection
    if (source === undefined) continue
    if (
      source === "primary" ||
      source === "ordered" ||
      source === "explicit" ||
      source === "fallback" ||
      source === "tier"
    ) {
      selection[source]++
      continue
    }
    selection.unknown++
  }

  const agentModelGroups = new Map<
    string,
    {
      agent?: string
      model?: string
      ms: number[]
      started: number
      completed: number
      failed: number
      retried: number
      blocked: number
      cancelled: number
      tokens: number
      cost: number
    }
  >()
  for (const event of tasks) {
    if (event.agent === undefined && event.model === undefined) continue
    const key = `${event.agent ?? ""}\u0000${event.model ?? ""}`
    const existing = agentModelGroups.get(key)
    const group =
      existing ??
      {
        agent: event.agent,
        model: event.model,
        ms: [],
        started: 0,
        completed: 0,
        failed: 0,
        retried: 0,
        blocked: 0,
        cancelled: 0,
        tokens: 0,
        cost: 0,
      }
    if (existing === undefined) agentModelGroups.set(key, group)
    if (event.event === "started") group.started++
    else if (event.event === "completed") group.completed++
    else if (event.event === "failed") group.failed++
    else if (event.event === "retried") group.retried++
    else if (event.event === "blocked") group.blocked++
    else if (event.event === "cancelled") group.cancelled++
    if (typeof event.ms === "number" && Number.isFinite(event.ms)) group.ms.push(event.ms)
    group.tokens += event.tokens ?? 0
    group.cost += event.cost ?? 0
  }
  const compareText = (left: string | undefined, right: string | undefined) => {
    const a = left ?? ""
    const b = right ?? ""
    return a < b ? -1 : a > b ? 1 : 0
  }
  const agentModels: AgentModelSummary[] = [...agentModelGroups.values()]
    .map((group) => ({
      agent: group.agent,
      model: group.model,
      started: group.started,
      completed: group.completed,
      failed: group.failed,
      retried: group.retried,
      blocked: group.blocked,
      cancelled: group.cancelled,
      tokens: group.tokens,
      cost: group.cost,
      medianMs: percentile(group.ms, 0.5),
      p90Ms: percentile(group.ms, 0.9),
    }))
    .sort(
      (left, right) =>
        compareText(left.agent, right.agent) || compareText(left.model, right.model),
    )

  const verifyMs = numbers(verifies.map((event) => event.ms))
  const judgeMs = numbers(judges.map((event) => event.ms))
  const spawnMs = numbers(spawns.map((event) => event.ms))
  const spawnOk = spawns.filter((event) => event.ok).length
  const countWorkspace = (action: WorkspaceAction) => workspaces.filter((event) => event.action === action).length
  const workspaceOk = workspaces.filter((event) => event.ok === true).length
  const workspaceFailed = workspaces.filter((event) => event.ok === false).length
  const workspaceMs = numbers(workspaces.map((event) => event.ms))

  const byMode = {
    off: { passed: 0, failed: 0, skipped: 0 },
    typecheck: { passed: 0, failed: 0, skipped: 0 },
    task: { passed: 0, failed: 0, skipped: 0 },
    integration: { passed: 0, failed: 0, skipped: 0 },
  }
  for (const event of verifies) {
    const mode = byMode[event.mode]
    if (mode === undefined) continue
    mode[event.status]++
  }

  return {
    started,
    completed,
    failed,
    retried,
    blocked: countTask("blocked"),
    cancelled: countTask("cancelled"),
    completionRate: rate(completed, started),
    failureRate: rate(failed, started),
    retryRate: rate(retried, started),
    taskMedianMs: percentile(taskMs, 0.5),
    taskP90Ms: percentile(taskMs, 0.9),
    tokens: tasks.reduce((total, event) => total + (event.tokens ?? 0), 0),
    cost: tasks.reduce((total, event) => total + (event.cost ?? 0), 0),
    selection,
    agentModels,
    verify: {
      total: verifies.length,
      passed: verifies.filter((event) => event.status === "passed").length,
      failed: verifies.filter((event) => event.status === "failed").length,
      skipped: verifies.filter((event) => event.status === "skipped").length,
      medianMs: percentile(verifyMs, 0.5),
      p90Ms: percentile(verifyMs, 0.9),
      byMode,
    },
    judge: {
      called: judges.filter((event) => event.kind === "called").length,
      skipped: judges.filter((event) => event.kind === "skipped").length,
      medianMs: percentile(judgeMs, 0.5),
      p90Ms: percentile(judgeMs, 0.9),
    },
    spawn: {
      total: spawns.length,
      ok: spawnOk,
      failed: spawns.length - spawnOk,
      successRate: rate(spawnOk, spawns.length),
      medianMs: percentile(spawnMs, 0.5),
      p90Ms: percentile(spawnMs, 0.9),
    },
    workspace: {
      total: workspaces.length,
      created: countWorkspace("created"),
      finalized: countWorkspace("finalized"),
      integrated: countWorkspace("integrated"),
      conflict: countWorkspace("conflict"),
      targetDirty: countWorkspace("target-dirty"),
      removed: countWorkspace("removed"),
      cleanupFailed: countWorkspace("cleanup-failed"),
      orphanRemoved: countWorkspace("orphan-removed"),
      setupFailed: countWorkspace("setup-failed"),
      ok: workspaceOk,
      failed: workspaceFailed,
      successRate: rate(workspaceOk, workspaceOk + workspaceFailed),
      medianMs: percentile(workspaceMs, 0.5),
      p90Ms: percentile(workspaceMs, 0.9),
    },
  }
}

const formatPercent = (value: number | undefined) => (value === undefined ? "n/a" : `${Math.round(value * 100)}%`)
const formatMs = (value: number | undefined) => (value === undefined ? "n/a" : `${Math.round(value)}ms`)
const formatDurationPair = (median: number | undefined, p90: number | undefined) =>
  `median ${formatMs(median)}, p90 ${formatMs(p90)}`

export function render(summary: Summary) {
  const hasData =
    summary.started +
      summary.completed +
      summary.failed +
      summary.retried +
      summary.blocked +
      summary.cancelled >
      0 ||
    summary.verify.total > 0 ||
    summary.judge.called + summary.judge.skipped > 0 ||
    summary.spawn.total > 0 ||
    summary.workspace.total > 0
  if (!hasData) return ["=== 5. Scheduler ===", "no data"].join("\n")

  const modes = (["off", "typecheck", "task", "integration"] as const).flatMap((mode) => {
    const counts = summary.verify.byMode[mode]
    if (counts.passed + counts.failed + counts.skipped === 0) return []
    return [`  ${mode}: passed=${counts.passed} failed=${counts.failed} skipped=${counts.skipped}`]
  })
  const selectionTotal =
    summary.selection.primary +
    summary.selection.ordered +
    summary.selection.explicit +
    summary.selection.fallback +
    summary.selection.tier +
    summary.selection.unknown
  const selectionLines =
    selectionTotal === 0
      ? []
      : [
          `selection: primary=${summary.selection.primary} ordered=${summary.selection.ordered} ` +
            `explicit=${summary.selection.explicit} fallback=${summary.selection.fallback} ` +
            `tier=${summary.selection.tier} unknown=${summary.selection.unknown}`,
        ]
  const agentModelLines =
    summary.agentModels.length === 0
      ? []
      : [
          `agent/models: ${summary.agentModels.length}`,
          ...summary.agentModels.slice(0, 10).map(
            (entry) =>
              `  agent=${entry.agent ?? "unknown"} model=${entry.model ?? "unknown"}: ` +
              `started=${entry.started} completed=${entry.completed} failed=${entry.failed} ` +
              `retried=${entry.retried} blocked=${entry.blocked} cancelled=${entry.cancelled} ` +
              `tokens=${entry.tokens} cost=${entry.cost.toFixed(4)}; ` +
              formatDurationPair(entry.medianMs, entry.p90Ms),
          ),
          ...(summary.agentModels.length > 10
            ? [`  ... ${summary.agentModels.length - 10} more`]
            : []),
        ]

  return [
    "=== 5. Scheduler ===",
    `tasks: started=${summary.started} completed=${summary.completed} failed=${summary.failed} ` +
      `retried=${summary.retried} blocked=${summary.blocked} cancelled=${summary.cancelled} ` +
      `completion=${formatPercent(summary.completionRate)} failure=${formatPercent(summary.failureRate)} ` +
      `retries=${formatPercent(summary.retryRate)}`,
    `task durations: ${formatDurationPair(summary.taskMedianMs, summary.taskP90Ms)}; ` +
      `tokens=${summary.tokens} cost=${summary.cost.toFixed(4)}`,
    ...selectionLines,
    ...agentModelLines,
    `verify: passed=${summary.verify.passed} failed=${summary.verify.failed} skipped=${summary.verify.skipped}; ` +
      formatDurationPair(summary.verify.medianMs, summary.verify.p90Ms),
    ...modes,
    `judge: called=${summary.judge.called} skipped=${summary.judge.skipped}; ` +
      formatDurationPair(summary.judge.medianMs, summary.judge.p90Ms),
    `spawn: ok=${summary.spawn.ok} failed=${summary.spawn.failed} ` +
      `(${formatPercent(summary.spawn.successRate)}); ` +
      formatDurationPair(summary.spawn.medianMs, summary.spawn.p90Ms),
    `workspaces: created=${summary.workspace.created} finalized=${summary.workspace.finalized} ` +
      `integrated=${summary.workspace.integrated} conflict=${summary.workspace.conflict} ` +
      `target-dirty=${summary.workspace.targetDirty} removed=${summary.workspace.removed} ` +
      `cleanup-failed=${summary.workspace.cleanupFailed} orphan-removed=${summary.workspace.orphanRemoved} ` +
      `setup-failed=${summary.workspace.setupFailed}; ` +
      formatDurationPair(summary.workspace.medianMs, summary.workspace.p90Ms),
    `workspace results: ok=${summary.workspace.ok} failed=${summary.workspace.failed} ` +
      `(${formatPercent(summary.workspace.successRate)})`,
  ].join("\n")
}
