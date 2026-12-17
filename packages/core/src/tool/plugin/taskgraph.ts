export * as TaskWriteTool from "./taskgraph.js"

import { ToolFailure } from "@opencode/ai/effect"
import type { Context } from "@opencode/plugin/effect/plugin"
import { TaskGraph } from "@opencode/schema/task-graph"
import { Effect, Option } from "effect"
import { Agent } from "../../agent.js"
import { Config } from "../../config.js"
import { ConfigEntryObserver } from "../../config/plugin/entry-observer.js"
import { Flag } from "../../flag.js"
import { ModelSelection } from "../../model-selection.js"
import { Permission } from "../../permission.js"
import DESCRIPTION from "../taskwrite.txt"

export const name = "taskwrite"

const validateTaskModels = Effect.fn("TaskWriteTool.validateModels")(function* (
  agents: Agent.Interface,
  config: Config.Interface,
  tasks: ReadonlyArray<TaskGraph.Task>,
) {
  const entries = yield* config.entries().pipe(Effect.orElseSucceed(() => []))
  const profiles = Config.latest(entries, "orchestration")?.tasks ?? {}
  const resolved = new Map<string, Agent.Info | undefined>()
  const resolve = Effect.fnUntraced(function* (id: string) {
    if (resolved.has(id)) return resolved.get(id)
    const agent = yield* agents.resolve(id)
    resolved.set(id, agent)
    return agent
  })
  for (const task of tasks) {
    if (task.model === undefined) continue
    const profile = task.profile === undefined ? undefined : profiles[task.profile]
    const agent = yield* resolve(task.agent ?? profile?.agent ?? "general")
    if (agent?.models === undefined || ModelSelection.candidates(agent).length === 0) continue
    if (ModelSelection.isCandidate(agent.models, task.model)) continue
    return `Task "${task.id}" model "${task.model}" is not a candidate for agent "${agent.id}"; allowed: ${ModelSelection.describeCandidates(agent.models)}.`
  }
  return undefined
})

export const Plugin = {
  id: "opencode.tool.taskwrite",
  effect: Effect.fn("TaskWriteTool.Plugin")(function* (ctx: Context) {
    const config = yield* Config.Service
    const flag = yield* Flag.Service
    const permission = yield* Permission.Service
    const agents = Option.getOrUndefined(yield* Effect.serviceOption(Agent.Service))
    // Internal plugins are not re-run on config changes, so reload the tool transform instead.
    yield* ConfigEntryObserver.observe(config, ctx.event, ctx.tool.reload())
    const enabled = () => flag.current()["task-graph"].enabled

    yield* ctx.tool
      .transform((editor) => {
        if (!enabled()) return
        editor.add({
          name,
          options: { codemode: false },
          description: DESCRIPTION,
          input: TaskGraph.Input,
          output: TaskGraph.Output,
          execute: (input, context) =>
            permission
              .assert({
                action: name,
                resources: ["*"],
                save: ["*"],
                sessionID: context.sessionID,
                agent: context.agent,
                source: { type: "tool", messageID: context.messageID, id: context.id },
              })
              .pipe(
                Effect.mapError((error) => new ToolFailure({ message: "Unable to update the task graph", error })),
                Effect.flatMap(() =>
                  Effect.gen(function* () {
                    const issue = TaskGraph.issues(input.tasks)
                    if (issue) return yield* new ToolFailure({ message: issue })
                    const modelIssue =
                      agents === undefined
                        ? undefined
                        : yield* validateTaskModels(agents, config, input.tasks)
                    if (modelIssue !== undefined) return yield* new ToolFailure({ message: modelIssue })
                    return {
                      output: { tasks: input.tasks },
                      content: TaskGraph.summarize(input.tasks),
                      metadata: { tasks: input.tasks },
                    }
                  }),
                ),
              ),
        })
      })
      .pipe(Effect.orDie)
  }),
}
