import { expect, test } from "bun:test"
import { ConfigFlag } from "@opencode/schema/config/flag"
import { settings } from "../src/component/dialog-config"
import { translate } from "../src/i18n"
import { createAppFixture } from "./fixture/app"
import { directory, json } from "./fixture/tui-client"

const session = {
  id: "ses_feature_flags",
  title: "Flags",
  projectID: "proj_test",
  location: { directory },
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: 0, updated: 0 },
}

const flagList = (channel: string) => ({
  location: { directory },
  data: {
    channel,
    flags: {
      codemode_wait: { enabled: false, source: "default" },
      sqlite_fts: { enabled: true, source: "default" },
      opencode_api: { enabled: false, source: "default" },
    },
  },
})

const setupApp = (input: { channel?: string; requests?: unknown[]; language?: "en" | "ja"; height?: number }) =>
  createAppFixture({
    width: 120,
    height: input.height ?? 32,
    config: {
      animations: false,
      tabs: { mode: "off" },
      ...(input.language ? { language: input.language } : {}),
    },
    args: { sessionID: session.id },
    fetch: async (url, request) => {
      if (url.pathname === "/api/experimental/flag/list")
        return json(flagList(input.channel ?? "dev"))
      if (url.pathname === "/api/experimental/config") {
        input.requests?.push(JSON.parse(await request.text()))
        return new Response(null, { status: 204 })
      }
      if (url.pathname === "/api/session") return json({ data: [session], cursor: {} })
      if (url.pathname === `/api/session/${session.id}`) return json({ data: session })
      if (url.pathname === `/api/session/${session.id}/message`) return json({ data: [], cursor: {} })
      if (url.pathname === `/api/session/${session.id}/inbox`) return json({ data: [] })
    },
  })

test("toggling an opt-in flag confirms, then patches the global config", async () => {
  const requests: unknown[] = []
  await using setup = await setupApp({ requests })
  await setup.ready
  await setup.waitForFrame((frame) => frame.includes("commands"))
  await setup.waitForVisualIdle({ quietFrames: 3 })

  await setup.mockInput.typeText("/flags")
  await setup.waitForFrame((frame) => frame.includes("Feature flags"))
  await setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("Feature flags (dev)"))
  await setup.waitForVisualIdle({ quietFrames: 3 })

  // Fork flags sort first, so narrow the list to the opt-in "codemode_wait" flag.
  await setup.mockInput.typeText("codemode_wait")
  await setup.waitForFrame(
    (frame) =>
      frame.includes("codemode_wait") &&
      frame.includes(ConfigFlag.registry.codemode_wait.split("\n")[0]!.slice(0, 40)),
  )
  await setup.waitForVisualIdle({ quietFrames: 3 })
  await setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("Press Enter again to confirm"))
  await setup.mockInput.pressEnter()
  await setup.waitFor(() => requests.length === 1)

  expect(requests).toEqual([{ experimental: { codemode_wait: true } }])
})

test("renders Theia Code flags above upstream OpenCode flags", async () => {
  // Tall enough that both section headers are on screen at once: the list holds 27 flags plus 2 headers.
  await using setup = await setupApp({ height: 90 })
  await setup.ready
  await setup.waitForFrame((frame) => frame.includes("commands"))
  await setup.waitForVisualIdle({ quietFrames: 3 })

  await setup.mockInput.typeText("/flags")
  await setup.waitForFrame((frame) => frame.includes("Feature flags"))
  await setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("Theia Code") && frame.includes("OpenCode"))
  await setup.waitForVisualIdle({ quietFrames: 3 })

  const frame = setup.captureCharFrame()
  const forkHeader = frame.indexOf("Theia Code")
  const upstreamHeader = frame.indexOf("OpenCode")
  expect(forkHeader).toBeGreaterThanOrEqual(0)
  expect(upstreamHeader).toBeGreaterThan(forkHeader)
})

test("settings exposes the experimental flags entry", () => {
  const entry = settings.find((setting) => setting.title === "Experimental flags")
  expect(entry?.action).toBeDefined()
  expect(entry?.format?.(undefined)).toBe("open")
})

test("translates every feature flag description", () => {
  for (const [key, description] of Object.entries(ConfigFlag.registry))
    expect(translate("ja", description), key).not.toBe(description)
})

test("renders the dialog, state, and flag description in Japanese", async () => {
  await using setup = await setupApp({ language: "ja" })
  await setup.ready
  await setup.waitForFrame((frame) => frame.includes("コマンド"))
  await setup.waitForVisualIdle({ quietFrames: 3 })

  await setup.mockInput.typeText("/flags")
  await setup.waitForFrame((frame) => frame.includes("機能フラグ"))
  await setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("機能フラグ (dev)"))
  await setup.waitForVisualIdle({ quietFrames: 3 })
  await setup.mockInput.typeText("codemode_wait")
  await setup.waitForFrame(
    (frame) =>
      frame.includes("オフ · デフォルト") &&
      frame.includes("codemode_wait"),
  )
})

test("left and right toggle the selected flag", async () => {
  const requests: unknown[] = []
  await using setup = await setupApp({ requests })
  await setup.ready
  await setup.waitForFrame((frame) => frame.includes("commands"))
  await setup.waitForVisualIdle({ quietFrames: 3 })
  await setup.mockInput.typeText("/flags")
  await setup.waitForFrame((frame) => frame.includes("Feature flags"))
  await setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("Feature flags (dev)") && frame.includes("task-graph"))
  // The first fork flag is selected, so left toggles it off.
  await setup.mockInput.pressArrow("left")
  await setup.waitFor(() => requests.length === 1)
  expect(requests).toEqual([{ experimental: { "task-graph": false } }])
})

test("r resets the selected flag", async () => {
  const requests: unknown[] = []
  await using setup = await setupApp({ requests })
  await setup.ready
  await setup.waitForFrame((frame) => frame.includes("commands"))
  await setup.waitForVisualIdle({ quietFrames: 3 })
  await setup.mockInput.typeText("/flags")
  await setup.waitForFrame((frame) => frame.includes("Feature flags"))
  await setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("Feature flags (dev)") && frame.includes("task-graph"))
  // The first fork flag is selected, so reset targets it.
  await setup.mockInput.pressKey("r")
  await setup.waitFor(() => requests.length === 1)
  expect(requests).toEqual([{ experimental: { "task-graph": null } }])
})
