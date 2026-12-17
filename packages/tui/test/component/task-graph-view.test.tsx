/** @jsxImportSource @opentui/solid */
import { Renderable, ScrollBoxRenderable } from "@opentui/core"
import { testRender } from "@opentui/solid"
import { expect, test } from "bun:test"
import type { SessionMessageAssistant, SessionMessageAssistantTool, SessionMessageInfo } from "@opencode/client"
import { TaskGraph } from "@opencode/schema/task-graph"
import type { TaskScheduler } from "@opencode/schema/task-scheduler"
import type { ParentProps } from "solid-js"
import { TaskGraphView, type TaskGraphVcsController } from "../../src/component/task-graph-view"
import { ConfigProvider } from "../../src/config"
import { Keymap } from "../../src/context/keymap"
import { RouteProvider } from "../../src/context/route"
import type { TaskGraphController } from "../../src/context/task-graph"
import { ThemeProvider } from "../../src/context/theme"
import { TuiI18nProvider } from "../../src/i18n"
import { DialogProvider } from "../../src/ui/dialog"
import { ToastProvider } from "../../src/ui/toast"
import { buildTaskGraph } from "../../src/util/task-graph"
import type { VcsSummary } from "../../src/util/vcs"
import { emptyThemeSource } from "../fixture/fixture"
import { TestTuiContexts } from "../fixture/tui-environment"
import { createTuiResolvedConfig } from "../fixture/tui-runtime"

const model = { id: "model", providerID: "provider" }

function assistant(id: string, content: SessionMessageAssistant["content"]): SessionMessageInfo {
  return {
    type: "assistant",
    id,
    agent: "build",
    model,
    time: { created: 1, completed: 2 },
    finish: "stop",
    content,
  } satisfies SessionMessageInfo
}

function taskwrite(tasks: TaskGraph.Task[]): SessionMessageAssistantTool {
  return {
    type: "tool",
    id: "tool-taskwrite",
    name: "taskwrite",
    time: { created: 0, completed: 1 },
    state: {
      status: "completed",
      input: {
        tasks: tasks.map((task) => {
          const { dependsOn, paths, ...rest } = task
          return {
            ...rest,
            dependsOn: [...dependsOn],
            ...(paths === undefined ? {} : { paths: [...paths] }),
          }
        }),
      },
      content: [{ type: "text", text: "ok" }],
    },
  }
}

function dataset() {
  const messages = [
    assistant("msg_1", [
      taskwrite([
        { id: "design", title: "Design the graph", status: "done", dependsOn: [] },
        { id: "build", title: "Build the view", status: "active", dependsOn: ["design"] },
        { id: "verify", title: "Verify on CI", status: "blocked", dependsOn: ["build"], reason: "needs a release tag" },
      ]),
      {
        type: "tool",
        id: "tool-1",
        name: "read",
        time: { created: 2, completed: 3 },
        state: {
          status: "completed",
          input: { path: "src/component/task-graph-view.tsx" },
          content: [{ type: "text", text: "ok" }],
        },
      },
    ]),
  ] satisfies SessionMessageInfo[]
  return buildTaskGraph({ messages, running: true })
}

function controller(graph = dataset()): TaskGraphController {
  return {
    enabled: () => true,
    visible: () => true,
    sessionID: () => "ses_task_graph",
    selectSession: () => {},
    clearSession: () => {},
    goal: () => graph.goal,
    graph: () => graph,
    links: () => ({}),
    setLink: async () => {},
    removeLink: async () => {},
    refresh: async () => {},
  }
}

const jjSummary: VcsSummary = {
  kind: "jj",
  label: "main",
  detail: "clean",
  change: "head",
  dirty: 0,
  conflict: false,
  files: [],
}

const jjVcsStub: TaskGraphVcsController = {
  summary: () => jjSummary,
  resolveLinks: async () => ({}),
  newTaskChange: async () => "newchange",
  describeTask: async () => true,
  bookmarkTask: async () => true,
  editTask: async () => true,
  squashTask: async () => true,
  abandonTask: async () => true,
  isAncestor: async () => true,
}

