export type SlashArgumentOption = {
  readonly value: string
  readonly description?: string
}

export type SlashArgumentSpec = {
  readonly usage?: string
  readonly options?: ReadonlyArray<SlashArgumentOption>
}

export type SlashOptionCommand = {
  readonly name: string
  readonly arguments?: SlashArgumentSpec
}

export type SlashOptionTrigger = {
  readonly index: number
  readonly query: string
  readonly used: ReadonlyArray<string>
  readonly options: ReadonlyArray<SlashArgumentOption>
}

/**
 * Finds the option completion state for the argument of a slash command when the caret is
 * editing its leading options (`/divide --rev|`). Returns undefined once a non-option token or
 * `--` has been entered, so instruction text is never completed as an option.
 */
export function slashOptionTrigger(
  beforeCursor: string,
  commands: ReadonlyArray<SlashOptionCommand>,
): SlashOptionTrigger | undefined {
  if (!beforeCursor.startsWith("/")) return
  const head = beforeCursor.slice(1)
  const space = head.search(/\s/)
  if (space === -1) return
  const command = commands.find((item) => item.name === head.slice(0, space))
  const options = command?.arguments?.options
  if (options === undefined || options.length === 0) return

  const argsStart = 1 + space + 1
  const args = beforeCursor.slice(argsStart)
  const tokens: Array<{ start: number; end: number; text: string }> = []
  let index = 0
  while (index < args.length) {
    while (index < args.length && /\s/.test(args[index]!)) index++
    if (index >= args.length) break
    const start = index
    while (index < args.length && !/\s/.test(args[index]!)) index++
    tokens.push({ start, end: index, text: args.slice(start, index) })
  }
  const trailingWhitespace = args.length > 0 && /\s$/.test(args)
  const current = trailingWhitespace || tokens.length === 0 ? undefined : tokens.at(-1)
  const preceding = current === undefined ? tokens : tokens.slice(0, -1)

  let used: string[] = []
  for (const token of preceding) {
    if (token.text === "--") return
    if (!token.text.startsWith("--")) return
    used.push(token.text)
  }
  const query = current?.text ?? ""
  if (query !== "" && !query.startsWith("-")) return
  const remaining = options.filter((option) => !used.includes(option.value))
  if (remaining.length === 0) return
  const normalized = query.toLowerCase()
  const bare = normalized.replace(/^-+/, "")
  const matching = remaining.filter(
    (option) =>
      normalized === "" ||
      option.value.toLowerCase().startsWith(normalized) ||
      (bare !== "" && option.value.toLowerCase().includes(bare)) ||
      (normalized.startsWith("-") && normalized.length > 1 && normalized.replace(/^-+/, "") === ""),
  )
  if (matching.length === 0) return
  const start = current?.start ?? args.length
  return {
    index: argsStart + start,
    query,
    used,
    options: matching,
  }
}
