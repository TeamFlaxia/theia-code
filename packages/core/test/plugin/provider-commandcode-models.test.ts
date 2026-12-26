import { Model } from "@opencode/core/model"
import { CommandCodeModels } from "@opencode/core/plugin/provider/commandcode-models"
import { Provider } from "@opencode/core/provider"
import { Money } from "@opencode/schema/money"
import { describe, expect, test } from "bun:test"

const price = Money.USDPerMillionTokens.make
const cc = Provider.ID.make("commandcode")

const model = (provider: string, id: string, patch: Partial<Model.Info> = {}): Model.Info => ({
  ...Model.Info.default(Provider.ID.make(provider), Model.ID.make(id)),
  ...patch,
})

const effort = (value: string) => ({
  id: Model.VariantID.make(value),
  settings: { reasoningEffort: value },
})

const catalogGPT = model("commandcode", "gpt-5.4", {
  name: "GPT-5.4",
  family: Model.Family.make("gpt"),
  package: "@opencode/ai/providers/openai-compatible",
  settings: { provider: cc },
  capabilities: { tools: true, input: ["text", "image", "pdf"], output: ["text"], temperature: true },
  variants: [effort("low"), effort("high")],
  time: { released: Date.parse("2026-03-05") },
  cost: [{ input: price(2.5), output: price(15), cache: { read: price(0.25), write: price(0) } }],
  limit: { context: 400_000, output: 128_000 },
})

describe("decodeLiveModels", () => {
  test("filters invalid, endpoint-less and duplicate entries", () => {
    const decoded = CommandCodeModels.decodeLiveModels({
      object: "list",
      data: [
        {
          id: "claude-sonnet-5-6",
          object: "model",
          created: 1798271267,
          owned_by: "command-code",
          name: " Claude Sonnet 5.6 ",
          context_length: 1000000,
          supported_endpoints: ["/messages"],
        },
        { id: "", name: "Empty", supported_endpoints: ["/chat/completions"] },
        { id: "   ", name: "Blank", supported_endpoints: ["/chat/completions"] },
        { name: "Missing id", supported_endpoints: ["/responses"] },
        "not an object",
        { id: "embeddings-only", supported_endpoints: ["/embeddings"] },
        { id: "claude-sonnet-5-6", name: "Duplicate", context_length: 5, supported_endpoints: ["/responses"] },
        { id: "gpt-x", name: "GPT X", context_length: "128000", supported_endpoints: ["/chat/completions", "/responses"] },
      ],
    })
    expect(decoded.map((item) => item.id)).toEqual(["claude-sonnet-5-6", "gpt-x"])
    expect(decoded[0]).toEqual({
      id: "claude-sonnet-5-6",
      name: "Claude Sonnet 5.6",
      contextLength: 1000000,
      endpoints: ["messages"],
    })
    expect(decoded[1]?.contextLength).toBe(128000)
    expect(decoded[1]?.endpoints).toEqual(["chat-completions", "responses"])
    // The shared fetch timestamp must not survive decoding.
    expect(decoded.every((item) => !("created" in item))).toBe(true)
  })

  test("accepts a bare array and rejects garbage payloads", () => {
    expect(
      CommandCodeModels.decodeLiveModels([{ id: "a", supported_endpoints: ["/v1/responses"] }]).map(
        (item) => item.id,
      ),
    ).toEqual(["a"])
    expect(CommandCodeModels.decodeLiveModels(null)).toEqual([])
    expect(CommandCodeModels.decodeLiveModels({ data: "nope" })).toEqual([])
    expect(CommandCodeModels.decodeLiveModels({})).toEqual([])
  })
})

