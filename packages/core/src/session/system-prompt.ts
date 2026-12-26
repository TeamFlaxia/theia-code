export * as SessionSystemPrompt from "./system-prompt.js"

import { Efficiency } from "../prompt/efficiency.js"
import PROMPT from "./runner/prompt/system.txt"

// The parallel-tools bullet is sourced from system.txt; exporting the line lets Code Mode swap it without duplicating
// the wording. Tool guidance lives in each tool's description so the cacheable system prompt is identical regardless
// of which tools are registered or discovered.
const parallelLine = PROMPT.split("\n").find((line) => line.startsWith("- Run independent tool calls in parallel."))
if (parallelLine === undefined) throw new Error("system.txt is missing the parallel tool calls guidance")
export const PARALLEL_TOOLS_LINE = parallelLine

export const CODEMODE_PARALLEL_LINE = [
  "- In Code Mode, every call is a full model turn, so don't spend one on a single read, search, or shell command. Batch everything a decision needs into one script: run independent calls concurrently with `Promise.allSettled` (one failure won't cancel the rest), and run dependent steps sequentially in the same script. Start a new call only when the next step depends on inspecting the result first:",
  "  ```js",
  "  const [first, second] = await Promise.allSettled([readOneThing(), searchAnother()])",
  "  ```",
].join("\n")

export function make(_tools: ReadonlyArray<string> = []) {
  return render(PROMPT)
}

export function render(prompt: string, _tools: ReadonlyArray<string> = []) {
  return Efficiency.withRules(prompt.replaceAll("${OPENCODE_TOOL_GUIDANCE}", ""))
}
