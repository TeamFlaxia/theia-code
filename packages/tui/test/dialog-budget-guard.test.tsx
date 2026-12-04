import { expect, test } from "bun:test"
import path from "path"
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
    height: 44,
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
            path: "/global/opencode.json",
            info: {
              experimental: {
                budget_guard: true,
                budget: { session: { tokens: 500000 }, fanout: {} },
              },
            },
          },
          {
            type: "document",
            path: path.join(directory, ".opencode", "opencode.json"),
            info: {
              experimental: {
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

async function open(setup: Awaited<ReturnType<typeof setupApp>>) {
  await setup.mockInput.typeText("/budget_guard")
  await setup.waitForFrame((frame) => frame.includes("Budget guard"))
  await setup.mockInput.pressEnter()
  await setup.waitForFrame(
    (frame) => frame.includes("Budget guard") && frame.includes("1234") && frame.includes("500000"),
  )
  await setup.waitForVisualIdle({ quietFrames: 3 })
}

// Rows: project enabled, tokens, cost, on exceed, max children, max tree tokens, then the global set, then save.
const projectRows = 6
const globalRows = 6
const save = projectRows + globalRows

test("saves an edited project budget without writing the global scope", async () => {
  const requests: Request[] = []
  await using setup = await setupApp({ requests })
  await setup.ready
  await setup.waitForFrame((frame) => frame.includes("commands"))
  await setup.waitForVisualIdle({ quietFrames: 3 })
  await open(setup)

  // Enable the guard for the project, then save.
  await setup.mockInput.pressEnter()
  for (let index = 0; index < save; index++) await setup.mockInput.pressArrow("down")
  await setup.mockInput.pressEnter()
  await setup.waitFor(() => requests.length === 1)

  expect(requests[0]?.body).toEqual({
    experimental: { budget_guard: true },
    budget: {
      session: { tokens: 1234, on_exceed: "ask" },
      fanout: { max_children: 2 },
    },
  })
  const query = new URLSearchParams(requests[0]?.query)
  expect(query.get("scope")).toBe("project")
  expect(query.get("location[directory]")).toBe(directory)
})

test("edits and saves the global budget separately", async () => {
  const requests: Request[] = []
  await using setup = await setupApp({ requests })
  await setup.ready
  await setup.waitForFrame((frame) => frame.includes("commands"))
  await setup.waitForVisualIdle({ quietFrames: 3 })
  await open(setup)

  for (let index = 0; index < projectRows; index++) await setup.mockInput.pressArrow("down")
  // The global guard starts on; turn it off.
  await setup.mockInput.pressEnter()
  for (let index = 0; index < globalRows; index++) await setup.mockInput.pressArrow("down")
  await setup.mockInput.pressEnter()
  await setup.waitFor(() => requests.length === 1)

  expect(requests[0]?.body).toEqual({
    experimental: { budget_guard: false },
    budget: {
      session: { tokens: 500000, on_exceed: "ask" },
      fanout: {},
    },
  })
  const query = new URLSearchParams(requests[0]?.query)
  expect(query.get("scope")).toBe("global")
  expect(query.get("location[directory]")).toBe(directory)
})
