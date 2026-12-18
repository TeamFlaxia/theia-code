/** @jsxImportSource @opentui/solid */
import { TextareaRenderable } from "@opentui/core"
import { expect, test } from "bun:test"
import { settings } from "../../src/component/dialog-config"
import { homeOnboardingVisibility } from "../../src/component/home-onboarding"
import { ja, translate } from "../../src/i18n"
import { createAppFixture } from "../fixture/app"
import { directory, json } from "../fixture/tui-client"

const setupHome = (input: { language?: "en" | "ja"; width?: number; height?: number } = {}) =>
  createAppFixture({
    width: input.width ?? 120,
    height: input.height ?? 32,
    config: {
      animations: false,
      tabs: { mode: "off" },
      ...(input.language ? { language: input.language } : {}),
    },
    args: {},
    fetch: async (url) => {
      if (url.pathname === "/api/experimental/flag/list")
        return json({ location: { directory }, data: { channel: "dev", flags: {} } })
      return undefined
    },
  })

const newKeys = [
  "Quick setup",
  "Customize",
  "Provider setup",
  "Orchestration",
  "Connect a model provider or integration",
  "View and search every keybinding and shortcut",
  "←/→ toggles a flag, r resets it to its build default",
  "No experiments available",
  "Find in session",
  "Search the open session's messages with /find or <leader>f",
]

test("home onboarding visibility hides or compacts on small terminals", () => {
  expect(homeOnboardingVisibility(120, 32)).toEqual({ show: true, labels: true })
  expect(homeOnboardingVisibility(60, 32)).toEqual({ show: true, labels: false })
  expect(homeOnboardingVisibility(50, 32)).toEqual({ show: false, labels: false })
  expect(homeOnboardingVisibility(120, 12)).toEqual({ show: false, labels: false })
})

test("new onboarding and settings strings have Japanese translations", () => {
  for (const key of newKeys) {
    const translated = ja[key]
    expect(translated, key).toBeString()
    expect(translated!.length, key).toBeGreaterThan(0)
    const sourcePlaceholders = [...key.matchAll(/{{([^}]+)}}/g)].map((match) => match[1]!).sort()
    const translatedPlaceholders = [...translated!.matchAll(/{{([^}]+)}}/g)].map((match) => match[1]!).sort()
    expect(translatedPlaceholders, key).toEqual(sourcePlaceholders)
  }
})

test("settings exposes localized provider, flags, and keybindings actions", () => {
  for (const title of ["Connect provider", "Experimental flags", "Keybindings"]) {
    const entry = settings.find((setting) => setting.title === title)
    expect(entry?.action, title).toBeDefined()
    expect(translate("ja", entry!.title), title).not.toBe(entry!.title)
    expect(translate("ja", entry!.description), title).not.toBe(entry!.description)
    expect(entry!.format?.(undefined)).toBe("open")
  }
  expect(settings.find((setting) => setting.title === "Connect provider")?.category).toBe("Models")
  expect(settings.find((setting) => setting.title === "Keybindings")?.category).toBe("Help")
})

test("home shows quick setup hints with slash commands", async () => {
  await using setup = await setupHome()
  await setup.ready
  await setup.waitForFrame(
    (frame) =>
      frame.includes("Quick setup") &&
      frame.includes("/settings") &&
      frame.includes("/connect") &&
      frame.includes("/flags") &&
      frame.includes("/orchestration"),
  )
  const frame = setup.captureCharFrame()
  expect(frame).toContain("Experimental flags")
  expect(frame).toContain("Keybindings")
})

test("home renders quick setup hints in Japanese", async () => {
  await using setup = await setupHome({ language: "ja" })
  await setup.ready
  await setup.waitForFrame(
    (frame) => frame.includes("クイック設定") && frame.includes("実験的フラグ") && frame.includes("オーケストレーション"),
  )
  const frame = setup.captureCharFrame()
  expect(frame).toContain("/settings")
  expect(frame).not.toContain("Quick setup")
})

test("home hides quick setup hints on narrow terminals", async () => {
  await using setup = await setupHome({ width: 50, height: 32 })
  await setup.ready
  await setup.waitFor(() => setup.renderer.currentFocusedEditor instanceof TextareaRenderable)
  await setup.waitForVisualIdle()
  const frame = setup.captureCharFrame()
  expect(frame).not.toContain("Quick setup")
  expect(frame).not.toContain("/settings")
})
