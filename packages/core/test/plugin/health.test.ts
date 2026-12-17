import { expect, test } from "bun:test"
import { Config } from "@opencode/core/config"
import { Flag } from "@opencode/core/flag"
import { HealthPlugin } from "@opencode/core/plugin/health"
import { Provider } from "@opencode/core/provider"
import type { CommandDefinition } from "@opencode/plugin/effect/command"
import type { Document } from "@opencode/schema/config"
import { Effect, Fiber, Option } from "effect"
import { TestClock } from "effect/testing"
import { testEffect } from "../lib/effect"
import { PluginTestLayer } from "./fixture"
import { host } from "./host"

const it = testEffect(PluginTestLayer)

const catalog = (input: {
  readonly available?: readonly string[]
  readonly activation?: Readonly<Record<string, Provider.Info["activation"]>>
}) => ({
  available: new Set(input.available ?? []),
  activation: new Map(Object.entries(input.activation ?? {})),
})

const registered = (overrides: string) =>
  Effect.gen(function* () {
    const definitions: CommandDefinition[] = []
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
      }),
    ).pipe(Effect.provide(Flag.testLayer([], { overrides })))
    return definitions
  })

it.effect("registers /check when health_check is on", () =>
  Effect.gen(function* () {
    const definitions = yield* registered("health_check")
    expect(definitions.map((definition) => definition.name)).toEqual(["check"])
    expect(definitions[0]?.description).toBeTruthy()
  }),
)

it.effect("does not register /check when health_check is off", () =>
  Effect.gen(function* () {
    expect(yield* registered("-health_check")).toEqual([])
  }),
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

test("skips malformed candidate model strings while collecting", () => {
  // Bypass schema construction to exercise the collector's guard for partially decoded documents.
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
    { where: "agents.general.models[3]", value: "provider/second#high" },
  ])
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
  expect(text.split("\n").at(-1)).toBe("3 references, 2 problems")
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
  )
  expect(text).toContain("- orchestration.tasks.implement.model = provider/first: ok")
  expect(text).toContain("- orchestration.tasks.review.model = provider/missing: missing")
  expect(text).toContain("- orchestration.tasks.docs.model = off/first: provider disabled")
  expect(text).toContain("- orchestration.tasks.research.tier = @small: selector")
  expect(text.split("\n").at(-1)).toBe("4 references, 2 problems")
})

test("reports a reference that resolves", () => {
  const text = HealthPlugin.report(
    [{ where: "agents.build.model", value: "provider/first" }],
    catalog({ available: ["provider/first"] }),
  )
  expect(text).toContain("## Check")
  expect(text).toContain("- agents.build.model = provider/first: ok")
  expect(text).toContain("1 references, 0 problems")
})

test("reports a reference to a model that is not available", () => {
  const text = HealthPlugin.report(
    [{ where: "fallback[0]", value: "provider/missing" }],
    catalog({ available: ["provider/first"] }),
  )
  expect(text).toContain("- fallback[0] = provider/missing: missing")
  expect(text).toContain("1 references, 1 problems")
})

test("reports a reference to a disabled provider as such", () => {
  const text = HealthPlugin.report(
    [{ where: "council.synthesizer", value: "provider/first" }],
    catalog({ available: ["provider/first"], activation: { provider: "disabled" } }),
  )
  expect(text).toContain("- council.synthesizer = provider/first: provider disabled")
  expect(text).toContain("1 references, 1 problems")
})

test("defers a tier selector and does not count it as a problem", () => {
  const text = HealthPlugin.report(
    [{ where: "presets.cheap.explore", value: "@small" }],
    catalog({ available: [] }),
  )
  expect(text).toContain("- presets.cheap.explore = @small: selector")
  expect(text).toContain("1 references, 0 problems")
})

test("counts only missing models and disabled providers in the summary", () => {
  const text = HealthPlugin.report(
    [
      { where: "agents.build.model", value: "provider/first" },
      { where: "agents.explore.model", value: "provider/missing" },
      { where: "council.models[0]", value: "off/first" },
      { where: "fallback[0]", value: "@small" },
    ],
    catalog({ available: ["provider/first"], activation: { off: "disabled" } }),
  )
  expect(text.split("\n").at(-1)).toBe("4 references, 2 problems")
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
