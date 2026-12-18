import { Agent } from "@opencode/core/agent"
import { expect } from "bun:test"
import { DateTime, Effect, Layer } from "effect"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Location } from "@opencode/core/location"
import { Model } from "@opencode/core/model"
import { ModelResolver } from "@opencode/core/model-resolver"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { Project } from "@opencode/core/project"
import { Provider } from "@opencode/core/provider"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { Money } from "@opencode/schema/money"
import { location } from "./fixture/location"
import { it } from "./lib/effect"

const ref = location({ directory: AbsolutePath.make("test") })
const layer = AppNodeBuilder.build(
  LayerNode.group([
    Provider.node,
    Model.node,
    ModelResolver.node,
    PluginHooks.node,
    SessionRunnerModel.node,
  ]),
  [Location.node.replace(Layer.succeed(Location.Service, Location.Service.of(ref)))],
)
const alpha = Provider.ID.make("alpha")
const beta = Provider.ID.make("beta")
const missing = Provider.ID.make("missing")
const a = Model.ID.make("a")
const b = Model.ID.make("b")
const bMissing = Model.ID.make("b-missing")

const session = (model: { readonly providerID: Provider.ID; readonly id: Model.ID }) =>
  Session.Info.make({
    id: Session.ID.make("ses_runner_model_hook"),
    projectID: Project.ID.global,
    title: "test",
    model,
    cost: Money.USD.zero,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: DateTime.makeUnsafe(0), updated: DateTime.makeUnsafe(0) },
    location: ref,
  })

const setup = Effect.gen(function* () {
  const providers = yield* Provider.Service
  const models = yield* Model.Service
  const runner = yield* SessionRunnerModel.Service
  const hooks = yield* PluginHooks.Service
  yield* providers.transform((editor) => {
    for (const providerID of [alpha, beta])
      editor.update(providerID, (provider) => {
        provider.package = "@opencode/ai/providers/openai"
      })
    editor.models.update(alpha, a, () => {})
    editor.models.update(beta, b, () => {})
  })
  return { models, runner, hooks }
})

it.effect("a hook routes a primary request to another provider", () =>
  Effect.gen(function* () {
    const fixture = yield* setup
    yield* fixture.hooks.register("session", "experimental.model.resolve", (event) =>
      Effect.sync(() => {
        event.model = Model.Ref.make({ providerID: beta, id: b })
      }),
    )
    const resolved = yield* fixture.runner.resolve(
      session({ providerID: alpha, id: a }),
      fixture.models.available,
      { kind: "primary", agent: Agent.ID.make("build") },
    )
    expect(resolved.ref).toEqual(Model.Ref.make({ providerID: beta, id: b }))
    expect(String(resolved.model.id)).toBe("b")
  }).pipe(Effect.provide(layer)),
)

it.effect("a hook routing to an unregistered provider fails with ModelUnavailableError", () =>
  Effect.gen(function* () {
    const fixture = yield* setup
    yield* fixture.hooks.register("session", "experimental.model.resolve", (event) =>
      Effect.sync(() => {
        event.model = Model.Ref.make({ providerID: missing, id: bMissing })
      }),
    )
    const failure = yield* fixture.runner
      .resolve(session({ providerID: alpha, id: a }), fixture.models.available, {
        kind: "primary",
        agent: Agent.ID.make("build"),
      })
      .pipe(Effect.flip)
    expect(failure).toMatchObject({
      _tag: "SessionRunnerModel.ModelUnavailableError",
      providerID: missing,
      modelID: bMissing,
    })
  }).pipe(Effect.provide(layer)),
)

it.effect("a hook that leaves the model unchanged resolves the session's own model", () =>
  Effect.gen(function* () {
    const fixture = yield* setup
    yield* fixture.hooks.register("session", "experimental.model.resolve", () => Effect.void)
    const resolved = yield* fixture.runner.resolve(
      session({ providerID: alpha, id: a }),
      fixture.models.available,
      { kind: "primary", agent: Agent.ID.make("build") },
    )
    expect(resolved.ref).toEqual(Model.Ref.make({ providerID: alpha, id: a }))
    expect(String(resolved.model.id)).toBe("a")
  }).pipe(Effect.provide(layer)),
)
