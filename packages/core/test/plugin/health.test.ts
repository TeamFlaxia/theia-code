import { expect, test } from "bun:test"
import { Config } from "@opencode/core/config"
import { Flag } from "@opencode/core/flag"
import { Model } from "@opencode/core/model"
import { Plugin } from "@opencode/core/plugin"
import { HealthPlugin } from "@opencode/core/plugin/health"
import { Provider } from "@opencode/core/provider"
import { Session } from "@opencode/core/session"
import type { CommandDefinition } from "@opencode/plugin/effect/command"
import type { Document } from "@opencode/schema/config"
import { Effect, Fiber, Option } from "effect"
import { TestClock } from "effect/testing"
import { testEffect } from "../lib/effect"
import { PluginTestLayer } from "./fixture"
import { host } from "./host"
import { withLiveFlags } from "./live-flags"

const it = testEffect(PluginTestLayer)

const catalog = (input: {
  readonly available?: readonly string[]
  readonly activation?: Readonly<Record<string, Provider.Info["activation"]>>
}) => ({
  available: new Set(input.available ?? []),
  activation: new Map(Object.entries(input.activation ?? {})),
})

const document = (experimental: Record<string, unknown>) =>
  Option.getOrThrow(Config.parseInline(JSON.stringify({ experimental })))

const configDocument = (config: Record<string, unknown>) =>
  Option.getOrThrow(Config.parseInline(JSON.stringify(config)))

const allFlags = () => new Set<Flag.Key>(HealthPlugin.PREREQUISITE_FLAGS)

const enabledExcept = (...disabled: Flag.Key[]) =>
  new Set<Flag.Key>(HealthPlugin.PREREQUISITE_FLAGS.filter((key) => !disabled.includes(key)))

const mount = Effect.gen(function* () {
  const definitions: CommandDefinition[] = []
  const synthetic: string[] = []
  const metadata: Array<Record<string, unknown> | undefined> = []
  yield* HealthPlugin.Plugin.effect(
    host({
      command: {
        list: () => Effect.die("unused command.list"),
        transform: (callback) => {
          callback({ add: (definition) => void definitions.push(definition) })
          return Effect.succeed({ dispose: Effect.void })
        },
        reload: () => Effect.die("unused command.reload"),
      },
      session: {
        synthetic: (input) => {
          synthetic.push(input.text)
          metadata.push(input.metadata)
          return Effect.succeed({} as never)
        },
      },
    }),
  )
  const run = (text = "") => {
    const definition = definitions[0]
    if (definition === undefined) return Effect.die("check command was not registered")
    return definition.execute({
      sessionID: Session.ID.make("ses_check"),
      prompt: { text },
      delivery: "steer",
    })
  }
  return { definitions, synthetic, metadata, run }
})

const registered = (overrides: string) => mount.pipe(Effect.provide(Flag.testLayer([], { overrides })))

it.effect("registers /check when health_check is on", () =>
  Effect.gen(function* () {
    const { definitions } = yield* registered("health_check")
    expect(definitions.map((definition) => definition.name)).toEqual(["check"])
    expect(definitions[0]?.description).toBeTruthy()
  }),
)

it.effect("registers /check and posts guidance when health_check is off", () =>
  Effect.gen(function* () {
    const { definitions, synthetic, run } = yield* registered("-health_check")
    expect(definitions.map((definition) => definition.name)).toEqual(["check"])
    yield* run()
    expect(synthetic).toHaveLength(1)
    expect(synthetic[0]).toContain("health_check")
    expect(synthetic[0]).toContain("experimental.health_check: true")
    expect(synthetic[0]).toContain("OPENCODE_FLAGS=health_check")
  }),
)

it.effect("enables /check after a config update without rebuilding the plugin", () =>
  withLiveFlags([], {}, ({ setEntries }) =>
    Effect.gen(function* () {
      const { definitions, synthetic, run } = yield* mount
      yield* run()
      expect(definitions.map((definition) => definition.name)).toEqual(["check"])
      expect(synthetic.at(-1)).toContain("health_check")
      yield* setEntries([document({ health_check: true })])
      yield* run()
      expect(synthetic.at(-1)).toContain("## Check")
    }),
  ),
)

