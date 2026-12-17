import { expect, test } from "bun:test"
import { SessionSystemPrompt } from "@opencode/core/session/system-prompt"

test("keeps the default system prompt stable regardless of available tools", () => {
  const prompt = SessionSystemPrompt.make(["edit", "read", "shell"])
  expect(prompt).not.toContain("${OPENCODE_TOOL_GUIDANCE}")
  expect(prompt).toBe(SessionSystemPrompt.make())
  expect(prompt).toBe(SessionSystemPrompt.make(["shell"]))
  expect(prompt).toBe(SessionSystemPrompt.make(["write"]))
  expect(prompt).toBe(SessionSystemPrompt.make(["edit"]))
})
