/**
 * Short content anchor for one line, shared by Read's opt-in `anchors` output and Edit's `anchor` check.
 * Trailing whitespace is trimmed first, so re-indenting or reprinting the end of a line keeps the
 * anchor while any change to the line's text changes it.
 */
export const anchorOf = (line: string) => new Bun.CryptoHasher("sha256").update(line.trimEnd()).digest("hex").slice(0, 8)

/**
 * Short content anchor for a block of lines, so a multi-line Edit can verify every line it matched.
 * Each line is trimmed of trailing whitespace and the lines are joined with `"\n"`, which makes the
 * digest change when any line in the block changes. A one-line block hashes the same text as `anchorOf`.
 */
export const anchorOfBlock = (text: string) =>
  new Bun.CryptoHasher("sha256")
    .update(
      text
        .split("\n")
        .map((line) => line.trimEnd())
        .join("\n"),
    )
    .digest("hex")
    .slice(0, 8)
