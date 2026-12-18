import { expect, test } from "bun:test"
import { SessionSystemPrompt } from "@opencode/core/session/system-prompt"

test("keeps the default system prompt stable regardless of available tools", () => {
  const prompt = SessionSystemPrompt.make(["edit", "read", "shell"])
  expect(prompt).not.toContain("${OPENCODE_TOOL_GUIDANCE}")
  expect(prompt).toBe(SessionSystemPrompt.make())
  expect(prompt).toBe(SessionSystemPrompt.make(["shell"]))
  expect(prompt).toBe(SessionSystemPrompt.make(["write"]))
  expect(prompt).toBe(SessionSystemPrompt.make(["edit"]))
  expect(prompt).not.toContain("use the `question` tool")
})

test("renders question guidance only when the question tool is available", () => {
  const withQuestion = SessionSystemPrompt.make(["execute", "question"])
  expect(withQuestion).not.toContain("${OPENCODE_TOOL_GUIDANCE}")
  expect(withQuestion).toContain("use the `question` tool instead of asking in plain text")
  expect(withQuestion).toContain("at the end of a turn")

  const withoutQuestion = SessionSystemPrompt.make(["execute", "subagent"])
  expect(withoutQuestion).not.toContain("${OPENCODE_TOOL_GUIDANCE}")
  expect(withoutQuestion).not.toContain("use the `question` tool")
})
