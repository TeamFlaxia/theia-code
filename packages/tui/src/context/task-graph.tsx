import { Goal } from "@opencode/schema/goal"
import { TaskGraph } from "@opencode/schema/task-graph"
import { TaskRun } from "@opencode/schema/task-run"
import { TaskLink } from "@opencode/schema/task-link"
import { TaskScheduler } from "@opencode/schema/task-scheduler"
import { createEffect, createMemo, createSignal, on, onCleanup } from "solid-js"
import { useConfig } from "../config"
import {
  buildTaskGraph,
  taskGraphDeclaredAt,
  type SessionSummary,
  type TaskGraphModel,
} from "../util/task-graph"
import type { VcsLinkInfo, VcsLinkRef } from "../util/vcs"
import { errorMessage } from "../util/error"
import { useClient } from "./client"
import { useData } from "./data"
import { createSimpleContext } from "./helper"
import { useRoute } from "./route"
import { useSessionTabs } from "./session-tabs"
import { useVcs } from "./vcs"

/**
 * The Task graph view is derived from the session's durable messages plus the goal plugin's state. The declared graph
 * comes from the latest `taskwrite` call, so it needs no second source of truth and updates with the transcript.
 */
export type TaskGraphError = {
  kind: "plugin" | "refresh"
  message: string
}

export type TaskGraphController = {
  readonly enabled: () => boolean
  readonly visible: () => boolean
  readonly sessionID: () => string | undefined
  readonly sessionLabel?: () => string | undefined
  readonly error?: () => TaskGraphError | undefined
  readonly selectSession: (sessionID: string) => void
  readonly clearSession: () => void
  readonly switchableSessions?: () => Array<{
    id: string
    title?: string
    directory: string
    running: boolean
  }>
  readonly goal: () => Goal.State | undefined
  readonly run?: () => TaskRun.State | undefined
  readonly scheduler?: () => TaskScheduler.State | undefined
  readonly graph: () => TaskGraphModel
  readonly links: () => Readonly<Record<string, TaskLink.Link>>
  readonly setLink: (taskID: string, link: TaskLink.Link) => Promise<void>
  readonly removeLink: (taskID: string) => Promise<void>
  readonly refresh: () => Promise<void>
}

