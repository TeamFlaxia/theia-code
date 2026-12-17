import { expect, test } from "bun:test"
import { DialogRoster, tierPatch } from "../../src/component/dialog-roster"
import { agent, model, renderLocal } from "../fixture/local"
import { directory, json } from "../fixture/tui-client"

test("tierPatch omits the tier to inherit", () => {
  expect(tierPatch("build", "small")).toEqual({ agents: { build: { tier: "small" } } })
  expect(tierPatch("build", "medium")).toEqual({ agents: { build: { tier: "medium" } } })
  expect(tierPatch("build", "strong")).toEqual({ agents: { build: { tier: "strong" } } })
  expect(tierPatch("build", "inherit")).toEqual({ agents: { build: {} } })
})

test("posts the selected tier for an agent", async () => {
  let posted: unknown
  await using setup = await renderLocal({
    agents: [agent("build")],
    models: [model("first")],
    fetch: async (url, request) => {
      if (url.pathname === "/api/experimental/config" && request.method === "PATCH") {
        posted = await request.json()
        return new Response(null, { status: 204 })
      }
    },
  })

  setup.dialog.replace(() => <DialogRoster />)
  await setup.waitForFrame((frame) => frame.includes("Agent roster") && frame.includes("build"))
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("Model tier"))
  setup.mockInput.pressArrow("down")
  await setup.renderOnce()
  setup.mockInput.pressEnter()
  await setup.waitFor(() => posted !== undefined)

  expect(posted).toEqual({ agents: { build: { tier: "small" } } })
})

test("lists every agent and shows council and fallback state", async () => {
  await using setup = await renderLocal({
    agents: [
      agent("build"),
      agent("explore"),
      agent("reviewer", { providerID: "provider", id: "first", variant: "high" }),
    ],
    fetch: (url) => {
      if (url.pathname === "/api/experimental/flag/list")
        return json({
          location: { directory },
          data: { channel: "dev", flags: { council: { enabled: true, source: "default" } } },
        })
      if (url.pathname === "/api/config")
        return json([
          {
            type: "document",
            info: { fallback: ["provider/first#high", "provider/second"] },
          },
        ])
    },
  })

  setup.dialog.replace(() => <DialogRoster />)
  await setup.waitForFrame(
    (frame) =>
      frame.includes("Agent roster") &&
      frame.includes("reviewer") &&
      frame.includes("explore") &&
      frame.includes("provider/first#high"),
  )
  await setup.waitForFrame((frame) => frame.includes("council") && frame.includes("provider/second"))
  expect(setup.dialog.stack.length).toBe(1)
})

test("does not mark an agent whose model is available", async () => {
  await using setup = await renderLocal({
    agents: [agent("reviewer", { providerID: "provider", id: "first" })],
    models: [model("first")],
  })

  setup.dialog.replace(() => <DialogRoster />)
  const frame = await frameContaining(setup, "provider/first")
  expect(frame.includes("unavailable")).toBe(false)
})

test("marks an agent whose model is unavailable", async () => {
  await using setup = await renderLocal({
    agents: [agent("reviewer", { providerID: "provider", id: "missing" })],
    models: [model("first")],
  })

  setup.dialog.replace(() => <DialogRoster />)
  const frame = await frameContaining(setup, "unavailable")
  expect(frame.includes("provider/missing")).toBe(true)
})

test("leaves an inheriting agent unchanged", async () => {
  await using setup = await renderLocal({
    agents: [agent("build")],
    models: [model("first")],
  })

  setup.dialog.replace(() => <DialogRoster />)
  const frame = await frameContaining(setup, "inherits session model")
  expect(frame.includes("unavailable")).toBe(false)
})

