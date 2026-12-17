export * as Token from "./token.js"

const CHARS_PER_TOKEN = 4
/** Extra share added to prompt estimates to cover tokenizers that split dense text finer than the heuristic. */
export const ESTIMATE_ERROR = 0.15

/** A conservative token count for an estimate that may run low. */
export const withMargin = (tokens: number) => Math.ceil(tokens * (1 + ESTIMATE_ERROR))

// Weights are quarter tokens. Plain ASCII letters, digits and whitespace keep the historical 4 chars per token;
// punctuation and symbols (code, JSON, markdown) and non-ASCII scripts take more room.
const ORDINARY = 1
const PUNCTUATION = 2
const NON_ASCII = 4
const CJK = 6
const ASTRAL = 8

const isPunctuation = (code: number) =>
  (code >= 0x21 && code <= 0x2f) ||
  (code >= 0x3a && code <= 0x40) ||
  (code >= 0x5b && code <= 0x60) ||
  (code >= 0x7b && code <= 0x7e)

const isCJK = (code: number) =>
  (code >= 0x2e80 && code <= 0xa4cf) ||
  (code >= 0xac00 && code <= 0xd7af) ||
  (code >= 0xf900 && code <= 0xfaff) ||
  (code >= 0xfe30 && code <= 0xfe4f) ||
  (code >= 0xff00 && code <= 0xffef)

/**
 * A fast, deterministic token estimate for prompt text. Plain ASCII prose stays at the historical ~4 characters per
 * token; dense code, JSON punctuation, CJK and other non-ASCII text estimate higher, since tokenizers split them
 * into more pieces.
 */
export const estimate = (input: string) => {
  if (input.length === 0) return 0
  let units = 0
  for (let index = 0; index < input.length; index++) {
    const code = input.charCodeAt(index)
    if (code < 0x80) {
      units += isPunctuation(code) ? PUNCTUATION : ORDINARY
      continue
    }
    if (code >= 0xd800 && code <= 0xdbff && index + 1 < input.length) {
      const next = input.charCodeAt(index + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        units += ASTRAL
        index++
        continue
      }
    }
    units += isCJK(code) ? CJK : NON_ASCII
  }
  return Math.max(0, Math.round(units / CHARS_PER_TOKEN))
}