export const { use: useTaskGraph, provider: TaskGraphProvider } = createSimpleContext({
  name: "TaskGraph",
  init: () => {
    const config = useConfig()
    const client = useClient()
    const data = useData()
    const route = useRoute()
    const sessionTabs = useSessionTabs()
    const vcs = useVcs()
    const rpc = client.api.rpc(Goal.Definition)
    const runRpc = client.api.rpc(TaskRun.Definition)
    const linkRpc = client.api.rpc(TaskLink.Definition)
    const schedulerRpc = client.api.rpc(TaskScheduler.Definition)
    const [goal, setGoal] = createSignal<Goal.State>()
    const [run, setRun] = createSignal<TaskRun.State>()
    const [scheduler, setScheduler] = createSignal<TaskScheduler.State>()
    const [links, setLinks] = createSignal<Record<string, TaskLink.Link>>({})
    const [vcsLinks, setVcsLinks] = createSignal<Record<string, VcsLinkInfo>>({})
    const [goalError, setGoalError] = createSignal<string>()
    const [schedulerError, setSchedulerError] = createSignal<string>()
    const [linksError, setLinksError] = createSignal<string>()
    const [refreshError, setRefreshError] = createSignal<string>()
    const enabled = () => config.data.experimental?.["task-graph-dock"] === true
    const [selectedSession, setSelectedSession] = createSignal<string>()
    const derivedSessionID = createMemo(() => {
      if (route.data.type === "session") return route.data.sessionID
      return sessionTabs.current()
    })
    const sessionID = createMemo(() => selectedSession() ?? derivedSessionID())
    const sessionLabel = () => {
      const id = sessionID()
      if (!id) return undefined
      return data.session.get(id)?.title ?? id
    }
    // Following a navigation restores the graph to the tab the user moved to.
    createEffect(on(derivedSessionID, () => setSelectedSession(undefined)))
    const openTabSessionIDs = createMemo(
      () => new Set(sessionTabs.enabled() ? sessionTabs.tabs().map((tab) => tab.sessionID) : []),
    )
    const isRunningSession = (session: { id: string; time: { busy?: number; idle?: number } }) =>
      data.session.status(session.id) === "running" ||
      (session.time.busy !== undefined && (session.time.idle === undefined || session.time.busy > session.time.idle))
    const switchableSessions = () =>
      data.session.list().flatMap((session) => {
        if (session.parentID !== undefined) return []
        const running = isRunningSession(session)
        if (!running && !openTabSessionIDs().has(data.session.root(session.id))) return []
        return [{ id: session.id, title: session.title, directory: session.location.directory, running }]
      })

    // A change that arrives while a fetch is in flight is newer than its reply, so each change or fetch takes a turn.
    let turn = 0
    const load = (id: string) => {
      const current = ++turn
      const directory = data.session.get(id)?.location.directory
      // A server without the goal plugin answers with an error, and the view shows no goal.
      void rpc.get({ sessionID: id }, directory ? { location: { directory } } : undefined).then(
        (next) => {
          if (current !== turn || sessionID() !== id) return
          setGoal(next ?? undefined)
          setGoalError(undefined)
        },
        (error) => {
          if (current !== turn || sessionID() !== id) return
          setGoal(undefined)
          setGoalError(errorMessage(error))
        },
      )
    }
    let runTurn = 0
    const loadRun = (id: string) => {
      const current = ++runTurn
      const directory = data.session.get(id)?.location.directory
      void runRpc.get({ sessionID: id }, directory ? { location: { directory } } : undefined).then(
        (next) => {
          if (current !== runTurn || sessionID() !== id) return
          setRun(next ?? undefined)
        },
        () => {
          if (current !== runTurn || sessionID() !== id) return
          setRun(undefined)
        },
      )
    }
    let schedulerTurn = 0
    const loadScheduler = (id: string) => {
      const current = ++schedulerTurn
      const directory = data.session.get(id)?.location.directory
      // A server without the scheduler plugin or its flag answers with an error, and workspace state stays hidden.
      void schedulerRpc.get({ sessionID: id }, directory ? { location: { directory } } : undefined).then(
        (next) => {
          if (current !== schedulerTurn || sessionID() !== id) return
          setScheduler(next ?? undefined)
          setSchedulerError(undefined)
        },
        (error) => {
          if (current !== schedulerTurn || sessionID() !== id) return
          setScheduler(undefined)
          setSchedulerError(errorMessage(error))
        },
      )
    }
    let schedulerRefresh: ReturnType<typeof setTimeout> | undefined
    const queueSchedulerLoad = (id: string) => {
      if (schedulerRefresh !== undefined) return
      schedulerRefresh = setTimeout(() => {
        schedulerRefresh = undefined
        if (sessionID() === id) loadScheduler(id)
      }, 16)
    }
    onCleanup(() => {
      if (schedulerRefresh !== undefined) clearTimeout(schedulerRefresh)
    })
    onCleanup(
      rpc.events.on("changed", (event) => {
        if (event.data.sessionID !== sessionID()) return
        turn++
        setGoal(event.data.goal ?? undefined)
        queueSchedulerLoad(event.data.sessionID)
      }),
    )
    onCleanup(
      runRpc.events.on("changed", (event) => {
        if (event.data.sessionID !== sessionID()) return
        runTurn++
        setRun(event.data.run ?? undefined)
      }),
    )
    onCleanup(
      schedulerRpc.events.on("changed", (event) => {
        if (event.data.sessionID !== sessionID()) return
        schedulerTurn++
        setScheduler(event.data.state ?? undefined)
      }),
    )
    onCleanup(
      data.on("server.connected", () => {
        const id = sessionID()
        if (id) {
          load(id)
          loadRun(id)
          loadScheduler(id)
        }
      }),
    )
    let linkTurn = 0
    const loadLinks = (id: string) => {
      const current = ++linkTurn
      const directory = data.session.get(id)?.location.directory
      // A server without the tasklinks plugin answers with an error; links stay empty.
      void linkRpc.get({ sessionID: id }, directory ? { location: { directory } } : undefined).then(
        (next) => {
          if (current !== linkTurn || sessionID() !== id) return
          setLinks(next?.links ?? {})
          setLinksError(undefined)
        },
        (error) => {
          if (current !== linkTurn || sessionID() !== id) return
          setLinks({})
          setLinksError(errorMessage(error))
        },
      )
    }
    onCleanup(
      linkRpc.events.on("changed", (event) => {
        if (event.data.sessionID !== sessionID()) return
        linkTurn++
        setLinks(event.data.state.links)
      }),
    )
    onCleanup(
      data.on("server.connected", () => {
        const id = sessionID()
        if (id) loadLinks(id)
      }),
    )
    createEffect(
      on(sessionID, (id) => {
        setGoal(undefined)
        setScheduler(undefined)
        setLinks({})
        setVcsLinks({})
        setGoalError(undefined)
        setSchedulerError(undefined)
        setLinksError(undefined)
        setRefreshError(undefined)
        if (id) {
          load(id)
          loadScheduler(id)
          loadLinks(id)
        }
      }),
    )

    const declared = createMemo(() => {
      const id = sessionID()
      return id ? TaskGraph.latest(data.session.message.list(id)) : []
    })
    const refs = createMemo<VcsLinkRef[]>(() =>
      declared().flatMap((task) => {
        const stored = links()[task.id]
        const bookmark = stored?.bookmark ?? task.bookmark ?? (stored?.change || task.change ? undefined : `task/${task.id}`)
        const change = stored?.change ?? task.change
        return bookmark || change ? [{ key: task.id, bookmark, change }] : []
      }),
    )
    const head = createMemo(() => vcs.summary()?.change)
    createEffect(() => {
      const current = refs()
      const summary = vcs.summary()
      if (!enabled() || !summary || current.length === 0) {
        setVcsLinks({})
        return
      }
      let cancelled = false
      onCleanup(() => (cancelled = true))
      void vcs.resolveLinks(current).then(
        (next) => {
          if (!cancelled) setVcsLinks(next)
        },
        () => {
          if (!cancelled) setVcsLinks({})
        },
      )
    })

    const sessions = createMemo<SessionSummary[]>(() => {
      const id = sessionID()
      if (!id) return []
      return data.session
        .family(id)
        .filter((child) => child !== id && data.session.get(child)?.parentID === id)
        .map((child) => {
          const info = data.session.get(child)
          return {
            id: child,
            title: info?.title,
            parentID: info?.parentID,
            status: data.session.status(child) === "running" ? "running" : "idle",
            waiting:
              (data.session.permission.list(child)?.length ?? 0) > 0 ||
              (data.session.form.list(child)?.length ?? 0) > 0,
          }
        })
    })
    const waiting = createMemo(() => {
      const id = sessionID()
      if (!id) return false
      return (
        (data.session.permission.list(id)?.length ?? 0) > 0 ||
        (data.session.form.list(id)?.length ?? 0) > 0
      )
    })
    const graph = createMemo(() => {
      const id = sessionID()
      if (!id || !enabled()) return buildTaskGraph({ messages: [] })
      const messages = data.session.message.list(id)
      return buildTaskGraph({
        messages,
        goal: goal(),
        run: run(),
        scheduler: scheduler(),
        sessions: sessions(),
        running: data.session.status(id) === "running",
        waiting: waiting(),
        links: links(),
        vcsLinks: vcsLinks(),
        vcsHead: head(),
        declaredAt: taskGraphDeclaredAt(messages),
      })
    })
    // The dock is resident while the experiment is enabled, including before the session
    // declares tasks, so it stays a stable entry point to the graph.
    const visible = () => enabled()

    const refresh = async () => {
      if (!enabled()) return
      const id = sessionID()
      if (!id) return
      setRefreshError(undefined)
      load(id)
      loadRun(id)
      loadScheduler(id)
      loadLinks(id)
      const failures = await Promise.all([
        data.session.sync(id, { children: true }).then(
          () => undefined,
          (error) => errorMessage(error),
        ),
        data.session.message.sync(id).then(
          () => undefined,
          (error) => errorMessage(error),
        ),
      ])
      const messages = failures.filter((message): message is string => Boolean(message))
      if (messages.length > 0) setRefreshError([...new Set(messages)].join(" · "))
      const current = refs()
      if (current.length > 0) {
        await vcs.resolveLinks(current).then(
          (next) => {
            if (sessionID() === id) setVcsLinks(next)
          },
          (error) => {
            if (sessionID() === id) setRefreshError(errorMessage(error))
          },
        )
      }
    }

    const linkOptions = (id: string) => {
      const directory = data.session.get(id)?.location.directory
      return directory ? { location: { directory } } : undefined
    }
    const setLink = async (taskID: string, link: TaskLink.Link) => {
      const id = sessionID()
      if (!id) return
      setRefreshError(undefined)
      const next = await linkRpc.set({ sessionID: id, taskID, link }, linkOptions(id)).catch((error: unknown) => {
        setRefreshError(errorMessage(error))
        return undefined
      })
      if (next && sessionID() === id) setLinks(next.links)
    }
    const removeLink = async (taskID: string) => {
      const id = sessionID()
      if (!id) return
      setRefreshError(undefined)
      const next = await linkRpc.remove({ sessionID: id, taskID }, linkOptions(id)).catch((error: unknown) => {
        setRefreshError(errorMessage(error))
        return undefined
      })
      if (next && sessionID() === id) setLinks(next.links)
    }

    const error = createMemo<TaskGraphError | undefined>(() => {
      const refresh = refreshError()
      if (refresh) return { kind: "refresh", message: refresh }
      const plugin = goalError() ?? schedulerError() ?? linksError()
      if (plugin) return { kind: "plugin", message: plugin }
      return undefined
    })

    return {
      enabled,
      visible,
      sessionID,
      sessionLabel,
      error,
      selectSession: (id: string) => setSelectedSession(id),
      clearSession: () => setSelectedSession(undefined),
      switchableSessions,
      goal,
      run,
      scheduler,
      graph,
      links,
      setLink,
      removeLink,
      refresh,
    }
  },
})