test("collects orchestration task model references and tier selectors", () => {
  const document = Config.parseInline(
    JSON.stringify({
      orchestration: {
        tasks: {
          research: { agent: "explore", tier: "small" },
          implement: { agent: "general", model: "provider/first" },
          review: { agent: "reviewer", model: "provider/missing", verify: "typecheck" },
        },
      },
    }),
  )
  expect(Option.isSome(document)).toBe(true)
  expect(HealthPlugin.collect([Option.getOrThrow(document)])).toEqual([
    { where: "orchestration.tasks.research.tier", value: "@small" },
    { where: "orchestration.tasks.implement.model", value: "provider/first" },
    { where: "orchestration.tasks.review.model", value: "provider/missing" },
  ])
})

test("collects candidate agent model references with indexed labels", () => {
  const document = Config.parseInline(
    JSON.stringify({
      agents: {
        general: { models: ["provider/first", "provider/second"], selection: "primary" },
        explore: { models: ["provider/first"], selection: "ordered" },
        pinned: { model: "provider/first", models: ["provider/second"], selection: "primary" },
        candidateTiered: { models: ["provider/second"], tier: "small" },
        tiered: { tier: "small" },
      },
    }),
  )
  expect(Option.isSome(document)).toBe(true)
  expect(HealthPlugin.collect([Option.getOrThrow(document)])).toEqual([
    { where: "agents.general.models[0]", value: "provider/first" },
    { where: "agents.general.models[1]", value: "provider/second" },
    { where: "agents.explore.models[0]", value: "provider/first" },
    { where: "agents.pinned.model", value: "provider/first" },
    { where: "agents.candidateTiered.models[0]", value: "provider/second" },
    { where: "agents.tiered.tier", value: "@small" },
  ])
})

test("collects malformed candidate model strings so the report marks them invalid", () => {
  // Bypass schema construction to exercise the collector for partially decoded documents.
  const document = {
    type: "document",
    info: {
      agents: {
        general: {
          models: ["provider/first", "invalid", "   ", "provider/second#high"],
          selection: "primary",
        },
      },
    },
  } as unknown as Document
  expect(HealthPlugin.collect([document])).toEqual([
    { where: "agents.general.models[0]", value: "provider/first" },
    { where: "agents.general.models[1]", value: "invalid" },
    { where: "agents.general.models[2]", value: "   " },
    { where: "agents.general.models[3]", value: "provider/second#high" },
  ])
  const text = HealthPlugin.report(HealthPlugin.collect([document]), catalog({ available: ["provider/first", "provider/second"] }))
  expect(text).toContain("- agents.general.models[1] = invalid: invalid")
  expect(text).toContain("- agents.general.models[2] =    : invalid")
  expect(text).toContain("Fix: Use \"provider/model\" or \"provider/model#variant\"")
  expect(text.split("\n").at(-1)).toBe("4 references, 2 problems, 0 hints")
})

test("skips empty preset choices while collecting model references", () => {
  const document = Config.parseInline(
    JSON.stringify({
      presets: {
        cheap: {
          explore: {},
          build: { model: "provider/first" },
          review: { tier: "strong" },
        },
      },
    }),
  )
  const entry = Option.getOrThrow(document)
  expect(HealthPlugin.collect([entry])).toEqual([
    { where: "presets.cheap.build", value: "provider/first" },
    { where: "presets.cheap.review", value: "@strong" },
  ])
  expect(HealthPlugin.report(HealthPlugin.collect([entry]), catalog({ available: ["provider/first"] }))).toContain(
    "2 references, 1 problems, 0 hints",
  )
})

test("reports unavailable and disabled-provider candidate agent models", () => {
  const text = HealthPlugin.report(
    [
      { where: "agents.general.models[0]", value: "provider/first" },
      { where: "agents.general.models[1]", value: "off/second" },
      { where: "agents.general.models[2]", value: "provider/missing" },
    ],
    catalog({ available: ["provider/first"], activation: { off: "disabled" } }),
  )
  expect(text).toContain("- agents.general.models[0] = provider/first: ok")
  expect(text).toContain("- agents.general.models[1] = off/second: provider disabled")
  expect(text).toContain("- agents.general.models[2] = provider/missing: missing")
  expect(text).toContain("  Fix: Enable provider \"off\"")
  expect(text.split("\n").at(-1)).toBe("3 references, 2 problems, 0 hints")
})

