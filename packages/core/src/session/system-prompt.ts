export * as SessionSystemPrompt from "./system-prompt.js"

import PROMPT from "./runner/prompt/system.txt"

export const PARALLEL_TOOLS_LINE =
  "- Run independent tool calls in parallel. They run at the same time, so they can't depend on each other."

export const CODEMODE_PARALLEL_LINE = [
  "- In Code Mode, every call is a full model turn, so don't spend one on a single read, search, or shell command. Batch everything a decision needs into one script: run independent calls concurrently with `Promise.allSettled` (one failure won't cancel the rest), and run dependent steps sequentially in the same script. Start a new call only when the next step depends on inspecting the result first:",
  "  ```js",
  "  const [first, second] = await Promise.allSettled([readOneThing(), searchAnother()])",
  "  ```",
].join("\n")

// Tool guidance lives in each tool's description so the cacheable system prompt is identical
// regardless of which tools are registered or discovered.
export function make(tools: ReadonlyArray<string> = []) {
  return render(PROMPT, tools)
}

export function render(prompt: string, tools: ReadonlyArray<string> = []) {
  const instructions: string[] = []
  if (tools.includes("question")) {
    instructions.push(
      "- When a decision or clarification genuinely needs the user's input, including at the end of a turn (such as choosing a direction, picking between plan options, or confirming an action that needs approval), use the `question` tool instead of asking in plain text. Do not ask unnecessary questions that you can resolve from the codebase or context.",
    )
  }
  return prompt.replace("${OPENCODE_TOOL_GUIDANCE}", instructions.join("\n"))
}
