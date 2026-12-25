import { describe, expect } from "bun:test"
import { Effect, Layer, Stream } from "effect"
import { Agent } from "@opencode/core/agent"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Flag } from "@opencode/core/flag"
import { Model } from "@opencode/core/model"
import { Provider } from "@opencode/core/provider"
import { Session } from "@opencode/core/session"
import { Tool } from "@opencode/core/tool"
import { TaskWriteTool } from "@opencode/core/tool/plugin/taskgraph"
import { Document, Info, type Entry } from "@opencode/schema/config"
import { ConfigExperimental } from "@opencode/schema/config/experimental"
import { testEffect } from "./lib/effect"
import { permissionLayer } from "./lib/permission"
import { executeTool, registerToolPlugin, toolDefinitions, toolIdentity, toolNodeReplacements } from "./lib/tool"

const sessionID = Session.ID.make("ses_task_graph_tool_test")
const enabled = new ConfigExperimental.Info({ "task-graph": true })
const tasks = [
  { id: "design", title: "Design", status: "done", dependsOn: [] },
  { id: "build", title: "Build", status: "active", dependsOn: ["design"] },
] as const

const it = testEffect(AppNodeBuilder.build(Tool.node, toolNodeReplacements()))

const setup = (experimental: ConfigExperimental.Info | undefined, candidate = false) =>
  Effect.gen(function* () {
    const agent = {
      ...Agent.Info.default(Agent.ID.make("general")),
      name: Agent.Name.make("general"),
      mode: "subagent" as const,
      ...(candidate
        ? {
            models: [
              Model.Ref.make({ providerID: Provider.ID.make("openai"), id: Model.ID.make("gpt-5") }),
              Model.Ref.make({ providerID: Provider.ID.make("anthropic"), id: Model.ID.make("claude") }),
            ],
            selection: "ordered" as const,
          }
        : {}),
    }
    const agents = Agent.Service.of({
      transform: () => Effect.die(new Error("unused")),
      reload: () => Effect.die(new Error("unused")),
      get: (id) => Effect.succeed(id === agent.id ? agent : undefined),
      resolve: (id) => Effect.succeed(id === agent.id || id === agent.name ? agent : undefined),
      select: () => Effect.die(new Error("unused")),
      list: () => Effect.succeed([agent]),
    })
    yield* registerToolPlugin(TaskWriteTool.Plugin, { event: { subscribe: () => Stream.never } }).pipe(
      Effect.provide(Flag.testLayer([document(experimental)])),
      Effect.provide(permissionLayer({ assert: () => Effect.void })),
      Effect.provide(Layer.succeed(Agent.Service, agents)),
    )
    return yield* Tool.Service
  })

const names = (registry: Tool.Interface) =>
  toolDefinitions(registry).pipe(Effect.map((definitions) => definitions.map((definition) => definition.name)))

describe("TaskWriteTool", () => {
  it.effect("is absent unless experimental.task-graph is enabled", () =>
    Effect.gen(function* () {
      expect(yield* names(yield* setup(undefined))).not.toContain(TaskWriteTool.name)
      expect(yield* names(yield* setup(new ConfigExperimental.Info({ "task-graph": false })))).not.toContain(
        TaskWriteTool.name,
      )
    }),
  )

  it.effect("registers taskwrite and summarizes the graph", () =>
    Effect.gen(function* () {
      const registry = yield* setup(enabled)
      const definition = (yield* toolDefinitions(registry)).find((tool) => tool.name === TaskWriteTool.name)

      expect(definition?.description).toContain("explore or research for read-only code search")
      expect(definition?.description).toContain("librarian for external documentation and upstream sources")
      expect(definition?.inputSchema).toHaveProperty("properties.tasks.type", "array")
      expect(definition?.inputSchema).toHaveProperty("properties.tasks.items.required", [
        "id",
        "title",
        "status",
        "dependsOn",
      ])
      expect(
        yield* executeTool(registry, {
          sessionID,
          ...toolIdentity,
          call: { type: "tool-call", id: "call-taskwrite", name: TaskWriteTool.name, input: { tasks } },
        }),
      ).toEqual({
        status: "completed",
        output: { tasks },
        content: [
          {
            type: "text",
            text: [
          "Task graph updated: 1/2 done, 1 active",
          'Active: "Build"',
          "Tasks:",
          "- design [done] Design",
          "- build [active] Build <- design",
        ].join("\n"),
          },
        ],
        metadata: { tasks },
      })
    }),
  )

  it.effect("rejects dependencies that are not in the graph", () =>
    Effect.gen(function* () {
      const registry = yield* setup(enabled)
      const result = yield* executeTool(registry, {
        sessionID,
        ...toolIdentity,
        call: {
          type: "tool-call",
          id: "call-taskwrite-invalid",
          name: TaskWriteTool.name,
          input: { tasks: [{ id: "a", title: "A", status: "pending", dependsOn: ["missing"] }] },
        },
      })

      expect(result).toMatchObject({
        status: "error",
        error: { message: 'Task "a" depends on unknown task "missing".' },
      })
    }),
  )

  it.effect("validates task models against configured agent candidates and accepts modelReason", () =>
    Effect.gen(function* () {
      const registry = yield* setup(enabled, true)
      const rejected = yield* executeTool(registry, {
        sessionID,
        ...toolIdentity,
        call: {
          type: "tool-call",
          id: "call-taskwrite-candidate",
          name: TaskWriteTool.name,
          input: {
            tasks: [
              {
                id: "a",
                title: "A",
                status: "pending",
                dependsOn: [],
                agent: "general",
                model: "google/gemini",
              },
            ],
          },
        },
      })
      expect(rejected).toMatchObject({
        status: "error",
        error: {
          message:
            'Task "a" model "google/gemini" is not a candidate for agent "general"; allowed: openai/gpt-5, anthropic/claude.',
        },
      })

      const accepted = yield* executeTool(registry, {
        sessionID,
        ...toolIdentity,
        call: {
          type: "tool-call",
          id: "call-taskwrite-candidate-ok",
          name: TaskWriteTool.name,
          input: {
            tasks: [
              {
                id: "a",
                title: "A",
                status: "pending",
                dependsOn: [],
                agent: "general",
                model: "anthropic/claude",
                modelReason: "tests need strong reasoning",
              },
            ],
          },
        },
      })
      expect(accepted).toMatchObject({
        status: "completed",
        output: {
          tasks: [
            {
              id: "a",
              agent: "general",
              model: "anthropic/claude",
              modelReason: "tests need strong reasoning",
            },
          ],
        },
      })
    }),
  )
})

function document(experimental: ConfigExperimental.Info | undefined): Entry {
  return new Document({ type: "document", info: new Info(experimental ? { experimental } : {}) })
}