describe("merge", () => {
  test("preserves existing commandcode metadata and cost verbatim", () => {
    const result = CommandCodeModels.merge({
      existing: [catalogGPT],
      live: [{ id: "gpt-5.4", name: "Renamed Live", contextLength: 999, endpoints: ["responses"] }],
    })
    expect(result).toHaveLength(1)
    expect(result[0]).toEqual({ ...catalogGPT, enabled: true })
    expect(result[0]?.cost[0]?.input).toBe(price(2.5))
    expect(result[0]).not.toBe(catalogGPT)
  })

  test("new model with a sibling borrows metadata but never cost", () => {
    const sibling = model("openai", "gpt-new", {
      name: "GPT New (OpenAI listing)",
      family: Model.Family.make("gpt"),
      type: "chat",
      capabilities: { tools: true, input: ["text", "image", "pdf"], output: ["text"], temperature: true },
      variants: [effort("low"), effort("high")],
      experimental: { defaultVariant: Model.VariantID.make("high") },
      time: { released: 123456789 },
      cost: [{ input: price(9), output: price(9), cache: { read: price(9), write: price(9) } }],
      limit: { context: 400_000, input: 272_000, output: 128_000 },
    })
    const result = CommandCodeModels.merge({
      existing: [catalogGPT],
      providers: [
        {
          provider: { ...Provider.Info.empty(Provider.ID.openai), package: "@opencode/ai/providers/openai" },
          models: new Map([[sibling.id, sibling]]),
        },
      ],
      live: [{ id: "gpt-new", name: "GPT New", contextLength: 500_000, endpoints: ["chat-completions", "responses"] }],
    })
    const merged = result.find((item) => item.id === "gpt-new")
    expect(merged?.providerID).toBe(cc)
    expect(merged?.name).toBe("GPT New")
    // Chat wins over responses for GPT models, as in the catalog.
    expect(merged?.package).toBe("@opencode/ai/providers/openai-compatible")
    expect(merged?.settings?.baseURL).toBe("https://api.commandcode.ai/provider/v1")
    expect(String(merged?.settings?.provider)).toBe("commandcode")
    expect(merged?.family).toBe(Model.Family.make("gpt"))
    expect(merged?.capabilities).toEqual({
      tools: true,
      input: ["text", "image", "pdf"],
      output: ["text"],
      temperature: true,
    })
    // Live context wins; input/output limits come from the sibling.
    expect(merged?.limit).toEqual({ context: 500_000, input: 272_000, output: 128_000 })
    expect(merged?.time.released).toBe(123456789)
    expect(merged?.cost).toEqual([])
    expect(merged?.status).toBe("active")
    expect(merged?.enabled).toBe(true)
    // Variants are re-spelled for the chat-completions package.
    expect(merged?.variants.map((variant) => String(variant.id))).toEqual(["low", "high"])
    expect(merged?.variants[0]?.settings).toEqual({ reasoningEffort: "low" })
    expect(merged?.variants[0]?.settings).not.toHaveProperty("reasoningSummary")
    expect(merged?.experimental?.defaultVariant).toBe(Model.VariantID.make("high"))
  })

  test("new model without a sibling gets conservative defaults", () => {
    const result = CommandCodeModels.merge({
      existing: [],
      live: [{ id: "mystery-1", endpoints: ["responses"] }],
    })
    expect(result).toHaveLength(1)
    const merged = result[0]!
    expect(merged.name).toBe("mystery-1")
    expect(merged.type).toBeUndefined()
    expect(merged.package).toBe("@opencode/ai/providers/openai-compatible/responses")
    expect(merged.capabilities).toEqual({ tools: true, input: ["text"], output: ["text"] })
    expect(merged.capabilities.temperature).toBeUndefined()
    expect(merged.variants).toEqual([])
    expect(merged.cost).toEqual([])
    expect(merged.limit).toEqual({ context: 200_000, output: 32_000 })
    expect(merged.time.released).toBe(0)
    expect(merged.status).toBe("active")
    expect(merged.enabled).toBe(true)
  })

  test("sibling reasoning is re-spelled for the messages package", () => {
    const sibling = model("anthropic", "claude-new", {
      capabilities: { tools: true, input: ["text", "image"], output: ["text"], temperature: false },
      variants: [
        { id: Model.VariantID.make("low"), settings: { thinking: { type: "adaptive" }, effort: "low" } },
        { id: Model.VariantID.make("high"), settings: { thinking: { type: "adaptive" }, effort: "high" } },
      ],
      limit: { context: 200_000, output: 64_000 },
    })
    const result = CommandCodeModels.merge({
      existing: [],
      siblings: [sibling],
      live: [{ id: "claude-new", name: "Claude New", endpoints: ["messages"] }],
    })
    const merged = result[0]!
    expect(merged.package).toBe("@opencode/ai/providers/anthropic-compatible")
    expect(merged.variants.map((variant) => String(variant.id))).toContain("high")
    const high = merged.variants.find((variant) => variant.id === "high")
    expect(high?.settings?.thinking).toMatchObject({ type: "adaptive" })
    expect(high?.settings?.effort).toBe("high")
    expect(high?.settings).not.toHaveProperty("reasoningEffort")
    expect(merged.capabilities.temperature).toBe(false)
  })

  test("the live created timestamp never becomes a release date", () => {
    const live = CommandCodeModels.decodeLiveModels({
      data: [
        {
          id: "brand-new",
          created: 1798271267,
          name: "Brand New",
          context_length: 100000,
          supported_endpoints: ["/chat/completions"],
        },
      ],
    })
    const merged = CommandCodeModels.merge({ existing: [], live })
    expect(merged[0]?.time.released).toBe(0)
    expect(merged[0]?.time.released).not.toBe(1798271267 * 1000)
  })

  test("catalog models missing from the live list are disabled, not deleted", () => {
    const missing = model("commandcode", "retired-1", { name: "Retired" })
    const result = CommandCodeModels.merge({
      existing: [catalogGPT, missing],
      live: [
        { id: "gpt-5.4", endpoints: ["chat-completions"] },
        { id: "brand-new", endpoints: ["chat-completions"] },
      ],
    })
    // Live order first, catalog-only models appended in catalog order.
    expect(result.map((item) => String(item.id))).toEqual(["gpt-5.4", "brand-new", "retired-1"])
    expect(result[0]?.enabled).toBe(true)
    expect(result[1]?.enabled).toBe(true)
    expect(result[2]).toEqual({ ...missing, enabled: false })
  })

  test("empty or invalid live list leaves the catalog untouched", () => {
    const disabled = { ...catalogGPT, enabled: false }
    expect(CommandCodeModels.merge({ existing: [disabled], live: [] })).toEqual([disabled])
    expect(
      CommandCodeModels.merge({
        existing: [disabled],
        live: CommandCodeModels.decodeLiveModels({ data: [{ id: "x", supported_endpoints: ["/embeddings"] }] }),
      }),
    ).toEqual([disabled])
    expect(
      CommandCodeModels.merge({
        existing: [disabled],
        live: [{ id: "unservable", endpoints: [] }],
      }),
    ).toEqual([disabled])
  })

  test("does not mutate inputs", () => {
    const sibling = model("openai", "gpt-new", {
      capabilities: { tools: true, input: ["text", "image"], output: ["text"] },
      variants: [effort("low")],
      cost: [{ input: price(9), output: price(9), cache: { read: price(9), write: price(9) } }],
      limit: { context: 400_000, output: 128_000 },
    })
    const existing = [structuredClone(catalogGPT)]
    const siblings = [structuredClone(sibling)]
    const before = structuredClone({ existing, siblings })
    const result = CommandCodeModels.merge({
      existing,
      siblings,
      live: [
        { id: "gpt-5.4", endpoints: ["chat-completions"] },
        { id: "gpt-new", endpoints: ["chat-completions"] },
      ],
    })
    expect({ existing, siblings }).toEqual(before)
    expect(result.map((item) => String(item.id))).toEqual(["gpt-5.4", "gpt-new"])
    const merged = result.find((item) => item.id === "gpt-new")!
    expect(merged.capabilities.input).not.toBe(siblings[0]?.capabilities.input)
    expect(siblings[0]?.capabilities.input).toEqual(["text", "image"])
  })
})

