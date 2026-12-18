import { describe, expect, test } from "bun:test"
import { Option, Schema } from "effect"
import { TaskScheduler } from "../src/task-scheduler.js"

describe("TaskScheduler Definition", () => {
  test("defines the scheduler get method and changed event", async () => {
    expect(TaskScheduler.Definition.id).toBe("opencode.scheduler")
    expect(Object.keys(TaskScheduler.Definition.methods)).toEqual(["get"])
    expect(Object.keys(TaskScheduler.Definition.events)).toEqual(["changed"])

    const input = TaskScheduler.Definition.methods.get.input
    expect(await input["~standard"].validate({ sessionID: "ses_task" })).toEqual({
      value: { sessionID: "ses_task" },
    })
    const invalid = await input["~standard"].validate({})
    expect("issues" in invalid).toBe(true)

    const changed = TaskScheduler.Definition.events.changed.schema
    expect(await changed["~standard"].validate({ sessionID: "ses_task", state: null })).toEqual({
      value: { sessionID: "ses_task", state: null },
    })
  })

  test("decodes workspace metadata including conflict details", () => {
    const workspace: TaskScheduler.Workspace = {
      kind: "jj-workspace",
      state: "conflict",
      path: "/workspace/task-build",
      bookmark: "task/build",
      change: "znnsty",
      conflictFiles: ["src/a.ts", "src/b.ts"],
      reason: "merge conflict in derived tree",
      createdAt: 1,
      updatedAt: 2,
    }
    expect(Schema.decodeUnknownSync(TaskScheduler.Workspace)(workspace)).toEqual(workspace)
  })
})

describe("TaskScheduler.Execution", () => {
  const decodeExecution = Schema.decodeUnknownSync(TaskScheduler.Execution)
  const encodeExecution = Schema.encodeSync(TaskScheduler.Execution)

  test("round-trips model selection metadata and accepts legacy executions", () => {
    const execution: TaskScheduler.Execution = {
      agent: "general",
      model: "anthropic/claude#high",
      provider: "anthropic",
      selection: "primary",
      modelReason: "  primary agent selected the strong candidate  ",
      fallbackFrom: "openai/gpt-5",
      profile: "implementation",
    }
    const decoded = decodeExecution(execution)
    expect(decoded).toEqual({
      ...execution,
      modelReason: "primary agent selected the strong candidate",
    })
    expect(encodeExecution(decoded)).toEqual({
      ...execution,
      modelReason: "primary agent selected the strong candidate",
    })

    const legacy = { agent: "general", model: "openai/gpt-5", provider: "openai" }
    expect(decodeExecution(legacy)).toEqual(legacy)
    for (const selection of ["primary", "ordered", "explicit", "fallback", "tier"] as const)
      expect(decodeExecution({ agent: "general", selection })).toEqual({ agent: "general", selection })
  })

  test("rejects invalid selection metadata", () => {
    const base = { agent: "general" }
    for (const execution of [
      { ...base, selection: "random" },
      { ...base, modelReason: "   " },
      { ...base, modelReason: "x".repeat(TaskScheduler.MAX_MODEL_REASON + 1) },
      { ...base, fallbackFrom: "openai" },
      { ...base, fallbackFrom: "openai/gpt#" },
      { ...base, profile: "  " },
      { ...base, profile: "x".repeat(TaskScheduler.MAX_PROFILE + 1) },
    ])
      expect(() => decodeExecution(execution)).toThrow()
  })

  test("state codec preserves execution selection metadata and legacy state", () => {
    const state: TaskScheduler.State = {
      tasks: [
        {
          id: "a",
          title: "Task a",
          status: "active",
          dependsOn: [],
          attempts: 1,
          execution: {
            agent: "general",
            model: "anthropic/claude#high",
            provider: "anthropic",
            selection: "fallback",
            modelReason: "primary model unavailable",
            fallbackFrom: "openai/gpt-5",
            profile: "implementation",
          },
        },
      ],
      updatedAt: 10,
    }
    expect(Option.getOrThrow(TaskScheduler.decodeState(TaskScheduler.encodeState(state)))).toEqual(state)

    const legacy: TaskScheduler.State = {
      tasks: [
        {
          id: "a",
          title: "Task a",
          status: "pending",
          dependsOn: [],
          attempts: 0,
          execution: { agent: "general", model: "openai/gpt-5", provider: "openai" },
        },
      ],
      updatedAt: 1,
    }
    expect(Option.getOrThrow(TaskScheduler.decodeState(legacy))).toEqual(legacy)
  })
})
