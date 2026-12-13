import { expect, test } from "bun:test"
import { Flag } from "@opencode/core/flag"
import { Location } from "@opencode/core/location"
import { VerifyPlugin } from "@opencode/core/plugin/verify"
import { AbsolutePath } from "@opencode/core/schema"
import type { CommandDefinition } from "@opencode/plugin/effect/command"
import { Effect } from "effect"
import { location } from "../fixture/location"
import { it } from "../lib/effect"
import { host } from "./host"

const directory = AbsolutePath.make("/repo/packages/app")
const project = AbsolutePath.make("/repo")

const registered = (overrides: string) =>
  Effect.gen(function* () {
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
      }),
    )
    return definitions
  }).pipe(
    Effect.provide(Flag.testLayer([], { overrides })),
    Effect.provideService(
      Location.Service,
      Location.Service.of(location({ directory }, { projectDirectory: project })),
    ),
  )

it.effect("registers /verify when verify_command is on", () =>
  Effect.gen(function* () {
    const definitions = yield* registered("verify_command")
    expect(definitions.map((definition) => definition.name)).toEqual(["verify"])
    expect(definitions[0]?.description).toBeTruthy()
  }),
)

it.effect("does not register /verify when verify_command is off", () =>
  Effect.gen(function* () {
    expect(yield* registered("-verify_command")).toEqual([])
  }),
)

test("reports the verify header, both checks and the output tail", () => {
  const text = VerifyPlugin.report({ tests: "passed", typecheck: "failed", output: "TS2322: type error" })
  expect(text).toContain("## Verify")
  expect(text).toContain("tests: passed")
  expect(text).toContain("typecheck: failed")
  expect(text).toContain("```")
  expect(text).toContain("TS2322: type error")
})
