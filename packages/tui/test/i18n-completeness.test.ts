import { expect, test } from "bun:test"
import path from "node:path"
import { ja } from "../src/i18n"

const packageRoot = path.resolve(import.meta.dir, "..")

/**
 * Pre-existing literal keys that intentionally have no Japanese translation yet.
 * Keep this list empty when possible; adding a key here only makes sense for a
 * pre-existing gap and must include the reason. New missing keys should fail CI.
 *
 * These strings predate the completeness check (mini footers, session history
 * search, task graph view, dashboard/update dialogs, and roster dialog) and are
 * tracked here while Japanese copy is pending; remove entries as they are added
 * to src/i18n/index.tsx.
 */
const pendingJapaneseCopy = "Pre-existing untranslated UI string awaiting Japanese copy."
const allowedMissing: Readonly<Record<string, string>> = Object.fromEntries(
  [
    "Select subagent",
    "Paste",
    "Interrupt session",
    "Previous autocomplete item",
    "Next autocomplete item",
    "Open command palette",
    "Cycle model variant",
    "Patch",
    "Todos",
    "Untitled session",
    "Session history search is unavailable. Enable the full-text index with the sqlite_fts flag.",
    "Searching session history failed.",
    "Searching session history…",
    "Type to search session history",
    "No matching sessions",
    "Search session history",
    "Project dashboard",
    "Update successful! Restart closes Theia Code, then run theiacode to use the new version.",
    "integrated",
    "pending (manual)",
    "pending (auto)",
    "Profile",
    "Tier",
    "Isolation",
    "Merge",
    "Provider",
    "Selection",
    "Model reason",
    "Fallback from",
    "goal {{status}}{{reason}} · round {{round}}/{{max}}{{integration}}",
    "Metadata",
    "Workspace",
    "Path",
    "Conflict files",
    "Integration",
    "unavailable",
    "models",
    "selection",
  ].map((key) => [key, pendingJapaneseCopy]),
)

const literalTranslationCall =
  /\b(?:i18n\.)?t\(\s*(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|`((?:[^`\\]|\\.)*)`)/g

const simpleEscapes: Record<string, string> = {
  '"': '"',
  "'": "'",
  "`": "`",
  "\\": "\\",
  n: "\n",
  r: "\r",
  t: "\t",
}

function unescapeLiteral(value: string) {
  return value.replace(/\\(["'`\\ntr])/g, (match, char: string) => simpleEscapes[char] ?? match)
}

export function collectTranslationKeys(files: readonly { path: string; source: string }[]) {
  const keys: { key: string; path: string }[] = []
  for (const file of files) {
    for (const match of file.source.matchAll(literalTranslationCall)) {
      const raw = match[1] ?? match[2] ?? match[3]
      if (raw === undefined) continue
      // Static template literals are valid lookup keys; interpolated templates are dynamic.
      if (match[3] !== undefined && raw.includes("${")) continue
      keys.push({ key: unescapeLiteral(raw), path: file.path })
    }
  }
  return keys
}

function hasJapaneseTranslation(key: string) {
  const value = ja[key]
  return Object.hasOwn(ja, key) && typeof value === "string" && value.length > 0
}

async function scanSourceFiles() {
  const glob = new Bun.Glob("src/**/*.{ts,tsx}")
  const paths = await Array.fromAsync(glob.scan({ cwd: packageRoot }))
  const sources = await Promise.all(
    paths
      .map((file) => file.replaceAll("\\", "/"))
      // The catalog file defines translations instead of calling t().
      .filter((file) => file !== "src/i18n/index.tsx")
      .map(async (file) => ({ path: file, source: await Bun.file(path.join(packageRoot, file)).text() })),
  )
  return collectTranslationKeys(sources)
}

test("every literal UI translation key has a Japanese translation", async () => {
  const found = await scanSourceFiles()
  expect(found.length).toBeGreaterThan(100)

  const uniqueKeys = [...new Set(found.map((entry) => entry.key))]
  const missing = uniqueKeys
    .filter((key) => !hasJapaneseTranslation(key) && !Object.hasOwn(allowedMissing, key))
    .map((key) => ({
      key,
      files: [...new Set(found.filter((entry) => entry.key === key).map((entry) => entry.path))].sort(),
    }))
  expect(missing).toEqual([])

  const staleAllowlist = Object.keys(allowedMissing).filter((key) => hasJapaneseTranslation(key))
  expect(staleAllowlist).toEqual([])
})

test("catalog completeness check detects a new missing literal key", () => {
  const keys = collectTranslationKeys([
    {
      path: "fixture.tsx",
      source: [
        'const a = t("Search")',
        "const b = t('Missing fixture key')",
        "const c = t(`Next match`)",
        "const d = t(label)",
        "const e = t(`dynamic ${value}`)",
        "const f = i18n.t('Done')",
        'const g = t("escaped \\"quote\\"")',
      ].join("\n"),
    },
  ])
  expect(keys.map((entry) => entry.key)).toEqual([
    "Search",
    "Missing fixture key",
    "Next match",
    "Done",
    'escaped "quote"',
  ])
  expect(keys.filter((entry) => !hasJapaneseTranslation(entry.key)).map((entry) => entry.key)).toEqual([
    "Missing fixture key",
    'escaped "quote"',
  ])
})
