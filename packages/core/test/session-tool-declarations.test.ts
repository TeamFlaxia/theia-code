import { describe, expect, test } from "bun:test"
import { Message, ToolEntry } from "@opencode/ai/effect"
import { SessionToolDeclarations } from "@opencode/core/session/tool-declarations"

const tool = (name: string, description = name) =>
  ToolEntry.make({ name, description, inputSchema: { type: "object" } })

const names = (tools: ReadonlyArray<ToolEntry>) => tools.map((entry) => entry.name)

const markers = (messages: ReadonlyArray<Message>) =>
  messages.flatMap((message) =>
    message.role === "system" && message.tools !== undefined
      ? [{ add: message.tools.add.map((entry) => entry.name), remove: [...message.tools.remove] }]
      : [],
  )

describe("SessionToolDeclarations", () => {
  test("keeps the first declaration fixed and anchors each later change in message order", () => {
    const declarations = SessionToolDeclarations.make()
    const read = tool("read")
    const edit = tool("edit")
    const write = tool("write")
    const lookup = tool("lookup")

    const first = declarations.plan("ses_one", [edit, read], [Message.user("One.")])
    expect(names(first.tools)).toEqual(["edit", "read"])
    expect(first.messages).toEqual([Message.user("One.")])

    const second = declarations.plan("ses_one", [read, write], [
      Message.user("One."),
      Message.assistant("Reply."),
      Message.user("Two."),
    ])
    expect(names(second.tools)).toEqual(["edit", "read"])
    expect(markers(second.messages)).toEqual([{ add: ["write"], remove: ["edit"] }])
    expect(second.messages.at(-1)?.role).toBe("system")

    const third = declarations.plan("ses_one", [read, write, lookup], [
      Message.user("One."),
      Message.assistant("Reply."),
      Message.user("Two."),
      Message.assistant("Reply two."),
      Message.user("Three."),
    ])
    expect(names(third.tools)).toEqual(["edit", "read"])
    expect(markers(third.messages)).toEqual([
      { add: ["write"], remove: ["edit"] },
      { add: ["lookup"], remove: [] },
    ])
    // The first marker kept its original anchor before messages that arrived later.
    expect(third.messages[3]?.role).toBe("system")
    expect(third.messages[6]?.role).toBe("system")

    const fourth = declarations.plan("ses_one", [read, write, lookup], [
      Message.user("One."),
      Message.assistant("Reply."),
      Message.user("Two."),
      Message.assistant("Reply two."),
      Message.user("Three."),
      Message.assistant("Reply three."),
      Message.user("Four."),
    ])
    expect(names(fourth.tools)).toEqual(["edit", "read"])
    expect(markers(fourth.messages)).toEqual([
      { add: ["write"], remove: ["edit"] },
      { add: ["lookup"], remove: [] },
    ])
    expect(fourth.messages[3]?.role).toBe("system")
    expect(fourth.messages[6]?.role).toBe("system")
  })

  test("reuses unchanged tool definitions without deep-comparing their schemas", () => {
    const declarations = SessionToolDeclarations.make()
    let touches = 0
    const inputSchema = new Proxy(
      { type: "object", properties: { path: { type: "string" } } },
      {
        ownKeys(target) {
          touches++
          return [...Object.getOwnPropertyNames(target), ...Object.getOwnPropertySymbols(target)]
        },
        get(target, key) {
          touches++
          return (target as Record<PropertyKey, unknown>)[key]
        },
        getOwnPropertyDescriptor(target, key) {
          touches++
          return Object.getOwnPropertyDescriptor(target, key)
        },
      },
    )
    const entry = () => ToolEntry.make({ name: "read", description: "read", inputSchema })
    const turns = [Message.user("One."), Message.assistant("Reply."), Message.user("Two.")]
    declarations.plan("ses_shared", [entry()], [Message.user("One.")])

    touches = 0
    const secondTool = entry()
    touches = 0
    const unchanged = declarations.plan("ses_shared", [secondTool], turns)
    expect(touches).toBe(0)
    expect(markers(unchanged.messages)).toEqual([])
    expect(unchanged.messages).toEqual(turns)

    const changedSchema = { type: "object", properties: { path: { type: "string" }, offset: { type: "number" } } }
    const changed = declarations.plan(
      "ses_shared",
      [ToolEntry.make({ name: "read", description: "read", inputSchema: changedSchema })],
      turns,
    )
    expect(markers(changed.messages)).toEqual([{ add: ["read"], remove: [] }])
  })

  test("sends changed definitions as additions and dropped names as removals", () => {
    const declarations = SessionToolDeclarations.make()
    const read = tool("read")
    const edit = tool("edit")
    declarations.plan("ses_two", [read, edit], [Message.user("One.")])

    const changed = declarations.plan("ses_two", [tool("read", "read v2"), edit], [Message.user("One.")])
    expect(names(changed.tools)).toEqual(["read", "edit"])
    expect(markers(changed.messages)).toEqual([{ add: ["read"], remove: [] }])

    const dropped = declarations.plan("ses_two", [tool("read", "read v2")], [
      Message.user("One."),
      Message.assistant("Reply."),
      Message.user("Two."),
    ])
    expect(markers(dropped.messages)).toEqual([
      { add: ["read"], remove: [] },
      { add: [], remove: ["edit"] },
    ])
  })

  test("rebases after a history rewrite such as compaction or rewind", () => {
    const declarations = SessionToolDeclarations.make()
    const read = tool("read")
    const edit = tool("edit")
    const write = tool("write")
    const before = [Message.user("One."), Message.assistant("Reply."), Message.user("Two.")]
    declarations.plan("ses_three", [read, edit], before)
    declarations.plan("ses_three", [read], before)

    const compacted = declarations.plan("ses_three", [read, write], [Message.user("Summary.")])
    expect(names(compacted.tools)).toEqual(["read", "edit"])
    expect(markers(compacted.messages)).toEqual([{ add: ["write"], remove: ["edit"] }])
    expect(compacted.messages[0]).toEqual(Message.user("Summary."))

    const reverted = declarations.plan("ses_three", [read, write], [Message.user("Different.")])
    expect(names(reverted.tools)).toEqual(["read", "edit"])
    expect(markers(reverted.messages)).toEqual([{ add: ["write"], remove: ["edit"] }])
  })

  test("re-declares freely before the conversation starts", () => {
    const declarations = SessionToolDeclarations.make()
    const read = tool("read")
    const edit = tool("edit")

    expect(names(declarations.plan("ses_four", [read], []).tools)).toEqual(["read"])
    expect(names(declarations.plan("ses_four", [edit], [Message.system("Instructions.")]).tools)).toEqual(["edit"])
    const started = declarations.plan("ses_four", [edit, read], [Message.user("One.")])
    expect(names(started.tools)).toEqual(["edit", "read"])
    expect(markers(started.messages)).toEqual([])
  })
})