test("reports unavailable and disabled-provider orchestration task models", () => {
  const text = HealthPlugin.report(
    [
      { where: "orchestration.tasks.implement.model", value: "provider/first" },
      { where: "orchestration.tasks.review.model", value: "provider/missing" },
      { where: "orchestration.tasks.docs.model", value: "off/first" },
      { where: "orchestration.tasks.research.tier", value: "@small" },
    ],
    catalog({ available: ["provider/first"], activation: { off: "disabled" } }),
    { tiers: new Map([["@small", "provider/first"]]) },
  )
  expect(text).toContain("- orchestration.tasks.implement.model = provider/first: ok")
  expect(text).toContain("- orchestration.tasks.review.model = provider/missing: missing")
  expect(text).toContain("- orchestration.tasks.docs.model = off/first: provider disabled")
  expect(text).toContain(
    "- orchestration.tasks.research.tier = @small: ok (resolved to provider/first)",
  )
  expect(text.split("\n").at(-1)).toBe("4 references, 2 problems, 0 hints")
})

test("reports a reference that resolves", () => {
  const text = HealthPlugin.report(
    [{ where: "agents.build.model", value: "provider/first" }],
    catalog({ available: ["provider/first"] }),
  )
  expect(text).toContain("## Check")
  expect(text).toContain("- agents.build.model = provider/first: ok")
  expect(text).toContain("1 references, 0 problems, 0 hints")
})

test("reports a reference to a model that is not available", () => {
  const text = HealthPlugin.report(
    [{ where: "fallback[0]", value: "provider/missing" }],
    catalog({ available: ["provider/first"] }),
  )
  expect(text).toContain("- fallback[0] = provider/missing: missing")
  expect(text).toContain("1 references, 1 problems, 0 hints")
})

test("reports a reference to a disabled provider as such", () => {
  const text = HealthPlugin.report(
    [{ where: "council.synthesizer", value: "provider/first" }],
    catalog({ available: ["provider/first"], activation: { provider: "disabled" } }),
  )
  expect(text).toContain("- council.synthesizer = provider/first: provider disabled")
  expect(text).toContain("1 references, 1 problems, 0 hints")
})

test("reports a resolved tier with its resolved model", () => {
  const text = HealthPlugin.report(
    [{ where: "presets.cheap.explore", value: "@small" }],
    catalog({ available: ["provider/small"] }),
    { tiers: new Map([["@small", "provider/small"]]) },
  )
  expect(text).toContain("- presets.cheap.explore = @small: ok (resolved to provider/small)")
  expect(text).toContain("1 references, 0 problems, 0 hints")
})

test("counts an unresolved tier as a problem and explains how to fix it", () => {
  const text = HealthPlugin.report(
    [{ where: "presets.cheap.explore", value: "@strong" }],
    catalog({ available: [] }),
  )
  expect(text).toContain("- presets.cheap.explore = @strong: unresolved tier")
  expect(text).toContain('Fix: Enable a provider with active text models, or replace "@strong"')
  expect(text).toContain("1 references, 1 problems, 0 hints")
})

test("counts missing models, disabled providers and unresolved tiers in the summary", () => {
  const text = HealthPlugin.report(
    [
      { where: "agents.build.model", value: "provider/first" },
      { where: "agents.explore.model", value: "provider/missing" },
      { where: "council.models[0]", value: "off/first" },
      { where: "fallback[0]", value: "@small" },
    ],
    catalog({ available: ["provider/first"], activation: { off: "disabled" } }),
  )
  expect(text.split("\n").at(-1)).toBe("4 references, 3 problems, 0 hints")
})

test("includes hint findings and fixes without counting them as problems", () => {
  const text = HealthPlugin.report(
    [{ where: "agents.build.model", value: "provider/first" }],
    catalog({ available: ["provider/first"] }),
    {
      findings: [
        {
          where: "presets.cheap.explore",
          value: "@strong",
          status: "conflict",
          hint: true,
          fix: "Remove tier or model.",
        },
      ],
    },
  )
  expect(text).toContain("- agents.build.model = provider/first: ok")
  expect(text).toContain("- presets.cheap.explore = @strong: conflict")
  expect(text).toContain("  Fix: Remove tier or model.")
  expect(text.split("\n").at(-1)).toBe("1 references, 0 problems, 1 hints")
})

