import { expect, test } from "bun:test"
import { Location } from "@opencode/core/location"
import { VerifyPlugin } from "@opencode/core/plugin/verify"
import { Session } from "@opencode/core/session"
import { AbsolutePath } from "@opencode/core/schema"
import type { CommandDefinition } from "@opencode/plugin/effect/command"
import { Effect } from "effect"
import { location } from "../fixture/location"
import { it } from "../lib/effect"
import { host } from "./host"

const project = AbsolutePath.make("/repo")

const mount = Effect.gen(function* () {
  const definitions: CommandDefinition[] = []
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
        synthetic: () => Effect.succeed({} as never),
      },
    }),
  )
  return { definitions }
}).pipe(
  Effect.provideService(
    Location.Service,
    Location.Service.of(location({ directory: AbsolutePath.make("/repo/packages/app") }, { projectDirectory: project })),
  ),
)

it.effect("registers /verify without a feature flag", () =>
  Effect.gen(function* () {
    const { definitions } = yield* mount
    expect(definitions.map((definition) => definition.name)).toEqual(["verify"])
    expect(definitions[0]?.description).toBeTruthy()
  }),
)

test("the verify command always runs the checks and posts the report", async () => {
  const posted: Array<{ sessionID: string; text: string }> = []
  const calls: string[] = []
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
  )
  const sessionID = Session.ID.make("ses_verify")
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
