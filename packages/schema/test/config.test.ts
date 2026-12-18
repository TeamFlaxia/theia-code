import { describe, expect, test } from "bun:test"
import { Schema } from "effect"
import { Config } from "../src/config.js"
import { ConfigOrchestration } from "../src/config/orchestration.js"
import { ConfigAgent } from "../src/config/agent.js"
import { ConfigFlag } from "../src/config/flag.js"
import { ConfigMCP } from "../src/config/mcp.js"
import { ConfigPolicy } from "../src/config/policy.js"
import { ConfigProvider } from "../src/config/provider.js"
import { Mcp } from "../src/mcp.js"
import { Provider } from "../src/provider.js"
import { AbsolutePath } from "../src/schema.js"
import { WebSearch } from "../src/websearch.js"

describe("Config.Entry", () => {
  test("round-trips tool.use and rejects unsupported action spellings", () => {
    const input = {
      experimental: {
        policies: [
          { action: "tool.use", resource: "shell:*", effect: "deny" },
          { action: "tool.use", resource: "shell:git *", effect: "allow" },
        ],
      },
    } as const
    const decoded = Schema.decodeUnknownSync(Config.Info)(input)
    expect(Schema.encodeSync(Config.Info)(decoded)).toEqual(input)
    for (const action of ["permission", "tool.execute"])
      expect(() =>
        Schema.decodeUnknownSync(Config.Info)({
          experimental: { policies: [{ action, resource: "*", effect: "deny" }] },
        }),
      ).toThrow()
  })

  test("round-trips websearch.use statements", () => {
    const input = {
      policies: [
        { action: "websearch.use", resource: "*", effect: "deny" },
        { action: "websearch.use", resource: "opencode", effect: "allow" },
      ],
    } as const
    expect(Schema.encodeSync(Config.Info)(Schema.decodeUnknownSync(Config.Info)(input))).toEqual(input)
  })

  test("normalizes legacy prefixed integration.use statements into mcp.use, skill.use and plugin.use", () => {
    const decode = Schema.decodeUnknownSync(Schema.Array(ConfigPolicy.Info))
    expect(
      decode([
        { action: "integration.use", resource: "mcp:*", effect: "deny" },
        { action: "integration.use", resource: "mcp:github", effect: "allow" },
        { action: "integration.use", resource: "skill:team:review", effect: "deny" },
        { action: "integration.use", resource: "plugin:@acme/plugin", effect: "deny" },
        { action: "integration.use", resource: "*", effect: "deny" },
        { action: "integration.use", resource: "opencode#org_01", effect: "allow" },
        { action: "integration.use", resource: "https://ai.acme.com", effect: "allow" },
        { action: "integration.use", resource: "constructor:x", effect: "allow" },
        { action: "integration.connect", resource: "mcp:x", effect: "allow" },
      ]),
    ).toEqual([
      { action: "mcp.use", resource: "*", effect: "deny" },
      { action: "mcp.use", resource: "github", effect: "allow" },
      { action: "skill.use", resource: "team:review", effect: "deny" },
      { action: "plugin.use", resource: "@acme/plugin", effect: "deny" },
      // A bare wildcard keeps its action, which now means every integration.
      { action: "integration.use", resource: "*", effect: "deny" },
      { action: "integration.use", resource: "opencode#org_01", effect: "allow" },
      { action: "integration.use", resource: "https://ai.acme.com", effect: "allow" },
      { action: "integration.use", resource: "constructor:x", effect: "allow" },
      { action: "integration.connect", resource: "mcp:x", effect: "allow" },
    ])
    // Config documents decode through the same schema, top-level and experimental alike.
    const config = Schema.decodeUnknownSync(Config.Info)({
      policies: [{ action: "integration.use", resource: "skill:deploy", effect: "deny" }],
      experimental: { policies: [{ action: "integration.use", resource: "plugin:local", effect: "deny" }] },
    })
    expect(config.policies).toEqual([{ action: "skill.use", resource: "deploy", effect: "deny" }])
    expect(config.experimental?.policies).toEqual([{ action: "plugin.use", resource: "local", effect: "deny" }])
  })

  test("accepts directory-only worktree config and omits it when absent", () => {
    const decode = Schema.decodeUnknownSync(Config.Info)
    const input = { worktree: { directory: "../worktrees" } }
    expect(Schema.encodeSync(Config.Info)(decode(input))).toEqual(input)
    expect(Schema.encodeSync(Config.Info)(new Config.Info({ worktree: undefined }))).not.toHaveProperty("worktree")
    expect(() => decode({ worktree: {} })).toThrow()
    expect(() => decode({ worktree: { directory: " " } })).toThrow()
    expect(() => decode({ worktree: { directory: false } })).toThrow()
  })
  test("round-trips canonical provider IDs without changing config keys", () => {
    const input = { providers: { "console-anthropic": { canonical: "anthropic" } } }
    const decoded = Schema.decodeUnknownSync(Config.Info)(input)
    expect(decoded.providers?.["console-anthropic"]?.canonical).toBe(Provider.ID.anthropic)
    expect(Schema.encodeSync(Config.Info)(decoded)).toEqual(input)
    expect(() => Schema.decodeUnknownSync(Config.Info)({ providers: { custom: { canonical: 1 } } })).toThrow()
  })

  test("round-trips disabled and numeric provider HTTP timeouts", () => {
    const input = {
      providers: { custom: { settings: { timeout: 900_000, headerTimeout: 600_000, chunkTimeout: false } } },
    } as const
    const decoded = Schema.decodeUnknownSync(Config.Info)(input)
    expect(Schema.encodeSync(Config.Info)(decoded)).toEqual(input)
    expect(Schema.decodeUnknownSync(Provider.Settings)(decoded.providers?.custom?.settings)).toMatchObject({
      timeout: 900_000,
      headerTimeout: 600_000,
      chunkTimeout: false,
    })
    expect(Schema.decodeUnknownSync(Provider.Settings)({ headerTimeout: false, chunkTimeout: 600_000 })).toMatchObject({
      headerTimeout: false,
      chunkTimeout: 600_000,
    })
  })

  test("accepts disabled, fixed, and random web search selection", () => {
    const decode = Schema.decodeUnknownSync(Config.Info)

    expect(decode({ websearch: false }).websearch).toBe(false)
    expect(decode({ websearch: { provider: "exa" } }).websearch).toEqual({ provider: WebSearch.ID.make("exa") })
    expect(decode({ websearch: { provider: "random" } }).websearch).toEqual({ provider: "random" })
  })

  test("round-trips every configuration entry type", () => {
    const entries = [
      new Config.Document({
        type: "document",
        path: AbsolutePath.make("/project/opencode.json"),
        info: new Config.Info({
          permissions: [
            { action: "shell", resource: "*", effect: "ask" },
            { action: "shell", resource: "git status", effect: "allow" },
          ],
        }),
      }),
      new Config.Document({ type: "document", info: new Config.Info({ shell: "/bin/zsh" }) }),
      new Config.Directory({ type: "directory", path: AbsolutePath.make("/project/.opencode") }),
    ]

    const encoded = Schema.encodeSync(Schema.Array(Config.Entry))(entries)
    const decoded = Schema.decodeUnknownSync(Schema.Array(Config.Entry))(encoded)

    expect(decoded).toEqual(entries)
    expect(decoded[0]).toBeInstanceOf(Config.Document)
    expect(decoded[1]).not.toHaveProperty("path")
    expect(decoded.map((entry) => entry.type)).toEqual(["document", "document", "directory"])
    expect(decoded[0]?.type === "document" ? decoded[0].info.permissions : undefined).toEqual([
      { action: "shell", resource: "*", effect: "ask" },
      { action: "shell", resource: "git status", effect: "allow" },
    ])
  })

  test("has a stable public identifier", () => {
    expect(Config.Entry.ast.annotations?.identifier).toBe("Config.Entry")
  })

  test("omits undefined optional properties while encoding", () => {
    const entry = new Config.Document({
      type: "document",
      path: undefined,
      info: new Config.Info({
        default_agent: undefined,
        agents: { reviewer: new ConfigAgent.Info({ description: undefined }) },
        mcp: new ConfigMCP.Info({
          timeout: undefined,
          servers: {
            docs: new Mcp.RemoteConfig({
              type: "remote",
              url: "https://example.com/mcp",
              headers: undefined,
              oauth: new Mcp.OAuthConfig({ client_id: undefined }),
            }),
          },
        }),
        providers: { custom: new ConfigProvider.Info({ canonical: undefined, headers: undefined }) },
      }),
    })
    const encoded = Schema.encodeSync(Config.Entry)(entry)
    if (encoded.type !== "document") throw new Error("Expected a config document")

    expect(encoded).not.toHaveProperty("path")
    expect(encoded.info).not.toHaveProperty("default_agent")
    expect(encoded.info.agents?.reviewer).not.toHaveProperty("description")
    expect(encoded.info.mcp).not.toHaveProperty("timeout")
    const docs = encoded.info.mcp?.servers?.docs
    if (docs?.type !== "remote" || docs.oauth === false) throw new Error("Expected a remote MCP server")
    expect(docs).not.toHaveProperty("headers")
    expect(docs.oauth).not.toHaveProperty("client_id")
    expect(encoded.info.providers?.custom).not.toHaveProperty("headers")
    expect(encoded.info.providers?.custom).not.toHaveProperty("canonical")
  })
})

