/**
 * Short content anchor for one line, shared by Read's opt-in `anchors` output and Edit's `anchor` check.
 * Trailing whitespace is trimmed first, so re-indenting or reprinting the end of a line keeps the
 * anchor while any change to the line's text changes it.
 */
export const anchorOf = (line: string) => new Bun.CryptoHasher("sha256").update(line.trimEnd()).digest("hex").slice(0, 8)
