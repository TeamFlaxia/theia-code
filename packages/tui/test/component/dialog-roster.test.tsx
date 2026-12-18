import type { OrchestrationPlan, OrchestrationState } from "@opencode/client"
import { TextareaRenderable } from "@opentui/core"
import { expect, test } from "bun:test"
import { DialogRoster, tierPatch } from "../../src/component/dialog-roster"
import {
  agentModelPatch,
  agentModelsPatch,
  agentSelectionPatch,
  councilModelsPatch,
  councilSynthesizerPatch,
  fallbackPatch,
  presetActivePatch,
  presetChoicePatch,
  presetCreatePatch,
  presetDeletePatch,
  schedulerPatch,
  taskDeletePatch,
  taskPatch,
  usableModels,
} from "../../src/component/orchestration-helpers"
import { agent, model, renderLocal } from "../fixture/local"
import { json } from "../fixture/tui-client"

const ref = (id: string, providerID = "provider") => ({ providerID, id })

function agentState(overrides: Partial<OrchestrationState["agents"][number]> = {}): OrchestrationState["agents"][number] {
  return {
    id: "build",
    name: "build",
    mode: "primary",
    models: [],
    source: "session-model",
    resolved: ref("first"),
    explanation: "inherits session model",
    ...overrides,
  }
}

function state(overrides: Partial<OrchestrationState> = {}): OrchestrationState {
  return {
    sessionModel: { model: ref("first"), source: "available" },
    tiers: {
      small: { resolved: ref("first"), source: "heuristic" },
      medium: { resolved: ref("second"), source: "heuristic" },
      strong: { resolved: ref("second"), source: "heuristic" },
    },
    agents: [agentState()],
    presets: [],
    tasks: [{ name: "research", agent: "explore", tier: "small", source: "builtin" }],
    scheduler: {
      max_concurrent: 3,
      max_per_provider: 2,
      task_timeout_minutes: 10,
      max_attempts: 3,
      verification: "task",
      max_parallel_verifications: 1,
      allow_parallel_without_paths: true,
      isolation: "none",
      workspace_ttl_minutes: 60,
      keep_failed_workspaces: true,
    },
    fallback: [],
    orchestration: { tiers: {} },
    flags: { task_scheduler: true, agent_roster: true, verify_command: true },
    configPaths: ["/tmp/opencode/opencode.json"],
    ...overrides,
  }
}

const defaultPlan = (): OrchestrationPlan => ({
  patch: {
    $schema: "https://opencode.ai/config.json",
    orchestration: { tiers: { small: "provider/first", medium: "provider/second", strong: "provider/second" } },
    experimental: {
      agent_roster: true,
      presets: true,
      council: true,
      model_fallback: true,
      orchestration_keyword: true,
      verify_command: true,
      health_check: true,
      task_scheduler: true,
      "task-graph": true,
    },
  },
  tiers: [
    { tier: "small", selection: "provider/first", resolved: ref("first"), source: "heuristic" },
    { tier: "medium", selection: "provider/second", resolved: ref("second"), source: "heuristic" },
    { tier: "strong", selection: "provider/second", resolved: ref("second"), source: "heuristic" },
  ],
  summary: "Tier mappings: `small` → `provider/first`, `medium` → `provider/second`, `strong` → `provider/second`.",
  diagnostics: [],
})

async function renderRoster(input: {
  state?: OrchestrationState
  plan?: OrchestrationPlan | ((body: unknown) => OrchestrationPlan)
  posted?: unknown[]
  planRequests?: unknown[]
}) {
  const posted = input.posted ?? []
  const planRequests = input.planRequests ?? []
  const currentState = input.state ?? state()
  const setup = await renderLocal({
    models: [model("first"), model("second")],
    agents: [agent("build"), agent("explore")],
    fetch: async (url, request) => {
      if (url.pathname === "/api/experimental/orchestration" && request.method === "GET") return json(currentState)
      if (url.pathname === "/api/experimental/orchestration/plan" && request.method === "POST") {
        const body = await request.json()
        planRequests.push(body)
        const plan = typeof input.plan === "function" ? input.plan(body) : input.plan ?? defaultPlan()
        return json(plan)
      }
      if (url.pathname === "/api/experimental/config" && request.method === "PATCH") {
        posted.push(await request.json())
        return new Response(null, { status: 204 })
      }
    },
  })
  setup.dialog.replace(() => <DialogRoster />)
  await setup.waitForFrame((frame) => frame.includes("Orchestration") && frame.includes("Configure models"))
  return {
    setup,
    posted,
    planRequests,
    async [Symbol.asyncDispose]() {
      await setup[Symbol.asyncDispose]()
    },
  }
}

