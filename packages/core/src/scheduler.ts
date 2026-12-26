export * as Scheduler from "./scheduler.js"

import { TaskGraph } from "@opencode/schema/task-graph"
import { TaskScheduler } from "@opencode/schema/task-scheduler"
import { Session } from "@opencode/schema/session"
import { Option, Schema } from "effect"

type Task = TaskScheduler.Task
type State = TaskScheduler.State

export type FailureKind = TaskScheduler.FailureKind

export const PREFIX = "scheduler:"
export const DEFAULT_MAX_ATTEMPTS = 3
export const MAX_RESULT = TaskScheduler.MAX_RESULT
export const DEFAULT_DEPENDENCY_CHARS = 2_000

export type Violation =
  | { readonly kind: "missing-dependency"; readonly taskID: string; readonly dependency: string }
  | {
      readonly kind: "unsatisfied-dependency"
      readonly taskID: string
      readonly dependency: string
      readonly status: TaskGraph.Status
    }
  | { readonly kind: "cycle"; readonly taskIDs: ReadonlyArray<string> }
  | { readonly kind: "path-conflict"; readonly taskIDs: ReadonlyArray<string>; readonly paths: ReadonlyArray<string> }
  | { readonly kind: "over-concurrency"; readonly active: number; readonly maxConcurrent: number }

export type StartRejection = "missing-task" | "not-pending" | "invalid-dependencies" | "dependencies-not-done"

export type StartResult =
  | { readonly ok: true; readonly state: State }
  | { readonly ok: false; readonly state: State; readonly reason: StartRejection }

export type VerificationOutcome = {
  readonly status: "passed" | "failed" | "skipped"
  readonly detail?: string
}

export type Outcome =
  | { readonly type: "success"; readonly verification: VerificationOutcome; readonly result?: string }
  | { readonly type: "failure"; readonly reason?: string; readonly failureKind?: FailureKind }
  | { readonly type: "interrupted"; readonly reason?: string; readonly failureKind?: FailureKind }
  | { readonly type: "timeout"; readonly reason?: string; readonly failureKind?: FailureKind }

export interface SettleOptions {
  readonly maxAttempts: number
  readonly failureKind?: FailureKind
  readonly result?: string
}

export interface ReadyOptions {
  readonly allowParallelWithoutPaths?: boolean
  /** Tasks for which this returns true may run concurrently with overlapping paths because each gets its own workspace. */
  readonly isolated?: (task: Task) => boolean
}

export interface ViolationOptions {
  readonly isolated?: (task: Task) => boolean
}

export interface AdoptGraphOptions {
  readonly trustModelDone?: boolean
}

export interface DependencyBrief {
  readonly id: string
  readonly title: string
  readonly status: TaskGraph.Status
  readonly result?: string
  readonly verificationStatus?: TaskScheduler.VerificationStatus
}

export type SettleDecision = "done" | "retry" | "blocked"
export type SettleRejection = "missing-task" | "not-active"

export type SettleResult =
  | {
      readonly ok: true
      readonly state: State
      readonly decision: SettleDecision
      readonly task: Task
    }
  | { readonly ok: false; readonly state: State; readonly reason: SettleRejection }

export function empty(now: number): State {
  return { tasks: [], updatedAt: now }
}

export function fromGraph(
  graph: ReadonlyArray<TaskGraph.Task>,
  previous: State | undefined,
  now: number,
  options: AdoptGraphOptions = {},
): State {
  return adoptGraph(graph, previous, now, options)
}

/**
 * Merges a model-declared graph into scheduler state. By default model-declared statuses are trusted. With
 * `trustModelDone: false`, a `done` declaration without scheduler-owned verification is demoted (or kept active when
 * it was running), and a scheduler-verified done task stays done.
 */
export function adoptGraph(
  graph: ReadonlyArray<TaskGraph.Task>,
  previous: State | undefined,
  now: number,
  options: AdoptGraphOptions = {},
): State {
  const prior = new Map(previous?.tasks.map((task) => [task.id, task]))
  const trustModelDone = options.trustModelDone !== false
  return {
    tasks: graph.map((raw) => {
      const task = trustModelDone ? raw : adoptTask(raw, prior.get(raw.id))
      return mergeTask(task, prior.get(task.id))
    }),
    ...(previous?.integration === undefined ? {} : { integration: previous.integration }),
    updatedAt: now,
  }
}

