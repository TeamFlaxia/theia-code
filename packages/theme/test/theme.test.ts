import { RGBA } from "@opentui/core"
import { expect, test } from "bun:test"
import { migrateV1, resolveThemeDocument } from "../src/tui/index.js"
import type { ThemeV1Json } from "../src/tui/v1.js"

const source: ThemeV1Json = await Bun.file(
  new URL("../../tui/src/theme/assets/opencode.json", import.meta.url),
).json()
const document = migrateV1(source)

test.each(["light", "dark"] as const)("resolves %s themes without status tokens", (mode) => {
  const theme = resolveThemeDocument(document, mode)
  expect("status" in theme.text).toBeFalse()
  expect(theme.hue.accent[800]).toBeDefined()
  expect(theme.hue.interactive[800]).toBeDefined()
  expect(theme.text.brand).toBeDefined()
  expect(theme.text.brand.toString()).toBe(
    RGBA.fromHex(mode === "dark" ? "#e8d7a3" : "#7a5c1e").toString(),
  )
})

test("custom themes without a brand token get a beige fallback", () => {
  const custom = structuredClone(document)
  Object.assign(custom.base.text, { brand: undefined })
  if (custom.light?.text) Object.assign(custom.light.text, { brand: undefined })
  if (custom.dark?.text) Object.assign(custom.dark.text, { brand: undefined })
  const theme = resolveThemeDocument(custom, "dark")
  expect(theme.text.brand.toString()).toBe(RGBA.fromHex("#b89947").toString())
})