async function move(setup: Awaited<ReturnType<typeof renderLocal>>, notches: number, direction: "down" | "up" = "down") {
  for (let index = 0; index < notches; index++) setup.mockInput.pressArrow(direction)
  await setup.renderOnce()
}

test("patch helpers build merge-safe configuration updates", () => {
  expect(tierPatch("build", "small")).toEqual({ agents: { build: { tier: "small" } } })
  expect(tierPatch("build", "medium")).toEqual({ agents: { build: { tier: "medium" } } })
  expect(tierPatch("build", "strong")).toEqual({ agents: { build: { tier: "strong" } } })
  expect(tierPatch("build", "inherit")).toEqual({ agents: { build: { tier: null } } })
  expect(agentModelPatch("build", "provider/first#high")).toEqual({
    agents: { build: { model: "provider/first#high" } },
  })
  expect(agentModelPatch("build", null)).toEqual({ agents: { build: { model: null } } })
  expect(agentModelsPatch("build", ["provider/first"], "primary")).toEqual({
    agents: { build: { models: ["provider/first"], selection: "primary" } },
  })
  expect(agentModelsPatch("build", null, null)).toEqual({
    agents: { build: { models: null, selection: null } },
  })
  expect(agentSelectionPatch("build", "ordered")).toEqual({ agents: { build: { selection: "ordered" } } })
  expect(presetActivePatch("cheap")).toEqual({ preset: "cheap" })
  expect(presetActivePatch(null)).toEqual({ preset: null })
  expect(presetDeletePatch("cheap")).toEqual({ presets: { cheap: null } })
  expect(presetCreatePatch("deep")).toEqual({ presets: { deep: {} } })
  expect(presetChoicePatch("cheap", "explore", { tier: "small", model: null })).toEqual({
    presets: { cheap: { explore: { tier: "small", model: null } } },
  })
  expect(presetChoicePatch("cheap", "explore", null)).toEqual({ presets: { cheap: { explore: null } } })
  expect(taskPatch("research", { tier: "medium" })).toEqual({ orchestration: { tasks: { research: { tier: "medium" } } } })
  expect(taskPatch("research", { tier: null })).toEqual({ orchestration: { tasks: { research: { tier: null } } } })
  expect(taskDeletePatch("review")).toEqual({ orchestration: { tasks: { review: null } } })
  expect(schedulerPatch({ isolation: "auto" })).toEqual({ orchestration: { scheduler: { isolation: "auto" } } })
  expect(fallbackPatch(["provider/first", "provider/second"])).toEqual({
    fallback: ["provider/first", "provider/second"],
  })
  expect(fallbackPatch([])).toEqual({ fallback: null })
  expect(councilModelsPatch(["provider/first"])).toEqual({ council: { models: ["provider/first"] } })
  expect(councilModelsPatch([])).toEqual({ council: { models: null } })
  expect(councilSynthesizerPatch(null)).toEqual({ council: { synthesizer: null } })
})

test("usableModels prefers active chat models that can call tools and read text", () => {
  const base = model("first")
  const usable = usableModels([
    base,
    { ...model("deprecated"), status: "deprecated" },
    { ...model("no-tools"), capabilities: { ...base.capabilities, tools: false } },
    { ...model("beta"), status: "beta" },
  ])
  expect(usable.map((item) => item.id)).toEqual(["first"])
  expect(usableModels([{ ...model("beta"), status: "beta" }]).map((item) => item.id)).toEqual(["beta"])
})

