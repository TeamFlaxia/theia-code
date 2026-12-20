export * as SessionGenerate from "./generate.js"

import type { FileSystem } from "../filesystem.js"
import { AI, AIError, Message } from "@opencode/ai/effect"
import { Effect } from "effect"
import { Bus } from "../bus.js"
import { Database } from "../database/database.js"
import { Flag } from "../flag.js"
import { Instance } from "../instance/service.js"
import { Plugin } from "../plugin/service.js"
import type { Instructions } from "../instructions/index.js"
import { SessionContext } from "./context.js"
import { SessionEvent } from "./event.js"
import type { PromptInput } from "@opencode/schema/prompt-input"
import type { Skill } from "../skill.js"
import { SessionPrompt } from "./prompt.js"
import { canInline, userContent } from "./runner/to-llm-message.js"
import { type AgentNotFoundError, AttachmentError, type SkillNotFoundError } from "./error.js"
import { SessionHistory } from "./history.js"
import { SessionModelRequest } from "./model-request.js"
import { ModelRetry } from "../model-retry.js"
import type { SessionRunnerModel } from "./runner/model.js"
import type { SessionSchema } from "./schema.js"
import { SessionUsage } from "./usage.js"

export type Error =
  | AttachmentError
  | SkillNotFoundError
  | Skill.LoadError
  | AgentNotFoundError
  | Instructions.InitializationBlocked
  | SessionRunnerModel.Error
  | AIError
  | FileSystem.DirectoryNotFoundError

export type Result = SessionUsage.Recorded & { readonly text: string }

export interface Input {
  readonly session: SessionSchema.Info
  readonly prompt: string
  readonly files?: PromptInput.Prompt["files"]
  readonly skills?: PromptInput.Prompt["skills"]
}

const userMessage = Effect.fnUntraced(function* (input: Input) {
  if (!input.files?.length && !input.skills?.length) return Message.user(input.prompt)
  const prompt = yield* SessionPrompt.materialize(
    { text: input.prompt, files: input.files, skills: input.skills },
    { stage: false },
  )
  // Transient requests have no follow-up tool calls to read opaque binaries from disk.
  for (const file of prompt.files ?? []) {
    if (!canInline(file))
      return yield* new AttachmentError({
        uri: file.name ?? "attachment",
        message: `Cannot include ${file.name ?? "this attachment"} in a one-shot answer (${file.mime}).`,
      })
  }
  return Message.user(userContent(prompt))
})

/**
 * Generates text from current Session context without mutating history.
 * Usage is reported like a step's and added to the Session's totals.
 */
export const generate = Effect.fn("SessionGenerate.generate")(function* (input: Input) {
  const instances = yield* Instance.Service
  const database = yield* Database.Service
  const llm = yield* AI.Service
  const bus = yield* Bus.Service

  return yield* Effect.gen(function* () {
    yield* Plugin.awaitActivation
    const context = yield* SessionContext.Service
    const message = yield* userMessage(input)
    // Without history, skip context.select() (MCP flush, tool snapshot, and instruction loading) so parallel llm() calls
    // don't pay full session-preflight overhead only to discard the result.
    const prepared = yield* input.history === false
      ? Effect.gen(function* () {
          const agent = input.session.agent ?? Agent.defaultID
          const model = yield* context.resolveModel(
            input.model === undefined ? input.session : { ...input.session, model: input.model },
            { kind: "generate", agent },
          )
          const req = yield* context.request.generate({
            session: input.session,
            agent,
            model,
            tools: input.output === undefined ? undefined : outputTools(input.output),
            system: input.system === undefined ? [] : [SystemPart.make(input.system)],
            messages: [message],
            ...(input.output === undefined ? {} : { toolChoice: { type: "tool", name: OUTPUT_TOOL } }),
          })
          return { session: input.session, model, prepared: req }
        })
      : Effect.gen(function* () {
          const flags = yield* Flag.Service
          const selection = yield* context.select(input.session.id)
          const model = yield* context.resolveModel(
            input.model === undefined ? selection.session : { ...selection.session, model: input.model },
            { kind: "generate", agent: selection.agent.id },
          )
          const history = yield* SessionHistory.preview(
            database.db,
            selection.session.id,
            selection.instructions,
            model,
          )
          const transcript = SessionModelRequest.baseTranscript({
            agent: selection.agent.info,
            model,
            tools: selection.tools,
            initial: history.initial,
            messages: history.messages,
            spotlight: yield* flags.enabled("prompt_spotlight"),
            attachmentPaths: yield* context.attachmentPaths(history.messages),
          })
          const req = yield* context.request.generate({
            session: selection.session,
            agent: selection.agent.id,
            model,
            tools: input.output === undefined ? selection.tools : outputTools(input.output),
            system: [...transcript.system, ...(input.system === undefined ? [] : [SystemPart.make(input.system)])],
            messages: [
              ...transcript.messages,
              ...(history.instructionUpdate ? [Message.system(history.instructionUpdate)] : []),
              message,
            ],
            ...(input.output === undefined ? {} : { toolChoice: { type: "tool", name: OUTPUT_TOOL } }),
          })
          return { session: selection.session, model, prepared: req }
        })
    yield* Effect.logInfo("sending session generation request", {
      sessionID: prepared.session.id,
      providerID: prepared.model.ref.providerID,
      modelID: prepared.model.ref.id,
    })
    const prepared = yield* context.request.generate({
      session,
      agent: selection.agent.id,
      model,
      tools: selection.tools,
      system: transcript.system,
      messages: [
        ...transcript.messages,
        ...(history.instructionUpdate ? [Message.system(history.instructionUpdate)] : []),
        message,
      ],
    })
    yield* Effect.logInfo("sending session generation request", {
      sessionID: session.id,
      providerID: model.ref.providerID,
      modelID: model.ref.id,
    })
    const response = yield* llm.generate(prepared.request, prepared.options).pipe(ModelRetry.retry)
    const usage = SessionUsage.record(response.usage, model.cost)
    yield* bus.publish(SessionEvent.UsageRecorded, { sessionID: session.id, source: "generate", ...usage })
    return { text: Message.text(response.message), ...usage }
  }).pipe(instances.provide(input.session))
})
