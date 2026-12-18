import { expect, test } from "bun:test"
import { Config } from "@opencode/core/config"
import { Flag } from "@opencode/core/flag"
import { Location } from "@opencode/core/location"
import { VerifyPlugin } from "@opencode/core/plugin/verify"
import { Session } from "@opencode/core/session"
import { AbsolutePath } from "@opencode/core/schema"
import type { CommandDefinition } from "@opencode/plugin/effect/command"
import { Effect, Option } from "effect"
import { location } from "../fixture/location"
import { it } from "../lib/effect"
import { host } from "./host"
import { withLiveFlags } from "./live-flags"

const directory = AbsolutePath.make("/repo/packages/app")
const project = AbsolutePath.make("/repo")

const mount = Effect.gen(function* () {
  const definitions: CommandDefinition[] = []
  const synthetic: string[] = []
  yield* VerifyPlugin.Plugin.effect(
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
  )
  const run = () => {
    const definition = definitions[0]
    if (definition === undefined) return Effect.die("verify command was not registered")
    return definition.execute({
      sessionID: Session.ID.make("ses_verify"),
      prompt: { text: "" },
      delivery: "steer",
    })
  }
  return { definitions, synthetic, run }
}).pipe(
  Effect.provideService(
    Location.Service,
    Location.Service.of(location({ directory }, { projectDirectory: project })),
  ),
)

const registered = (overrides: string) => mount.pipe(Effect.provide(Flag.testLayer([], { overrides })))

it.effect("registers /verify when verify_command is on", () =>
  Effect.gen(function* () {
    const { definitions } = yield* registered("verify_command")
    expect(definitions.map((definition) => definition.name)).toEqual(["verify"])
    expect(definitions[0]?.description).toBeTruthy()
  }),
)

it.effect("registers /verify and posts guidance when verify_command is off", () =>
  Effect.gen(function* () {
    const { definitions, synthetic, run } = yield* registered("-verify_command")
    expect(definitions.map((definition) => definition.name)).toEqual(["verify"])
    yield* run()
    expect(synthetic).toHaveLength(1)
    expect(synthetic[0]).toContain("verify_command")
    expect(synthetic[0]).toContain("OPENCODE_FLAGS=verify_command")
  }),
)

it.effect("keeps /verify registered after a config update without rebuilding the plugin", () =>
  withLiveFlags([], {}, ({ setEntries }) =>
    Effect.gen(function* () {
      const { definitions, synthetic, run } = yield* mount
      yield* run()
      expect(synthetic.at(-1)).toContain("verify_command")
      const document = Config.parseInline(JSON.stringify({ experimental: { verify_command: true } }))
      yield* setEntries([Option.getOrThrow(document)])
      expect(definitions.map((definition) => definition.name)).toEqual(["verify"])
    }),
  ),
)

test("the verify command checks the flag live and posts guidance when disabled", async () => {
  const posted: Array<{ sessionID: string; text: string }> = []
  const calls: string[] = []
  let enabled = false
  const definition = VerifyPlugin.command(
    {
      tests: (directory) => {
        calls.push(`tests:${directory}`)
        return Effect.succeed({ status: "passed" as const })
      },
      findTypecheckDirectory: () => {
        calls.push("find")
        return Effect.succeed(undefined)
      },
      typecheck: () => Effect.die("unused"),
    },
    "/repo/app",
    (sessionID, text) => Effect.sync(() => void posted.push({ sessionID, text })),
    () => Effect.succeed(enabled),
  )
  const sessionID = Session.ID.make("ses_verify")
  await Effect.runPromise(definition.execute({ sessionID }))
  expect(calls).toEqual([])
  expect(posted.at(-1)?.text).toContain("verify_command")
  expect(posted.at(-1)?.text).toContain("OPENCODE_FLAGS=verify_command")
  enabled = true
  await Effect.runPromise(definition.execute({ sessionID }))
  expect(calls).toEqual(["tests:/repo/app", "find"])
  expect(posted.at(-1)?.text).toContain("## Verify")
})

test("reports the verify header, both checks and the output tail", () => {
  const text = VerifyPlugin.report({ tests: "passed", typecheck: "failed", output: "TS2322: type error" })
  expect(text).toContain("## Verify")
  expect(text).toContain("tests: passed")
  expect(text).toContain("typecheck: failed")
  expect(text).toContain("```")
  expect(text).toContain("TS2322: type error")
})