test("overview shows tier resolution, active preset, flags, and configuration paths", async () => {
  await using harness = await renderRoster({
    state: state({
      activePreset: "cheap",
      presets: [{ name: "cheap", choices: [] }],
    }),
  })
  const frame = await frameContaining(harness.setup, "Active preset: cheap")
  expect(frame).toContain("Tiers:")
  expect(frame).toContain("small → provider/first (heuristic)")
  expect(frame).toContain("Flags: 3/3")
  expect(frame).toContain("/tmp/opencode/opencode.json")
  expect(frame).toContain("Run /check for configuration diagnostics")
})

test("editing an agent tier posts the merge patch", async () => {
  const posted: unknown[] = []
  await using harness = await renderRoster({ posted })
  const { setup } = harness
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("Agents") && frame.includes("build"))
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("Agent · build") && frame.includes("Model tier"))
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("Model tier · build") && frame.includes("inherit"))
  await move(setup, 1)
  setup.mockInput.pressEnter()
  await setup.waitFor(() => posted.length > 0)
  expect(posted[0]).toEqual({ agents: { build: { tier: "small" } } })
})

test("editing an agent model pin posts the selected model ref", async () => {
  const posted: unknown[] = []
  await using harness = await renderRoster({ posted })
  const { setup } = harness
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("Agents") && frame.includes("build"))
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("Agent · build") && frame.includes("Model pin"))
  await move(setup, 1)
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("Model pin · build") && frame.includes("provider/second"))
  setup.mockInput.pressEnter()
  await setup.waitFor(() => posted.length > 0)
  expect(posted[0]).toEqual({ agents: { build: { model: "provider/first" } } })
})

test("adding a candidate model posts models and ordered selection", async () => {
  const posted: unknown[] = []
  await using harness = await renderRoster({ posted })
  const { setup } = harness
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("Agents") && frame.includes("build"))
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("Agent · build") && frame.includes("Candidate models"))
  await move(setup, 2)
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("Candidate models · build") && frame.includes("Add candidate model"))
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("Add candidate model") && frame.includes("provider/second"))
  setup.mockInput.pressEnter()
  await setup.waitFor(() => posted.length > 0)
  expect(posted[0]).toEqual({ agents: { build: { models: ["provider/first"], selection: "ordered" } } })
})

test("activating and deactivating a preset persists the active preset", async () => {
  const posted: unknown[] = []
  await using harness = await renderRoster({
    posted,
    state: state({ presets: [{ name: "cheap", choices: [{ agent: "explore", tier: "small" }] }] }),
  })
  const { setup } = harness
  await move(setup, 1)
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("Presets") && frame.includes("cheap"))
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("Preset · cheap") && frame.includes("Set active"))
  setup.mockInput.pressEnter()
  await setup.waitFor(() => posted.length > 0)
  expect(posted[0]).toEqual({ preset: "cheap" })
})

test("creating a preset prompts for a name and posts an empty preset", async () => {
  const posted: unknown[] = []
  await using harness = await renderRoster({ posted })
  const { setup } = harness
  await move(setup, 1)
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("Presets") && frame.includes("Create preset"))
  await move(setup, 1)
  setup.mockInput.pressEnter()
  await setup.waitForFrame(
    (frame) => frame.includes("Create preset") && setup.renderer.currentFocusedRenderable instanceof TextareaRenderable,
  )
  await setup.mockInput.typeText("deep")
  await setup.renderOnce()
  setup.mockInput.pressEnter()
  await setup.waitFor(() => posted.length > 0)
  expect(posted[0]).toEqual({ presets: { deep: {} } })
})

test("overriding a built-in task tier posts a task profile patch", async () => {
  const posted: unknown[] = []
  await using harness = await renderRoster({
    posted,
    state: state({
      tasks: [
        { name: "research", agent: "explore", tier: "small", source: "builtin" },
        { name: "review", agent: "reviewer", tier: "strong", verify: "typecheck", source: "overridden" },
      ],
    }),
  })
  const { setup } = harness
  await move(setup, 2)
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("Tasks & Scheduler") && frame.includes("research"))
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("Task · research") && frame.includes("Model tier"))
  await move(setup, 1)
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("Model tier · research") && frame.includes("medium"))
  await move(setup, 1)
  setup.mockInput.pressEnter()
  await setup.waitFor(() => posted.length > 0)
  expect(posted[0]).toEqual({ orchestration: { tasks: { research: { tier: "medium" } } } })
})

