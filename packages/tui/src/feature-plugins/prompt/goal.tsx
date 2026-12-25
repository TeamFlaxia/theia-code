import type { Plugin } from "@opencode/plugin/tui"
import { Goal } from "@opencode/schema/goal"
import { TaskRun } from "@opencode/schema/task-run"
import type { ScrollBoxRenderable } from "@opentui/core"
import { useTerminalDimensions } from "../../util/terminal-dimensions"
import { createEffect, createMemo, createSignal, on, onCleanup, Show, type Accessor } from "solid-js"
import { useConfig } from "../../config"
import { Keymap } from "../../context/keymap"
import { useTheme } from "../../context/theme"
import { DialogHeader, DialogLayout, type DialogFooterAction } from "../../ui/dialog"
import { getScrollAcceleration } from "../../util/scroll"
import { completionAuditStatus } from "../../util/commit"

/**
 * Reads the session's Goal and task run together from their RPCs. Both are fetched when the Session changes or the
 * server reconnects, since changes published meanwhile were missed, and kept current from their `changed` events.
 */
export function createOrchestration(context: Plugin.Context, sessionID: Accessor<string | undefined>) {
  const [goal, setGoal] = createSignal<Goal.State>()
  const [run, setRun] = createSignal<TaskRun.State>()
  const goalRpc = context.client.rpc(Goal.Definition)
  const runRpc = context.client.rpc(TaskRun.Definition)
  // A change that arrives while a fetch is in flight is newer than its reply, so each change or fetch takes a turn.
  let turn = 0
  const load = (id: string) => {
    const current = ++turn
    const directory = context.data.session.get(id)?.location.directory
    const location = directory ? { location: { directory } } : undefined
    void goalRpc.get({ sessionID: id }, location).then(
      (next) => {
        if (current === turn && sessionID() === id) setGoal(next ?? undefined)
      },
      () => undefined,
    )
    void runRpc.get({ sessionID: id }, location).then(
      (next) => {
        if (current === turn && sessionID() === id) setRun(next ?? undefined)
      },
      () => undefined,
    )
  }
  onCleanup(
    goalRpc.events.on("changed", (event) => {
      if (event.data.sessionID !== sessionID()) return
      turn++
      setGoal(event.data.goal ?? undefined)
    }),
  )
  onCleanup(
    runRpc.events.on("changed", (event) => {
      if (event.data.sessionID !== sessionID()) return
      turn++
      setRun(event.data.run ?? undefined)
    }),
  )
  onCleanup(
    context.data.on("server.connected", () => {
      const id = sessionID()
      if (id) load(id)
    }),
  )
  createEffect(
    on(sessionID, (id) => {
      setGoal(undefined)
      setRun(undefined)
      if (id) load(id)
    }),
  )
  return { goal, run }
}

/** Compatibility helper for callers that only need the Goal accessor. */
export function createGoal(context: Plugin.Context, sessionID: Accessor<string | undefined>) {
  return createOrchestration(context, sessionID).goal
}

function statusColor(theme: Plugin.Context["theme"], status: Goal.Status) {
  if (status === "paused") return theme.text.feedback.warning.base
  if (status === "complete") return theme.text.feedback.success.base
  return theme.text.muted
}

function statusLabel(goal: Goal.State | undefined, run: TaskRun.State | undefined) {
  if (goal) {
    if (goal.status === "paused") return "goal paused"
    if (goal.status === "complete") return "goal met"
    if (run?.status === "paused") return "task run paused"
    return "goal active"
  }
  if (!run) return ""
  if (run.status === "paused") return "task run paused"
  if (run.status === "complete") return "task run met"
  return "task run active"
}

function orchestrationColor(theme: Plugin.Context["theme"], goal: Goal.State | undefined, run: TaskRun.State | undefined) {
  if (goal?.status === "paused" || run?.status === "paused") return theme.text.feedback.warning.base
  if (goal?.status === "complete" || run?.status === "complete") return theme.text.feedback.success.base
  return theme.text.muted
}

function shorten(text: string, width = 26) {
  return text.length > width ? `${text.slice(0, width - 1)}…` : text
}

/**
 * The orchestration status under the prompt: the Goal and/or task run for this session, with a dialog for the
 * objective, stop reason and controls.
 */