test("renders every live check with its elapsed time, outcome and the counts", () => {
  const text = HealthPlugin.liveReport([
    { model: "provider/first", ok: true, elapsed: 1234 },
    { model: "provider/second", ok: false, message: "request failed" },
  ])
  expect(text).toContain("## Live")
  expect(text).toContain("- provider/first: ok (1234ms)")
  expect(text).toContain("- provider/second: failed: request failed")
  expect(text.split("\n").at(-1)).toBe("2 live checks, 1 failed")
})

test("marks a cached live result without changing its outcome", () => {
  const text = HealthPlugin.liveReport([{ model: "provider/first", ok: true, elapsed: 12, cached: true }])
  expect(text).toContain("- provider/first: ok (12ms) (cached)")
})

it.effect("calls each distinct usable model once and skips the rest", () =>
  Effect.gen(function* () {
    const calls: string[] = []
    const results = yield* HealthPlugin.liveChecks(
      {
        text: (input) => {
          const model = `${input.model.providerID}/${input.model.id}`
          calls.push(model)
          if (model === "provider/third") return Effect.fail({ message: "request failed" })
          return Effect.succeed("ok")
        },
        toolCall: () => Effect.succeed({ called: false, text: "" }),
      },
      [
        { where: "agents.build.model", value: "provider/first" },
        { where: "council.models[0]", value: "provider/first" },
        { where: "agents.explore.model", value: "provider/missing" },
        { where: "presets.cheap.explore", value: "@small" },
        { where: "council.models[1]", value: "off/first" },
        { where: "agents.other.model", value: "provider/second" },
        { where: "agents.broken.model", value: "not-a-model-ref" },
        { where: "fallback[0]", value: "provider/third" },
      ],
      catalog({ available: ["provider/first", "provider/second", "provider/third"], activation: { off: "disabled" } }),
    )
    expect(calls.toSorted()).toEqual(["provider/first", "provider/second", "provider/third"])
    expect(results.map((result) => [result.model, result.ok])).toEqual([
      ["provider/first", true],
      ["provider/second", true],
      ["provider/third", false],
    ])
  }),
)

it.effect("live-checks candidate agent models once alongside duplicate references", () =>
  Effect.gen(function* () {
    const calls: string[] = []
    const results = yield* HealthPlugin.liveChecks(
      {
        text: (input) => {
          const model = `${input.model.providerID}/${input.model.id}`
          calls.push(model)
          return Effect.succeed("ok")
        },
        toolCall: () => Effect.succeed({ called: false, text: "" }),
      },
      [
        { where: "agents.general.models[0]", value: "provider/first" },
        { where: "agents.general.models[1]", value: "provider/second" },
        { where: "agents.reviewer.models[0]", value: "provider/first" },
        { where: "agents.explore.models[0]", value: "provider/missing" },
        { where: "fallback[0]", value: "provider/second" },
      ],
      catalog({ available: ["provider/first", "provider/second"] }),
    )
    expect(calls.toSorted()).toEqual(["provider/first", "provider/second"])
    expect(results.map((result) => [result.model, result.ok])).toEqual([
      ["provider/first", true],
      ["provider/second", true],
    ])
  }),
)

it.effect("live-checks orchestration task models once alongside other references", () =>
  Effect.gen(function* () {
    const calls: string[] = []
    const results = yield* HealthPlugin.liveChecks(
      {
        text: (input) => {
          const model = `${input.model.providerID}/${input.model.id}`
          calls.push(model)
          return Effect.succeed("ok")
        },
        toolCall: () => Effect.succeed({ called: false, text: "" }),
      },
      [
        { where: "agents.build.model", value: "provider/first" },
        { where: "orchestration.tasks.implement.model", value: "provider/first" },
        { where: "orchestration.tasks.review.model", value: "provider/second" },
        { where: "orchestration.tasks.research.tier", value: "@small" },
        { where: "orchestration.tasks.docs.model", value: "provider/missing" },
      ],
      catalog({ available: ["provider/first", "provider/second"] }),
    )
    expect(calls.toSorted()).toEqual(["provider/first", "provider/second"])
    expect(results.map((result) => [result.model, result.ok])).toEqual([
      ["provider/first", true],
      ["provider/second", true],
    ])
  }),
)