const vcsStub: TaskGraphVcsController = {
  summary: () => undefined,
  resolveLinks: async () => ({}),
  newTaskChange: async () => undefined,
  describeTask: async () => false,
  bookmarkTask: async () => false,
  editTask: async () => false,
  squashTask: async () => false,
  abandonTask: async () => false,
  isAncestor: async () => false,
}

function findScrollBoxes(node: Renderable): ScrollBoxRenderable[] {
  return [...(node instanceof ScrollBoxRenderable ? [node] : []), ...node.getChildren().flatMap(findScrollBoxes)]
}

function Providers(props: ParentProps) {
  return (
    <TestTuiContexts>
      <ConfigProvider config={createTuiResolvedConfig()}>
        <TuiI18nProvider>
          <Keymap.Provider>
            <ThemeProvider mode="dark" source={emptyThemeSource}>
              <ToastProvider>
                <DialogProvider>
                  <RouteProvider>{props.children}</RouteProvider>
                </DialogProvider>
              </ToastProvider>
            </ThemeProvider>
          </Keymap.Provider>
        </TuiI18nProvider>
      </ConfigProvider>
    </TestTuiContexts>
  )
}

test("renders tasks, dependencies, and the selected detail", async () => {
  const app = await testRender(
    () => (
      <Providers>
        <TaskGraphView controller={controller()} vcs={vcsStub} onClose={() => {}} />
      </Providers>
    ),
    { width: 110, height: 30, kittyKeyboard: true },
  )

  try {
    app.renderer.start()
    await app.waitForFrame(
      (frame) =>
        frame.includes("Task graph") &&
        frame.includes("Design the graph") &&
        frame.includes("Build the view") &&
        frame.includes("Verify on CI"),
    )
    const frame = app.captureCharFrame()
    expect(frame).toContain("1/3 done")
    expect(frame).toContain("1 running")
    expect(frame).toContain("Details")
    expect(frame).toContain("Design the graph")
  } finally {
    app.renderer.destroy()
  }
})

test("keeps the selected node in view and shows its details", async () => {
  const app = await testRender(
    () => (
      <Providers>
        <TaskGraphView controller={controller()} vcs={vcsStub} onClose={() => {}} />
      </Providers>
    ),
    { width: 110, height: 30, kittyKeyboard: true },
  )

  try {
    app.renderer.start()
    await app.waitForFrame((frame) => frame.includes("Design the graph"))
    app.mockInput.pressArrow("down")
    await app.waitForFrame((frame) => frame.includes("Build the view") && frame.includes("running"))
    app.mockInput.pressArrow("down")
    await app.waitForFrame((frame) => frame.includes("needs a release tag") && frame.includes("blocked"))
  } finally {
    app.renderer.destroy()
  }
})

test("selects a task by clicking its chart node", async () => {
  const app = await testRender(
    () => (
      <Providers>
        <TaskGraphView controller={controller()} vcs={vcsStub} onClose={() => {}} />
      </Providers>
    ),
    { width: 110, height: 30, kittyKeyboard: true },
  )

  try {
    app.renderer.start()
    await app.waitForFrame((frame) => frame.includes("Ready to start") && frame.includes("Verify on CI"))
    const rows = app.captureCharFrame().split("\n")
    const row = rows.findIndex((line) => line.includes("Verify on CI"))
    const column = rows[row]!.indexOf("Verify on CI")
    await app.mockMouse.click(column, row)
    await app.waitForFrame((frame) => frame.includes("needs a release tag") && frame.includes("blocked"))
  } finally {
    app.renderer.destroy()
  }
})

