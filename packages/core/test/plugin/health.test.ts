import { expect, test } from "bun:test"
import { Flag } from "@opencode/core/flag"
import { HealthPlugin } from "@opencode/core/plugin/health"
import { Provider } from "@opencode/core/provider"
import type { CommandDefinition } from "@opencode/plugin/effect/command"
import { Effect } from "effect"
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

it.effect("probes tools with one request per model and reports an empty answer as failed", () =>
  Effect.gen(function* () {
    const prompts: string[] = []
    const results = yield* HealthPlugin.liveChecks(
      {
        text: (input) => {
          prompts.push(input.prompt)
          return Effect.succeed(`${input.model.providerID}/${input.model.id}` === "provider/empty" ? "" : '{"tools": true}')
        },
      },
      [
        { where: "agents.build.model", value: "provider/first" },
        { where: "agents.explore.model", value: "provider/empty" },
      ],
      catalog({ available: ["provider/first", "provider/empty"] }),
      { probe: "tools" },
    )
    expect(prompts).toHaveLength(2)
    expect(prompts.every((prompt) => prompt.includes('{"tools": true}'))).toBe(true)
    expect(results.map((result) => [result.model, result.ok])).toEqual([
      ["provider/first", true],
      ["provider/empty", false],
    ])
    const text = HealthPlugin.liveReport(results, true)
    expect(text).toContain("- provider/first: tools: ok (")
    expect(text).toContain("- provider/empty: tools: failed: empty response")
  }),
)

it.effect("reuses a cached live result without a second request", () =>
  Effect.gen(function* () {
    const calls: string[] = []
    const cache = new Map<string, { at: number; result: HealthPlugin.LiveResult }>()
    const generate: HealthPlugin.TextGenerator = {
      text: (input) => {
        calls.push(`${input.model.providerID}/${input.model.id}`)
        return Effect.succeed("ok")
      },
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
