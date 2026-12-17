export * as SessionSystemPrompt from "./system-prompt.js"

import PROMPT from "./runner/prompt/system.txt"

// Tool guidance lives in each tool's description so the cacheable system prompt is identical
// regardless of which tools are registered or discovered.
export function make(tools: ReadonlyArray<string> = []) {
  return render(PROMPT, tools)
}

export function render(prompt: string, _tools: ReadonlyArray<string> = []) {
  return prompt.replace("${OPENCODE_TOOL_GUIDANCE}", "")
}
