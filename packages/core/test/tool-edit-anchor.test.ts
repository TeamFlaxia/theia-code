import fs from "fs/promises"
import path from "path"
import { describe, expect } from "bun:test"
import { Effect, Layer } from "effect"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Environment } from "@opencode/core/environment/index"
import { FileMutation } from "@opencode/core/file-mutation"
import { FileWrite } from "@opencode/core/file-write"
import { Config } from "@opencode/core/config"
import { Flag } from "@opencode/core/flag"
import { Formatter } from "@opencode/core/formatter"
import { Location } from "@opencode/core/location"
import { FileAccess } from "@opencode/core/file-access"
import { Permission } from "@opencode/core/permission"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { Tool } from "@opencode/core/tool"
import { EditTool } from "@opencode/core/tool/plugin/edit"
import { toModelContent } from "@opencode/core/tool/plugin/read"
import { anchorOf, anchorOfBlock } from "@opencode/core/tool/line-anchor"
import { transformEnvironmentFiles } from "./fixture/environment"
import { location } from "./fixture/location"
import { withTempDir } from "./fixture/tmpdir"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { testEffect } from "./lib/effect"
import { permissionLayer } from "./lib/permission"
import { toolIdentity, executeTool, registerToolPlugin } from "./lib/tool"

const editToolNode = makeLocationNode({
  name: "test/edit-anchor-tool-plugin",
  layer: Layer.effectDiscard(registerToolPlugin(EditTool.Plugin)),
  deps: [
    Tool.node,
    FileWrite.node,
    FileMutation.node,
    Environment.node,
    Location.node,
    Permission.node,
    Config.node,
    Flag.node,
  ],
})

const sessionID = Session.ID.make("ses_edit_anchor_tool_test")

const makeEditFixture = () => {
  const fixture: {
    assertions: Permission.AssertInput[]
    writes: string[]
    reads: number
    denyAction?: string
    readAllowed: boolean
    afterRead: () => Effect.Effect<void>
    formatFile: (target: string) => Effect.Effect<boolean>
  } = {
    assertions: [],
    writes: [],
    reads: 0,
    readAllowed: true,
    afterRead: () => Effect.void,
    formatFile: () => Effect.succeed(false),
  }

  const permission = permissionLayer({
    allows: (input) => Effect.succeed(input.action === "read" && fixture.readAllowed),
    assert: (input) =>
      Effect.sync(() => fixture.assertions.push(input)).pipe(
        Effect.andThen(
          input.action === fixture.denyAction
            ? Effect.fail(
                new Permission.BlockedError({
                  rules: [],
                  permission: input.action,
                  resources: input.resources,
                }),
              )
            : Effect.void,
        ),
      ),
    assertNotDenied: (input) =>
      input.action === fixture.denyAction
        ? Effect.fail(
            new Permission.BlockedError({
              rules: [],
              permission: input.action,
              resources: input.resources,
            }),
          )
        : Effect.void,
  })

  const formatter = Layer.mock(Formatter.Service, {
    file: (target) => fixture.formatFile(target.absolute),
  })

  return Object.assign(fixture, { permission, formatter })
}

const withTool = <A, E, R>(
  directory: string,
  fixture: ReturnType<typeof makeEditFixture>,
  body: (registry: Tool.Interface) => Effect.Effect<A, E, R>,
) => {
  const activeLocation = Layer.succeed(
    Location.Service,
    Location.Service.of(location({ directory: AbsolutePath.make(directory) })),
  )
  return Effect.gen(function* () {
    const registry = yield* Tool.Service
    return yield* body(registry)
  }).pipe(
    Effect.provide(
      AppNodeBuilder.build(LayerNode.group([Tool.node, FileAccess.node, FileMutation.node, editToolNode]), [
        Environment.node.replace(
          transformEnvironmentFiles((files) => ({
            read: (target, range) =>
              files
                .read(target, range)
                .pipe(
                  Effect.tap(() => Effect.sync(() => fixture.reads++).pipe(Effect.andThen(() => fixture.afterRead()))),
                ),
            write: (target, content) =>
              Effect.sync(() => fixture.writes.push(target)).pipe(Effect.andThen(files.write(target, content))),
          })),
        ),
        Location.node.replace(activeLocation),
        Formatter.node.replace(fixture.formatter),
        Permission.node.replace(fixture.permission),
        Config.node.replace(Config.testLayer()),
      ]),
    ),
  )
}

const call = (input: typeof EditTool.Input.Type, id = "call-edit") => ({
  sessionID,
  ...toolIdentity,
  call: { type: "tool-call" as const, id, name: "edit", input },
})

const it = testEffect(Layer.succeed(Flag.Overrides, undefined))

