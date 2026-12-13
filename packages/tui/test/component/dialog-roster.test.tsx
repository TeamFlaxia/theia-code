import { expect, test } from "bun:test"
import { DialogRoster } from "../../src/component/dialog-roster"
import { agent, model, renderLocal } from "../fixture/local"
import { directory, json } from "../fixture/tui-client"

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

async function frameContaining(setup: Awaited<ReturnType<typeof renderLocal>>, text: string) {
  let frame = ""
  await setup.waitForFrame((rendered) => {
    frame = rendered
    return rendered.includes(text)
  })
  return frame
}
