import { expect, test } from "bun:test"
import { DialogAgent } from "../../src/component/dialog-agent"
import { agent, renderLocal } from "../fixture/local"

function named(id: string, name: string, description: string) {
  return { ...agent(id), name, description }
}

const agents = [
  named("build", "Conductor", "Owns the task graph"),
  named("plan", "Planner", "Produces an execution-ready task graph"),
  named("legacy", "", "Agent without a display name"),
]

test("agent picker shows display names and falls back to the id without one", async () => {
  await using setup = await renderLocal({ agents })
  setup.dialog.replace(() => <DialogAgent />)
  await setup.waitForFrame((frame) => frame.includes("Conductor") && frame.includes("Planner") && frame.includes("legacy"))
  const frame = setup.captureCharFrame()
  expect(frame).toContain("Conductor")
  expect(frame).toContain("Planner")
  expect(frame).toContain("legacy")
  expect(frame).not.toContain("build")
})

test("agent picker searches by display name and keeps the id as the value", async () => {
  await using setup = await renderLocal({ agents })
  setup.dialog.replace(() => <DialogAgent />)
  await setup.waitForFrame((frame) => frame.includes("Conductor") && frame.includes("Planner"))
  await setup.mockInput.typeText("Planner")
  await setup.waitForFrame((frame) => frame.includes("Planner") && !frame.includes("Conductor"))
  await setup.renderOnce()
  setup.mockInput.pressEnter()
  await setup.waitFor(() => setup.local.agent.current()?.id === "plan")
  expect(setup.local.agent.current()?.id).toBe("plan")
  expect(setup.dialog.stack).toHaveLength(0)
})

test("agent picker still searches by id when the display name differs", async () => {
  await using setup = await renderLocal({ agents })
  setup.dialog.replace(() => <DialogAgent />)
  await setup.waitForFrame((frame) => frame.includes("Conductor") && frame.includes("Planner"))
  await setup.mockInput.typeText("build")
  await setup.waitForFrame((frame) => frame.includes("Conductor") && !frame.includes("Planner"))
})
