import { describe, expect, test } from "bun:test"
import { Schema } from "effect"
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