it.effect("probes tools with one request per model and requires a real tool call", () =>
  Effect.gen(function* () {
    const prompts: string[] = []
    const results = yield* HealthPlugin.liveChecks(
      {
        text: () => Effect.succeed("ok"),
        toolCall: (input) => {
          prompts.push(input.prompt)
          expect(input.tool.name).toBe("health_probe")
          const model = `${input.model.providerID}/${input.model.id}`
          if (model === "provider/calls") return Effect.succeed({ called: true, text: "" })
          if (model === "provider/text") return Effect.succeed({ called: false, text: '{"tools": true}' })
          if (model === "provider/empty") return Effect.succeed({ called: false, text: "" })
          return Effect.fail({ message: "request failed" })
        },
      },
      [
        { where: "agents.build.model", value: "provider/calls" },
        { where: "agents.text.model", value: "provider/text" },
        { where: "agents.explore.model", value: "provider/empty" },
        { where: "fallback[0]", value: "provider/error" },
      ],
      catalog({ available: ["provider/calls", "provider/text", "provider/empty", "provider/error"] }),
      { probe: "tools" },
    )
    expect(prompts).toHaveLength(4)
    expect(prompts.every((prompt) => prompt.includes("health_probe"))).toBe(true)
    expect(results.map((result) => [result.model, result.ok, result.ok ? undefined : result.message])).toEqual([
      ["provider/calls", true, undefined],
      ["provider/text", false, "no tool call returned"],
      ["provider/empty", false, "empty response"],
      ["provider/error", false, "request failed"],
    ])
    const text = HealthPlugin.liveReport(results, true)
    expect(text).toContain("- provider/calls: tools: ok (")
    expect(text).toContain("- provider/text: tools: failed: no tool call returned")
    expect(text).toContain("- provider/empty: tools: failed: empty response")
    expect(text).toContain("- provider/error: tools: failed: request failed")
  }),
)

it.effect("reports a tool probe timeout as failed", () =>
  Effect.gen(function* () {
    const fiber = yield* HealthPlugin.liveChecks(
      {
        text: () => Effect.succeed("ok"),
        toolCall: () => Effect.never,
      },
      [{ where: "agents.build.model", value: "provider/slow" }],
      catalog({ available: ["provider/slow"] }),
      { probe: "tools" },
    ).pipe(Effect.forkChild)
    yield* TestClock.adjust("15 seconds")
    yield* Effect.yieldNow
    const results = yield* Fiber.join(fiber)
    expect(results).toEqual([{ model: "provider/slow", ok: false, message: "timed out after 15 seconds" }])
  }),
)

it.effect("reuses a cached live result without a second request", () =>
  Effect.gen(function* () {
    const calls: string[] = []
    const cache = new Map<string, { at: number; result: HealthPlugin.LiveResult }>()
    const generate: HealthPlugin.Generator = {
      text: (input) => {
        calls.push(`${input.model.providerID}/${input.model.id}`)
        return Effect.succeed("ok")
      },
      toolCall: () => Effect.succeed({ called: true, text: "" }),
    }
    const references = [{ where: "agents.build.model", value: "provider/first" }]
    const first = yield* HealthPlugin.liveChecks(generate, references, catalog({ available: ["provider/first"] }), {
      cache,
    })
    const second = yield* HealthPlugin.liveChecks(generate, references, catalog({ available: ["provider/first"] }), {
      cache,
    })
    expect(calls).toEqual(["provider/first"])
    expect(first[0]?.cached).toBeUndefined()
    expect(second[0]?.cached).toBe(true)
  }),
)

test("reports malformed model references from config as invalid without throwing", () => {
  const text = HealthPlugin.report(
    [
      { where: "agents.build.model", value: "no-slash" },
      { where: "agents.explore.models[0]", value: "   " },
      { where: "orchestration.tasks.research.model", value: "provider/ok" },
    ],
    catalog({ available: ["provider/ok"] }),
  )
  expect(text).toContain("- agents.build.model = no-slash: invalid")
  expect(text).toContain("Fix: Use \"provider/model\" or \"provider/model#variant\"")
  expect(text).toContain("- orchestration.tasks.research.model = provider/ok: ok")
  expect(text.split("\n").at(-1)).toBe("3 references, 2 problems, 0 hints")
})

