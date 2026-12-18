declare const OPENCODE_VERSION: string
declare const OPENCODE_CLIENT_VERSION: string
declare const OPENCODE_CHANNEL: string
declare const OPENCODE_ARTIFACT: string
declare const OPENCODE_RELEASE_HIGHLIGHTS: string
declare const OPENCODE_CLI_NAME: string | undefined

const version = typeof OPENCODE_VERSION === "string" ? OPENCODE_VERSION : "local"
// Hosted services read this from the User-Agent. Preview builds keep a timestamped
// internal version but report the release semver so version gates accept them.
const clientVersion = typeof OPENCODE_CLIENT_VERSION === "string" ? OPENCODE_CLIENT_VERSION : version
const channel = typeof OPENCODE_CHANNEL === "string" ? OPENCODE_CHANNEL : "local"
const artifact = typeof OPENCODE_ARTIFACT === "string" ? OPENCODE_ARTIFACT : "cli"
const cliName = typeof OPENCODE_CLI_NAME === "string" ? OPENCODE_CLI_NAME : "theiacode"
// Stable release builds embed the release notes' Highlights; every other build has none.
const highlights = typeof OPENCODE_RELEASE_HIGHLIGHTS === "string" ? parseHighlights(OPENCODE_RELEASE_HIGHLIGHTS) : []

function parseHighlights(value: string) {
  try {
    const parsed: unknown = JSON.parse(value)
    if (!Array.isArray(parsed)) return []
    if (
      !parsed.every(
        (item): item is { title: string; body: string } =>
          typeof item === "object" &&
          item !== null &&
          "title" in item &&
          "body" in item &&
          typeof item.title === "string" &&
          typeof item.body === "string",
      )
    ) {
      return []
    }
    return parsed.map((item) => ({ title: item.title, body: item.body }))
  } catch {
    return []
  }
}

export {
  version as OPENCODE_VERSION,
  clientVersion as OPENCODE_CLIENT_VERSION,
  channel as OPENCODE_CHANNEL,
  artifact as OPENCODE_ARTIFACT,
  cliName as OPENCODE_CLI_NAME,
  highlights as OPENCODE_HIGHLIGHTS,
}
export const OPENCODE_LOCAL = channel === "local"