test("draws vertical scrollbars only", async () => {
  const app = await testRender(
    () => (
      <Providers>
        <TaskGraphView controller={controller()} vcs={vcsStub} onClose={() => {}} />
      </Providers>
    ),
    { width: 110, height: 30, kittyKeyboard: true },
  )

  try {
    app.renderer.start()
    await app.waitForFrame((frame) => frame.includes("Task graph"))
    const scrolls = findScrollBoxes(app.renderer.root)
    expect(scrolls.length).toBeGreaterThan(0)
    for (const scroll of scrolls) {
      expect(scroll.horizontalScrollBar.visible).toBe(false)
      expect(scroll.verticalScrollBar.visible).toBe(true)
    }
  } finally {
    app.renderer.destroy()
  }
})

test("uses the full width and hides the details pane on a narrow terminal", async () => {
  const app = await testRender(
    () => (
      <Providers>
        <TaskGraphView controller={controller()} vcs={vcsStub} onClose={() => {}} />
      </Providers>
    ),
    { width: 70, height: 24, kittyKeyboard: true },
  )

  try {
    app.renderer.start()
    await app.waitForFrame((frame) => frame.includes("Design the graph") && frame.includes("Build the view"))
    const frame = app.captureCharFrame()
    expect(frame).not.toContain("Details")
    expect(frame).toContain("1/3 done")
  } finally {
    app.renderer.destroy()
  }
})

test("resizes the details pane from the divider", async () => {
  const app = await testRender(
    () => (
      <Providers>
        <TaskGraphView controller={controller()} vcs={vcsStub} onClose={() => {}} />
      </Providers>
    ),
    { width: 110, height: 30, kittyKeyboard: true },
  )

  try {
    app.renderer.start()
    const before = () =>
      app
        .captureCharFrame()
        .split("\n")
        .find((row) => row.includes("Details"))
    await app.waitForFrame((frame) => frame.includes("Details") && frame.includes("Design the graph"))
    const divider = before()!.indexOf("Details")

    await app.mockMouse.pressDown(71, 10)
    await app.mockMouse.moveTo(61, 10)
    await app.mockMouse.release(61, 10)
    await app.waitForFrame((frame) => {
      const row = frame.split("\n").find((line) => line.includes("Details"))
      return row !== undefined && row.indexOf("Details") < divider
    })

    expect(before()!.indexOf("Details")).toBeLessThan(divider)
  } finally {
    app.renderer.destroy()
  }
})

test("fits the details pane inside a narrower view", async () => {
  const app = await testRender(
    () => (
      <Providers>
        <box width="100%" height="100%" flexDirection="row">
          <box width={20} flexShrink={0}>
            <text>RAIL</text>
          </box>
          <box id="task-graph-host" flexGrow={1} minWidth={0}>
            <TaskGraphView controller={controller()} vcs={vcsStub} onClose={() => {}} />
          </box>
        </box>
      </Providers>
    ),
    { width: 110, height: 30, kittyKeyboard: true },
  )

  try {
    app.renderer.start()
    await app.waitForFrame((frame) => frame.includes("Details") && frame.includes("Design the graph"))
    const host = app.renderer.root.findDescendantById("task-graph-host")!
    const details = app.renderer.root.findDescendantById("task-graph-details")!

    expect(details.width).toBe(30)
    expect(details.x + details.width).toBeLessThanOrEqual(host.x + host.width)
  } finally {
    app.renderer.destroy()
  }
})

test("wraps long details instead of overflowing the pane", async () => {
  const reason = "R".repeat(90)
  const graph = buildTaskGraph({
    messages: [
      assistant("msg_1", [
        taskwrite([{ id: "blocked", title: "Blocked task", status: "blocked", dependsOn: [], reason }]),
      ]),
    ],
    running: true,
  })
  const app = await testRender(
    () => (
      <Providers>
        <TaskGraphView controller={controller(graph)} vcs={vcsStub} onClose={() => {}} />
      </Providers>
    ),
    { width: 110, height: 30, kittyKeyboard: true },
  )

  try {
    app.renderer.start()
    await app.waitForFrame((frame) => frame.includes("Details") && frame.includes("Blocked task"))
    const frame = app.captureCharFrame()

    expect(frame).toContain("Reason")
    expect(frame).toContain(reason.slice(0, 10))
    expect(frame.split("\n").some((line) => line.includes(reason))).toBe(false)
  } finally {
    app.renderer.destroy()
  }
})

