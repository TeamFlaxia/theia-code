import { expect, test } from "bun:test"
import { TextareaRenderable } from "@opentui/core"
import { createAppFixture } from "./fixture/app"
import { session } from "./fixture/local"
import { directory, json } from "./fixture/tui-client"

test("Down moves through a multi-line prompt before opening the subagent picker when history is unbound", async () => {
  const active = session("ses_prompt_down")
  await using setup = await createAppFixture({
    width: 100,
    height: 30,
    args: { sessionID: active.id },
    config: {
      animations: false,
      tabs: { mode: "off" },
      keybinds: { "prompt.history.next": "none", "prompt.history.previous": "none" },
    },
    fetch: (url) => {
      if (url.pathname === "/api/session") return json({ data: [active], cursor: {} })
      if (url.pathname === `/api/session/${active.id}`) return json({ data: active })
      if (url.pathname === `/api/session/${active.id}/message`) return json({ data: [], cursor: {} })
      if (url.pathname === `/api/session/${active.id}/inbox`) return json({ data: [] })
    },
  })
  await setup.ready
  await setup.waitFor(() => setup.renderer.currentFocusedEditor instanceof TextareaRenderable)
  const prompt = setup.renderer.currentFocusedEditor
  if (!(prompt instanceof TextareaRenderable)) throw new Error("Missing focused prompt")
  prompt.setText("first line\nsecond line\nthird line")
  prompt.cursorOffset = 0
  await setup.renderOnce()

  setup.mockInput.pressArrow("down")
  await setup.renderOnce()
  expect(setup.renderer.currentFocusedEditor).toBe(prompt)
  expect(prompt.cursorOffset).toBe("first line\n".length)

  setup.mockInput.pressArrow("down")
  await setup.renderOnce()
  expect(setup.renderer.currentFocusedEditor).toBe(prompt)
  expect(prompt.cursorOffset).toBe("first line\nsecond line\n".length)

  setup.mockInput.pressArrow("down")
  await setup.waitForFrame((frame) => setup.renderer.currentFocusedEditor !== prompt && frame.includes("Subagents"))
})

test("a subagent tool row shows the child's resolved model without an override", async () => {
  const root = {
    id: "ses_subagent_model_parent",
    title: "Subagent model",
    agent: "build",
    model: { providerID: "anthropic", id: "claude-sonnet-4-5" },
    projectID: "proj_test",
    location: { directory },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 0, updated: 2 },
  }
  const child = {
    ...root,
    id: "ses_subagent_model_child",
    parentID: root.id,
    title: "Inspect model visibility",
    agent: "general",
    model: { providerID: "anthropic", id: "claude-opus-4-1", variant: "high" },
    time: { created: 1, updated: 2 },
  }
  const messages = [
    {
      id: "msg_subagent_model",
      type: "assistant",
      agent: "build",
      model: { providerID: "anthropic", id: "claude-sonnet-4-5" },
      finish: "tool-calls",
      time: { created: 1, completed: 2 },
      content: [
        {
          type: "tool",
          id: "call_subagent_model",
          name: "subagent",
          time: { created: 1, completed: 2 },
          state: {
            status: "completed",
            input: { agent: "general", description: "Inspect model visibility", prompt: "Check your model" },
            content: [{ type: "text", text: "Started" }],
            metadata: { sessionID: child.id, status: "completed" },
          },
        },
      ],
    },
  ]
  const location = { directory, project: { id: "proj_test", directory, canonical: directory } }
  await using setup = await createAppFixture({
    width: 120,
    height: 20,
    config: { animations: false, tabs: { mode: "off" }, session: { verbosity: "high" } },
    args: { sessionID: root.id },
    fetch: (url) => {
      if (url.pathname === "/api/session") return json({ data: [root, child], cursor: {} })
      if (url.pathname === "/api/session/active") return json({ data: {} })
      if (url.pathname === `/api/session/${root.id}`) return json({ data: root })
      if (url.pathname === `/api/session/${child.id}`) return json({ data: child })
      if (url.pathname === `/api/session/${root.id}/message`) return json({ data: messages, cursor: {} })
      if (url.pathname === `/api/session/${root.id}/inbox` || url.pathname === `/api/session/${root.id}/permission`)
        return json({ data: [] })
      if (url.pathname === `/api/session/${child.id}/message`) return json({ data: [], cursor: {} })
      if (url.pathname === `/api/session/${child.id}/inbox` || url.pathname === `/api/session/${child.id}/permission`)
        return json({ data: [] })
      if (url.pathname === "/api/agent")
        return json({ location, data: [{ id: "build", mode: "primary", hidden: false, permissions: [] }] })
      if (url.pathname === "/api/model")
        return json({
          location,
          data: [
            { id: "claude-sonnet-4-5", providerID: "anthropic", name: "Claude Sonnet 4.5", variants: [] },
            { id: "claude-opus-4-1", providerID: "anthropic", name: "Claude Opus 4.1", variants: [] },
          ],
        })
    },
  })
  await setup.ready
  const frame = await setup.waitForFrame(
    (frame) => frame.includes("General Subagent") && frame.includes("Claude Opus 4.1 (high)"),
  )
  expect(frame).toContain("Inspect model visibility")
})

test("Home and End navigate a subagent transcript", async () => {
  const session = {
    id: "ses_subagent_navigation",
    parentID: "ses_parent",
    title: "Subagent",
    agent: "build",
    projectID: "proj_test",
    location: { directory },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 0, updated: 0 },
  }
  const messages = Array.from({ length: 20 }, (_, index) => ({
    id: `message-${index}`,
    type: "user",
    text: `Message ${index}`,
    time: { created: index },
  }))
  await using setup = await createAppFixture({
    width: 100,
    height: 30,
    config: { animations: false, tabs: { mode: "off" } },
    args: { sessionID: session.id },
    fetch: (url) => {
      if (url.pathname === "/api/session") return json({ data: [session], cursor: {} })
      if (url.pathname === `/api/session/${session.id}`) return json({ data: session })
      if (url.pathname === `/api/session/${session.id}/message`)
        return json({ data: messages.toReversed(), cursor: {} })
      if (url.pathname === `/api/session/${session.id}/inbox`) return json({ data: [] })
    },
  })
  await setup.ready
  expect(
    await setup.waitForFrame((frame) => frame.includes("Message 19") && frame.includes("Subagents")),
  ).not.toContain("Message 0")
  setup.mockInput.pressKey("HOME")
  expect(await setup.waitForFrame((frame) => frame.includes("Message 0"))).not.toContain("Message 19")
  setup.mockInput.pressKey("END")
  expect(await setup.waitForFrame((frame) => frame.includes("Message 19"))).not.toContain("Message 0")
})
