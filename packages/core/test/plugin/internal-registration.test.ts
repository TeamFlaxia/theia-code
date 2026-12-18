import { describe, expect, test } from "bun:test"
import { Context, Effect, Stream } from "effect"
import { BrowserTunnelGateway } from "@opencode/core/experimental/browser-tunnel"
import { Flag } from "@opencode/core/flag"
import { PluginInternal } from "@opencode/core/plugin/internal"

// Modules under the scanned directories that export a `Plugin` object but are deliberately not part of
// `PluginInternal.list()`. Keep this empty unless a module really must stay unregistered, and name the reason.
const intentionallyUnregistered = new Map<string, string>()

const dirs = ["plugin", "tool/plugin"] as const

// The ids `pre` and `post` must keep even if the filesystem scan is ever narrowed.
const required = [
  "opencode.agent",
  "opencode.delegation",
  "opencode.verify",
  "opencode.fallback",
  "opencode.orchestration",
  "opencode.tool.council",
  "opencode.prompt.openai",
  "opencode.prompt.glm",
  "opencode.prompt.kimi",
  "opencode.prompt.deepseek",
] as const

const registeredIDs = () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const gateway = yield* BrowserTunnelGateway.make()
      const flags = Flag.Service.of({
        current: () => Flag.resolve({ entries: [], channel: "dev" }),
        changes: () => Stream.empty,
        all: Effect.succeed(Flag.resolve({ entries: [], channel: "dev" })),
        enabled: () => Effect.succeed(false),
      })
      // `list` only reads these two services; the rest are picked from the context without being touched.
      const context = Context.add(
        Context.add(
          Context.makeUnsafe<PluginInternal.Requirements>(new Map<string, never>()),
          BrowserTunnelGateway.Service,
          gateway,
        ),
        Flag.Service,
        flags,
      )
      const plugins = yield* PluginInternal.list().pipe(
        Effect.provideContext(context as Context.Context<PluginInternal.Requirements>),
      )
      return new Set([...plugins.pre, ...plugins.post].map((plugin) => plugin.id))
    }),
  )

const exportedPluginIDs = async () => {
  const found = new Map<string, string>()
  for (const dir of dirs) {
    const path = `${import.meta.dir}/../../src/${dir}`
    for (const file of new Bun.Glob("*.ts").scanSync({ cwd: path })) {
      const module: unknown = await import(`${path}/${file}`)
      const plugin = (module as Record<string, unknown>).Plugin
      // Helper modules have no `Plugin`, and some export a function or type under that name.
      if (typeof plugin !== "object" || plugin === null || !("id" in plugin)) continue
      if (typeof plugin.id !== "string") continue
      found.set(plugin.id, `${dir}/${file}`)
    }
  }
  return found
}

describe("PluginInternal registration", () => {
  test("registers every module under plugin/ and tool/plugin/ that exports a Plugin", async () => {
    const registered = await registeredIDs()
    const exported = await exportedPluginIDs()
    // Guard the scan itself: an empty or broken glob would make the assertion below meaningless.
    expect(exported.has("opencode.agent")).toBe(true)
    expect(exported.has("opencode.tool.council")).toBe(true)
    const missing = [...exported]
      .filter(([id]) => !registered.has(id) && !intentionallyUnregistered.has(id))
      .map(([id, file]) => `${id} (${file})`)
    expect(missing).toEqual([])
  })

  test("registers the built-in plugins the pre and post lists depend on", async () => {
    const registered = await registeredIDs()
    expect(required.filter((id) => !registered.has(id))).toEqual([])
  })
})
