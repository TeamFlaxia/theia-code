/** @jsxImportSource @opentui/solid */
import { expect, test } from "bun:test"
import { InputRenderable } from "@opentui/core"
import { testRender } from "@opentui/solid"
import { onMount } from "solid-js"
import { ConfigProvider } from "../../src/config"
import { ClientProvider } from "../../src/context/client"
import { DataProvider } from "../../src/context/data"
import { Keymap } from "../../src/context/keymap"
import { LocationProvider } from "../../src/context/location"
import { RouteProvider, useRoute } from "../../src/context/route"
import { TuiAppProvider } from "../../src/context/runtime"
import { SessionTabsProvider } from "../../src/context/session-tabs"
import { StorageProvider, useStorage } from "../../src/context/storage"
import { ThemeProvider } from "../../src/context/theme"
import { DialogProvider, useDialog } from "../../src/ui/dialog"
import { DialogSessionSearch } from "../../src/ui/dialog-session-search"
import { ToastProvider } from "../../src/ui/toast"
import { createApi, createEventStream, createFetch, json, type FetchHandler } from "../fixture/tui-client"
import { emptyThemeSource, tmpdir } from "../fixture/fixture"
import { TestTuiContexts } from "../fixture/tui-environment"
import { createTuiResolvedConfig } from "../fixture/tui-runtime"

test("searches session history and opens the selected session", async () => {
  const fixture = await renderSearch((url) => {
    if (url.pathname !== "/api/experimental/session/search") return
    return json({
      data: {
        results: [
          {
            sessionID: "ses_match",
            title: "Archive migration",
            directory: "/work/app",
            created: "2026-01-01T00:00:00.000Z",
            updated: "2026-01-02T00:00:00.000Z",
            matches: [{ type: "message", time: "2026-01-02T00:00:00.000Z", snippet: "walrus migration notes" }],
          },
        ],
      },
    })
  })

  try {
    await waitForInput(fixture.app)
    await fixture.app.mockInput.typeText("walrus")
    const frame = await fixture.app.waitForFrame((value) => value.includes("Archive migration"), {
      maxPasses: 60,
    })
    expect(frame).toContain("walrus migration notes")

    fixture.app.mockInput.pressEnter()
    await fixture.app.waitFor(() => fixture.route.data.type === "session")
    expect(fixture.route.data).toEqual({ type: "session", sessionID: "ses_match" })
  } finally {
    await fixture.dispose()
  }
})

test("shows an inline message when the search index is unavailable", async () => {
  const fixture = await renderSearch((url) => {
    if (url.pathname !== "/api/experimental/session/search") return
    return json({ _tag: "ServiceUnavailableError", message: "Session search index unavailable" }, { status: 503 })
  })

  try {
    await waitForInput(fixture.app)
    await fixture.app.mockInput.typeText("walrus")
    await fixture.app.waitForFrame((value) => value.includes("Session history search is unavailable"), {
      maxPasses: 60,
    })
  } finally {
    await fixture.dispose()
  }
})

test("reports no matches without failing", async () => {
  const fixture = await renderSearch((url) => {
    if (url.pathname !== "/api/experimental/session/search") return
    return json({ data: { results: [] } })
  })

  try {
    await waitForInput(fixture.app)
    await fixture.app.mockInput.typeText("walrus")
    await fixture.app.waitForFrame((value) => value.includes("No matching sessions"), { maxPasses: 60 })
  } finally {
    await fixture.dispose()
  }
})

async function waitForInput(app: Awaited<ReturnType<typeof testRender>>) {
  await app.waitFor(() => app.renderer.currentFocusedRenderable instanceof InputRenderable)
}

async function renderSearch(handler: FetchHandler) {
  const temporary = await tmpdir()
  const state = temporary.path
  const events = createEventStream()
  const calls = createFetch(handler, events)
  let route!: ReturnType<typeof useRoute>
  let storage!: ReturnType<typeof useStorage>

  function Probe() {
    const dialog = useDialog()
    route = useRoute()
    storage = useStorage()
    onMount(() => {
      dialog.replace(() => <DialogSessionSearch />)
    })
    return null
  }

  const app = await testRender(
    () => (
      <TestTuiContexts paths={{ state }}>
        <TuiAppProvider value={{ name: "test", version: "test", channel: "test" }}>
          <StorageProvider>
            <ConfigProvider config={createTuiResolvedConfig()}>
              <Keymap.Provider>
                <ToastProvider>
                  <RouteProvider>
                    <ClientProvider api={createApi(calls.fetch)}>
                      <DataProvider directory={process.cwd()}>
                        <LocationProvider>
                          <SessionTabsProvider>
                            <ThemeProvider mode="dark" source={emptyThemeSource}>
                              <DialogProvider>
                                <Probe />
                              </DialogProvider>
                            </ThemeProvider>
                          </SessionTabsProvider>
                        </LocationProvider>
                      </DataProvider>
                    </ClientProvider>
                  </RouteProvider>
                </ToastProvider>
              </Keymap.Provider>
            </ConfigProvider>
          </StorageProvider>
        </TuiAppProvider>
      </TestTuiContexts>
    ),
    { width: 100, height: 30, kittyKeyboard: true },
  )
  app.renderer.start()

  return {
    app,
    get route() {
      return route
    },
    async dispose() {
      app.renderer.destroy()
      await storage.flush()
      await temporary[Symbol.asyncDispose]()
    },
  }
}