test("marks a fallback entry that is unavailable but not one that is available", async () => {
  await using setup = await renderLocal({
    models: [model("first")],
    fetch: (url) => {
      if (url.pathname === "/api/config")
        return json([{ type: "document", info: { fallback: ["provider/first", "provider/x"] } }])
    },
  })

  setup.dialog.replace(() => <DialogRoster />)
  const frame = await frameContaining(setup, "provider/x · unavailable")
  expect(frame.includes("provider/x · unavailable")).toBe(true)
  expect(frame.includes("provider/first · unavailable")).toBe(false)
})

test("marks a council model that is unavailable", async () => {
  await using setup = await renderLocal({
    models: [model("first")],
    fetch: (url) => {
      if (url.pathname === "/api/experimental/flag/list")
        return json({
          location: { directory },
          data: { channel: "dev", flags: { council: { enabled: true, source: "default" } } },
        })
      if (url.pathname === "/api/config")
        return json([{ type: "document", info: { council: { models: ["provider/x"] } } }])
    },
  })

  setup.dialog.replace(() => <DialogRoster />)
  const frame = await frameContaining(setup, "provider/x · unavailable")
  expect(frame.includes("council") && frame.includes("provider/x · unavailable")).toBe(true)
})

test("marks a council synthesizer that is unavailable", async () => {
  await using setup = await renderLocal({
    models: [model("first")],
    fetch: (url) => {
      if (url.pathname === "/api/experimental/flag/list")
        return json({
          location: { directory },
          data: { channel: "dev", flags: { council: { enabled: true, source: "default" } } },
        })
      if (url.pathname === "/api/config")
        return json([{ type: "document", info: { council: { synthesizer: "provider/x" } } }])
    },
  })

  setup.dialog.replace(() => <DialogRoster />)
  const frame = await frameContaining(setup, "provider/x · unavailable")
  expect(frame.includes("provider/x · unavailable")).toBe(true)
})

async function frameContaining(setup: Awaited<ReturnType<typeof renderLocal>>, text: string) {
  let frame = ""
  await setup.waitForFrame((rendered) => {
    frame = rendered
    return rendered.includes(text)
  })
  return frame
}

test("shows candidate models and selection mode from config", async () => {
  await using setup = await renderLocal({
    agents: [agent("build")],
    models: [model("first", ["high"]), model("second")],
    fetch: (url) => {
      if (url.pathname === "/api/config")
        return json([
          {
            type: "document",
            info: {
              agents: {
                build: { models: ["provider/first#high", "provider/second"], selection: "primary" },
              },
            },
          },
        ])
    },
  })

  setup.dialog.replace(() => <DialogRoster />)
  const frame = await frameContaining(setup, "selection: primary")
  expect(frame).toContain("models: provider/first#high, provider/second")
  expect(frame).not.toContain("unavailable")
})

test("bounds long candidate model lists and marks unavailable candidates", async () => {
  const models = ["provider/first", ...Array.from({ length: 7 }, (_, index) => `provider/missing-${index + 1}`)]
  await using setup = await renderLocal({
    agents: [agent("build")],
    models: [model("first")],
    fetch: (url) => {
      if (url.pathname === "/api/config")
        return json([{ type: "document", info: { agents: { build: { models } } } }])
    },
  })

  setup.dialog.replace(() => <DialogRoster />)
  const frame = await frameContaining(setup, "+5 more")
  expect(frame).toContain("models:")
  expect(frame).toContain("unavailable")
  expect(frame).toContain("selection: ordered")
  expect(frame).not.toContain("provider/missing-7")
})

test("omits candidate model metadata for legacy agents", async () => {
  await using setup = await renderLocal({
    agents: [agent("build")],
    models: [model("first")],
    fetch: (url) => {
      if (url.pathname === "/api/config")
        return json([{ type: "document", info: { agents: { build: {} } } }])
    },
  })

  setup.dialog.replace(() => <DialogRoster />)
  const frame = await frameContaining(setup, "inherits session model")
  expect(frame).not.toContain("models:")
  expect(frame).not.toContain("selection:")
})
