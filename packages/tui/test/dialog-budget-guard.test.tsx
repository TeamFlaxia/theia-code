import { expect, test } from "bun:test"
import { createAppFixture } from "./fixture/app"
import { directory, json } from "./fixture/tui-client"

const session = {
  id: "ses_budget_guard",
  title: "Budget",
  projectID: "proj_test",
  location: { directory },
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: 0, updated: 0 },
}

type Request = { body: unknown; query: string }

const setupApp = (input: { requests?: Request[] } = {}) =>
  createAppFixture({
    width: 120,
    height: 40,
    config: {
      animations: false,
      tabs: { mode: "off" },
    },
    args: { sessionID: session.id },
    fetch: async (url, request) => {
      if (url.pathname === "/api/config")
        return json([
          {
            type: "document",
            info: {
              experimental: {
                budget_guard: false,
                budget: { session: { tokens: 1234 }, fanout: { max_children: 2 } },
              },
            },
          },
        ])
      if (url.pathname === "/api/experimental/config") {
        input.requests?.push({ body: JSON.parse(await request.text()), query: url.search })
        return new Response(null, { status: 204 })
      }
      if (url.pathname === "/api/session") return json({ data: [session], cursor: {} })
      if (url.pathname === `/api/session/${session.id}`) return json({ data: session })
      if (url.pathname === `/api/session/${session.id}/message`) return json({ data: [], cursor: {} })
      if (url.pathname === `/api/session/${session.id}/inbox`) return json({ data: [] })
    },
  })

test("saves the effective budget to the current project", async () => {
  const requests: Request[] = []
  await using setup = await setupApp({ requests })
  await setup.ready
  await setup.waitForFrame((frame) => frame.includes("commands"))
  await setup.waitForVisualIdle({ quietFrames: 3 })

  await setup.mockInput.typeText("/budget_guard")
  await setup.waitForFrame((frame) => frame.includes("Budget guard"))
  await setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("Budget guard") && frame.includes("1234"))
  await setup.waitForVisualIdle({ quietFrames: 3 })

  // scope, enabled, tokens, cost, on exceed, max children, max tree tokens, save
  for (let index = 0; index < 7; index++) await setup.mockInput.pressArrow("down")
  await setup.mockInput.pressEnter()
  await setup.waitFor(() => requests.length === 1)

  expect(requests[0]?.body).toEqual({
    experimental: { budget_guard: false },
    budget: {
      session: { tokens: 1234, on_exceed: "ask" },
      fanout: { max_children: 2 },
    },
  })
  const query = new URLSearchParams(requests[0]?.query)
  expect(query.get("scope")).toBe("project")
  expect(query.get("location[directory]")).toBe(directory)
})
