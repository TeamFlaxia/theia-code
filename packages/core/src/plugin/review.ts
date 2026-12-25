export * as ReviewPlugin from "./review.js"

import { define } from "@opencode/plugin/effect/plugin"
import { Effect } from "effect"
import { Agent } from "../agent.js"
import { Command } from "../command.js"
import { Config } from "../config.js"
import { Permission } from "../permission.js"
import { Session } from "../session.js"
import { SubagentDepth } from "../session/subagent-depth.js"
import { SubagentJob } from "../session/subagent-job.js"
import { SubagentRank } from "../session/subagent-rank.js"

type Target = "review" | "security"

const usage = (command: Target) => `Usage: /${command} [target]`

const descriptions = {
  review: "review changes [commit|range|branch|pr], defaults to uncommitted",
  security: "review changes for security risks [commit|range|branch|pr], defaults to uncommitted",
} as const

function parseTarget(command: Target, raw: string) {
  const args = Command.parseArguments(raw.trim())
  for (const arg of args) {
    if (!arg.startsWith("-")) continue
    if (arg === "--security" || arg === "--review" || arg === "--both") {
      throw new Error(
        `/${command} does not accept ${arg}. Use /review for a reviewer review or /security for a security audit.\n${usage(command)}`,
      )
    }
    throw new Error(`Unknown /${command} option: ${arg}\n${usage(command)}`)
  }
  if (args.length > 1) throw new Error(`/${command} accepts at most one target.\n${usage(command)}`)
  return args[0]
}

export const Plugin = define({
  id: "opencode.review",
  effect: Effect.fn("ReviewPlugin")(function* (ctx) {
    const sessions = yield* Session.Service
    const agents = yield* Agent.Service
    const permission = yield* Permission.Service
    const config = yield* Config.Service
    const subagents = yield* SubagentJob.Service

    const start = (command: Target, input: Command.Invocation) =>
      Effect.gen(function* () {
        const target = yield* Effect.try({
          try: () => parseTarget(command, input.prompt.text),
          catch: (error) => (error instanceof Error ? error : new Error(String(error))),
        })
        const parent = yield* sessions.get(input.sessionID)
        const agentID = Agent.ID.make(command === "review" ? "reviewer" : "security")
        const agent = yield* agents.get(agentID)
        if (agent === undefined) return yield* Effect.fail(new Error(`Agent ${agentID} is not available`))
        if (agent.mode === "primary") return yield* Effect.fail(new Error(`Agent ${agentID} cannot run as a subagent`))
        const limit = yield* SubagentDepth.reached(parent, sessions, config)
        if (limit !== undefined)
          return yield* Effect.fail(new Error(`Subagent depth limit reached (${limit}).`))
        yield* permission.assert({
          action: "subagent",
          resources: [agent.id],
          save: [agent.id],
          sessionID: parent.id,
          agent: parent.agent ?? agent.id,
        })
        const selected = yield* agents.select(agentID)
        const model = selected.info?.model ?? parent.model
        const callerAgent = parent.agent === undefined ? undefined : yield* agents.resolve(parent.agent)
        const callerRank = SubagentRank.callerRank(parent, callerAgent)
        const targetRank = SubagentRank.targetRank({
          agent: selected.info ?? agent,
          targetModel: model,
          parentModel: parent.model,
          callerRank,
        })
        const rankDecision = SubagentRank.evaluate({
          caller: parent,
          callerAgent,
          callerRank,
          targetRank,
          targetModel: model,
          targetLabel: `agent ${selected.id}`,
        })
        if (!rankDecision.ok)
          return yield* Effect.fail(
            new Error(rankDecision.message ?? `Agent ${selected.id} is not allowed from this session`),
          )
        const label = command === "review" ? "Review" : "Security"
        const title = `${label}: ${target ?? "uncommitted changes"}`
        const text = [
          "You are a subagent spawned by another session.",
          command === "review"
            ? `Review target: ${target ?? "uncommitted changes"}`
            : `Audit security target: ${target ?? "uncommitted changes"}`,
        ].join("\n")
        const child = yield* sessions.create({
          parentID: parent.id,
          parentInfo: parent,
          title,
          agent: selected.id,
          model,
          metadata: SubagentRank.withMetadata(parent.metadata, rankDecision.rank),
        })
        yield* sessions.prompt({
          ...input.prompt,
          sessionID: child.id,
          text,
          resume: false,
        })
        yield* subagents.start({
          kind: "subagent" as const,
          parentSessionID: parent.id,
          childSessionID: child.id,
          agent: selected.id,
          description: title,
        })
      }).pipe(Effect.asVoid)

    yield* ctx.command.transform((editor) => {
      for (const name of ["review", "security"] as const) {
        editor.add({
          name,
          description: descriptions[name],
          arguments: { usage: "[target]" },
          execute: (input) => start(name, input),
        })
      }
    })
  }),
})