export function ready(state: State, maxConcurrent: number, options: ReadyOptions = {}): Task[] {
  const cap = maxConcurrent > 0 ? Math.floor(maxConcurrent) : 0
  const active = state.tasks.filter((task) => task.status === "active")
  const slots = Math.max(0, cap - active.length)
  if (slots === 0) return []
  const { byID, invalid } = inspect(state.tasks)
  const allowParallelWithoutPaths = options.allowParallelWithoutPaths !== false
  const candidates = state.tasks
    .map((task, index) => ({ task, index }))
    .filter(
      ({ task }) =>
        task.status === "pending" &&
        !invalid.has(task.id) &&
        task.dependsOn.every((dependency) => byID.get(dependency)?.status === "done"),
    )
    .sort(
      (left, right) =>
        priorityRank(right.task.priority) - priorityRank(left.task.priority) || left.index - right.index,
    )
    .map(({ task }) => task)
  const selected: Task[] = []
  for (const task of candidates) {
    if (selected.length >= slots) break
    if (active.some((item) => conflicts(item, task, allowParallelWithoutPaths, options.isolated))) continue
    if (selected.some((item) => conflicts(item, task, allowParallelWithoutPaths, options.isolated))) continue
    selected.push(task)
  }
  return selected
}

export function violations(state: State, maxConcurrent?: number, options: ViolationOptions = {}): Violation[] {
  const { byID, missing, cycles } = inspect(state.tasks)
  const result: Violation[] = missing.map((item) => ({
    kind: "missing-dependency",
    taskID: item.taskID,
    dependency: item.dependency,
  }))
  for (const task of state.tasks) {
    if (task.status !== "active" && task.status !== "done") continue
    for (const dependency of task.dependsOn) {
      const found = byID.get(dependency)
      if (found === undefined || found.status === "done") continue
      result.push({
        kind: "unsatisfied-dependency",
        taskID: task.id,
        dependency,
        status: found.status,
      })
    }
  }
  for (const taskIDs of cycles) result.push({ kind: "cycle", taskIDs })
  const activeTasks = state.tasks.filter((task) => task.status === "active")
  for (const [index, left] of activeTasks.entries()) {
    for (const right of activeTasks.slice(index + 1)) {
      if (options.isolated?.(left) && options.isolated?.(right)) continue
      const paths = overlappingPaths(left.paths, right.paths)
      if (paths.length === 0) continue
      result.push({ kind: "path-conflict", taskIDs: [left.id, right.id], paths })
    }
  }
  if (maxConcurrent !== undefined) {
    const active = activeTasks.length
    if (active > maxConcurrent)
      result.push({ kind: "over-concurrency", active, maxConcurrent })
  }
  return result
}

export function dependencies(state: State, taskID: string): Task[] {
  const byID = new Map(state.tasks.map((task) => [task.id, task]))
  const task = byID.get(taskID)
  if (task === undefined) return []
  const seen = new Set<string>()
  const result: Task[] = []
  for (const dependency of task.dependsOn) {
    if (seen.has(dependency)) continue
    const found = byID.get(dependency)
    if (found === undefined) continue
    seen.add(dependency)
    result.push(found)
  }
  return result
}

export function dependenciesBrief(
  state: State,
  taskID: string,
  maxChars: number = DEFAULT_DEPENDENCY_CHARS,
): DependencyBrief[] {
  const items = dependencies(state, taskID)
  if (items.length === 0) return []
  const budget = Number.isFinite(maxChars) ? Math.max(0, Math.floor(maxChars)) : DEFAULT_DEPENDENCY_CHARS
  const share = Math.floor(budget / items.length)
  return items.map((dependency) => {
    const result = dependency.result === undefined ? undefined : clipText(dependency.result, share)
    return {
      id: dependency.id,
      title: dependency.title,
      status: dependency.status,
      ...(result === undefined ? {} : { result }),
      ...(dependency.verification === undefined ? {} : { verificationStatus: dependency.verification.status }),
    }
  })
}

