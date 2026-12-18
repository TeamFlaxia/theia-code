/** @jsxImportSource @opentui/solid */
import { expect, test } from "bun:test"
import { testRender } from "@opentui/solid"
import type { ParentProps } from "solid-js"
import { TaskGraphDock } from "../../src/component/task-graph-dock"
import { ConfigProvider } from "../../src/config"
import type { TaskGraphController, TaskGraphError } from "../../src/context/task-graph"
import { ThemeProvider } from "../../src/context/theme"
import { TuiI18nProvider } from "../../src/i18n"
import { buildTaskGraph } from "../../src/util/task-graph"
import { emptyThemeSource } from "../fixture/fixture"
import { createTuiResolvedConfig } from "../fixture/tui-runtime"

function Providers(props: ParentProps) {
  return (
    <ConfigProvider config={createTuiResolvedConfig()}>
      <TuiI18nProvider>
        <ThemeProvider mode="dark" source={emptyThemeSource}>{props.children}</ThemeProvider>
      </TuiI18nProvider>
    </ConfigProvider>
  )
}

function controller(error: () => TaskGraphError | undefined, refresh = () => {}): TaskGraphController {
  const graph = buildTaskGraph({ messages: [] })
  return {
    enabled: () => true,
    visible: () => true,
    sessionID: () => "ses_dock_error",
    selectSession: () => {},
    clearSession: () => {},
    error,
    goal: () => graph.goal,
    graph: () => graph,
    links: () => ({}),
    setLink: async () => {},
    removeLink: async () => {},
    refresh: async () => refresh(),
  }
}

test("task graph dock surfaces plugin errors and retries on click", async () => {
  let refreshed = 0
  const app = await testRender(
    () => (
      <Providers>
        <box width={70} height={4}>
          <TaskGraphDock
            orientation="below"
            controller={controller(() => ({ kind: "plugin", message: "not found" }), () => {
              refreshed++
            })}
          />
        </box>
      </Providers>
    ),
    { width: 70, height: 4 },
  )

  try {
    app.renderer.start()
    await app.waitForFrame((frame) => frame.includes("Task graph plugin unavailable") && frame.includes("retry"))
    await app.mockMouse.click(2, 1)
    await app.waitFor(() => refreshed === 1)
  } finally {
    app.renderer.destroy()
  }
})

test("task graph dock keeps the normal empty state without errors", async () => {
  const app = await testRender(
    () => (
      <Providers>
        <box width={70} height={4}>
          <TaskGraphDock orientation="below" controller={controller(() => undefined)} />
        </box>
      </Providers>
    ),
    { width: 70, height: 4 },
  )

  try {
    app.renderer.start()
    await app.waitForFrame((frame) => frame.includes("No tasks yet"))
    expect(app.captureCharFrame()).not.toContain("Plugin unavailable")
  } finally {
    app.renderer.destroy()
  }
})