export function GoalStatus(props: {
  context: Plugin.Context
  sessionID: string
  goal: Accessor<Goal.State | undefined>
  run?: Accessor<TaskRun.State | undefined>
}) {
  const [hovered, setHovered] = createSignal(false)
  const run = () => props.run?.()
  const active = () => props.goal() ?? run()
  const icon = () => (props.goal() ? "◎" : "▷")
  const objective = () => props.goal()?.objective ?? run()?.objective ?? ""
  const color = () =>
    hovered() ? props.context.theme.text.base : orchestrationColor(props.context.theme, props.goal(), run())

  return (
    <Show when={active()}>
      <box
        flexShrink={0}
        onMouseOver={() => setHovered(true)}
        onMouseOut={() => setHovered(false)}
        onMouseUp={() => showGoal(props.context, props.sessionID, props.goal, props.run ?? (() => undefined))}
      >
        <text fg={color()} wrapMode="none">
          {icon()} {shorten(objective())} · {statusLabel(props.goal(), run())}
        </text>
      </box>
    </Show>
  )
}

/** Opens the orchestration dialog for a Session, or explains how to start one. */
function showGoal(
  context: Plugin.Context,
  sessionID: string,
  goal: Accessor<Goal.State | undefined>,
  run: Accessor<TaskRun.State | undefined>,
) {
  if (!goal() && !run()) {
    context.ui.toast.show({
      message: "No orchestration is set. Start one with /ulw <instruction> or /goal <objective>.",
      variant: "info",
    })
    return
  }
  context.ui.dialog.show(() => <GoalDialog context={context} sessionID={sessionID} goal={goal} run={run} />)
}