test("shows a linked jj change in the task row and details", async () => {
  const graph = buildTaskGraph({
    messages: [
      assistant("msg_1", [
        taskwrite([
          { id: "design", title: "Design the graph", status: "done", dependsOn: [] },
          { id: "build", title: "Build the view", status: "pending", dependsOn: ["design"] },
        ]),
      ]),
    ],
    vcsLinks: {
      design: {
        change: "znnsty",
        commit: "8f3a1c2",
        bookmarks: ["task/design"],
        description: "task(design): Design the graph",
        empty: false,
        conflict: true,
        immutable: false,
        parents: ["qpq"],
      },
    },
    vcsHead: "znnsty",
  })
  const app = await testRender(
    () => (
      <Providers>
        <TaskGraphView controller={controller(graph)} vcs={vcsStub} onClose={() => {}} />
      </Providers>
    ),
    { width: 110, height: 30, kittyKeyboard: true },
  )

  try {
    app.renderer.start()
    await app.waitForFrame(
      (frame) =>
        frame.includes("task/de") &&
        frame.includes("Design the graph") &&
        frame.includes("Ready to start") &&
        frame.includes("!"),
    )
    const frame = app.captureCharFrame()
    expect(frame).toContain("!")
    expect(frame).toContain("conflict")
    expect(frame).toContain("znnsty")
  } finally {
    app.renderer.destroy()
  }
})

test("opens the jj task action menu", async () => {
  const app = await testRender(
    () => (
      <Providers>
        <TaskGraphView controller={controller()} vcs={jjVcsStub} onClose={() => {}} />
      </Providers>
    ),
    { width: 110, height: 30, kittyKeyboard: true },
  )

  try {
    app.renderer.start()
    await app.waitForFrame((frame) => frame.includes("Design the graph"))
    app.mockInput.pressKey(" ")
    await app.waitForFrame((frame) => frame.includes("Task actions") && frame.includes("New change"))
    app.mockInput.pressEnter()
    await app.waitForFrame((frame) => frame.includes("New jj change for task"))
  } finally {
    app.renderer.destroy()
  }
})

test("creates a change and links the selected task", async () => {
  const calls: string[] = []
  const base = controller()
  const linked: TaskGraphController = {
    ...base,
    setLink: async (taskID) => {
      calls.push(`link:${taskID}`)
    },
  }
  const vcs: TaskGraphVcsController = {
    ...jjVcsStub,
    newTaskChange: async (message) => {
      calls.push(`new:${message}`)
      return "newchange"
    },
    bookmarkTask: async (ref, bookmark) => {
      calls.push(`bookmark:${ref}:${bookmark}`)
      return true
    },
  }
  const app = await testRender(
    () => (
      <Providers>
        <TaskGraphView controller={linked} vcs={vcs} onClose={() => {}} />
      </Providers>
    ),
    { width: 110, height: 30, kittyKeyboard: true },
  )

  try {
    app.renderer.start()
    await app.waitForFrame((frame) => frame.includes("Design the graph"))
    app.mockInput.pressKey(" ")
    await app.waitForFrame((frame) => frame.includes("Task actions"))
    app.mockInput.pressEnter()
    await app.waitForFrame((frame) => frame.includes("New jj change for task"))
    app.mockInput.pressEnter()
    await app.waitFor(() => calls.length === 3)
    expect(calls).toEqual(["new:task(design): Design the graph", "bookmark:newchange:task/design", "link:design"])
  } finally {
    app.renderer.destroy()
  }
})