export function recordResult(
  state: State,
  taskID: string,
  result: string | undefined,
  now: number = state.updatedAt,
): State {
  const task = state.tasks.find((item) => item.id === taskID)
  if (task === undefined) return state
  const clipped = result === undefined ? undefined : clipText(result, MAX_RESULT)
  const { result: _result, resultAt: _resultAt, ...rest } = task
  const nextTask: Task = clipped === undefined ? rest : { ...rest, result: clipped, resultAt: now }
  return {
    tasks: state.tasks.map((item) => (item.id === taskID ? nextTask : item)),
    updatedAt: now,
  }
}

export function recordWorkspace(
  state: State,
  taskID: string,
  workspace: TaskScheduler.Workspace | undefined,
  now: number = state.updatedAt,
): State {
  const task = state.tasks.find((item) => item.id === taskID)
  if (task === undefined) return state
  const { workspace: _workspace, ...rest } = task
  const nextTask: Task = workspace === undefined ? rest : { ...rest, workspace }
  return {
    tasks: state.tasks.map((item) => (item.id === taskID ? nextTask : item)),
    updatedAt: now,
  }
}

export function start(
  state: State,
  taskID: string,
  childSessionID: Session.ID,
  now: number,
  timeoutMs?: number,
  execution?: TaskScheduler.Execution,
): StartResult {
  const task = state.tasks.find((item) => item.id === taskID)
  if (task === undefined) return { ok: false, state, reason: "missing-task" }
  if (task.status !== "pending") return { ok: false, state, reason: "not-pending" }
  const { byID, invalid } = inspect(state.tasks)
  if (invalid.has(task.id)) return { ok: false, state, reason: "invalid-dependencies" }
  if (!task.dependsOn.every((dependency) => byID.get(dependency)?.status === "done"))
    return { ok: false, state, reason: "dependencies-not-done" }
  const deadlineAt =
    timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs >= 0 ? now + timeoutMs : undefined
  const nextTask: Task = {
    ...stripExecution(task),
    status: "active",
    attempts: task.attempts + 1,
    childSessionID,
    startedAt: now,
    ...(deadlineAt === undefined ? {} : { deadlineAt }),
    ...(execution === undefined ? {} : { execution }),
  }
  return {
    ok: true,
    state: {
      tasks: state.tasks.map((item) => (item.id === taskID ? nextTask : item)),
      updatedAt: now,
    },
  }
}

export function settle(
  state: State,
  taskID: string,
  outcome: Outcome,
  now: number,
  options: SettleOptions = { maxAttempts: DEFAULT_MAX_ATTEMPTS },
): SettleResult {
  const task = state.tasks.find((item) => item.id === taskID)
  if (task === undefined) return { ok: false, state, reason: "missing-task" }
  if (task.status !== "active") return { ok: false, state, reason: "not-active" }
  const decided = decide(task, outcome, options)
  const verification: TaskScheduler.Verification | undefined =
    decided.verification === undefined
      ? task.verification
      : {
          status: decided.verification.status,
          at: now,
          ...(decided.verification.detail === undefined ? {} : { detail: decided.verification.detail }),
        }
  const failure =
    decided.failureKind === undefined || decided.reason === undefined
      ? undefined
      : { kind: decided.failureKind, reason: decided.reason }
  const providedResult =
    outcome.type === "success" ? (outcome.result ?? options.result) : options.result
  const result =
    decided.decision === "done" && providedResult !== undefined
      ? clipText(providedResult, MAX_RESULT)
      : undefined
  const nextTask: Task = {
    ...stripSettlement(task),
    status: decided.decision === "done" ? "done" : decided.decision === "retry" ? "pending" : "blocked",
    ...(decided.reason === undefined ? {} : { reason: decided.reason }),
    ...(verification === undefined ? {} : { verification }),
    ...(failure === undefined ? {} : { lastFailure: failure }),
    ...(result === undefined ? {} : { result, resultAt: now }),
  }
  return {
    ok: true,
    state: {
      tasks: state.tasks.map((item) => (item.id === taskID ? nextTask : item)),
      updatedAt: now,
    },
    decision: decided.decision,
    task: nextTask,
  }
}

export function verificationOutcome(
  state: State,
  taskID: string,
  verification: VerificationOutcome,
  now: number,
  options: SettleOptions = { maxAttempts: DEFAULT_MAX_ATTEMPTS },
): SettleResult {
  return settle(state, taskID, { type: "success", verification }, now, options)
}

