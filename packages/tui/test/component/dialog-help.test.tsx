/** @jsxImportSource @opentui/solid */
import { InputRenderable } from "@opentui/core"
import { testRender } from "@opentui/solid"
import { expect, test } from "bun:test"
import { onMount } from "solid-js"
import { ConfigProvider, resolve, type Info, type Interface } from "../../src/config"
import { Keymap } from "../../src/context/keymap"
import { ThemeProvider } from "../../src/context/theme"
import { DialogProvider, useDialog } from "../../src/ui/dialog"
import { DialogHelp } from "../../src/ui/dialog-help"
import { ToastProvider } from "../../src/ui/toast"
import { TestTuiContexts } from "../fixture/tui-environment"
import { emptyThemeSource } from "../fixture/fixture"

test("help dialog shows current grouped shortcuts and searches them", async () => {
  const current: Info = { experimental: { "new-designs": false }, keybinds: { "help.show": "f9" } }
  const service: Interface = {
    get: async () => current,
    update: async () => current,
  }

  function Fixture() {
    const dialog = useDialog()
    onMount(() => dialog.replace(() => <DialogHelp />))
    return null
  }

  const app = await testRender(
    () => (
      <TestTuiContexts>
        <ConfigProvider config={resolve(current, { terminalSuspend: true })} service={service}>
          <Keymap.Provider>
            <ThemeProvider mode="dark" source={emptyThemeSource}>
              <ToastProvider>
                <DialogProvider>
                  <Fixture />
                </DialogProvider>
              </ToastProvider>
            </ThemeProvider>
          </Keymap.Provider>
        </ConfigProvider>
      </TestTuiContexts>
    ),
    { width: 100, height: 30, kittyKeyboard: true },
  )
  app.renderer.start()

  try {
    await app.waitForFrame((frame) => frame.includes("Open help dialog"))
    expect(app.captureCharFrame()).toContain("f9")
    expect(app.captureCharFrame()).toContain("Search keybindings")

    await app.waitFor(() => app.renderer.currentFocusedEditor instanceof InputRenderable)
    app.mockInput.typeText("theme")
    await app.waitForFrame(
      (frame) => frame.includes("List available themes") && !frame.includes("Open help dialog"),
    )
    expect(app.captureCharFrame()).toContain("f3")
  } finally {
    app.renderer.destroy()
  }
})
