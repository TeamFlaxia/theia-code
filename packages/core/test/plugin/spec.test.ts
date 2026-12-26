import { expect, test } from "bun:test"
import { Flag } from "@opencode/core/flag"
import { Location } from "@opencode/core/location"
import { SpecPlugin } from "@opencode/core/plugin/spec"
import { Project } from "@opencode/core/project"
import { Efficiency } from "@opencode/core/prompt/efficiency"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/schema/session"
import { SessionInbox } from "@opencode/schema/session-inbox"
import { SessionMessage } from "@opencode/schema/session-message"
import type { CommandDefinition } from "@opencode/plugin/effect/command"
import { DateTime, Effect } from "effect"
import path from "path"
import { it } from "../lib/effect"
import { tmpdir } from "../fixture/tmpdir"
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
  expect(text).toContain("Read only the files needed to answer them; do not scan the whole repository")
  expect(text).toContain("Stop after replying with the `SPEC.md` path and a one-line summary")
  expect(text).not.toContain(Efficiency.RULES)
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

const valid = [
  "# Goal",
  "Ship authentication without changing the session protocol.",
  "",
  "## Non-goals",
  "- Billing.",
  "",
  "## Requirements",
  "- Password login.",
  "",
  "## Acceptance",
  "- A wrong password fails.",
  "",
  "## Open questions",
  "- None.",
].join("\n")

const run = (directory: string, text: string) =>
  Effect.gen(function* () {
    const outputs: string[] = []
    const definitions: CommandDefinition[] = []
    yield* SpecPlugin.Plugin.effect(
      host({
        location: new Location.Info({
          directory: AbsolutePath.make(directory),
          project: {
            id: Project.ID.make("spec-test"),
            directory: AbsolutePath.make(directory),
            canonical: AbsolutePath.make(directory),
          },
        }),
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
            outputs.push(input.text)
            return Effect.succeed(
              SessionInbox.Synthetic.make({
                id: input.id ?? SessionMessage.ID.make("msg_spec_stub"),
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
    ).pipe(Effect.provide(Flag.testLayer([], { overrides: "spec_command" })), Effect.scoped)
    yield* definitions[0]!.execute({
      sessionID: Session.ID.make("ses_spec_test"),
      prompt: { text },
      delivery: "steer",
    })
    return outputs[0]!
  })

test("validateSpec reports every missing heading and accepts a complete spec", () => {
  expect(SpecPlugin.validateSpec(valid)).toEqual({ missing: [] })
  const partial = valid.replace("## Acceptance\n- A wrong password fails.\n", "")
  expect(SpecPlugin.validateSpec(partial)).toEqual({ missing: ["## Acceptance"] })
})

test("goalOf returns the flattened goal and stops at the next heading", () => {
  expect(SpecPlugin.goalOf(valid)).toBe("Ship authentication without changing the session protocol.")
  expect(SpecPlugin.goalOf("## Requirements\n- x")).toBeUndefined()
  expect(SpecPlugin.goalOf("# Goal\n\n## Non-goals\n- x")).toBeUndefined()
})

test("fromInstruction keeps the file context but truncates it to 4000 chars", () => {
  const text = SpecPlugin.fromInstruction("docs/brief.md", `${"a".repeat(4000)}TAIL`)
  expect(text).toContain("docs/brief.md")
  expect(text).toContain("a".repeat(4000))
  expect(text).not.toContain("TAIL")
  for (const heading of sections) expect(text).toContain(heading)
  expect(text).not.toContain(Efficiency.RULES)
})

test("/spec done reports a ready spec and hands off to /divide with the goal", async () => {
  await using tmp = await tmpdir()
  await Bun.write(path.join(tmp.path, "SPEC.md"), valid)
  const text = await Effect.runPromise(run(tmp.path, "done"))
  expect(text).toContain("`SPEC.md` is ready.")
  expect(text).toContain("Ship authentication without changing the session protocol.")
  expect(text).toContain("/divide")
})

test("/spec done lists the headings a partial spec is missing", async () => {
  await using tmp = await tmpdir()
  await Bun.write(path.join(tmp.path, "SPEC.md"), "# Goal\nShip it.\n")
  const text = await Effect.runPromise(run(tmp.path, "done"))
  expect(text).toContain("is missing 4 required headings")
  expect(text).toContain("`## Non-goals`")
  expect(text).toContain("`## Open questions`")
})

test("/spec done explains a missing SPEC.md instead of failing", async () => {
  await using tmp = await tmpdir()
  const text = await Effect.runPromise(run(tmp.path, "done"))
  expect(text).toContain("No `SPEC.md` found")
})

test("/spec from reads the project file into the interview", async () => {
  await using tmp = await tmpdir()
  await Bun.write(path.join(tmp.path, "brief.md"), "OAuth refresh tokens for the CLI.")
  const text = await Effect.runPromise(run(tmp.path, "from brief.md"))
  expect(text).toContain("brief.md")
  expect(text).toContain("OAuth refresh tokens for the CLI.")
  expect(text).toContain("one at a time")
})

test("/spec from explains an unreadable file instead of failing", async () => {
  await using tmp = await tmpdir()
  const text = await Effect.runPromise(run(tmp.path, "from missing.md"))
  expect(text).toContain("Could not read `missing.md`")
})