export function expired(state: State, now: number): Task[] {
  return state.tasks.filter(
    (task) => task.status === "active" && task.deadlineAt !== undefined && task.deadlineAt <= now,
  )
}

export function settleExpired(
  state: State,
  now: number,
  options: SettleOptions = { maxAttempts: DEFAULT_MAX_ATTEMPTS },
): { readonly state: State; readonly results: SettleResult[] } {
  return expired(state, now).reduce<{ state: State; results: SettleResult[] }>(
    (accumulator, task) => {
      const result = settle(accumulator.state, task.id, { type: "timeout" }, now, options)
      return { state: result.state, results: [...accumulator.results, result] }
    },
    { state, results: [] },
  )
}

export function recordIntegration(
  state: State,
  integration: TaskScheduler.Integration,
  now: number = state.updatedAt,
): State {
  return { ...state, integration, updatedAt: now }
}

export function key(sessionID: string): string {
  return PREFIX + sessionID
}

const decode = Schema.decodeUnknownOption(TaskScheduler.StateJson)

export function decodeState(value: unknown): State | undefined {
  return Option.getOrUndefined(decode(value))
}

export function encodeState(state: State) {
  return TaskScheduler.encodeState(state)
}

function mergeTask(task: TaskGraph.Task, previous: Task | undefined): Task {
  const active = task.status === "active"
  return {
    ...task,
    attempts: previous?.attempts ?? 0,
    ...(active && previous?.childSessionID !== undefined ? { childSessionID: previous.childSessionID } : {}),
    ...(active && previous?.startedAt !== undefined ? { startedAt: previous.startedAt } : {}),
    ...(active && previous?.deadlineAt !== undefined ? { deadlineAt: previous.deadlineAt } : {}),
    ...(previous?.verification === undefined ? {} : { verification: previous.verification }),
    ...(previous?.execution === undefined ? {} : { execution: previous.execution }),
    ...(previous?.result === undefined ? {} : { result: previous.result }),
    ...(previous?.resultAt === undefined ? {} : { resultAt: previous.resultAt }),
    ...(previous?.lastFailure === undefined ? {} : { lastFailure: previous.lastFailure }),
    ...(previous?.workspace === undefined ? {} : { workspace: previous.workspace }),
  }
}

function adoptTask(task: TaskGraph.Task, previous: Task | undefined): TaskGraph.Task {
  if (task.status === "cancelled") return task
  if (previous?.status === "cancelled") return { ...task, status: "cancelled" }
  const verified = previous?.verification?.status === "passed" || previous?.verification?.status === "skipped"
  if (previous?.status === "done" && verified) {
    return task.status === "done" ? task : { ...task, status: "done" }
  }
  if (task.status !== "done") return task
  if (verified) return task
  return { ...task, status: previous?.status === "active" ? "active" : "pending" }
}

function inspect(tasks: ReadonlyArray<Task>) {
  const byID = new Map<string, Task>()
  for (const task of tasks) byID.set(task.id, task)
  const missing: Array<{ taskID: string; dependency: string }> = []
  for (const task of tasks) {
    for (const dependency of task.dependsOn) {
      if (!byID.has(dependency)) missing.push({ taskID: task.id, dependency })
    }
  }
  const cycles: string[][] = []
  const marks = new Map<string, "visiting" | "done">()
  const stack: string[] = []
  const seenCycles = new Set<string>()
  const walk = (id: string) => {
    marks.set(id, "visiting")
    stack.push(id)
    for (const dependency of byID.get(id)?.dependsOn ?? []) {
      if (!byID.has(dependency)) continue
      const mark = marks.get(dependency)
      if (mark === "visiting") {
        const startIndex = stack.indexOf(dependency)
        if (startIndex < 0) continue
        const cycle = stack.slice(startIndex)
        const cycleKey = [...cycle].sort().join("\u0000")
        if (seenCycles.has(cycleKey)) continue
        seenCycles.add(cycleKey)
        cycles.push(cycle)
        continue
      }
      if (mark === undefined) walk(dependency)
    }
    stack.pop()
    marks.set(id, "done")
  }
  for (const task of tasks) {
    if (marks.has(task.id)) continue
    walk(task.id)
  }
  const invalid = new Set<string>()
  for (const item of missing) invalid.add(item.taskID)
  for (const cycle of cycles) for (const id of cycle) invalid.add(id)
  let changed = true
  while (changed) {
    changed = false
    for (const task of tasks) {
      if (invalid.has(task.id)) continue
      if (!task.dependsOn.some((dependency) => invalid.has(dependency))) continue
      invalid.add(task.id)
      changed = true
    }
  }
  return { byID, missing, cycles, invalid }
}