it.effect("resolves tiers with the real model service and reports unresolved tiers", () =>
  Effect.gen(function* () {
    const plugins = yield* Plugin.Service
    const models = yield* Model.Service
    const providerID = Provider.ID.make("provider")
    const source: Plugin.Generation = {
      id: "health-tier-source",
      revision: "1",
      effect: (ctx) =>
        ctx.provider
          .transform((editor) =>
            editor.add({
              info: { ...Provider.Info.empty(providerID), activation: "enabled" },
              models: [Model.Info.default(providerID, Model.ID.make("small"))],
            }),
          )
          .pipe(Effect.asVoid),
    }
    yield* plugins.activate([source])
    const references = [
      { where: "orchestration.tasks.research.tier", value: "@small" },
      { where: "presets.cheap.explore", value: "@strong" },
    ]
    const available = catalog({ available: ["provider/small"] })
    const tiers = yield* HealthPlugin.resolveTiers(models, references, available)
    expect(tiers.get("@small")).toBe("provider/small")
    expect(tiers.get("@strong")).toBe("provider/small")
    const text = HealthPlugin.report(references, available, { tiers })
    expect(text).toContain("- orchestration.tasks.research.tier = @small: ok (resolved to provider/small)")
    expect(text.split("\n").at(-1)).toBe("2 references, 0 problems, 0 hints")

    const empty = catalog({ available: [] })
    const none = yield* HealthPlugin.resolveTiers(models, [{ where: "presets.cheap.explore", value: "@small" }], empty)
    expect(none.get("@small")).toBeUndefined()
    const unresolved = HealthPlugin.report([{ where: "presets.cheap.explore", value: "@small" }], empty, {
      tiers: none,
    })
    expect(unresolved).toContain("- presets.cheap.explore = @small: unresolved tier")
    expect(unresolved).toContain('Fix: Enable a provider with active text models, or replace "@small"')
  }),
)

it.effect("resolves configured orchestration tiers before provider heuristics and falls back when unavailable", () =>
  Effect.gen(function* () {
    const plugins = yield* Plugin.Service
    const models = yield* Model.Service
    const providerID = Provider.ID.make("provider")
    const source: Plugin.Generation = {
      id: "health-configured-tier-source",
      revision: "1",
      effect: (ctx) =>
        ctx.provider
          .transform((editor) =>
            editor.add({
              info: { ...Provider.Info.empty(providerID), activation: "enabled" },
              models: [
                Model.Info.default(providerID, Model.ID.make("small")),
                Model.Info.default(providerID, Model.ID.make("strong")),
              ],
            }),
          )
          .pipe(Effect.asVoid),
    }
    yield* plugins.activate([source])

    const configuredEntry = configDocument({
      orchestration: { tiers: { small: "provider/strong", medium: "provider/missing" } },
    })
    const configuredTiers = Config.latest([configuredEntry], "orchestration")?.tiers
    expect(HealthPlugin.collect([configuredEntry])).toContainEqual({
      where: "orchestration.tiers.small",
      value: "provider/strong",
    })
    const available = catalog({ available: ["provider/small", "provider/strong"] })
    const resolved = yield* HealthPlugin.resolveTiers(
      models,
      [
        { where: "agents.explore.tier", value: "@small" },
        { where: "agents.general.tier", value: "@medium" },
      ],
      available,
      configuredTiers,
    )
    expect(resolved.get("@small")).toBe("provider/strong")
    expect(resolved.get("@medium")).toBeDefined()

    const missingEntry = configDocument({ orchestration: { tiers: { small: "provider/gone" } } })
    const missingTiers = Config.latest([missingEntry], "orchestration")?.tiers
    const fallback = yield* HealthPlugin.resolveTiers(
      models,
      [{ where: "agents.explore.tier", value: "@small" }],
      catalog({ available: ["provider/small"] }),
      missingTiers,
    )
    expect(fallback.get("@small")).toBe("provider/small")
  }),
)