describe("agent candidate model config", () => {
  const decode = Schema.decodeUnknownSync(Config.Info)
  const encode = Schema.encodeSync(Config.Info)

  test("round-trips candidate models and selection and omits them when unset", () => {
    const input = {
      agents: {
        reviewer: {
          description: "Reviews changes",
          models: ["anthropic/claude#high", "openai/gpt-5"],
          selection: "primary",
        },
      },
    } as const
    const decoded = decode(input)
    expect(decoded.agents?.reviewer?.models).toEqual(["anthropic/claude#high", "openai/gpt-5"])
    expect(decoded.agents?.reviewer?.selection).toBe("primary")
    expect(encode(decoded)).toEqual(input)

    const omitted = decode({ agents: { reviewer: { description: "Reviews changes" } } }).agents?.reviewer
    expect(omitted).not.toHaveProperty("models")
    expect(omitted).not.toHaveProperty("selection")
    expect(omitted?.selection).toBeUndefined()
    expect(encode(new Config.Info({ agents: { reviewer: new ConfigAgent.Info({}) } })).agents?.reviewer).toEqual({})

    const pinned = decode({
      agents: {
        reviewer: {
          model: "anthropic/claude#high",
          models: ["anthropic/claude#high", "openai/gpt-5"],
          selection: "ordered",
        },
      },
    }).agents?.reviewer
    expect(String(pinned?.model?.providerID)).toBe("anthropic")
    expect(String(pinned?.model?.model)).toBe("claude")
    expect(String(pinned?.model?.variant)).toBe("high")
    expect(pinned?.models).toEqual(["anthropic/claude#high", "openai/gpt-5"])
    expect(pinned?.selection).toBe("ordered")
  })

  test("rejects invalid candidate model lists and selection values", () => {
    const cases = [
      { models: [""] },
      { models: ["   "] },
      { models: ["openai"] },
      { models: ["openai/gpt#"] },
      { models: ["openai/gpt#a#b"] },
      { models: [`openai/${"x".repeat(ConfigAgent.MAX_CANDIDATE_MODEL_LENGTH)}`] },
      { models: Array.from({ length: ConfigAgent.MAX_CANDIDATE_MODELS + 1 }, (_, index) => `openai/gpt-${index}`) },
      { models: "openai/gpt-5" },
      { selection: "random" },
      { selection: 1 },
      { rank: -1 },
      { rank: 1.5 },
      { rank: "2" },
    ]
    for (const agent of cases) expect(() => decode({ agents: { reviewer: agent } })).toThrow()
  })

  test("round-trips agent ranks and omits them when unset", () => {
    const decoded = decode({ agents: { strong: { rank: 3 }, weak: { rank: 0 } } })
    expect(decoded.agents?.strong?.rank).toBe(3)
    expect(decoded.agents?.weak?.rank).toBe(0)
    expect(encode(decoded)).toEqual({ agents: { strong: { rank: 3 }, weak: { rank: 0 } } })
    expect(decode({ agents: { reviewer: {} } }).agents?.reviewer).not.toHaveProperty("rank")
  })

  test("ships a JSON schema artifact with candidate model fields", async () => {
    const schema: {
      $defs?: {
        "Config.AgentEncoded"?: {
          properties?: {
            models?: { type?: string; items?: { type?: string }; description?: string }
            selection?: { type?: string; enum?: string[]; description?: string }
          }
        }
      }
    } = await Bun.file(new URL("../schema/config.json", import.meta.url)).json()
    const agent = schema.$defs?.["Config.AgentEncoded"]
    expect(agent?.properties?.models).toMatchObject({ type: "array", items: { type: "string" } })
    expect(agent?.properties?.models?.description).toContain("candidate model")
    expect(agent?.properties?.selection).toMatchObject({
      type: "string",
      enum: ["ordered", "primary"],
    })
    expect(agent?.properties?.selection?.description).toContain("Defaults to ordered")
  })
})