function workspaceGraph(options: {
  readonly state: TaskScheduler.WorkspaceState
  readonly kind?: TaskScheduler.WorkspaceKind
  readonly merge?: TaskGraph.MergeMode
  readonly workspace?: Partial<TaskScheduler.Workspace>
  readonly integration?: TaskScheduler.Integration
}) {
  const taskID = "build"
  return buildTaskGraph({
    messages: [
      assistant("msg_1", [
        taskwrite([
          {
            id: taskID,
            title: "Build",
            status: "done",
            dependsOn: [],
            ...(options.merge === undefined ? {} : { merge: options.merge }),
          },
        ]),
      ]),
    ],
    scheduler: {
      tasks: [
        {
          id: taskID,
          title: "Build",
          status: "done",
          dependsOn: [],
          attempts: 1,
          ...(options.merge === undefined ? {} : { merge: options.merge }),
          workspace: {
            kind: options.kind ?? "git-worktree",
            state: options.state,
            path: "/workspace/task-build",
            createdAt: 1,
            updatedAt: 2,
            ...options.workspace,
          },
        },
      ],
      ...(options.integration === undefined ? {} : { integration: options.integration }),
      updatedAt: 2,
    },
  })
}

test("renders declared task metadata in the details pane on wide terminals", async () => {
  const graph = buildTaskGraph({
    messages: [
      assistant("msg_1", [
        taskwrite([
          {
            id: "build",
            title: "Build",
            status: "active",
            dependsOn: [],
            isolation: "worktree",
            merge: "auto",
            bookmark: "task/build",
            change: "znnsty",
          },
        ]),
      ]),
    ],
    running: true,
  })
  const app = await testRender(
    () => (
      <Providers>
        <TaskGraphView controller={controller(graph)} vcs={vcsStub} onClose={() => {}} />
      </Providers>
    ),
    { width: 110, height: 30, kittyKeyboard: true },
  )

  try {
    app.renderer.start()
    await app.waitForFrame(
      (frame) =>
        frame.includes("Metadata") &&
        frame.includes("Isolation") &&
        frame.includes("worktree") &&
        frame.includes("Merge") &&
        frame.includes("auto") &&
        frame.includes("task/build") &&
        frame.includes("znnsty"),
    )
  } finally {
    app.renderer.destroy()
  }
})

test("renders legacy tasks without metadata in a narrow terminal", async () => {
  const app = await testRender(
    () => (
      <Providers>
        <TaskGraphView controller={controller()} vcs={vcsStub} onClose={() => {}} />
      </Providers>
    ),
    { width: 70, height: 24, kittyKeyboard: true },
  )

  try {
    app.renderer.start()
    await app.waitForFrame((frame) => frame.includes("Design the graph") && frame.includes("Build the view"))
    const frame = app.captureCharFrame()
    expect(frame).not.toContain("Details")
    expect(frame).not.toContain("Metadata")
    expect(frame).not.toContain("Workspace")
  } finally {
    app.renderer.destroy()
  }
})

test("omits workspace and metadata sections for tasks without scheduler state", async () => {
  const app = await testRender(
    () => (
      <Providers>
        <TaskGraphView controller={controller()} vcs={vcsStub} onClose={() => {}} />
      </Providers>
    ),
    { width: 110, height: 30, kittyKeyboard: true },
  )

  try {
    app.renderer.start()
    await app.waitForFrame((frame) => frame.includes("Details") && frame.includes("Design the graph"))
    const frame = app.captureCharFrame()
    expect(frame).not.toContain("Workspace")
    expect(frame).not.toContain("Metadata")
    expect(frame).not.toContain("Isolation")
  } finally {
    app.renderer.destroy()
  }
})

