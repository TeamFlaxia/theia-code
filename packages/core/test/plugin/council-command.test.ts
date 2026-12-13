import { describe, expect } from "bun:test"
import { Config } from "@opencode/core/config"
import { Flag } from "@opencode/core/flag"
import { Generate } from "@opencode/core/generate"
import { CouncilCommandPlugin } from "@opencode/core/plugin/council-command"
import { Session } from "@opencode/core/session"
import type { CommandDefinition } from "@opencode/plugin/effect/command"
import { SessionInbox } from "@opencode/schema/session-inbox"
import { SessionMessage } from "@opencode/schema/session-message"
import { DateTime, Effect, Option } from "effect"
import { it } from "../lib/effect"
import { host } from "./host"

const sessionID = Session.ID.make("ses_council")

const setup = (options: { readonly overrides: string; readonly chain?: readonly string[] }) =>
  Effect.gen(function* () {
    const definitions: CommandDefinition[] = []
    const calls: string[] = []
    const synthetic: string[] = []
    const document =
      options.chain === undefined ? undefined : Config.parseInline(JSON.stringify({ fallback: options.chain }))
    const entries = document === undefined ? [] : [Option.getOrThrow(document)]
    const layer = Flag.testLayer(entries, { overrides: options.overrides })
    const generate = Generate.Service.of({
      text: (input) => {
        calls.push(input.prompt)
        return Effect.succeed("answer")
      },
      image: () => Effect.die("unused"),
      decisions: () => Effect.die("unused"),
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
            return Effect.succeed(
              SessionInbox.Synthetic.make({
                id: input.id ?? SessionMessage.ID.make("msg_council_stub"),
                sessionID: input.sessionID,
                time: { created: DateTime.makeUnsafe(Date.now()) },
                type: "synthetic",
                payload: {
                  text: input.text,
                  ...(input.description === undefined ? {} : { description: input.description }),
                },
                delivery: input.delivery ?? "steer",
              }),
            )
          },
        },
      }),
    ).pipe(Effect.provide(layer), Effect.provideService(Generate.Service, generate))
    const run = (question: string) => {
      const definition = definitions[0]
      if (definition === undefined) return Effect.die("council command was not registered")
      return definition
        .execute({ sessionID, prompt: { text: question }, delivery: "steer" })
        .pipe(Effect.provide(layer), Effect.provideService(Generate.Service, generate))
    }
    return { definitions, calls, synthetic, run }
  })

describe("council command", () => {
  it.effect("registers /council when the council flag is on", () =>
    Effect.gen(function* () {
      const { definitions } = yield* setup({ overrides: "council" })
      expect(definitions.map((definition) => definition.name)).toEqual(["council"])
      expect(definitions[0]?.description).toBeTruthy()
    }),
  )

  it.effect("does not register /council when the council flag is off", () =>
    Effect.gen(function* () {
      expect((yield* setup({ overrides: "-council" })).definitions).toEqual([])
    }),
  )

  it.effect("explains that a question is needed without calling a model", () =>
    Effect.gen(function* () {
      const { calls, synthetic, run } = yield* setup({ overrides: "council", chain: ["test/a", "test/b"] })
      yield* run("   ")
      expect(calls).toEqual([])
      expect(synthetic[0]).toContain("question")
    }),
  )

  it.effect("explains a fallback chain shorter than two models", () =>
    Effect.gen(function* () {
      const { calls, synthetic, run } = yield* setup({ overrides: "council", chain: ["test/a"] })
      yield* run("Why?")
      expect(calls).toEqual([])
      expect(synthetic[0]).toContain("fallback")
    }),
  )

  it.effect("asks every model in the fallback chain and reports each answer", () =>
    Effect.gen(function* () {
      const { calls, synthetic, run } = yield* setup({ overrides: "council", chain: ["test/a", "test/b#fast"] })
      yield* run("Why?")
      expect(calls).toHaveLength(2)
      expect(synthetic[0]).toContain("test/a")
      expect(synthetic[0]).toContain("test/b#fast")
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
