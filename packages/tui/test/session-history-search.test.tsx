import { expect, test } from "bun:test"
import { createAppFixture } from "./fixture/app"
import { directory, json } from "./fixture/tui-client"

const session = {
  id: "ses_history_search",
  title: "History",
  projectID: "proj_test",
  location: { directory },
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: 0, updated: 0 },
}

const setupApp = (sqliteFts: boolean) =>
  createAppFixture({
    width: 100,
    height: 30,
    config: { animations: false, tabs: { mode: "off" } },
    args: { sessionID: session.id },
    fetch: (url) => {
      if (url.pathname === "/api/experimental/flag") return json({ data: { sqlite_fts: sqliteFts } })
      if (url.pathname === "/api/session") return json({ data: [session], cursor: {} })
      if (url.pathname === `/api/session/${session.id}`) return json({ data: session })
      if (url.pathname === `/api/session/${session.id}/message`) return json({ data: [], cursor: {} })
      if (url.pathname === `/api/session/${session.id}/inbox`) return json({ data: [] })
    },
  })

test("the session history search command is available as /history when sqlite_fts is on", async () => {
  await using setup = await setupApp(true)
  await setup.ready
  await setup.waitForFrame((frame) => frame.includes("commands"))
  await setup.waitForVisualIdle({ quietFrames: 3 })

  await setup.mockInput.typeText("/history")
  await setup.waitForFrame((frame) => frame.includes("Search session history"))
})

test("the session history search command stays hidden while sqlite_fts is off", async () => {
  await using setup = await setupApp(false)
  await setup.ready
  await setup.waitForFrame((frame) => frame.includes("commands"))
  await setup.waitForVisualIdle({ quietFrames: 3 })

  await setup.mockInput.typeText("/history")
  await setup.waitForVisualIdle({ quietFrames: 3 })
  expect(setup.captureCharFrame()).not.toContain("Search session history")
})
