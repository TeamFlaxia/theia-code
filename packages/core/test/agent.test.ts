import path from "path"
import { describe, expect } from "bun:test"
import { Effect, Exit, Fiber, Layer, Scope, Stream } from "effect"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Flag } from "@opencode/core/flag"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Location } from "@opencode/core/location"
import { Permission } from "@opencode/core/permission"
import { AgentPlugin } from "@opencode/core/plugin/agent"
import { AbsolutePath } from "@opencode/core/schema"
import { Global } from "@opencode/util/global"
import { location } from "./fixture/location"
import { testEffect } from "./lib/effect"
import { agentHost, host } from "./plugin/host"

const testLocation = location({ directory: AbsolutePath.make("/project") })
const locationLayer = Layer.succeed(Location.Service, Location.Service.of(testLocation))
const global = Global.make({ data: "/data", config: "/config", tmp: "/tmp/opencode" })
const globalLayer = Layer.succeed(Global.Service, Global.Service.of(global))

const it = testEffect(
  Layer.merge(
    AppNodeBuilder.build(LayerNode.group([Agent.node, Bus.node, Location.node, Flag.node]), [
      Global.node.replace(globalLayer),
      Location.node.replace(locationLayer),
      Flag.node.replace(Flag.testLayer()),
    ]) as unknown as Layer.Layer<unknown, never>,
    Flag.testLayer(),
  ),
)

const orchestration = testEffect(
  Layer.merge(
    AppNodeBuilder.build(LayerNode.group([Agent.node, Bus.node, Location.node, Flag.node]), [
      Global.node.replace(globalLayer),
      Location.node.replace(locationLayer),
      Flag.node.replace(Flag.testLayer([], { overrides: "orchestration_agents" })),
    ]) as unknown as Layer.Layer<unknown, never>,
    Flag.testLayer([], { overrides: "orchestration_agents" }),
  ),
)

const roster = testEffect(
  Layer.merge(
    AppNodeBuilder.build(LayerNode.group([Agent.node, Bus.node, Location.node, Flag.node]), [
      Global.node.replace(globalLayer),
      Location.node.replace(locationLayer),
      Flag.node.replace(Flag.testLayer([], { overrides: "agent_roster" })),
    ]) as unknown as Layer.Layer<unknown, never>,
    Flag.testLayer([], { overrides: "agent_roster" }),
  ),
)