// A failure may settle as model content, an error, or both; stringify whatever shape it took.
const settledText = (settled: unknown) => JSON.stringify(settled) ?? ""

describe("anchorOf", () => {
  it.live("is a short hex digest of the line text without trailing whitespace", () =>
    Effect.sync(() => {
      expect(anchorOf("alpha")).toMatch(/^[0-9a-f]{8}$/)
      expect(anchorOf("alpha  \r")).toBe(anchorOf("alpha"))
      expect(anchorOf("alpha")).not.toBe(anchorOf("beta"))
    }),
  )

  it.live("hashes a block over every line, so a one-line block matches the line anchor", () =>
    Effect.sync(() => {
      expect(anchorOfBlock("alpha")).toBe(anchorOf("alpha"))
      expect(anchorOfBlock("alpha\nbeta\n")).toMatch(/^[0-9a-f]{8}$/)
      expect(anchorOfBlock("alpha\nbeta\n")).not.toBe(anchorOfBlock("alpha\nchanged\n"))
      expect(anchorOfBlock("alpha  \nbeta\n")).toBe(anchorOfBlock("alpha\nbeta\n"))
    }),
  )
})

describe("ReadTool anchors", () => {
  const page = (content: string, lineCount: number) => ({ type: "text" as const, offset: 1, content, lineCount })

  it.live("prefixes every emitted line with its content anchor", () =>
    Effect.sync(() => {
      const output = toModelContent("notes.txt", undefined, page("alpha\nbeta\n", 2), true)
      if (typeof output !== "string") throw new Error("expected text output")
      expect(output.split("\n")).toEqual([
        "Read file notes.txt, lines 1-2",
        `${anchorOf("alpha")}| alpha`,
        `${anchorOf("beta")}| beta`,
      ])
    }),
  )

  it.live("leaves the numbered output unchanged when anchors are not requested", () =>
    Effect.sync(() => {
      expect(toModelContent("notes.txt", undefined, page("alpha\nbeta\n", 2))).toBe(
        ["Read file notes.txt, lines 1-2", "1: alpha", "2: beta"].join("\n"),
      )
    }),
  )

  it.live("changes a line's anchor when the line changes", () =>
    Effect.sync(() => {
      const before = toModelContent("notes.txt", undefined, page("alpha\n", 1), true)
      const after = toModelContent("notes.txt", undefined, page("alpha edited\n", 1), true)
      expect(before).not.toBe(after)
      expect(before).toContain(`${anchorOf("alpha")}| alpha`)
      expect(after).toContain(`${anchorOf("alpha edited")}| alpha edited`)
    }),
  )
})

