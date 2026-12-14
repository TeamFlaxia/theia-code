import { expect, test } from "bun:test"
import { Flag } from "@opencode/core/flag"
import { SpecPlugin } from "@opencode/core/plugin/spec"
import type { CommandDefinition } from "@opencode/plugin/effect/command"
import { Effect } from "effect"
import { it } from "../lib/effect"
import { host } from "./host"

const registered = (overrides: string) =>
  Effect.gen(function* () {
    const definitions: CommandDefinition[] = []
    yield* SpecPlugin.Plugin.effect(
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
  }).pipe(Effect.provide(Flag.testLayer([], { overrides })))

const sections = ["# Goal", "## Non-goals", "## Requirements", "## Acceptance", "## Open questions"]

test("instruction names the topic, SPEC.md, every section and one-at-a-time questions", () => {
  const text = SpecPlugin.instruction("auth")
  expect(text).toContain("auth")
  expect(text).toContain("SPEC.md")
  for (const heading of sections) expect(text).toContain(heading)
  expect(text).toContain("one at a time")
})

test("instruction without a topic asks for one and names no sections", () => {
  const text = SpecPlugin.instruction(undefined)
  expect(text).toContain("topic")
  for (const heading of sections) expect(text).not.toContain(heading)
})

it.effect("registers /spec when spec_command is on", () =>
  Effect.gen(function* () {
    const definitions = yield* registered("spec_command")
    expect(definitions.map((definition) => definition.name)).toEqual(["spec"])
    expect(definitions[0]?.description).toBeTruthy()
  }),
)

it.effect("does not register /spec when spec_command is off", () =>
  Effect.gen(function* () {
    expect(yield* registered("-spec_command")).toEqual([])
  }),
)