describe("Agent", () => {
  it.effect("resolves legacy conductor sessions to Build without registering a conductor agent", () =>
    Effect.gen(function* () {
      const agent = yield* Agent.Service
      yield* AgentPlugin.Plugin.effect(host({ agent: agentHost(agent) }))
      const build = yield* agent.resolve(Agent.defaultID)
      expect(build?.name).toBe(Agent.Name.make("Build"))
      expect((yield* agent.list()).some((item) => item.id === Agent.ID.make("conductor"))).toBe(false)
      expect((yield* agent.resolve(Agent.ID.make("conductor")))?.id).toBe(Agent.defaultID)
      expect(Permission.evaluate("edit", "src/index.ts", build?.permissions ?? []).effect).toBe("allow")
    }),
  )

  orchestration.effect("replaces Build with Conductor and denies direct edits when orchestration_agents is on", () =>
    Effect.gen(function* () {
      const agent = yield* Agent.Service
      yield* AgentPlugin.Plugin.effect(host({ agent: agentHost(agent) }))
      const build = yield* agent.resolve(Agent.defaultID)
      expect(build?.name).toBe(Agent.Name.make("Conductor"))
      expect(build?.instructions).toMatchObject({
        selected: expect.stringContaining("Conductor"),
      })
      expect(build?.instructions).toMatchObject({
        selected: expect.stringContaining("Read-only shell inspection"),
      })
      const conductor =
        typeof build?.instructions === "object" && build.instructions !== null
          ? build.instructions.selected
          : ""
      expect(conductor).toContain("it owns dispatching implementation tasks")
      expect(conductor).toContain("Do not duplicate those dispatches")
      expect(conductor).toContain("do not start a second child for a task already active or scheduled")
      expect(conductor).toContain("run the narrow targeted test once")
      expect(conductor).toContain("Stop when every task is done or blocked")
      expect(conductor).toContain("Prefer grep/glob/read tools over shell grep/cat/sed/find")
      expect(conductor).toContain("Minimize steps and cost while keeping high efficiency and accuracy")
      expect(Permission.evaluate("edit", "src/index.ts", build?.permissions ?? []).effect).toBe("deny")
      expect(Permission.evaluate("shell", "ls", build?.permissions ?? []).effect).toBe("ask")
      expect(Permission.evaluate("shell", "git commit", build?.permissions ?? []).effect).toBe("ask")
      expect((yield* agent.list()).some((item) => item.id === Agent.ID.make("conductor"))).toBe(false)
      expect((yield* agent.resolve(Agent.ID.make("conductor")))?.id).toBe(Agent.defaultID)
    }),
  )

  it.effect("publishes an updated event after agent changes", () =>
    Effect.gen(function* () {
      const agent = yield* Agent.Service
      const bus = yield* Bus.Service
      const updated = yield* bus
        .subscribe(Agent.Event.Updated)
        .pipe(Stream.take(1), Stream.runCollect, Effect.forkScoped)
      yield* Effect.yieldNow

      yield* agent.transform((editor) => editor.update(Agent.ID.make("reviewer"), () => {}))

      expect(yield* Fiber.join(updated)).toMatchObject([{ location: { directory: testLocation.directory } }])
    }),
  )

  it.effect("starts without agents", () =>
    Effect.gen(function* () {
      const agent = yield* Agent.Service

      expect(yield* agent.list()).toEqual([])
      expect(yield* agent.get(Agent.ID.make("build"))).toBeUndefined()
    }),
  )

  it.effect("materializes replayable agent transforms", () =>
    Effect.gen(function* () {
      const agent = yield* Agent.Service
      const id = Agent.ID.make("reviewer")
      yield* agent.transform((editor) =>
        editor.update(id, (info) => {
          info.description = "Reviews code"
          info.mode = "subagent"
        }),
      )

      expect(yield* agent.get(id)).toMatchObject({ id, description: "Reviews code", mode: "subagent" })
      expect((yield* agent.list()).map((info) => info.id)).toEqual([id])
    }),
  )

  it.effect("lists the selected default agent first", () =>
    Effect.gen(function* () {
      const agent = yield* Agent.Service
      yield* agent.transform((editor) => {
        editor.update(Agent.ID.make("build"), (info) => {
          info.mode = "primary"
        })
        editor.update(Agent.ID.make("reviewer"), (info) => {
          info.mode = "primary"
        })
        editor.update(Agent.ID.make("explore"), (info) => {
          info.mode = "subagent"
        })
        editor.default(Agent.ID.make("reviewer"))
      })

      expect((yield* agent.list()).map((info) => String(info.id))).toEqual(["reviewer", "build", "explore"])
    }),
  )

  it.effect("rebuilds state when a transform is replaced", () =>
    Effect.gen(function* () {
      const agent = yield* Agent.Service
      const id = Agent.ID.make("reviewer")
      let description = "Old description"
      let hidden = true
      yield* agent.transform((editor) =>
        editor.update(id, (info) => {
          info.description = description
          info.hidden = hidden
        }),
      )
      description = "New description"
      hidden = false
      yield* agent.reload()

      expect(yield* agent.get(id)).toMatchObject({ description: "New description", hidden: false })
    }),
  )

  it.effect("removes a transform when its scope closes", () =>
    Effect.gen(function* () {
      const agent = yield* Agent.Service
      const id = Agent.ID.make("scoped")
      const scope = yield* Scope.make()
      yield* agent.transform((editor) => editor.update(id, () => {})).pipe(Scope.provide(scope))
      expect(yield* agent.get(id)).toBeDefined()

      yield* Scope.close(scope, Exit.void)
      expect(yield* agent.get(id)).toBeUndefined()
    }),
  )

  it.effect("creates agents with runtime defaults and supports direct removal", () =>
    Effect.gen(function* () {
      const agent = yield* Agent.Service
      const id = Agent.ID.make("custom")

      yield* agent.transform((editor) => editor.update(id, () => {}))
      const info = yield* agent.get(id)
      expect(info?.mode).toBe("primary")
      expect(info?.permissions.slice(0, Agent.Info.default(id).permissions.length)).toEqual(
        Agent.Info.default(id).permissions,
      )
      expect(
        Permission.evaluate("external_directory", path.join(global.data, "shell", "*", "*"), info?.permissions ?? [])
          .effect,
      ).toBe("allow")
      expect(
        Permission.evaluate("external_directory", path.join(global.data, "tool-output", "*"), info?.permissions ?? [])
          .effect,
      ).toBe("allow")
      expect(
        Permission.evaluate("external_directory", path.join(global.config, "*"), info?.permissions ?? []).effect,
      ).toBe("allow")
      expect(
        Permission.evaluate("external_directory", path.join(global.tmp, "*"), info?.permissions ?? []).effect,
      ).toBe("allow")

      yield* agent.transform((editor) => editor.remove(id))
      expect(yield* agent.get(id)).toBeUndefined()
    }),
  )

  it.effect("allows external directories without opting built-in agents into bash", () =>
    Effect.gen(function* () {
      const agent = yield* Agent.Service
      yield* AgentPlugin.Plugin.effect(
        host({
          agent: agentHost(agent),
        }),
      )

      const agents = yield* agent.list()
      expect(agents.map((item) => String(item.id)).sort()).toEqual([
        "build",
        "compaction",
        "designer",
        "explore",
        "general",
        "librarian",
        "reviewer",
        "security",
        "summary",
        "title",
      ])
      expect((yield* agent.get(Agent.defaultID))?.system).toBeUndefined()
      const permissions = (yield* agent.get(Agent.defaultID))?.permissions ?? []
      const compaction = yield* agent.get(Agent.ID.make("compaction"))
      expect(compaction?.mode).toBe("primary")
      expect(compaction?.hidden).toBe(true)
      expect(compaction?.system).toBeUndefined()
      expect(compaction?.model).toBeUndefined()
      expect(compaction?.request).toEqual(Agent.Info.default(Agent.ID.make("compaction")).request)
      expect(compaction?.permissions).toEqual(permissions.filter((rule) => rule.action !== "question"))
      expect(
        Permission.evaluate("external_directory", path.join(global.data, "shell", "*", "*"), permissions).effect,
      ).toBe("allow")
      expect(
        Permission.evaluate("external_directory", path.join(global.data, "tool-output", "*"), permissions).effect,
      ).toBe("allow")
      expect(Permission.evaluate("external_directory", path.join(global.config, "*"), permissions).effect).toBe("allow")
      expect(Permission.evaluate("external_directory", path.join(global.tmp, "*"), permissions).effect).toBe("allow")
      expect(Permission.evaluate("external_directory", "/outside/*", permissions).effect).toBe("allow")
      const explore = yield* agent.get(Agent.ID.make("explore"))
      expect(Permission.evaluate("shell", "git log -5", explore?.permissions ?? []).effect).toBe("allow")
      expect(Permission.evaluate("edit", "src/index.ts", explore?.permissions ?? []).effect).toBe("deny")
      expect(Permission.evaluate("read", ".env", explore?.permissions ?? []).effect).toBe("ask")
      expect(Permission.evaluate("read", ".env.local", explore?.permissions ?? []).effect).toBe("ask")
      expect(Permission.evaluate("read", ".env.example", explore?.permissions ?? []).effect).toBe("allow")
      expect(Permission.evaluate("read", "src/index.ts", explore?.permissions ?? []).effect).toBe("allow")
      expect(Permission.evaluate("external_directory", "/outside/*", explore?.permissions ?? []).effect).toBe("allow")
      expect(explore?.system).toContain("Stay inside the current workspace")
      expect(explore?.system).toContain("Stop when the request is answered")
      expect(explore?.system).toContain("Start from the requested files and symbols")
      expect(explore?.system).toContain("Prefer grep/glob/read tools over shell grep/cat/sed/find")
      expect(explore?.system).toContain("Pass workdir instead of cd")
      expect(explore?.system).toContain("No repeated exports or whole-repo checks; run narrow checks once to verify")
      expect(explore?.system).toContain("return a concise report")
      expect(explore?.steps).toBe(20)
      for (const item of agents) {
        expect(item.permissions.some((rule) => rule.action === "bash" && rule.effect !== "deny")).toBe(false)
      }
    }),
  )

  it.effect("lets general start subagents but not explore", () =>
    Effect.gen(function* () {
      const agent = yield* Agent.Service
      yield* AgentPlugin.Plugin.effect(
        host({
          agent: agentHost(agent),
        }),
      )

      const general = yield* agent.get(Agent.ID.make("general"))
      const explore = yield* agent.get(Agent.ID.make("explore"))
      expect(general?.mode).toBe("subagent")
      expect(general?.steps).toBe(60)
      expect(general?.description).toContain("edits files")
      expect(general?.description).toContain("Use explore for read-only code search")
      expect(general?.description).toContain("librarian for external docs")
      expect(general?.description).toContain("upstream sources")
      expect(explore?.mode).toBe("subagent")
      expect(explore?.description).toContain("instead of general")
      expect(Permission.evaluate("subagent", "*", general?.permissions ?? []).effect).not.toBe("deny")
      expect(Permission.evaluate("question", "*", general?.permissions ?? []).effect).toBe("deny")
      expect(Permission.evaluate("subagent", "*", explore?.permissions ?? []).effect).toBe("deny")
    }),
  )

  roster.effect("registers the agent roster when agent_roster is enabled", () =>
    Effect.gen(function* () {
      const agent = yield* Agent.Service
      yield* AgentPlugin.Plugin.effect(
        host({
          agent: agentHost(agent),
        }),
      )

      const librarian = yield* agent.get(Agent.ID.make("librarian"))
      const reviewer = yield* agent.get(Agent.ID.make("reviewer"))
      const designer = yield* agent.get(Agent.ID.make("designer"))
      const observer = yield* agent.get(Agent.ID.make("observer"))
      const security = yield* agent.get(Agent.ID.make("security"))
      const translator = yield* agent.get(Agent.ID.make("translator"))
      if (!librarian || !reviewer || !designer || !observer || !security || !translator)
        throw new Error("expected the agent roster")

      expect(librarian.mode).toBe("subagent")
      expect(librarian.steps).toBe(20)
      expect(Permission.evaluate("read", "src/index.ts", librarian.permissions).effect).toBe("allow")
      expect(Permission.evaluate("websearch", "*", librarian.permissions).effect).toBe("allow")
      expect(Permission.evaluate("webfetch", "https://example.com", librarian.permissions).effect).toBe("allow")
      expect(Permission.evaluate("edit", "src/index.ts", librarian.permissions).effect).toBe("deny")
      expect(Permission.evaluate("shell", "git diff", librarian.permissions).effect).toBe("deny")

      for (const info of [reviewer]) {
        const system = info.system ?? ""
        expect(info.mode).toBe("subagent")
        expect(info.hidden).toBe(false)
        expect(info.steps).toBe(30)
        expect(system).toContain("Determining What to Review")
        expect(system).toContain("Be certain")
        expect(system).toContain("Inspect the requested target and only the surrounding code needed to judge it")
        expect(system).toContain("MUST NOT create, modify, delete, move, or copy files")
        expect(system).toContain("Prefer grep/glob/read tools over shell grep/cat/sed/find")
        expect(system).toContain("Pass workdir instead of cd")
        expect(system).toContain("No repeated exports or whole-repo checks; run narrow checks once to verify")
        expect(system).toContain("return a concise report")
        expect(system).not.toContain("Don't be a zealot about style")
        expect(system).not.toContain("## Tools")
        expect(system.length).toBeLessThan(2_500)
        expect(Permission.evaluate("read", "src/index.ts", info.permissions).effect).toBe("allow")
        expect(Permission.evaluate("read", ".env", info.permissions).effect).toBe("ask")
        expect(Permission.evaluate("edit", "src/index.ts", info.permissions).effect).toBe("deny")
      }
      expect(Permission.evaluate("shell", "git diff", reviewer.permissions).effect).toBe("allow")
      expect(Permission.evaluate("shell", "git log -5", reviewer.permissions).effect).toBe("allow")
      expect(Permission.evaluate("shell", "gh pr view 1", reviewer.permissions).effect).toBe("allow")

      // Designer edits UI code but never runs a shell without approval, and cannot spawn children.
      expect(designer.mode).toBe("subagent")
      expect(designer.hidden).toBe(false)
      expect(designer.steps).toBe(30)
      expect(designer.system).toContain("Prefer grep/glob/read tools over shell grep/cat/sed/find")
      expect(designer.system).toContain("Pass workdir instead of cd")
      expect(designer.system).toContain("No repeated exports or whole-repo checks; run narrow checks once to verify")
      expect(designer.system).toContain("Verify once with the project's own preview")
      expect(designer.system).toContain("return a concise report")
      expect(Permission.evaluate("edit", "src/ui/button.tsx", designer.permissions).effect).toBe("allow")
      expect(Permission.evaluate("read", "src/ui/button.tsx", designer.permissions).effect).toBe("allow")
      expect(Permission.evaluate("shell", "npm test", designer.permissions).effect).toBe("ask")
      expect(Permission.evaluate("subagent", "*", designer.permissions).effect).toBe("deny")

      // Observer only reads, so it can describe material without changing or fetching anything.
      expect(observer.mode).toBe("subagent")
      expect(observer.steps).toBe(10)
      expect(Permission.evaluate("read", "shot.png", observer.permissions).effect).toBe("allow")
      expect(Permission.evaluate("edit", "shot.png", observer.permissions).effect).toBe("deny")
      expect(Permission.evaluate("shell", "ls", observer.permissions).effect).toBe("deny")
      expect(Permission.evaluate("subagent", "*", observer.permissions).effect).toBe("deny")

      // Security audits dependencies, permissions and secret leakage without touching the tree.
      expect(String(security.name)).toBe("Security")
      expect(security.mode).toBe("subagent")
      expect(security.hidden).toBe(false)
      expect(security.steps).toBe(20)
      expect(security.system).toContain("dependency manifests and lockfiles")
      expect(security.system).toContain("permission and policy configuration")
      expect(security.system).toContain("secret leakage paths")
      expect(security.system).toContain("MUST NOT create, modify, delete, move, or copy files")
      expect(security.system).toContain("Scope to the requested target and only the files it needs")
      expect(security.system).toContain("Prefer grep/glob/read tools over shell grep/cat/sed/find")
      expect(security.system).toContain("Pass workdir instead of cd")
      expect(security.system).toContain("No repeated exports or whole-repo checks; run narrow checks once to verify")
      expect(Permission.evaluate("read", "src/index.ts", security.permissions).effect).toBe("allow")
      expect(Permission.evaluate("grep", "secret", security.permissions).effect).toBe("allow")
      expect(Permission.evaluate("glob", "**/package.json", security.permissions).effect).toBe("allow")
      expect(Permission.evaluate("read", ".env", security.permissions).effect).toBe("ask")
      expect(Permission.evaluate("read", ".env.local", security.permissions).effect).toBe("ask")
      expect(Permission.evaluate("read", ".env.example", security.permissions).effect).toBe("allow")
      expect(Permission.evaluate("edit", "src/index.ts", security.permissions).effect).toBe("deny")
      expect(Permission.evaluate("shell", "git diff", security.permissions).effect).toBe("allow")
      expect(Permission.evaluate("shell", "git log -5", security.permissions).effect).toBe("allow")
      expect(Permission.evaluate("shell", "gh pr view 1", security.permissions).effect).toBe("allow")
      expect(Permission.evaluate("subagent", "*", security.permissions).effect).toBe("deny")

      // Translator reads text or files and returns only the translation, without editing or fetching anything.
      expect(String(translator.name)).toBe("Translator")
      expect(translator.mode).toBe("subagent")
      expect(translator.steps).toBe(10)
      expect(translator.system).toContain("Return only the translated text")
      expect(Permission.evaluate("read", "docs/guide.md", translator.permissions).effect).toBe("allow")
      expect(Permission.evaluate("grep", "term", translator.permissions).effect).toBe("allow")
      expect(Permission.evaluate("glob", "**/*.md", translator.permissions).effect).toBe("allow")
      expect(Permission.evaluate("read", ".env", translator.permissions).effect).toBe("ask")
      expect(Permission.evaluate("read", ".env.local", translator.permissions).effect).toBe("ask")
      expect(Permission.evaluate("read", ".env.example", translator.permissions).effect).toBe("allow")
      expect(Permission.evaluate("edit", "docs/guide.md", translator.permissions).effect).toBe("deny")
      expect(Permission.evaluate("shell", "cat docs/guide.md", translator.permissions).effect).toBe("deny")
      expect(Permission.evaluate("webfetch", "https://example.com", translator.permissions).effect).toBe("deny")
      expect(Permission.evaluate("subagent", "*", translator.permissions).effect).toBe("deny")
    }),
  )

  it.effect("registers resident review roles without agent_roster and keeps roster-only agents gated", () =>
    Effect.gen(function* () {
      const agent = yield* Agent.Service
      yield* AgentPlugin.Plugin.effect(
        host({
          agent: agentHost(agent),
        }),
      )

      const librarian = yield* agent.get(Agent.ID.make("librarian"))
      if (!librarian) throw new Error("expected librarian to be registered")
      expect(librarian.mode).toBe("subagent")
      expect(librarian.steps).toBe(20)
      expect(librarian.system).toContain("Prefer grep/glob/read tools over shell grep/cat/sed/find")
      expect(librarian.system).toContain("Pass workdir instead of cd")
      expect(librarian.system).toContain("No repeated exports or whole-repo checks; run narrow checks once to verify")
      expect(librarian.system).toContain("return a concise report")
      expect(Permission.evaluate("read", "src/index.ts", librarian.permissions).effect).toBe("allow")
      expect(Permission.evaluate("websearch", "*", librarian.permissions).effect).toBe("allow")
      expect(Permission.evaluate("webfetch", "https://example.com", librarian.permissions).effect).toBe("allow")
      expect(Permission.evaluate("edit", "src/index.ts", librarian.permissions).effect).toBe("deny")
      expect(Permission.evaluate("shell", "git diff", librarian.permissions).effect).toBe("deny")

      for (const id of ["reviewer", "security", "designer"]) {
        const info = yield* agent.get(Agent.ID.make(id))
        if (!info) throw new Error(`expected ${id} to be registered`)
        expect(info.mode).toBe("subagent")
        expect(info.hidden).toBe(false)
      }
      const reviewer = yield* agent.get(Agent.ID.make("reviewer"))
      const security = yield* agent.get(Agent.ID.make("security"))
      for (const info of [reviewer, security]) {
        if (!info) throw new Error("expected review role")
        expect(info.steps).toBe(info.id === Agent.ID.make("reviewer") ? 30 : 20)
        expect(Permission.evaluate("shell", "git diff", info.permissions).effect).toBe("allow")
        expect(Permission.evaluate("edit", "src/index.ts", info.permissions).effect).toBe("deny")
      }

      for (const id of ["observer", "translator", "architect"])
        expect(yield* agent.get(Agent.ID.make(id))).toBeUndefined()
    }),
  )
})
