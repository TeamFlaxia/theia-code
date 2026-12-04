import { expect, test } from "bun:test"
import { settings } from "../src/component/dialog-config"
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
      todo: { enabled: false, source: "default" },
      sqlite_fts: { enabled: true, source: "default" },
      opencode_api: { enabled: false, source: "default" },
    },
  },
})

const setupApp = (input: { channel?: string; requests?: unknown[] }) =>
  createAppFixture({
    width: 120,
    height: 32,
    config: {
      animations: false,
      tabs: { mode: "off" },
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
  await setup.waitForFrame((frame) => frame.includes("Feature flags (dev)") && frame.includes("todo"))
  await setup.waitForVisualIdle({ quietFrames: 3 })

  // The first registry flag is the opt-in "todo", so enabling it goes through confirmation.
  await setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("press enter again to confirm"))
  await setup.mockInput.pressEnter()
  await setup.waitFor(() => requests.length === 1)

  expect(requests).toEqual([{ experimental: { todo: true } }])
})

test("settings exposes the experimental flags entry", () => {
  const entry = settings.find((setting) => setting.title === "Experimental flags")
  expect(entry?.action).toBeDefined()
  expect(entry?.format?.(undefined)).toBe("open")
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
  await setup.waitForFrame((frame) => frame.includes("Feature flags (dev)") && frame.includes("todo"))
  await setup.mockInput.pressArrow("left")
  await setup.waitFor(() => requests.length === 1)
  expect(requests).toEqual([{ experimental: { todo: false } }])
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
  await setup.waitForFrame((frame) => frame.includes("Feature flags (dev)") && frame.includes("todo"))
  await setup.mockInput.pressKey("r")
  await setup.waitFor(() => requests.length === 1)
  expect(requests).toEqual([{ experimental: { todo: null } }])
})
