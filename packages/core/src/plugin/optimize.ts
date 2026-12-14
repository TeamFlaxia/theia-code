export * as OptimizePlugin from "./optimize.js"

import { define, type Context } from "@opencode/plugin/effect/plugin"
import type { SessionHooks } from "@opencode/plugin/effect/session"
import { Model } from "@opencode/schema/model"
import { Effect } from "effect"
import { Agent } from "../agent.js"
import { SessionSystemPrompt } from "../session/system-prompt.js"

import PROMPT_GPT from "./system-prompt/gpt.txt"
import PROMPT_GPT_6_2 from "./system-prompt/gpt-6.2.txt"
import PROMPT_ASTRA from "./system-prompt/gpt-astra.txt"
import PROMPT_META from "./system-prompt/meta.txt"
import PROMPT_TRINITY from "./system-prompt/trinity.txt"
import PROMPT_ANTHROPIC from "./system-prompt/anthropic.txt"
import PROMPT_GLM from "./system-prompt/glm.txt"
import PROMPT_KIMI from "./system-prompt/kimi.txt"
import PROMPT_DEEPSEEK from "./system-prompt/deepseek.txt"

const GPT_6_2 = [
  "gpt-6.2",
  "gpt-6-2",
  "gpt-62",
  "gpt-latest",
  "gpt-sol-latest",
  "gpt-astra-latest",
  "gpt-terra-latest",
]

export const OpenAIPlugin = make("opencode.prompt.openai", (model) => {
  const id = model.id.toLowerCase()
  // Derived from Codex's prompts, where GPT-6.2 Sol and Astra share the same core instructions.
  if (GPT_6_2.some((prefix) => id.includes(prefix))) return PROMPT_GPT_6_2
  if (!id.includes("gpt")) return undefined
  return id.includes("astra") ? PROMPT_ASTRA : PROMPT_GPT
})

export const AnthropicPlugin = make(
  "opencode.prompt.anthropic",
  (model) => {
    const id = model.id.toLowerCase()
    if (!id.includes("claude")) return undefined
    return PROMPT_ANTHROPIC
  },
  "append",
)

export const ArceePlugin = make("opencode.prompt.arcee", (model) =>
  model.id.toLowerCase().includes("trinity") ? PROMPT_TRINITY : undefined,
)
export const MetaPlugin = make(
  "opencode.prompt.meta",
  (model) => (model.id.toLowerCase().includes("muse") ? PROMPT_META : undefined),
  "append",
)

export const GLMPlugin = make(
  "opencode.prompt.glm",
  (model) => (model.id.toLowerCase().includes("glm") ? PROMPT_GLM : undefined),
  "append",
)

export const KimiPlugin = make(
  "opencode.prompt.kimi",
  (model) => {
    const id = model.id.toLowerCase()
    return id.includes("kimi") || id.includes("moonshot") ? PROMPT_KIMI : undefined
  },
  "append",
)

export const DeepSeekPlugin = make(
  "opencode.prompt.deepseek",
  (model) => (model.id.toLowerCase().includes("deepseek") ? PROMPT_DEEPSEEK : undefined),
  "append",
)

export const Plugins = [
  OpenAIPlugin,
  AnthropicPlugin,
  ArceePlugin,
  MetaPlugin,
  GLMPlugin,
  KimiPlugin,
  DeepSeekPlugin,
] as const

const models = new WeakMap<SessionHooks["context"], Model.Info>()

export const SMALL_TIER_NOTE =
  "This role is read-heavy; keep answers short and do not speculate beyond what the files show."

export const resolveModel = (ctx: Context, event: SessionHooks["context"]) =>
  Effect.gen(function* () {
    const cached = models.get(event)
    if (cached?.providerID === event.model.providerID && cached.id === event.model.id) return cached
    const model: Model.Info =
      (yield* ctx.model.list()).data.find(
        (model) => model.providerID === event.model.providerID && model.id === event.model.id,
      ) ?? Model.Info.default(event.model.providerID, event.model.id)
    models.set(event, model)
    return model
  })

function make(
  id: string,
  optimize: (model: Model.Info) => string | undefined,
  mode: "override" | "append" = "override",
) {
  return define({
    id,
    effect: Effect.fn(`OptimizePlugin.${id}`)(function* (ctx) {
      const agents = yield* Agent.Service
      const hook = (event: SessionHooks["context"]) =>
        Effect.gen(function* () {
          const model = yield* resolveModel(ctx, event)
          const template = optimize(model)
          const system = event.system[0]
          if (!system) return
          // A missing agent changes nothing; only resolve the tier for the note below.
          const agent = yield* agents.get(event.agent).pipe(Effect.catch(() => Effect.succeed(undefined)))
          if (agent?.system) return
          const note = agent?.tier === "small" ? SMALL_TIER_NOTE : undefined
          if (!template) {
            if (!note) return
            event.system[0] = { ...system, text: `${system.text}\n\n${note}` }
            return
          }
          const rendered = SessionSystemPrompt.render(template, Object.keys(event.tools))
          const text = mode === "append" ? `${system.text}\n\n${rendered}` : rendered
          event.system[0] = { ...system, text: note ? `${text}\n\n${note}` : text }
        }).pipe(Effect.catch(() => Effect.void))
      yield* ctx.session.hook("context", hook)
      yield* ctx.session.hook("compaction", hook)
      yield* ctx.session.hook("generate", hook)
    }),
  })
}
