import { expect, test } from "bun:test"
import { TuiKeybind } from "../src/config/keybind"

type BindingValue = (typeof TuiKeybind.Definitions)[keyof typeof TuiKeybind.Definitions]["default"]

const modifierAliases: Record<string, string> = {
  meta: "alt",
}

const keyAliases: Record<string, string> = {
  enter: "return",
  esc: "escape",
  pgdown: "pagedown",
  pgup: "pageup",
}

function normalizeToken(raw: string): string {
  const token = raw.trim().toLowerCase()
  const leader = token.match(/^<leader>(.+)$/)
  if (leader) return `<leader>${normalizeToken(leader[1]!)}`
  if (token === "<leader>") return token

  const parts = token.split("+")
  const key = keyAliases[parts.at(-1) ?? ""] ?? parts.at(-1) ?? ""
  const modifiers = parts
    .slice(0, -1)
    .filter(Boolean)
    .map((modifier) => modifierAliases[modifier] ?? modifier)
    .sort()
  return [...modifiers, key].join("+")
}

function normalizeSequence(raw: string) {
  return normalizeToken(raw)
}

function formatStroke(stroke: Record<string, unknown>) {
  const name = typeof stroke.name === "string" ? stroke.name : ""
  if (!name) return ""
  const modifiers = ["ctrl", "shift", "alt", "meta", "super", "hyper"].filter((modifier) => stroke[modifier] === true)
  return normalizeSequence([...modifiers, name].join("+"))
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function expandBindingItem(item: unknown): string[] {
  if (typeof item === "string") {
    if (item === "none") return []
    return item
      .split(",")
      .map((part) => normalizeSequence(part))
      .filter(Boolean)
  }
  if (!isRecord(item)) return []
  if ("key" in item) return expandBindingItem(item.key)
  if (typeof item.name === "string") {
    const formatted = formatStroke(item)
    return formatted ? [formatted] : []
  }
  return []
}

function expandBindingValue(value: BindingValue | unknown): string[] {
  if (value === false || value === "none") return []
  if (Array.isArray(value)) return value.flatMap(expandBindingItem)
  return expandBindingItem(value)
}

type Conflict = {
  scope: string
  sequence: string
  actions: string[]
}

// Dialogs, composer panels, and prompt submode commands live in mutually exclusive
// layers, so their action IDs share a root namespace without being active together.
const scopedSubcontexts: Record<string, ReadonlySet<string>> = {
  composer: new Set(["subagent", "shell", "script", "terminal"]),
  dialog: new Set(["select", "prompt", "integration", "worktree", "move_session", "plugins", "mcp"]),
  prompt: new Set(["autocomplete", "history", "stash", "editor_context"]),
}

function scopeOf(action: string) {
  const [root, context] = action.split(".")
  if (!root) return action
  if (context && scopedSubcontexts[root]?.has(context)) return `${root}.${context}`
  return root
}

function findConflicts(keybinds: TuiKeybind.Keybinds): Conflict[] {
  const grouped = new Map<string, Conflict>()
  for (const [action, value] of Object.entries(keybinds)) {
    // The leader key is configuration for <leader>... sequences, not an action binding.
    if (action === "leader") continue
    const scope = scopeOf(action)
    for (const sequence of new Set(expandBindingValue(value))) {
      const id = `${scope}:${sequence}`
      const existing = grouped.get(id)
      if (existing) {
        if (!existing.actions.includes(action)) existing.actions.push(action)
        continue
      }
      grouped.set(id, { scope, sequence, actions: [action] })
    }
  }
  return [...grouped.values()]
    .filter((conflict) => conflict.actions.length > 1)
    .map((conflict) => ({ ...conflict, actions: conflict.actions.sort() }))
}

/**
 * Intentional shared defaults in the same scope. Each entry records the exact pair of
 * actions allowed to share the sequence so any new collision still fails.
 */
const intentionalConflicts: Readonly<Record<string, { actions: string[]; reason: string }>> = Object.fromEntries(
  Array.from({ length: 9 }, (_, index) => {
    const slot = index + 1
    return [
      `session:<leader>${slot}`,
      {
        actions: [`session.quick_switch.${slot}`, `session.tab.select.${slot}`].sort(),
        reason: `Shipped behavior: <leader>${slot} is shared by quick-switch slot ${slot} and numbered tab selection ${slot}.`,
      },
    ]
  }),
)

test("keybind defaults have no unexpected duplicate sequences in the same scope", () => {
  const conflicts = findConflicts(TuiKeybind.parse({}))
  const unexpected = conflicts.filter((conflict) => {
    const allowed = intentionalConflicts[`${conflict.scope}:${conflict.sequence}`]
    if (!allowed) return true
    return JSON.stringify(allowed.actions) !== JSON.stringify(conflict.actions)
  })
  expect(unexpected).toEqual([])

  const conflictIds = new Set(conflicts.map((conflict) => `${conflict.scope}:${conflict.sequence}`))
  expect(Object.keys(intentionalConflicts).filter((id) => !conflictIds.has(id))).toEqual([])
})

test("recently added actions keep their default bindings", () => {
  const keybinds = TuiKeybind.parse({})
  const expectedDefaults: Record<string, string[]> = {
    "help.show": ["f1", "<leader>h"],
    "theme.switch": ["f3", "<leader>k"],
    "diff.open": ["f4", "<leader>o"],
    "session.copy": ["ctrl+alt+c"],
    "session.copy.id": ["ctrl+alt+i"],
    "diff.first": ["gg", "home"],
    "diff.last": ["shift+g", "end"],
    "session.first": ["ctrl+g", "home", "alt+home", "kphome"],
    "session.last": ["ctrl+alt+g", "end", "kpend"],
    "session.message.next": ["alt+j"],
    "session.message.previous": ["alt+k"],
    "session.message.user.next": ["alt+shift+j"],
    "session.message.user.previous": ["alt+shift+k"],
    "session.messages_last_user": ["alt+end"],
    "prompt.shell.exit": ["escape"],
  }
  for (const [action, expected] of Object.entries(expectedDefaults)) {
    const sequences = expandBindingValue(TuiKeybind.defaultValue(action as keyof typeof TuiKeybind.Definitions))
    expect(sequences, action).toEqual(expected.map(normalizeSequence))
    const resolved = expandBindingValue(keybinds[action as keyof TuiKeybind.Keybinds])
    expect(resolved, action).toEqual(expected.map(normalizeSequence))
  }
})

test("leader default and <leader> defaults stay aligned", () => {
  expect(TuiKeybind.LeaderDefault).toBe("ctrl+x")
  expect(expandBindingValue(TuiKeybind.parse({}).leader)).toEqual(["ctrl+x"])
})

test("parse preserves user overrides, rejects unknown names, and handles disabled entries", () => {
  const overridden = TuiKeybind.parse({
    "help.show": "ctrl+h",
    "session.find": ["none", "<leader>f"],
    "diff.open": false,
  })
  expect(expandBindingValue(overridden["help.show"])).toEqual([normalizeSequence("ctrl+h")])
  expect(expandBindingValue(overridden["session.find"])).toEqual([normalizeSequence("<leader>f")])
  expect(expandBindingValue(overridden["diff.open"])).toEqual([])
  expect(expandBindingValue(overridden["session.copy"])).toEqual([normalizeSequence("ctrl+alt+c")])

  expect(TuiKeybind.unknownKeys({ "not.a.keybind": "ctrl+x", "help.show": "f1" })).toEqual(["not.a.keybind"])
})

test("conflict detection also catches duplicate keys introduced by user overrides", () => {
  const conflicting = TuiKeybind.parse({ "diff.toggle_fullscreen": "d" })
  expect(findConflicts(conflicting)).toContainEqual({
    scope: "diff",
    sequence: "d",
    actions: ["diff.switch_source", "diff.toggle_fullscreen"],
  })

  const resolved = TuiKeybind.parse({ "diff.switch_source": "none" })
  expect(findConflicts(resolved).filter((conflict) => conflict.scope === "diff")).toEqual([])
})