test("resetting an overridden task deletes the override", async () => {
  const posted: unknown[] = []
  await using harness = await renderRoster({
    posted,
    state: state({
      tasks: [
        { name: "research", agent: "explore", tier: "small", source: "builtin" },
        { name: "review", agent: "reviewer", tier: "strong", verify: "typecheck", source: "overridden" },
      ],
    }),
  })
  const { setup } = harness
  await move(setup, 2)
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("Tasks & Scheduler") && frame.includes("review"))
  await move(setup, 1)
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("Task · review") && frame.includes("Reset to built-in"))
  await move(setup, 4)
  setup.mockInput.pressEnter()
  await setup.waitFor(() => posted.length > 0)
  expect(posted[0]).toEqual({ orchestration: { tasks: { review: null } } })
})

test("changing scheduler isolation posts a scheduler patch", async () => {
  const posted: unknown[] = []
  await using harness = await renderRoster({ posted })
  const { setup } = harness
  await move(setup, 2)
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("Tasks & Scheduler") && frame.includes("Scheduler settings"))
  await move(setup, 1)
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("Scheduler settings") && frame.includes("Isolation"))
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("Isolation") && frame.includes("worktree"))
  await move(setup, 1)
  setup.mockInput.pressEnter()
  await setup.waitFor(() => posted.length > 0)
  expect(posted[0]).toEqual({ orchestration: { scheduler: { isolation: "auto" } } })
})

test("adding a fallback model posts the appended fallback chain", async () => {
  const posted: unknown[] = []
  await using harness = await renderRoster({
    posted,
    state: state({ fallback: ["provider/second"] }),
  })
  const { setup } = harness
  await move(setup, 3)
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("Council & Fallback") && frame.includes("Fallback chain"))
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("Fallback chain") && frame.includes("Add fallback model"))
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("Add fallback model") && frame.includes("provider/second"))
  setup.mockInput.pressEnter()
  await setup.waitFor(() => posted.length > 0)
  expect(posted[0]).toEqual({ fallback: ["provider/second", "provider/first"] })
})

test("setup wizard previews and applies the plan patch", async () => {
  const posted: unknown[] = []
  const planRequests: unknown[] = []
  await using harness = await renderRoster({ posted, planRequests, state: state({ orchestration: { tiers: {} } }) })
  const { setup } = harness
  await move(setup, 4)
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("Configure models") && frame.includes("Preview & apply"))
  await setup.waitForFrame((frame) => frame.includes("provider/second"))
  await move(setup, 3)
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("Setup preview"))
  await setup.waitForFrame((frame) => frame.includes("Apply configuration") && frame.includes("Tier mappings"))
  expect(planRequests.at(-1)).toEqual({
    small: "provider/first",
    medium: "provider/second",
    strong: "provider/second",
  })
  setup.mockInput.pressEnter()
  await setup.waitFor(() => posted.length > 0)
  expect(posted[0]).toEqual(defaultPlan().patch)
})

test("setup preview blocks apply when no usable model exists", async () => {
  const blocked = defaultPlan()
  blocked.diagnostics = [{ tier: "small", code: "no-usable-model", message: "No usable chat model exists." }]
  await using harness = await renderRoster({ state: state({ orchestration: { tiers: {} } }), plan: blocked })
  const { setup } = harness
  await move(setup, 4)
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("Configure models") && frame.includes("Preview & apply"))
  await setup.waitForFrame((frame) => frame.includes("provider/second"))
  await move(setup, 3)
  setup.mockInput.pressEnter()
  await setup.waitForFrame(
    (frame) =>
      frame.includes("Setup preview") &&
      frame.includes("No usable chat model exists.") &&
      !frame.includes("Apply configuration"),
  )
})

async function frameContaining(setup: Awaited<ReturnType<typeof renderLocal>>, text: string) {
  let frame = ""
  await setup.waitForFrame((rendered) => {
    frame = rendered
    return rendered.includes(text)
  })
  return frame
}
