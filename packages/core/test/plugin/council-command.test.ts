import { describe, expect } from "bun:test"
import { Config } from "@opencode/core/config"
import { Flag } from "@opencode/core/flag"
import { Generate } from "@opencode/core/generate"
import { CouncilCommandPlugin } from "@opencode/core/plugin/council-command"
import { Session } from "@opencode/core/session"
import type { CommandDefinition } from "@opencode/plugin/effect/command"
import { Effect, Option } from "effect"
import { it } from "../lib/effect"
import { host } from "./host"
import { withLiveFlags } from "./live-flags"

const sessionID = Session.ID.make("ses_council")

const mount = Effect.gen(function* () {
  const definitions: CommandDefinition[] = []
  const calls: string[] = []
  const synthetic: string[] = []
  const generate = Generate.Service.of({
    text: (input) => {
      calls.push(input.prompt)
      return Effect.succeed("answer")
    },
    toolCall: () => Effect.die("unused"),
    image: () => Effect.die("unused"),
    decisions: () => Effect.die("unused"),
    transcription: () => Effect.die("unused"),
    speech: () => Effect.die("unused"),
    video: {
      start: () => Effect.die("unused"),
      status: () => Effect.die("unused"),
      result: () => Effect.die("unused"),
      cancel: () => Effect.die("unused"),
    },
  })
  yield* CouncilCommandPlugin.Plugin.effect(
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
          return Effect.succeed({} as never)
        },
      },
    }),
  ).pipe(Effect.provideService(Generate.Service, generate))
  const run = (question: string) => {
    const definition = definitions[0]
    if (definition === undefined) return Effect.die("council command was not registered")
    return definition.execute({ sessionID, prompt: { text: question }, delivery: "steer" })
  }
  return { definitions, calls, synthetic, run }
})

const setup = (options: {
  readonly overrides: string
  readonly chain?: readonly string[]
  readonly council?: { readonly models?: readonly string[]; readonly synthesizer?: string }
}) => {
  const config = {
    ...(options.chain === undefined ? {} : { fallback: options.chain }),
    ...(options.council === undefined ? {} : { council: options.council }),
  }
  const document = Object.keys(config).length === 0 ? undefined : Config.parseInline(JSON.stringify(config))
  const entries = document === undefined ? [] : [Option.getOrThrow(document)]
  return mount.pipe(Effect.provide(Flag.testLayer(entries, { overrides: options.overrides })))
}

describe("council command", () => {
  it.effect("registers /council when the council flag is on", () =>
    Effect.gen(function* () {
      const { definitions } = yield* setup({ overrides: "council" })
      expect(definitions.map((definition) => definition.name)).toEqual(["council"])
      expect(definitions[0]?.description).toBeTruthy()
    }),
  )

  it.effect("registers /council and posts guidance when the council flag is off", () =>
    Effect.gen(function* () {
      const { definitions, calls, synthetic, run } = yield* setup({
        overrides: "-council",
        chain: ["test/a", "test/b"],
      })
      expect(definitions.map((definition) => definition.name)).toEqual(["council"])
      yield* run("Why?")
      expect(calls).toEqual([])
      expect(synthetic[0]).toContain("council")
      expect(synthetic[0]).toContain("experimental.council: true")
      expect(synthetic[0]).toContain("OPENCODE_FLAGS=council")
    }),
  )

  it.effect("enables /council after a config update without rebuilding the plugin", () =>
    withLiveFlags([], {}, ({ setEntries }) =>
      Effect.gen(function* () {
        const { calls, synthetic, run } = yield* mount
        yield* run("Why?")
        expect(calls).toEqual([])
        expect(synthetic.at(-1)).toContain("council")
        const document = Config.parseInline(
          JSON.stringify({ fallback: ["test/a", "test/b"], experimental: { council: true } }),
        )
        yield* setEntries([Option.getOrThrow(document)])
        yield* run("Why?")
        expect(calls).toHaveLength(2)
        expect(synthetic.at(-1)).toContain("test/a")
      }),
    ),
  )

  it.effect("explains that a question is needed without calling a model", () =>
    Effect.gen(function* () {
      const { calls, synthetic, run } = yield* setup({ overrides: "council", chain: ["test/a", "test/b"] })
      yield* run("   ")
      expect(calls).toEqual([])
      expect(synthetic[0]).toContain("question")
    }),
  )

  it.effect("explains that `council.models` needs at least two models", () =>
    Effect.gen(function* () {
      const { calls, synthetic, run } = yield* setup({ overrides: "council", chain: ["test/a"] })
      yield* run("Why?")
      expect(calls).toEqual([])
      expect(synthetic[0]).toContain("council.models")
      expect(synthetic[0]).toContain('"council"')
    }),
  )

  it.effect("asks every model in the fallback chain when `council.models` is absent", () =>
    Effect.gen(function* () {
      const { calls, synthetic, run } = yield* setup({ overrides: "council", chain: ["test/a", "test/b#fast"] })
      yield* run("Why?")
      expect(calls).toHaveLength(2)
      expect(synthetic[0]).toContain("test/a")
      expect(synthetic[0]).toContain("test/b#fast")
    }),
  )

  it.effect("prefers `council.models` over the fallback chain", () =>
    Effect.gen(function* () {
      const { calls, synthetic, run } = yield* setup({
        overrides: "council",
        chain: ["test/a", "test/b"],
        council: { models: ["test/c", "test/d"] },
      })
      yield* run("Why?")
      expect(calls).toHaveLength(2)
      expect(synthetic[0]).toContain("test/c")
      expect(synthetic[0]).toContain("test/d")
      expect(synthetic[0]).not.toContain("test/a")
    }),
  )

  it.effect("returns the answers side by side when no synthesizer is configured", () =>
    Effect.gen(function* () {
      const { calls, synthetic, run } = yield* setup({
        overrides: "council",
        council: { models: ["test/a", "test/b"] },
      })
      yield* run("Why?")
      expect(calls).toHaveLength(2)
      expect(synthetic[0]).not.toContain("## Synthesis")
    }),
  )

  it.effect("spends one extra call on the configured synthesizer", () =>
    Effect.gen(function* () {
      const { calls, synthetic, run } = yield* setup({
        overrides: "council",
        council: { models: ["test/a", "test/b"], synthesizer: "test/s" },
      })
      yield* run("Why?")
      expect(calls).toHaveLength(3)
      expect(calls[2]).toContain("test/a")
      expect(synthetic[0]).toContain("## Synthesis")
    }),
  )

  it.effect("caps a long chain at five models and drops repeats", () =>
    Effect.gen(function* () {
      const { calls, run } = yield* setup({
        overrides: "council",
        chain: ["test/a", "test/b", "test/c", "test/d", "test/e", "test/f", "test/a"],
      })
      yield* run("Why?")
      expect(calls).toHaveLength(5)
    }),
  )
})