test("wildcard switches are reserved flag names", () => {
  expect(ConfigFlag.registry).not.toHaveProperty("all_flags")
  expect(ConfigFlag.registry).not.toHaveProperty(ConfigFlag.wildcard)
})

describe("orchestration config", () => {
  test("round-trips scheduler limits and task profiles", () => {
    const input = {
      orchestration: {
        scheduler: {
          max_concurrent: 4,
          max_per_provider: 2,
          task_timeout_minutes: 15,
          max_attempts: 5,
          verification: "integration",
          max_parallel_verifications: 2,
          allow_parallel_without_paths: false,
          max_cost_per_task: 1.25,
          max_tokens_per_task: 100_000,
          isolation: "worktree",
          workspace_root: "../worktrees",
          workspace_ttl_minutes: 30,
          workspace_setup: ["bun install", "bun run build"],
          keep_failed_workspaces: false,
        },
        tasks: {
          review: {
            agent: "reviewer",
            tier: "strong",
            rank: 3,
            model: "anthropic/claude#high",
            verify: "typecheck",
          },
          docs: {},
        },
        tiers: {
          small: { providerID: "anthropic", model: "claude-haiku", variant: "low" },
          strong: { providerID: "anthropic", model: "claude-opus" },
        },
      },
    } as const
    const decoded = Schema.decodeUnknownSync(Config.Info)(input)
    expect(ConfigOrchestration.SchedulerDefaults).toEqual({
      max_concurrent: 3,
      max_per_provider: 2,
      task_timeout_minutes: 10,
      max_attempts: 3,
      verification: "task",
      max_parallel_verifications: 1,
      allow_parallel_without_paths: true,
      isolation: "none",
      workspace_ttl_minutes: 60,
      keep_failed_workspaces: true,
    })
    expect(Schema.encodeSync(Config.Info)(decoded)).toEqual(input)
  })

  test("omits omitted orchestration fields while encoding", () => {
    const encoded = Schema.encodeSync(Config.Info)(new Config.Info({}))
    expect(encoded).not.toHaveProperty("orchestration")
    const partial = Schema.decodeUnknownSync(Config.Info)({ orchestration: { scheduler: { max_concurrent: 2 } } })
    expect(partial.orchestration?.scheduler?.max_concurrent).toBe(2)
    expect(partial.orchestration?.scheduler?.verification).toBeUndefined()
    expect(Schema.encodeSync(Config.Info)(partial)).toEqual({
      orchestration: { scheduler: { max_concurrent: 2 } },
    })
  })

  test("rejects invalid orchestration values", () => {
    const decode = Schema.decodeUnknownSync(Config.Info)
    for (const orchestration of [
      { scheduler: { max_concurrent: 0 } },
      { scheduler: { max_cost_per_task: -0.01 } },
      { scheduler: { max_tokens_per_task: 0 } },
      { scheduler: { verification: "manual" } },
      { scheduler: { allow_parallel_without_paths: "yes" } },
      { scheduler: { isolation: "container" } },
      { scheduler: { workspace_root: "  " } },
      { scheduler: { workspace_root: 1 } },
      { scheduler: { workspace_ttl_minutes: 0 } },
      { scheduler: { workspace_setup: "bun install" } },
      { scheduler: { workspace_setup: [""] } },
      { scheduler: { workspace_setup: ["   "] } },
      { scheduler: { workspace_setup: [`${"x".repeat(501)}`] } },
      { scheduler: { workspace_setup: Array.from({ length: 9 }, () => "bun install") } },
      { scheduler: { keep_failed_workspaces: "yes" } },
      { tasks: { review: { tier: "huge" } } },
      { tasks: { review: { rank: -1 } } },
      { tasks: { review: { rank: 1.5 } } },
      { tasks: { review: { model: 1 } } },
      { tasks: { review: [] } },
      { tiers: [] },
      { tiers: { small: "no-slash" } },
      { tiers: { medium: 2 } },
      { tiers: { strong: { providerID: "anthropic" } } },
    ])
      expect(() => decode({ orchestration })).toThrow()
  })

  test("round-trips the top-level active preset", () => {
    const decoded = Schema.decodeUnknownSync(Config.Info)({ preset: "cheap" })
    expect(decoded.preset).toBe("cheap")
    expect(Schema.encodeSync(Config.Info)(decoded)).toEqual({ preset: "cheap" })
    expect(() => Schema.decodeUnknownSync(Config.Info)({ preset: 1 })).toThrow()
  })

  test("ships a JSON schema artifact with orchestration autocomplete", async () => {
    const schema: {
      properties?: { orchestration?: { properties?: { scheduler?: { properties?: Record<string, unknown> }; tasks?: unknown } } }
    } = await Bun.file(new URL("../schema/config.json", import.meta.url)).json()
    const orchestration = schema.properties?.orchestration
    expect(orchestration?.properties?.scheduler?.properties).toMatchObject({
      max_concurrent: { type: "integer", exclusiveMinimum: 0 },
      max_per_provider: { type: "integer", exclusiveMinimum: 0 },
      task_timeout_minutes: { type: "integer", exclusiveMinimum: 0 },
      max_attempts: { type: "integer", exclusiveMinimum: 0 },
      verification: { type: "string", enum: ["off", "typecheck", "task", "integration"] },
      max_parallel_verifications: { type: "integer", exclusiveMinimum: 0 },
      allow_parallel_without_paths: { type: "boolean" },
      max_cost_per_task: { type: "number", minimum: 0 },
      max_tokens_per_task: { type: "integer", exclusiveMinimum: 0 },
      isolation: { type: "string", enum: ["none", "auto", "worktree", "jj"] },
      workspace_root: { type: "string" },
      workspace_ttl_minutes: { type: "integer", exclusiveMinimum: 0 },
      workspace_setup: { type: "array" },
      keep_failed_workspaces: { type: "boolean" },
    })
    expect(orchestration?.properties?.scheduler?.properties?.workspace_setup).toMatchObject({
      items: { type: "string" },
    })
    expect(orchestration?.properties?.tasks).toBeDefined()
  })
})

