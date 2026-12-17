import { expect, test } from "bun:test"
import { createAppFixture } from "../fixture/app"
import { tmpdir } from "../fixture/fixture"
import { directory, json } from "../fixture/tui-client"

const location = { directory, project: { id: "proj_test", directory, canonical: directory } }

const model = {
  id: "gpt-5.6-sol",
  modelID: "gpt-5.6-sol",
  providerID: "opencode",
  name: "GPT 5.6 Sol",
  status: "active",
  enabled: true,
  cost: [{ input: 4, output: 20, cache: { read: 0, write: 0 } }],
  capabilities: { input: ["text"], output: ["text"], reasoning: false, toolCall: true, attachment: false },
  limit: { context: 1_000_000, output: 64_000 },
  variants: [],
  time: { released: 1 },
}

function locate(frame: string, needle: string) {
  const lines = frame.split("\n")
  const row = lines.findIndex((line) => line.includes(needle))
  return { row, column: row < 0 ? -1 : lines[row]!.indexOf(needle) }
}

test("usage dialog surfaces sync failures and retries", async () => {
  await using state = await tmpdir()
  let fail = true
  const session = {
    id: "ses_usage_retry",
    projectID: "proj_test",
    location: { directory },
    title: "Usage retry",
    agent: "build",
    model: { providerID: "opencode", id: "gpt-5.6-sol" },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 1, updated: 1 },
  }
  const limits = {
    workspace: { id: "wrk_1", name: "Acme", usageURL: "https://opencode.ai/wrk_1/activity/overview" },
    budgets: [
      {
        id: "picked",
        limit: 50,
        spent: 44,
        scope: "each",
        per: "set",
        coverage: "models",
        models: [{ providerID: "opencode", modelID: "gpt-5.6-sol", name: "GPT 5.6 Sol" }],
        vendors: [],
        picked: true,
        shared: false,
        resetsAt: Date.UTC(2027, 0, 1),
      },
    ],
  }
  await using setup = await createAppFixture({
    width: 110,
    height: 36,
    state: state.path,
    args: { sessionID: session.id },
    config: { animations: false, tabs: { mode: "off" }, experimental: { "new-designs": true } },
    fetch: (url) => {
      if (url.pathname === "/api/session") return json({ data: [session], cursor: {} })
      if (url.pathname === `/api/session/${session.id}`) return json({ data: session })
      if (url.pathname === `/api/session/${session.id}/message`)
        return json({
          data: [{ id: "msg_user", type: "user", text: "Hello usage", time: { created: 1 } }],
          cursor: {},
        })
      if ([`/api/session/${session.id}/inbox`, `/api/session/${session.id}/permission`].includes(url.pathname))
        return json({ data: [] })
      if (url.pathname === "/api/agent")
        return json({ location, data: [{ id: "build", mode: "primary", hidden: false, permissions: [] }] })
      if (url.pathname === "/api/provider")
        return json({ location, data: [{ id: "opencode", integrationID: "opencode", name: "OpenCode" }] })
      if (url.pathname === "/api/model") return json({ location, data: [model] })
      if (url.pathname === "/api/integration")
        return json({
          location,
          data: [
            {
              id: "opencode",
              name: "OpenCode Console",
              methods: [],
              connections: [{ type: "credential", method: "oauth", id: "cred_console", label: "Acme" }],
            },
          ],
        })
      if (url.pathname === "/api/experimental/usage/limits") {
        if (fail) return json({ message: "usage unavailable" }, { status: 500 })
        return json({ location, data: limits })
      }
      return undefined
    },
  })

  await setup.ready
  await setup.waitForFrame((frame) => frame.includes("Hello usage") && frame.includes("Build · GPT 5.6 Sol"))
  setup.mockInput.typeText("/usage")
  await setup.waitForFrame((frame) => frame.includes("/usage") && frame.includes("View usage"))
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("Could not load usage") && frame.includes("UnexpectedStatus: 500"))

  fail = false
  const target = locate(setup.captureCharFrame(), "retry")
  expect(target.row).toBeGreaterThanOrEqual(0)
  await setup.mockMouse.click(target.column, target.row)
  await setup.waitForFrame((frame) => frame.includes("Workspace: Acme"))
})
