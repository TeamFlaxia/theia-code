/** @jsxImportSource @opentui/solid */
import { expect, test } from "bun:test"
import { testRender } from "@opentui/solid"
import { RunPermissionBody } from "../../src/mini/footer.permission"
import { RUN_THEME_FALLBACK } from "../../src/mini/theme"
import type { PermissionReply } from "../../src/mini/types"

test("mini permission footer shows submit failures and allows retry", async () => {
  const replies: PermissionReply[] = []
  const app = await testRender(
    () => (
      <box width={80} height={12}>
        <RunPermissionBody
          request={{ id: "per_retry", sessionID: "ses_retry", action: "read", resources: ["src/index.ts"] }}
          theme={RUN_THEME_FALLBACK.footer}
          block={RUN_THEME_FALLBACK.block}
          onReply={async (reply) => {
            replies.push(reply)
            if (replies.length === 1) throw new Error("network down")
          }}
        />
      </box>
    ),
    { width: 80, height: 12, kittyKeyboard: true },
  )

  try {
    await app.renderOnce()
    app.mockInput.pressEnter()
    await app.waitForFrame((frame) => frame.includes("network down") && frame.includes("retry"))
    expect(replies).toHaveLength(1)

    app.mockInput.pressKey("r")
    await app.waitFor(() => replies.length === 2)
    expect(replies[1]!.decision).toBe(replies[0]!.decision)
  } finally {
    app.renderer.destroy()
  }
})

test("mini permission footer shows selection hints and queue position in compact view", async () => {
  const app = await testRender(
    () => (
      <box width={40} height={10}>
        <RunPermissionBody
          request={{ id: "per_compact", sessionID: "ses_compact", action: "read", resources: ["src/index.ts"] }}
          pending={{ index: 2, count: 3 }}
          theme={RUN_THEME_FALLBACK.footer}
          block={RUN_THEME_FALLBACK.block}
          onReply={() => {}}
        />
      </box>
    ),
    { width: 40, height: 10, kittyKeyboard: true },
  )

  try {
    await app.renderOnce()
    const frame = app.captureCharFrame()
    expect(frame).toContain("Permission 2 of 3")
    expect(frame).toContain("⇆ select  enter confirm")
    expect(frame).not.toContain("pgup/pgdn")
  } finally {
    app.renderer.destroy()
  }
})