function decide(task: Task, outcome: Outcome, options: SettleOptions): Decision {
  if (outcome.type === "success") {
    if (outcome.verification.status === "passed" || outcome.verification.status === "skipped")
      return { decision: "done", verification: outcome.verification }
    const reason =
      outcome.verification.detail === undefined
        ? "Verification failed"
        : `Verification failed: ${outcome.verification.detail}`
    return {
      decision: task.attempts < options.maxAttempts ? "retry" : "blocked",
      reason,
      verification: outcome.verification,
      failureKind: "verification",
    }
  }
  const fallback =
    outcome.type === "failure"
      ? "Child task failed"
      : outcome.type === "interrupted"
        ? "Child task was interrupted"
        : "Child task timed out"
  const reason = outcome.reason === undefined || outcome.reason.trim() === "" ? fallback : outcome.reason.trim()
  const failureKind =
    outcome.failureKind ??
    options.failureKind ??
    (outcome.type === "timeout" ? "timeout" : outcome.type === "interrupted" ? "unknown" : "execution")
  return { decision: task.attempts < options.maxAttempts ? "retry" : "blocked", reason, failureKind }
}

function priorityRank(priority: TaskGraph.Priority | undefined): number {
  if (priority === "high") return 2
  if (priority === "low") return 0
  return 1
}

function normalizedPaths(paths: ReadonlyArray<string> | undefined): string[] {
  if (paths === undefined) return []
  const result: string[] = []
  const seen = new Set<string>()
  for (const path of paths) {
    const normalized = TaskGraph.normalizePath(path)
    if (normalized === undefined || seen.has(normalized)) continue
    seen.add(normalized)
    result.push(normalized)
  }
  return result
}

function conflicts(
  left: Task,
  right: Task,
  allowParallelWithoutPaths: boolean,
  isolated?: (task: Task) => boolean,
): boolean {
  const leftPaths = normalizedPaths(left.paths)
  const rightPaths = normalizedPaths(right.paths)
  if (leftPaths.length === 0 || rightPaths.length === 0) return !allowParallelWithoutPaths
  if (isolated?.(left) && isolated?.(right)) return false
  return leftPaths.some((leftPath) => rightPaths.some((rightPath) => TaskGraph.pathsConflict(leftPath, rightPath)))
}

function overlappingPaths(
  left: ReadonlyArray<string> | undefined,
  right: ReadonlyArray<string> | undefined,
): string[] {
  const leftPaths = normalizedPaths(left)
  const rightPaths = normalizedPaths(right)
  if (leftPaths.length === 0 || rightPaths.length === 0) return []
  const overlapping = new Set<string>()
  for (const leftPath of leftPaths) {
    for (const rightPath of rightPaths) {
      if (!TaskGraph.pathsConflict(leftPath, rightPath)) continue
      overlapping.add(leftPath)
      overlapping.add(rightPath)
    }
  }
  return [...overlapping].sort()
}

function clipText(text: string, max: number): string | undefined {
  const trimmed = text.trim()
  if (trimmed === "" || max <= 0) return undefined
  if (trimmed.length <= max) return trimmed
  if (max === 1) return "…"
  return `${trimmed.slice(0, max - 1)}…`
}

interface Decision {
  readonly decision: SettleDecision
  readonly reason?: string
  readonly verification?: VerificationOutcome
  readonly failureKind?: FailureKind
}

function stripExecution(task: Task): Task {
  const {
    childSessionID: _childSessionID,
    startedAt: _startedAt,
    deadlineAt: _deadlineAt,
    result: _result,
    resultAt: _resultAt,
    execution: _execution,
    ...rest
  } = task
  return rest
}

function stripSettlement(task: Task): Task {
  const {
    childSessionID: _childSessionID,
    startedAt: _startedAt,
    deadlineAt: _deadlineAt,
    reason: _reason,
    result: _result,
    resultAt: _resultAt,
    lastFailure: _lastFailure,
    ...rest
  } = task
  return rest
}