test("reports each flag prerequisite with an enable instruction", () => {
  const cases: ReadonlyArray<{
    readonly config: Record<string, unknown>
    readonly disabled: readonly Flag.Key[]
    readonly expected: readonly Flag.Key[]
  }> = [
    {
      config: { orchestration: { tasks: { research: { agent: "explore" } } } },
      disabled: ["task_scheduler"],
      expected: ["task_scheduler"],
    },
    {
      config: { orchestration: { tasks: { research: { agent: "explore" } } } },
      disabled: ["task-graph"],
      expected: ["task-graph"],
    },
    {
      config: { orchestration: { tasks: { research: { agent: "explore" } } } },
      disabled: ["verify_command"],
      expected: ["verify_command"],
    },
    {
      config: { presets: { cheap: { explore: { tier: "small" } } } },
      disabled: ["presets"],
      expected: ["presets"],
    },
    {
      config: { council: { models: ["provider/model"] } },
      disabled: ["council"],
      expected: ["council"],
    },
    {
      config: { fallback: ["provider/model"] },
      disabled: ["model_fallback"],
      expected: ["model_fallback"],
    },
    {
      config: { orchestration: { scheduler: { isolation: "auto" } } },
      disabled: ["agent_workspaces"],
      expected: ["agent_workspaces"],
    },
    {
      config: { orchestration: { tiers: { small: "provider/model" } } },
      disabled: ["verify_command"],
      expected: ["verify_command"],
    },
  ]
  for (const item of cases) {
    const findings = HealthPlugin.lint({
      entries: [configDocument(item.config)],
      enabled: enabledExcept(...item.disabled),
    })
    expect(findings.map((finding) => finding.where)).toEqual(
      item.expected.map((key) => `flags.${key}`),
    )
    for (const key of item.expected) {
      const finding = findings.find((candidate) => candidate.where === `flags.${key}`)
      expect(finding).toMatchObject({ value: "off", status: "disabled" })
      expect(finding?.fix).toContain(`experimental.${key}: true`)
      expect(finding?.fix).toContain(`OPENCODE_FLAGS=${key}`)
    }
  }
  const optIn = HealthPlugin.lint({
    entries: [configDocument({ orchestration: { scheduler: { isolation: "worktree" } } })],
    enabled: enabledExcept("agent_workspaces"),
  })
  expect(optIn.find((finding) => finding.where === "flags.agent_workspaces")?.fix).toContain(
    "opt-in",
  )
  expect(optIn.find((finding) => finding.where === "flags.agent_workspaces")?.fix).toContain(
    "OPENCODE_FLAGS=all` does not enable it",
  )
})

test("does not require verification flags when every effective task disables verification", () => {
  const entry = configDocument({
    orchestration: {
      scheduler: { verification: "off" },
      tasks: {
        research: { agent: "explore", verify: "off" },
        implement: { verify: "off" },
        review: { verify: "off" },
      },
    },
  })
  expect(HealthPlugin.lint({ entries: [entry], enabled: allFlags() })).toEqual([])
  const profileEnabled = configDocument({
    orchestration: {
      scheduler: { verification: "off" },
      tasks: { research: { agent: "explore", verify: "typecheck" } },
    },
  })
  expect(
    HealthPlugin.lint({ entries: [profileEnabled], enabled: enabledExcept("verify_command") }).map(
      (finding) => finding.where,
    ),
  ).toEqual(["flags.verify_command"])
})

test("reports a missing built-in task profile agent with an agent_roster fix", () => {
  const entry = configDocument({ orchestration: { tasks: {} } })
  const findings = HealthPlugin.lint({
    entries: [entry],
    agents: [
      { id: "general", mode: "subagent" },
      { id: "explore", mode: "subagent" },
    ],
    enabled: allFlags(),
  })
  expect(findings).toHaveLength(1)
  expect(findings[0]).toMatchObject({
    where: "orchestration.tasks.review.agent",
    value: "reviewer",
    status: "unknown agent",
  })
  expect(findings[0]?.fix).toContain("agent_roster")
  expect(findings[0]?.fix).toContain("orchestration.tasks.review.agent")

  // Without an orchestration block, built-in task profiles are not validated.
  expect(
    HealthPlugin.lint({
      entries: [configDocument({})],
      agents: [{ id: "general", mode: "subagent" }],
      enabled: allFlags(),
    }),
  ).toEqual([])
})

test("does not require unrelated command flags for orchestration config", () => {
  const entry = configDocument({
    orchestration: { tasks: { research: { agent: "explore", verify: "task" } } },
  })
  expect(HealthPlugin.lint({ entries: [entry], enabled: allFlags() })).toEqual([])
})

test("reports preset agent keys that are not registered", () => {
  const entry = configDocument({ presets: { cheap: { ghost: { tier: "small" } } } })
  const findings = HealthPlugin.lint({ entries: [entry], enabled: allFlags() })
  expect(findings).toHaveLength(1)
  expect(findings[0]).toMatchObject({
    where: "presets.cheap.ghost",
    value: "ghost",
    status: "unknown agent",
  })
  expect(findings[0]?.fix).toContain('Add an agent named "ghost"')

  const custom = configDocument({
    agents: { custom: { mode: "subagent" } },
    presets: { cheap: { custom: { tier: "small" } } },
  })
  expect(HealthPlugin.lint({ entries: [custom], enabled: allFlags() })).toEqual([])
})

