import { describe, expect } from "bun:test"
import { Effect, Layer, Schema } from "effect"
import { ChatCompletions } from "@opencode/ai/apis"
import { TestLLM } from "@opencode/ai/testing"
import { Agent } from "@opencode/core/agent"
import { Config } from "@opencode/core/config"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNodePlatform } from "@opencode/core/effect/app-node-platform"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { Job } from "@opencode/core/job"
import { KV } from "@opencode/core/kv"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Model } from "@opencode/core/model"
import { GoalPlugin } from "@opencode/core/plugin/goal"
import { PluginHost } from "@opencode/core/plugin/host"
import { Provider } from "@opencode/core/provider"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { Document, Info } from "@opencode/schema/config"
import { ConfigExperimental } from "@opencode/schema/config/experimental"
import { Goal } from "@opencode/schema/goal"
import { TaskRun } from "@opencode/schema/task-run"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { tempGlobalLayer } from "../fixture/global"
import { offlineModels } from "../fixture/models"
import { tmpdirScoped } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"
import { languageModel } from "../../../ai/test/lib/model"

const llmLayer = TestLLM.layer({ fallback: TestLLM.text("Working on it", "work") })

const testLayer = (enabled: boolean) =>
  Layer.merge(
    llmLayer,
    AppNodeBuilder.build(
      LayerNode.group([Session.node, LocationServiceMap.node, Job.node, KV.node, Agent.node]),
      [
        Global.node.replace(tempGlobalLayer),
        offlineModels,
        Watcher.node.replace(Watcher.configured({ enabled: false })),
        Config.node.replace(
          Config.testLayer([
            new Document({
              type: "document",
              info: new Info({
                experimental: new ConfigExperimental.Info({
                  "task-graph": true,
                  completion_review: true,
                  ...(enabled ? { orchestration_agents: true } : {}),
                }),
                orchestration: { completion: { agents: ["reviewer", "security"] } },
              }),
            }),
          ]),
        ),
        LayerNodePlatform.aiClient.replace(llmLayer),
        SessionRunnerModel.node.replace(
          Layer.succeed(SessionRunnerModel.Service, {
            select: (session) => Effect.fail(new SessionRunnerModel.ModelNotSelectedError({ sessionID: session.id })),
            resolve: (session) =>
              Effect.succeed(
                SessionRunnerModel.resolved(
                  languageModel({
                    id: session.model?.id ?? "goal",
                    provider: "test",
                    api: ChatCompletions.with({ baseURL: "https://api.openai.com/v1", metadataKey: "openai" }),
                  }),
                  {
                    capabilities: { tools: true, input: ["text"], output: ["text"] },
                    cost: [],
                    limit: { context: 200_000, output: 32_000 },
                  },
                ),
              ),
          }),
        ),
      ],
    ),
  )

const itOn = testEffect(testLayer(true))
const itOff = testEffect(testLayer(false))
const model = Model.Ref.make({ id: Model.ID.make("goal"), providerID: Provider.ID.make("test") })

describe("orchestration agents", () => {
  itOn.live("starts /divide without switching the Conductor agent and keeps legacy conductor sessions working", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      const sessions = yield* Session.Service
      const session = yield* sessions.create({
        location: { directory: AbsolutePath.make(tmp.path) },
        title: "Conductor session",
        agent: Agent.ID.make("build"),
        model,
      })
      yield* sessions.command({ sessionID: session.id, command: "divide", text: "Ship the feature" })
      expect((yield* sessions.get(session.id)).agent).toBe(Agent.ID.make("build"))
      const kv = yield* KV.Service
      const storage = PluginHost.storage(kv, GoalPlugin.Plugin.id)
      const raw = yield* storage.get(`session:${session.id}`)
      const state = Schema.decodeUnknownSync(Goal.State)(raw)
      expect(state).toMatchObject({ orchestration: true })
      expect(state.conductor).toBeUndefined()
      expect(state.previousAgent).toBeUndefined()
      // /divide without --reviewer/--security does not inherit configured completion auditors.
      expect(state.completion).toBeUndefined()
      yield* sessions.command({ sessionID: session.id, command: "goal", text: "clear" })
      expect((yield* sessions.get(session.id)).agent).toBe(Agent.ID.make("build"))
    }),
  )

  itOn.live("moves /ulw from Planner to Conductor and restores Planner on clear", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      const sessions = yield* Session.Service
      const session = yield* sessions.create({
        location: { directory: AbsolutePath.make(tmp.path) },
        title: "Planner to Conductor",
        agent: Agent.ID.make("plan"),
        model,
      })
      yield* sessions.command({ sessionID: session.id, command: "ulw", text: "Ship the feature" })
      expect((yield* sessions.get(session.id)).agent).toBe(Agent.ID.make("build"))
      const kv = yield* KV.Service
      const storage = PluginHost.storage(kv, GoalPlugin.Plugin.id)
      const raw = yield* storage.get(`session:${session.id}`)
      const state = Schema.decodeUnknownSync(Goal.State)(raw)
      expect(state).toMatchObject({ previousAgent: "plan", orchestration: true })
      const rawRun = yield* storage.get(`taskrun:${session.id}`)
      expect(Schema.decodeUnknownSync(TaskRun.State)(rawRun)).toMatchObject({ source: "ulw", status: "active" })
      yield* sessions.command({ sessionID: session.id, command: "ulw", text: "clear" })
      expect((yield* sessions.get(session.id)).agent).toBe(Agent.ID.make("plan"))
    }),
  )

  itOn.live("moves /divide from Planner to Conductor and restores Planner on clear", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      const sessions = yield* Session.Service
      const session = yield* sessions.create({
        location: { directory: AbsolutePath.make(tmp.path) },
        title: "Planner to Divide Conductor",
        agent: Agent.ID.make("plan"),
        model,
      })
      yield* sessions.command({ sessionID: session.id, command: "divide", text: "Ship the feature" })
      expect((yield* sessions.get(session.id)).agent).toBe(Agent.ID.make("build"))
      const kv = yield* KV.Service
      const storage = PluginHost.storage(kv, GoalPlugin.Plugin.id)
      const raw = yield* storage.get(`session:${session.id}`)
      const state = Schema.decodeUnknownSync(Goal.State)(raw)
      expect(state.previousAgent).toBe("plan")
      yield* sessions.command({ sessionID: session.id, command: "goal", text: "clear" })
      expect((yield* sessions.get(session.id)).agent).toBe(Agent.ID.make("plan"))
    }),
  )

  itOff.live("keeps /divide working without conductor state when the flag is off", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      const sessions = yield* Session.Service
      const session = yield* sessions.create({
        location: { directory: AbsolutePath.make(tmp.path) },
        title: "Normal agents",
        agent: Agent.ID.make("build"),
        model,
      })
      yield* sessions.command({ sessionID: session.id, command: "divide", text: "Prepare the work" })
      expect((yield* sessions.get(session.id)).agent).toBe(Agent.ID.make("build"))
      const kv = yield* KV.Service
      const storage = PluginHost.storage(kv, GoalPlugin.Plugin.id)
      const raw = yield* storage.get(`session:${session.id}`)
      const state = Schema.decodeUnknownSync(Goal.State)(raw)
      expect(state.conductor).toBeUndefined()
      expect(state.previousAgent).toBeUndefined()
    }),
  )
})