export function GoalDialog(props: {
  context: {
    ui: {
      dialog: Pick<Plugin.Context["ui"]["dialog"], "clear">
      toast: Pick<Plugin.Context["ui"]["toast"], "show">
    }
    client: {
      session: Pick<Plugin.Context["client"]["session"], "command">
      vcs?: {
        status: (input?: { location?: Plugin.Context["location"] }) => Promise<{ data: ReadonlyArray<unknown> }>
      }
    }
    data?: Pick<Plugin.Context["data"], "session">
    location?: Plugin.Context["location"]
    keymap?: Pick<Plugin.Context["keymap"], "dispatch">
  }
  sessionID: string
  goal: Accessor<Goal.State | undefined>
  run?: Accessor<TaskRun.State | undefined>
  onCommitChanges?: () => void
}) {
  const theme = useTheme().surface("dialog")
  const config = useConfig().data
  const dimensions = useTerminalDimensions()
  const maxHeight = createMemo(() =>
    Math.max(
      3,
      Math.min(Math.floor(dimensions().height * 0.6), dimensions().height - Math.ceil(dimensions().height / 4) - 8),
    ),
  )
  const [scroll, setScroll] = createSignal<ScrollBoxRenderable>()
  const [confirmClear, setConfirmClear] = createSignal(false)
  const goal = props.goal
  const run = props.run ?? (() => undefined)
  const active = () => goal()?.status === "active" || run()?.status === "active"
  const paused = () => goal()?.status === "paused" || run()?.status === "paused"
  const completed = () => goal()?.status === "complete" || run()?.status === "complete"
  const exists = () => goal() !== undefined || run() !== undefined
  const [uncommitted, setUncommitted] = createSignal(false)
  const commitAvailable = () => completed() && uncommitted()

  createEffect(() => {
    props.sessionID
    goal()?.status
    run()?.status
    if (!completed()) {
      setUncommitted(false)
      return
    }
    const status = props.context.client.vcs?.status
    if (!status) {
      setUncommitted(false)
      return
    }
    const location = props.context.data?.session.get(props.sessionID)?.location ?? props.context.location
    void Promise.resolve(status(location ? { location } : undefined)).then(
      (result) => setUncommitted((result?.data?.length ?? 0) > 0),
      () => setUncommitted(false),
    )
  })

  const commitChanges = () => {
    if (!commitAvailable()) return
    props.context.ui.dialog.clear()
    if (props.onCommitChanges) props.onCommitChanges()
    else props.context.keymap?.dispatch("vcs.commit", "--all")
  }

  const send = (text: "pause" | "resume" | "clear") => {
    void props.context.client.session.command({ sessionID: props.sessionID, name: "ulw", text }).catch((error) =>
      props.context.ui.toast.show({
        title: "Failed to update the orchestration",
        message: error instanceof Error ? error.message : String(error),
        variant: "error",
      }),
    )
  }
  const action = (text: "pause" | "resume" | "clear") => {
    if (text === "clear") {
      if (!confirmClear()) {
        setConfirmClear(true)
        return
      }
      setConfirmClear(false)
      send("clear")
      props.context.ui.dialog.clear()
      return
    }
    setConfirmClear(false)
    send(text)
  }
  const actions = createMemo((): DialogFooterAction[] => {
    if (!exists()) return []
    return [
      ...(commitAvailable() ? [{ title: "Commit changes", key: "c", onTrigger: commitChanges }] : []),
      ...(active() ? [{ title: "pause", key: "p", onTrigger: () => action("pause") }] : []),
      ...(paused() ? [{ title: "resume", key: "r", onTrigger: () => action("resume") }] : []),
      { title: confirmClear() ? "confirm clear" : "clear", key: "x", onTrigger: () => action("clear") },
    ]
  })

  Keymap.createLayer(() => ({
    mode: "modal",
    commands: [
      {
        bind: "c",
        title: "Commit changes",
        group: "Dialog",
        enabled: commitAvailable,
        run: commitChanges,
      },
      {
        bind: "p",
        title: "Pause orchestration",
        group: "Dialog",
        enabled: active(),
        run: () => action("pause"),
      },
      {
        bind: "r",
        title: "Resume orchestration",
        group: "Dialog",
        enabled: paused(),
        run: () => action("resume"),
      },
      {
        bind: "x",
        title: confirmClear() ? "Confirm clear orchestration" : "Clear orchestration",
        group: "Dialog",
        enabled: exists(),
        run: () => action("clear"),
      },
      ...["up", "k"].map((bind) => ({ bind, title: "Scroll up", group: "Dialog", run: () => scroll()?.scrollBy(-1) })),
      ...["down", "j"].map((bind) => ({
        bind,
        title: "Scroll down",
        group: "Dialog",
        run: () => scroll()?.scrollBy(1),
      })),
      { bind: "pageup", title: "Previous page", group: "Dialog", run: () => scroll()?.scrollBy(-maxHeight()) },
      { bind: "pagedown", title: "Next page", group: "Dialog", run: () => scroll()?.scrollBy(maxHeight()) },
      { bind: "home", title: "Scroll to top", group: "Dialog", run: () => scroll()?.scrollTo(0) },
      { bind: "end", title: "Scroll to bottom", group: "Dialog", run: () => scroll()?.scrollTo(Infinity) },
    ],
  }))

  return (
    <Show when={exists()}>
      <DialogLayout
        header={<DialogHeader title="Orchestration" />}
        footer={{ actions: { primary: actions() } }}
      >
        <scrollbox
          ref={setScroll}
          maxHeight={maxHeight()}
          contentOptions={{ minHeight: 0 }}
          scrollbarOptions={{ visible: false }}
          scrollAcceleration={getScrollAcceleration(config)}
        >
          <box gap={1}>
            <text fg={theme.text.base}>{goal()?.objective ?? run()?.objective}</text>
            <Show when={goal()}>
              {(current) => (
                <box>
                  <text fg={statusColor(theme, current().status)} wrapMode="none">
                    ◎ Goal {current().status === "active" ? "Active" : current().status === "paused" ? "Paused" : "Met"}
                  </text>
                  <Show when={current().reason}>{(reason) => <text fg={theme.text.muted}>{reason()}</text>}</Show>
                </box>
              )}
            </Show>
            <Show when={run()}>
              {(current) => (
                <box>
                  <text fg={statusColor(theme, current().status)} wrapMode="none">
                    ▷ Task run{" "}
                    {current().status === "active" ? "Active" : current().status === "paused" ? "Paused" : "Complete"}
                  </text>
                  <Show when={current().reason}>{(reason) => <text fg={theme.text.muted}>{reason()}</text>}</Show>
                </box>
              )}
            </Show>
            <Show when={goal()?.completion}>
              {(completion) => {
                const audit = () => completionAuditStatus(completion()) ?? "pending"
                const runs = () => (completion().runs ?? []).map((item) => `${item.agent}:${item.status}`).join(", ")
                return (
                  <box>
                    <text
                      fg={statusColor(theme, audit() === "passed" ? "complete" : audit() === "blocked" || audit() === "failed" ? "paused" : "active")}
                      wrapMode="none"
                    >
                      Completion audit: {audit()} · round {completion().rounds}/{completion().maxRounds}
                    </text>
                    <Show when={runs()}>
                      <text fg={theme.text.muted} wrapMode="none">
                        {runs()}
                      </text>
                    </Show>
                  </box>
                )
              }}
            </Show>
            <Show when={commitAvailable()}>
              <text fg={theme.text.feedback.success.base}>Uncommitted changes remain. Commit changes (c).</text>
            </Show>
            <text fg={theme.text.muted}>Controls: /ulw pause|resume|clear or /goal pause|resume|clear</text>
            <Show when={confirmClear()}>
              <text fg={theme.text.feedback.warning.base}>
                Press x again to clear the orchestration and its task graph.
              </text>
            </Show>
          </box>
        </scrollbox>
      </DialogLayout>
    </Show>
  )
}
