import { describe, expect } from "bun:test"
import path from "path"
import { Effect, Layer } from "effect"
import { ChatCompletions } from "@opencode/ai/apis"
import { TestLLM } from "@opencode/ai/testing"
import { Agent } from "@opencode/core/agent"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNodePlatform } from "@opencode/core/effect/app-node-platform"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { Flag } from "@opencode/core/flag"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Model } from "@opencode/core/model"
import { Provider } from "@opencode/core/provider"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { tempGlobalLayer } from "../fixture/global"
import { offlineModels } from "../fixture/models"
import { tmpdirScoped } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"
import { languageModel } from "../../../ai/test/lib/model"

const llmLayer = TestLLM.layer({ fallback: TestLLM.text("Review complete", "review") })
const it = testEffect(
  Layer.merge(
    llmLayer,
    AppNodeBuilder.build(LayerNode.group([Session.node, LocationServiceMap.node]), [
      Global.node.replace(tempGlobalLayer),
      offlineModels,
      Watcher.node.replace(Watcher.configured({ enabled: false })),
      LayerNodePlatform.aiClient.replace(llmLayer),
      SessionRunnerModel.node.replace(
        Layer.succeed(SessionRunnerModel.Service, {
          select: (session) => Effect.fail(new SessionRunnerModel.ModelNotSelectedError({ sessionID: session.id })),
          resolve: (session) =>
            Effect.succeed(
              SessionRunnerModel.resolved(
                languageModel({
                  id: session.model?.id ?? "parent",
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
    ]),
  ),
)

const parentModel = Model.Ref.make({ id: Model.ID.make("parent"), providerID: Provider.ID.make("test") })

describe("review commands", () => {
  it.live("starts a reviewer child session for /review and reports findings to the parent", () =>
    Effect.gen(function* () {
      const parent = yield* project()
      const sessions = yield* Session.Service
      const llm = yield* TestLLM.Test
      const gate = yield* llm.gate()

      yield* sessions.command({ sessionID: parent.id, command: "review", text: "" })
      yield* gate.started
      const children = (yield* sessions.list({ parentID: parent.id })).data
      expect(children).toHaveLength(1)
      const child = children[0]
      if (!child) return yield* Effect.die("Expected a child session")
      expect(child).toMatchObject({
        agent: "reviewer",
        model: parentModel,
        title: "Review: uncommitted changes",
      })
      // The command spawns a child instead of reviewing in the parent session.
      expect(yield* sessions.get(parent.id)).toMatchObject({ agent: "build", model: parentModel })
      expect(yield* sessions.context(parent.id)).toEqual([])
      expect((yield* sessions.context(child.id)).filter((message) => message.type === "user")).toMatchObject([
        {
          text: "You are a subagent spawned by another session.\nReview target: uncommitted changes",
        },
      ])

      yield* gate.release
      yield* llm.wait(2)
      yield* sessions.wait(parent.id)
      const notices = (yield* sessions.context(parent.id)).filter((message) => message.type === "synthetic")
      expect(notices).toMatchObject([{ metadata: { source: "subagent", childID: child.id, state: "completed" } }])
      expect(notices[0]?.text).toContain("Review complete")
    }),
  )

  for (const target of [
    "abc1234",
    "main..HEAD",
    "feature/review",
    "https://github.com/org/repo/pull/42",
  ]) {
    it.live(`passes /review target ${target} to the reviewer child`, () =>
      Effect.gen(function* () {
        const parent = yield* project()
        const sessions = yield* Session.Service
        const llm = yield* TestLLM.Test
        const gate = yield* llm.gate()

        yield* sessions.command({ sessionID: parent.id, command: "review", text: `  ${target}  ` })
        yield* gate.started
        const children = (yield* sessions.list({ parentID: parent.id })).data
        expect(children).toHaveLength(1)
        const child = children[0]
        if (!child) return yield* Effect.die("Expected a child session")
        expect(child).toMatchObject({ agent: "reviewer", title: `Review: ${target}` })
        expect((yield* sessions.context(child.id)).filter((message) => message.type === "user")).toMatchObject([
          {
            text: `You are a subagent spawned by another session.\nReview target: ${target}`,
          },
        ])
        yield* gate.release
        yield* llm.wait(2)
        yield* sessions.wait(parent.id)
      }),
    )
  }

  it.live("starts a security child session for /security and reports findings to the parent", () =>
    Effect.gen(function* () {
      const parent = yield* project()
      const sessions = yield* Session.Service
      const llm = yield* TestLLM.Test
      const gate = yield* llm.gate()

      yield* sessions.command({ sessionID: parent.id, command: "security", text: "" })
      yield* gate.started
      const children = (yield* sessions.list({ parentID: parent.id })).data
      expect(children).toHaveLength(1)
      const child = children[0]
      if (!child) return yield* Effect.die("Expected a child session")
      expect(child).toMatchObject({
        agent: "security",
        model: parentModel,
        title: "Security: uncommitted changes",
      })
      expect(yield* sessions.get(parent.id)).toMatchObject({ agent: "build", model: parentModel })
      expect(yield* sessions.context(parent.id)).toEqual([])
      expect((yield* sessions.context(child.id)).filter((message) => message.type === "user")).toMatchObject([
        {
          text: "You are a subagent spawned by another session.\nAudit security target: uncommitted changes",
        },
      ])

      yield* gate.release
      yield* llm.wait(2)
      yield* sessions.wait(parent.id)
      const notices = (yield* sessions.context(parent.id)).filter((message) => message.type === "synthetic")
      expect(notices).toMatchObject([{ metadata: { source: "subagent", childID: child.id, state: "completed" } }])
      expect(notices[0]?.text).toContain("Review complete")
    }),
  )

  it.live("passes /security target to the security child", () =>
    Effect.gen(function* () {
      const parent = yield* project()
      const sessions = yield* Session.Service
      const llm = yield* TestLLM.Test
      const gate = yield* llm.gate()

      yield* sessions.command({ sessionID: parent.id, command: "security", text: "release-2.0" })
      yield* gate.started
      const children = (yield* sessions.list({ parentID: parent.id })).data
      expect(children).toHaveLength(1)
      const child = children[0]
      if (!child) return yield* Effect.die("Expected a child session")
      expect(child).toMatchObject({ agent: "security", title: "Security: release-2.0" })
      expect((yield* sessions.context(child.id)).filter((message) => message.type === "user")).toMatchObject([
        {
          text: "You are a subagent spawned by another session.\nAudit security target: release-2.0",
        },
      ])
      yield* gate.release
      yield* llm.wait(2)
      yield* sessions.wait(parent.id)
    }),
  )

  it.live("uses configured reviewer and security models", () =>
    Effect.gen(function* () {
      const parent = yield* project({ reviewer: "test/reviewer", security: "test/security" })
      const sessions = yield* Session.Service
      const llm = yield* TestLLM.Test

      yield* sessions.command({ sessionID: parent.id, command: "review", text: "HEAD" })
      yield* sessions.command({ sessionID: parent.id, command: "security", text: "HEAD" })
      const children = (yield* sessions.list({ parentID: parent.id })).data
      expect(children).toHaveLength(2)
      expect(children.find((child) => child.agent === "reviewer")?.model).toMatchObject({ id: "reviewer" })
      expect(children.find((child) => child.agent === "security")?.model).toMatchObject({ id: "security" })
      yield* llm.wait(2)
    }),
  )

  it.live("works without agent_roster or other orchestration flags", () =>
    Effect.gen(function* () {
      const parent = yield* project()
      const sessions = yield* Session.Service
      const llm = yield* TestLLM.Test

      yield* sessions.command({ sessionID: parent.id, command: "review", text: "HEAD" })
      yield* sessions.command({ sessionID: parent.id, command: "security", text: "HEAD" })
      const children = (yield* sessions.list({ parentID: parent.id })).data
      expect(children.map((child) => String(child.agent)).sort()).toEqual(["reviewer", "security"])
      yield* llm.wait(2)
    }).pipe(
      Effect.provideService(Flag.Overrides, "-agent_roster,-completion_review,-task-graph,-orchestration_agents"),
    ),
  )

  it.live("rejects unsupported options and extra arguments without spawning a child", () =>
    Effect.gen(function* () {
      const parent = yield* project()
      const sessions = yield* Session.Service
      const fail = (command: "review" | "security", text: string) =>
        sessions.command({ sessionID: parent.id, command, text }).pipe(Effect.flip)
      const message = (error: unknown) =>
        error instanceof Error ? error.message : typeof error === "object" && error !== null && "message" in error ? String(error.message) : String(error)

      expect(message(yield* fail("review", "--security"))).toContain("/review does not accept --security")
      expect(message(yield* fail("review", "--security"))).toContain("Usage: /review [target]")
      expect(message(yield* fail("review", "--both"))).toContain("/review does not accept --both")
      expect(message(yield* fail("review", "--bogus"))).toContain("Unknown /review option: --bogus")
      expect(message(yield* fail("review", "HEAD extra"))).toContain("/review accepts at most one target")
      expect(message(yield* fail("security", "--review"))).toContain("/security does not accept --review")
      expect(message(yield* fail("security", "--both"))).toContain("/security does not accept --both")
      expect(message(yield* fail("security", "HEAD extra"))).toContain("/security accepts at most one target")
      expect((yield* sessions.list({ parentID: parent.id })).data).toEqual([])
      expect(yield* sessions.context(parent.id)).toEqual([])
    }),
  )
})

function project(models: { reviewer?: string; security?: string } = {}) {
  return Effect.gen(function* () {
    const tmp = yield* tmpdirScoped()
    if (models.reviewer !== undefined || models.security !== undefined) {
      yield* Effect.promise(() =>
        Bun.write(
          path.join(tmp.path, "opencode.json"),
          JSON.stringify({
            agents: {
              ...(models.reviewer === undefined ? {} : { reviewer: { mode: "subagent", model: models.reviewer } }),
              ...(models.security === undefined ? {} : { security: { mode: "subagent", model: models.security } }),
            },
          }),
        ),
      )
    }
    const sessions = yield* Session.Service
    return yield* sessions.create({
      location: { directory: AbsolutePath.make(tmp.path) },
      title: "Parent session",
      agent: Agent.ID.make("build"),
      model: parentModel,
    })
  })
}