test("reports task profiles whose agent is unknown or primary", () => {
  const entry = configDocument({
    agents: { custom: { mode: "subagent" } },
    orchestration: {
      tasks: {
        ok: { agent: "explore" },
        main: { agent: "build" },
        ghost: { agent: "ghost" },
        custom: { agent: "custom" },
        defaulted: {},
      },
    },
  })
  const findings = HealthPlugin.lint({ entries: [entry], enabled: allFlags() })
  expect(
    findings.map((finding) => `${finding.where}:${finding.value}:${finding.status}`),
  ).toEqual([
    "orchestration.tasks.main.agent:build:primary agent",
    "orchestration.tasks.ghost.agent:ghost:unknown agent",
  ])
  expect(findings.every((finding) => finding.fix?.includes("agent"))).toBe(true)
})

test("warns when an agent keeps both model and models visible", () => {
  // Normalized config drops models when model is set; raw or partial documents still expose both.
  const entry = {
    type: "document",
    info: { agents: { pinned: { model: "provider/first", models: ["provider/second"] } } },
  } as unknown as Document
  const findings = HealthPlugin.lint({ entries: [entry], enabled: allFlags() })
  expect(findings).toHaveLength(1)
  expect(findings[0]).toMatchObject({
    where: "agents.pinned.models",
    value: "provider/second",
    status: "conflict",
    hint: true,
  })
  expect(findings[0]?.fix).toContain("Both `model` and `models` are set")

  const references = HealthPlugin.collect([entry])
  const text = HealthPlugin.report(references, catalog({ available: ["provider/first"] }), { findings })
  expect(text).toContain("- agents.pinned.model = provider/first: ok")
  expect(text).toContain("- agents.pinned.models = provider/second: conflict")
  expect(text.split("\n").at(-1)).toBe("1 references, 0 problems, 1 hints")
})

test("reports a preset choice that sets both model and tier as a hint", () => {
  const entry = configDocument({
    presets: { cheap: { explore: { model: "provider/small", tier: "strong" } } },
  })
  const findings = HealthPlugin.lint({ entries: [entry], enabled: allFlags() })
  expect(findings).toHaveLength(1)
  expect(findings[0]).toMatchObject({
    where: "presets.cheap.explore",
    value: "@strong",
    status: "conflict",
    hint: true,
  })
  expect(findings[0]?.fix).toContain("both `model` and `tier`")
})

test("parses documented --live and legacy live check arguments", () => {
  expect(HealthPlugin.parseOptions("--live")).toEqual({ live: true, probe: undefined })
  expect(HealthPlugin.parseOptions("--live --probe tools")).toEqual({ live: true, probe: "tools" })
  expect(HealthPlugin.parseOptions("live")).toEqual({ live: true, probe: undefined })
  expect(HealthPlugin.parseOptions("--probe tools")).toEqual({ live: false, probe: "tools" })
  expect(HealthPlugin.parseOptions("")).toEqual({ live: false, probe: undefined })
})

it.effect("prints lint findings and fixes through the /check command", () =>
  withLiveFlags([], {}, ({ setEntries }) =>
    Effect.gen(function* () {
      const { run, synthetic, metadata } = yield* mount
      yield* setEntries([
        configDocument({
          experimental: { health_check: true },
          orchestration: { tasks: { research: { agent: "explore", tier: "small" } } },
        }),
      ])
      yield* run()
      const text = synthetic.at(-1) ?? ""
      expect(metadata.at(-1)).toEqual({ source: "command" })
      expect(text).toContain("## Check")
      expect(text).toContain("- flags.task_scheduler = off: disabled")
      expect(text).toContain("Fix: Orchestration tasks require the `task_scheduler` flag.")
      expect(text).toContain("- flags.task-graph = off: disabled")
      expect(text).toContain("- flags.verify_command = off: disabled")
      expect(text).toContain("- orchestration.tasks.research.tier = @small: unresolved tier")
      expect(text).toContain("problems, 0 hints")
    }),
  ),
)
