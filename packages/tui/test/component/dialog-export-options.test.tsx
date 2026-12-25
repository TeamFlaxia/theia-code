/** @jsxImportSource @opentui/solid */
import { testRender } from "@opentui/solid"
import { expect, test } from "bun:test"
import { onMount } from "solid-js"
import { ConfigProvider } from "../../src/config"
import { Keymap } from "../../src/context/keymap"
import { ThemeProvider } from "../../src/context/theme"
import { DialogProvider, useDialog } from "../../src/ui/dialog"
import { DialogExportOptions, type DialogExportOptionsProps } from "../../src/ui/dialog-export-options"
import { ToastProvider } from "../../src/ui/toast"
import { emptyThemeSource, tmpdir } from "../fixture/fixture"
import { TestTuiContexts } from "../fixture/tui-environment"
import { createTuiResolvedConfig } from "../fixture/tui-runtime"

test("arrow keys change values and keep a visible focus through the export options", async () => {
  await using temporary = await tmpdir()
  const submitted: Array<Parameters<NonNullable<DialogExportOptionsProps["onConfirm"]>>[0]> = []
  const app = await testRender(
    () => (
      <TestTuiContexts directory={temporary.path} paths={{ state: temporary.path }}>
        <ConfigProvider config={createTuiResolvedConfig()}>
          <ThemeProvider mode="dark" source={emptyThemeSource}>
            <Keymap.Provider>
              <ToastProvider>
                <DialogProvider>
                  {(() => {
                    const dialog = useDialog()
                    onMount(() =>
                      dialog.replace(() => (
                        <DialogExportOptions defaultThinking={true} onConfirm={(options) => submitted.push(options)} />
                      )),
                    )
                    return null
                  })()}
                </DialogProvider>
              </ToastProvider>
            </Keymap.Provider>
          </ThemeProvider>
        </ConfigProvider>
      </TestTuiContexts>
    ),
    { width: 80, height: 24, kittyKeyboard: true },
  )

  try {
    app.renderer.start()
    await app.waitForFrame((frame) => frame.includes("Export session") && frame.includes("markdown"))
    app.mockInput.pressArrow("right")
    await app.waitForFrame((frame) => frame.includes("json"))
    app.mockInput.pressKey("c")
    await app.waitForFrame(() => submitted.length === 1)
    expect(submitted[0]).toMatchObject({ action: "copy", format: "json" })
  } finally {
    app.renderer.destroy()
  }
})