describe("EditTool anchors", () => {
  it.live("applies an edit whose anchor matches the current line", () =>
    withTempDir((tmp) => {
      const edit = makeEditFixture()
      const target = path.join(tmp.path, "anchored.txt")
      return Effect.promise(() => fs.writeFile(target, "before\nrest\n")).pipe(
        Effect.andThen(
          withTool(tmp.path, edit, (registry) =>
            Effect.gen(function* () {
              const settled = yield* executeTool(
                registry,
                call({ path: "anchored.txt", oldString: "before", newString: "after", anchor: anchorOf("before") }),
              )
              expect(settled.status).toBe("completed")
              expect(yield* Effect.promise(() => fs.readFile(target, "utf8"))).toBe("after\nrest\n")
            }),
          ),
        ),
      )
    }),
  )

  it.live("refuses a stale anchor and leaves the file unchanged", () =>
    withTempDir((tmp) => {
      const edit = makeEditFixture()
      const target = path.join(tmp.path, "stale.txt")
      return Effect.promise(() => fs.writeFile(target, "before\nrest\n")).pipe(
        Effect.andThen(
          withTool(tmp.path, edit, (registry) =>
            Effect.gen(function* () {
              const settled = yield* executeTool(
                registry,
                call({
                  path: "stale.txt",
                  oldString: "before",
                  newString: "after",
                  anchor: anchorOf("something else"),
                }),
              )
              expect(settled.status).not.toBe("completed")
              expect(settledText(settled)).toContain("changed since it was read")
              expect(yield* Effect.promise(() => fs.readFile(target, "utf8"))).toBe("before\nrest\n")
            }),
          ),
        ),
      )
    }),
  )

  it.live("edits without an anchor exactly as before", () =>
    withTempDir((tmp) => {
      const edit = makeEditFixture()
      const target = path.join(tmp.path, "plain.txt")
      return Effect.promise(() => fs.writeFile(target, "before\nrest\n")).pipe(
        Effect.andThen(
          withTool(tmp.path, edit, (registry) =>
            Effect.gen(function* () {
              const settled = yield* executeTool(
                registry,
                call({ path: "plain.txt", oldString: "before", newString: "after" }),
              )
              expect(settled.status).toBe("completed")
              expect(yield* Effect.promise(() => fs.readFile(target, "utf8"))).toBe("after\nrest\n")
            }),
          ),
        ),
      )
    }),
  )

  it.live("ignores the anchor when oldString is missing", () =>
    withTempDir((tmp) => {
      const edit = makeEditFixture()
      const target = path.join(tmp.path, "missing.txt")
      return Effect.promise(() => fs.writeFile(target, "before\nrest\n")).pipe(
        Effect.andThen(
          withTool(tmp.path, edit, (registry) =>
            Effect.gen(function* () {
              const settled = yield* executeTool(
                registry,
                call({
                  path: "missing.txt",
                  oldString: "not here",
                  newString: "after",
                  anchor: anchorOf("not here"),
                }),
              )
              expect(settled.status).not.toBe("completed")
              expect(settledText(settled)).toContain("Could not find oldString")
              expect(yield* Effect.promise(() => fs.readFile(target, "utf8"))).toBe("before\nrest\n")
            }),
          ),
        ),
      )
    }),
  )

  it.live("applies a multi-line edit whose block anchor matches every line", () =>
    withTempDir((tmp) => {
      const edit = makeEditFixture()
      const target = path.join(tmp.path, "block.txt")
      const original = "alpha\nbeta\ngamma\n"
      return Effect.promise(() => fs.writeFile(target, original)).pipe(
        Effect.andThen(
          withTool(tmp.path, edit, (registry) =>
            Effect.gen(function* () {
              const settled = yield* executeTool(
                registry,
                call({
                  path: "block.txt",
                  oldString: "alpha\nbeta\ngamma",
                  newString: "alpha\nbeta\ndelta",
                  anchor: anchorOfBlock("alpha\nbeta\ngamma"),
                }),
              )
              expect(settled.status).toBe("completed")
              expect(yield* Effect.promise(() => fs.readFile(target, "utf8"))).toBe("alpha\nbeta\ndelta\n")
            }),
          ),
        ),
      )
    }),
  )

  it.live("rejects a multi-line edit when a middle line changed since the anchor, reporting the current anchor", () =>
    withTempDir((tmp) => {
      const edit = makeEditFixture()
      const target = path.join(tmp.path, "block-stale.txt")
      // The file's middle line already changed, so the caller's anchor from the original block is stale.
      return Effect.promise(() => fs.writeFile(target, "alpha\nchanged\ngamma\n")).pipe(
        Effect.andThen(
          withTool(tmp.path, edit, (registry) =>
            Effect.gen(function* () {
              const settled = yield* executeTool(
                registry,
                call({
                  path: "block-stale.txt",
                  oldString: "alpha\nchanged\ngamma",
                  newString: "alpha\nchanged\ndelta",
                  anchor: anchorOfBlock("alpha\nbeta\ngamma"),
                }),
              )
              expect(settled.status).not.toBe("completed")
              expect(settledText(settled)).toContain("current anchor: ")
              expect(settledText(settled)).toContain(anchorOfBlock("alpha\nchanged\ngamma"))
              expect(yield* Effect.promise(() => fs.readFile(target, "utf8"))).toBe("alpha\nchanged\ngamma\n")
            }),
          ),
        ),
      )
    }),
  )

  it.live("edits a multi-line read output using the line anchors it emitted", () =>
    withTempDir((tmp) => {
      const edit = makeEditFixture()
      const target = path.join(tmp.path, "roundtrip.txt")
      const original = "alpha\nbeta\ngamma\n"
      return Effect.promise(() => fs.writeFile(target, original)).pipe(
        Effect.andThen(
          withTool(tmp.path, edit, (registry) =>
            Effect.gen(function* () {
              const read = String(
                toModelContent(
                  "roundtrip.txt",
                  undefined,
                  { type: "text", offset: 1, content: original, lineCount: 3 },
                  true,
                ),
              )
              const anchors = read.split("\n").flatMap((line) => {
                const match = /^([0-9a-f]{8})\| /.exec(line)
                return match ? [match[1]!] : []
              })
              expect(anchors).toHaveLength(3)
              const settled = yield* executeTool(
                registry,
                call({
                  path: "roundtrip.txt",
                  oldString: "alpha\nbeta\ngamma",
                  newString: "alpha\nbeta\ndelta",
                  anchor: anchors[1],
                }),
              )
              expect(settled.status).toBe("completed")
              expect(yield* Effect.promise(() => fs.readFile(target, "utf8"))).toBe("alpha\nbeta\ndelta\n")
              expect(edit.assertions.map((input) => input.action)).toEqual(["edit"])
            }),
          ),
        ),
      )
    }),
  )
})