test("shows an active task workspace with kind, branch, and bounded path", async () => {
  const longPath = `/workspace/${"nested/".repeat(20)}task-build`
  const graph = workspaceGraph({
    state: "active",
    workspace: { branch: "task/build", path: longPath },
  })
  const app = await testRender(
    () => (
      <Providers>
        <TaskGraphView controller={controller(graph)} vcs={vcsStub} onClose={() => {}} />
      </Providers>
    ),
    { width: 110, height: 30, kittyKeyboard: true },
  )

  try {
    app.renderer.start()
    await app.waitForFrame(
      (frame) =>
        frame.includes("Workspace") &&
        frame.includes("active") &&
        frame.includes("git-worktree") &&
        frame.includes("task/b") &&
        frame.includes("…"),
    )
    expect(app.captureCharFrame()).not.toContain(longPath)
  } finally {
    app.renderer.destroy()
  }
})

test("shows a verified workspace awaiting manual integration", async () => {
  const graph = workspaceGraph({
    state: "verified",
    merge: "manual",
    workspace: { reason: "Awaiting manual integration", branch: "task/build" },
    integration: { status: "pending", attempts: 1 },
  })
  const app = await testRender(
    () => (
      <Providers>
        <TaskGraphView controller={controller(graph)} vcs={vcsStub} onClose={() => {}} />
      </Providers>
    ),
    { width: 110, height: 30, kittyKeyboard: true },
  )

  try {
    app.renderer.start()
    await app.waitForFrame(
      (frame) =>
        frame.includes("Workspace") &&
        frame.includes("verified") &&
        frame.includes("Awaiting manual integration") &&
        frame.includes("Integration") &&
        frame.includes("pending (manual)"),
    )
  } finally {
    app.renderer.destroy()
  }
})

test("shows an integrated workspace", async () => {
  const graph = workspaceGraph({
    state: "integrated",
    kind: "jj-workspace",
    workspace: { bookmark: "task/build", change: "znnsty", integratedAt: 3 },
  })
  const app = await testRender(
    () => (
      <Providers>
        <TaskGraphView controller={controller(graph)} vcs={vcsStub} onClose={() => {}} />
      </Providers>
    ),
    { width: 110, height: 30, kittyKeyboard: true },
  )

  try {
    app.renderer.start()
    await app.waitForFrame(
      (frame) =>
        frame.includes("Workspace") &&
        frame.includes("integrated") &&
        frame.includes("jj-workspace") &&
        frame.includes("Bookmark") &&
        frame.includes("Change") &&
        frame.includes("task/build") &&
        frame.includes("znnsty"),
    )
  } finally {
    app.renderer.destroy()
  }
})

test("shows a conflicted workspace with a conflict reason and files summary", async () => {
  const graph = workspaceGraph({
    state: "conflict",
    merge: "auto",
    workspace: {
      reason: "merge conflict in derived tree",
      conflictFiles: ["src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts", "src/e.ts"],
    },
  })
  const app = await testRender(
    () => (
      <Providers>
        <TaskGraphView controller={controller(graph)} vcs={vcsStub} onClose={() => {}} />
      </Providers>
    ),
    { width: 110, height: 30, kittyKeyboard: true },
  )

  try {
    app.renderer.start()
    await app.waitForFrame(
      (frame) =>
        frame.includes("Workspace") &&
        frame.includes("conflict") &&
        frame.includes("merge conflict") &&
        frame.includes("src/a.ts") &&
        frame.includes("+2"),
    )
    const lines = app.captureCharFrame().split("\n")
    const title = lines.find((line) => line.includes("Details"))!
    const start = Math.max(0, title.indexOf("Details") - 2)
    const details = lines
      .map((line) => line.slice(start))
      .join("\n")
      .replace(/[│┌┐└┘─█\s]/g, "")
    expect(details).toContain("src/a.ts,src/b.ts,src/c.ts+2more")
  } finally {
    app.renderer.destroy()
  }
})