describe("Config.Patch", () => {
  test("accepts agent model updates, clears, and omits undefined keys", () => {
    const decode = Schema.decodeUnknownSync(Config.Patch)
    const encode = Schema.encodeSync(Config.Patch)

    const short = decode({
      agents: {
        title: { model: "anthropic/claude-haiku-5-5" },
        explore: { model: "anthropic/claude-haiku-5-5#low" },
        general: { model: "openai/gpt-5#high" },
      },
    })
    expect(short.agents?.title?.model).toBe("anthropic/claude-haiku-5-5")
    expect(short.agents?.explore?.model).toBe("anthropic/claude-haiku-5-5#low")
    expect(short.agents?.general?.model).toBe("openai/gpt-5#high")
    expect(encode(short)).not.toHaveProperty("shell")

    const cleared = decode({ agents: { title: { model: null }, explore: { model: null } } })
    expect(cleared.agents?.title?.model).toBeNull()
    expect(cleared.agents?.explore?.model).toBeNull()
    expect(encode(cleared)).toEqual({ agents: { title: { model: null }, explore: { model: null } } })

    expect(() => decode({ agents: { title: { model: "not-a-model-ref" } } })).toThrow()
  })

  test("accepts merge-patch nulls for fields, entries, and whole blocks", () => {
    const decode = Schema.decodeUnknownSync(Config.Patch)
    const encode = Schema.encodeSync(Config.Patch)

    const patch = decode({
      $schema: "https://example.com/config.json",
      agents: {
        reviewer: { tier: null, description: "Reviews", permissions: null },
        legacy: null,
      },
      presets: {
        cheap: { explore: { tier: "small", model: null }, reviewer: null },
        old: null,
      },
      preset: "cheap",
      council: { models: null, synthesizer: null },
      orchestration: {
        scheduler: { max_concurrent: null, isolation: "worktree" },
        tasks: { review: { verify: null }, old: null },
        tiers: { small: "openai/small", strong: null },
      },
    })

    expect(patch.$schema).toBe("https://example.com/config.json")
    expect(patch.agents?.reviewer?.tier).toBeNull()
    expect(patch.agents?.legacy).toBeNull()
    expect(patch.presets?.cheap?.explore?.model).toBeNull()
    expect(patch.presets?.cheap?.reviewer).toBeNull()
    expect(patch.presets?.old).toBeNull()
    expect(patch.preset).toBe("cheap")
    expect(patch.council?.models).toBeNull()
    expect(patch.orchestration?.scheduler?.max_concurrent).toBeNull()
    expect(patch.orchestration?.tasks?.review?.verify).toBeNull()
    expect(patch.orchestration?.tasks?.old).toBeNull()
    expect(patch.orchestration?.tiers?.small).toBe("openai/small")
    expect(patch.orchestration?.tiers?.strong).toBeNull()
    expect(encode(patch)).toEqual({
      $schema: "https://example.com/config.json",
      agents: { reviewer: { tier: null, description: "Reviews", permissions: null }, legacy: null },
      presets: { cheap: { explore: { tier: "small", model: null }, reviewer: null }, old: null },
      preset: "cheap",
      council: { models: null, synthesizer: null },
      orchestration: {
        scheduler: { max_concurrent: null, isolation: "worktree" },
        tasks: { review: { verify: null }, old: null },
        tiers: { small: "openai/small", strong: null },
      },
    })

    const cleared = decode({
      agents: null,
      presets: null,
      preset: null,
      council: null,
      orchestration: null,
    })
    expect(encode(cleared)).toEqual({
      agents: null,
      presets: null,
      preset: null,
      council: null,
      orchestration: null,
    })
  })
})

