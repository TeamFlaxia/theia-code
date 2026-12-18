import { expect, test } from "bun:test"
import { ja } from "../src/i18n"

const touched = [
  "Find in session...",
  "Find",
  "{{index}} of {{count}}",
  "next",
  "previous",
  "close",
  "Next match",
  "Previous match",
  "Close find",
  "No matches",
  "No diff provided",
  "Patterns",
  "Reject permission",
  "Tell Theia Code what to do differently",
  "confirm",
  "cancel",
  "Cancel permission rejection",
  "Confirm permission rejection",
  "Could not send permission reply: {{error}}",
  "Workspace: {{name}}",
  "Resets {{time}}",
  "Search models",
  "Usage",
  "retry",
  "Could not refresh usage: {{error}}",
  "Could not load usage: {{error}}",
  "Task graph plugin unavailable",
  "Task graph refresh failed",
  "Could not search sessions on the server. Showing local sessions; retry to search again.",
  "Could not load sessions from the server. Showing local sessions; retry to try again.",
  "Retry search",
  "Could not load project statistics.",
  "Reject",
  "reject",
  "Cancel permission",
  "Permission {{index}} of {{count}}",
  "fullscreen",
  "minimize",
  "Reasoning",
  "Text",
  "Audio",
  "Video",
  "PDF",
  "No tools",
  "{{tokens}} context",
  "{{tokens}} input",
  "View all integrations",
  "view all integrations",
  "connect integration",
  "Favorite",
  "(Favorite)",
]

test("translated UI keys used by touched screens have Japanese translations", () => {
  for (const key of touched) {
    const translated = ja[key]
    expect(translated, key).toBeString()
    expect(translated!.length, key).toBeGreaterThan(0)
    const sourcePlaceholders = [...key.matchAll(/{{([^}]+)}}/g)].map((match) => match[1]!).sort()
    const translatedPlaceholders = [...translated!.matchAll(/{{([^}]+)}}/g)].map((match) => match[1]!).sort()
    expect(translatedPlaceholders, key).toEqual(sourcePlaceholders)
  }
})