function executionGraph(execution: TaskScheduler.Execution | undefined, declared: Partial<TaskGraph.Task> = {}) {
  const task: TaskGraph.Task = { id: "build", title: "Build", status: "active", dependsOn: [], ...declared }
  return buildTaskGraph({
    messages: [assistant("msg_1", [taskwrite([task])])],
    running: true,
    scheduler: {
      tasks: [
        {
          id: task.id,
          title: task.title,
          status: task.status,
          dependsOn: [...task.dependsOn],
          attempts: 1,
          ...(execution === undefined ? {} : { execution }),
        },
      ],
      updatedAt: 2,
    },
  })
}

test("shows selected model and primary selection metadata in the execution section", async () => {
  const graph = executionGraph({
    agent: "builder",
    model: "provider/first#high",
    provider: "provider",
    profile: "fast",
    selection: "primary",
    modelReason: "Picked the capable candidate",
  })
  const app = await testRender(
    () => (
      <Providers>
        <TaskGraphView controller={controller(graph)} vcs={vcsStub} onClose={() => {}} />
      </Providers>
    ),
    { width: 110, height: 50, kittyKeyboard: true },
  )

  try {
    app.renderer.start()
    await app.waitForFrame(
      (frame) =>
        frame.includes("Execution") &&
        frame.includes("Selection") &&
        frame.includes("primary") &&
        frame.includes("Picked the capable candidate") &&
        frame.includes("provider/first#high") &&
        frame.includes("builder") &&
        frame.includes("fast") &&
        frame.includes("provider"),
    )
  } finally {
    app.renderer.destroy()
  }
})

test("shows fallback selection and fallbackFrom metadata", async () => {
  const graph = executionGraph({
    agent: "builder",
    model: "provider/second",
    selection: "fallback",
    fallbackFrom: "provider/first#high",
  })
  const app = await testRender(
    () => (
      <Providers>
        <TaskGraphView controller={controller(graph)} vcs={vcsStub} onClose={() => {}} />
      </Providers>
    ),
    { width: 110, height: 50, kittyKeyboard: true },
  )

  try {
    app.renderer.start()
    await app.waitForFrame(
      (frame) =>
        frame.includes("Fallback from") &&
        frame.includes("provider/first#high") &&
        frame.includes("provider/second") &&
        frame.includes("fallback"),
    )
  } finally {
    app.renderer.destroy()
  }
})

test("shows declared agent and model metadata when no execution is running", async () => {
  const graph = executionGraph(undefined, {
    agent: "builder",
    model: "provider/model#high",
    profile: "fast",
    tier: "small",
  })
  const app = await testRender(
    () => (
      <Providers>
        <TaskGraphView controller={controller(graph)} vcs={vcsStub} onClose={() => {}} />
      </Providers>
    ),
    { width: 110, height: 50, kittyKeyboard: true },
  )

  try {
    app.renderer.start()
    await app.waitForFrame(
      (frame) =>
        frame.includes("Metadata") &&
        frame.includes("Agent") &&
        frame.includes("builder") &&
        frame.includes("Model") &&
        frame.includes("provider/model#high") &&
        frame.includes("Profile") &&
        frame.includes("fast") &&
        frame.includes("Tier") &&
        frame.includes("small"),
    )
    expect(app.captureCharFrame()).not.toContain("Selection")
  } finally {
    app.renderer.destroy()
  }
})

test("hides execution selection metadata on a narrow terminal", async () => {
  const graph = executionGraph({
    agent: "builder",
    model: "provider/first",
    selection: "ordered",
    modelReason: "First available candidate",
  })
  const app = await testRender(
    () => (
      <Providers>
        <TaskGraphView controller={controller(graph)} vcs={vcsStub} onClose={() => {}} />
      </Providers>
    ),
    { width: 70, height: 24, kittyKeyboard: true },
  )

  try {
    app.renderer.start()
    await app.waitForFrame((frame) => frame.includes("Build"))
    const frame = app.captureCharFrame()
    expect(frame).not.toContain("Selection")
    expect(frame).not.toContain("First available candidate")
  } finally {
    app.renderer.destroy()
  }
})