describe("routeFor", () => {
  test("maps endpoints to catalog packages and the recommended route", () => {
    expect(CommandCodeModels.routeFor("claude-sonnet-x", ["messages"])).toEqual({
      endpoint: "messages",
      package: "@opencode/ai/providers/anthropic-compatible",
      baseURL: "https://api.commandcode.ai/provider/v1",
    })
    expect(CommandCodeModels.routeFor("anything", ["chat-completions"])?.package).toBe(
      "@opencode/ai/providers/openai-compatible",
    )
    expect(CommandCodeModels.routeFor("anything", ["responses"])).toEqual({
      endpoint: "responses",
      package: "@opencode/ai/providers/openai-compatible/responses",
      baseURL: "https://api.commandcode.ai/provider/v1",
    })
    // GPT convention: chat-completions is recommended over responses.
    expect(CommandCodeModels.routeFor("gpt-x", ["responses", "chat-completions"])?.endpoint).toBe(
      "chat-completions",
    )
    // Messages is only recommended for Claude models.
    expect(CommandCodeModels.routeFor("claude-x", ["chat-completions", "messages"])?.endpoint).toBe("messages")
    expect(CommandCodeModels.routeFor("deepseek-x", ["chat-completions", "messages"])?.endpoint).toBe(
      "chat-completions",
    )
    expect(CommandCodeModels.routeFor("x", [])).toBeUndefined()
  })
})
