/** @jsxImportSource @opentui/solid */
import { testRender } from "@opentui/solid"
import { expect, test } from "bun:test"
import { RGBA } from "@opentui/core"
import { createSignal } from "solid-js"
import { PromptMetadataRow } from "../../src/component/prompt/metadata"
import { ConfigProvider, resolve, type Info, type Interface } from "../../src/config"
import { ThemeProvider } from "../../src/context/theme"
import { TestTuiContexts } from "../fixture/tui-environment"
import { emptyThemeSource } from "../fixture/fixture"

test("prompt metadata shows normal and shell mode indicators", async () => {
  const current: Info = { experimental: { "new-designs": false } }
  const service: Interface = {
    get: async () => current,
    update: async () => current,
  }
  const color = RGBA.fromInts(200, 200, 200)
  const [mode, setMode] = createSignal<"normal" | "shell">("normal")
  const app = await testRender(
    () => (
      <TestTuiContexts>
        <ConfigProvider config={resolve(current, { terminalSuspend: true })} service={service}>
          <ThemeProvider mode="dark" source={emptyThemeSource}>
            <box width={80} height={2}>
              <PromptMetadataRow
                mode={mode()}
                agent="Build"
                auto={false}
                model="model"
                provider="provider"
                muted={false}
                highlight={color}
                agentAlpha={1}
                modelAlpha={1}
                variantAlpha={1}
              />
            </box>
          </ThemeProvider>
        </ConfigProvider>
      </TestTuiContexts>
    ),
    { width: 80, height: 2 },
  )

  try {
    await app.renderOnce()
    expect(app.captureCharFrame()).toContain("Normal mode")
    setMode("shell")
    await app.renderOnce()
    expect(app.captureCharFrame()).toContain("Shell mode")
  } finally {
    app.renderer.destroy()
  }
})
