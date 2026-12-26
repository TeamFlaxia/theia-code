export * as Efficiency from "./efficiency.js"

/**
 * Shared efficiency rules for primary, provider, subagent, orchestration and scheduled task prompts.
 * Injected once into system prompts; message-level prompts must not repeat these rules.
 */
export const RULES = `Efficiency rules:
- Minimize steps and cost while keeping high efficiency and accuracy.
- Prefer grep/glob/read tools over shell grep/cat/sed/find.
- Batch parallel reads and searches instead of issuing them one at a time.
- Pass workdir instead of cd.
- No repeated exports or whole-repo checks; run narrow checks once to verify.
- Stop when the request is answered and return a concise report.`

/** Ensures the shared rules appear exactly once, without duplicating an existing block. */
export const withRules = (text: string) => {
  const pieces = text.split(RULES)
  if (pieces.length === 1) {
    const body = text.trimEnd()
    return body.length === 0 ? RULES : `${body}\n\n${RULES}`
  }
  if (pieces.length === 2) return text
  const body = pieces
    .map((piece) => piece.trim())
    .filter((piece) => piece.length > 0)
    .join("\n\n")
  return body.length === 0 ? RULES : `${body}\n\n${RULES}`
}
