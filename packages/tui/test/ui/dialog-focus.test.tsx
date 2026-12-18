/** @jsxImportSource @opentui/solid */
import { expect, test } from "bun:test"
import { CliRenderEvents, InputRenderable, TextareaRenderable } from "@opentui/core"
import { testRender } from "@opentui/solid"
import { once } from "node:events"
import { ConfigProvider } from "../../src/config"
import { Keymap } from "../../src/context/keymap"
import { ThemeProvider } from "../../src/context/theme"
import { DialogProvider, useDialog } from "../../src/ui/dialog"
import { DialogPrompt } from "../../src/ui/dialog-prompt"
import { ToastProvider } from "../../src/ui/toast"
import { emptyThemeSource, tmpdir } from "../fixture/fixture"
import { TestTuiContexts } from "../fixture/tui-environment"
import { createTuiResolvedConfig } from "../fixture/tui-runtime"

test("dialog traps focus inside and restores the previous control on close", async () => {
  await using temporary = await tmpdir()
  let dialog!: ReturnType<typeof useDialog>
  let background: InputRenderable | undefined
  function Probe() {
    dialog = useDialog()
    return null
  }
  const app = await testRender(
    () => (
      <TestTuiContexts directory={temporary.path} paths={{ state: temporary.path }}>
        <ConfigProvider config={createTuiResolvedConfig()}>
          <ThemeProvider mode="dark" source={emptyThemeSource}>
            <Keymap.Provider>
              <ToastProvider>
                <DialogProvider>
                  <input ref={(element: InputRenderable) => (background = element)} />
                  <Probe />
                </DialogProvider>
              </ToastProvider>
            </Keymap.Provider>
          </ThemeProvider>
        </ConfigProvider>
      </TestTuiContexts>
    ),
    { width: 60, height: 16 },
  )
  try {
    app.renderer.start()
    await app.waitForFrame(() => background !== undefined)
    const owner = background!
    const ownerFocused = once(app.renderer, CliRenderEvents.FOCUSED_RENDERABLE)
    owner.focus()
    await ownerFocused
    expect(app.renderer.currentFocusedRenderable).toBe(owner)

    const promptFocused = once(app.renderer, CliRenderEvents.FOCUSED_RENDERABLE)
    dialog.replace(() => <DialogPrompt title="Focus test" placeholder="Type here" />)
    await promptFocused
    const field = app.renderer.currentFocusedRenderable
    expect(field).toBeInstanceOf(TextareaRenderable)

    // A background control asking for focus while the dialog is open keeps the dialog focused.
    owner.focus()
    expect(app.renderer.currentFocusedRenderable).toBe(field)

    const restored = new Promise<void>((resolve) => {
      const handler = () => {
        if (app.renderer.currentFocusedRenderable !== owner) return
        app.renderer.off(CliRenderEvents.FOCUSED_RENDERABLE, handler)
        resolve()
      }
      app.renderer.on(CliRenderEvents.FOCUSED_RENDERABLE, handler)
    })
    dialog.clear()
    await restored
    expect(app.renderer.currentFocusedRenderable).toBe(owner)
  } finally {
    app.renderer.destroy()
  }
})
