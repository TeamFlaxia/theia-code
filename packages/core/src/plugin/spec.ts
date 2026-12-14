export * as SpecPlugin from "./spec.js"

import { define } from "@opencode/plugin/effect/plugin"
import { SessionMessage } from "@opencode/schema/session-message"
import { Effect } from "effect"
import { Flag } from "../flag.js"

const description = "interview for the gaps that change the design, then write SPEC.md"

export const SPEC_PATH = "SPEC.md"

const sections = ["# Goal", "## Non-goals", "## Requirements", "## Acceptance", "## Open questions"]

/**
 * Builds the whole instruction in one place so the interview it asks for is testable without a session.
 * The no-topic variant must not mention the sections, so a bare `/spec` cannot lead to a spec without a subject.
 */
export function instruction(topic: string | undefined) {
  const subject = (topic ?? "").trim()
  if (subject === "")
    return [
      "## Spec",
      "",
      "This command needs a topic to spec. Reply with a short description, for example `/spec auth tokens`, and the interview starts.",
    ].join("\n")
  return [
    "## Spec",
    "",
    `Draft a spec for **${subject}**.`,
    "",
    "1. Ask up to 5 clarifying questions **one at a time** with the `question` tool, and only about gaps that change the implementation.",
    "2. Stop asking once the remaining questions would not change the design.",
    `3. Write \`${SPEC_PATH}\` at the project root with exactly these sections, in this order:`,
    ...sections.map((section) => `   - \`${section}\``),
    "4. Keep it under 80 lines, use bullet points, and do not modify any other file.",
    `5. Reply with the \`${SPEC_PATH}\` path and a one-line summary when done.`,
  ].join("\n")
}

export const Plugin = define({
  id: "opencode.spec",
  effect: Effect.fn("SpecPlugin")(function* (ctx) {
    if (!(yield* Flag.enabled("spec_command"))) return
    yield* ctx.command.transform((editor) => {
      editor.add({
        name: "spec",
        description,
        execute: (input) =>
          ctx.session
            .synthetic({
              sessionID: input.sessionID,
              id: SessionMessage.ID.make(`msg_spec_${input.sessionID}_${Date.now()}`),
              text: instruction(input.prompt.text),
              description: "Spec interview",
              resume: false,
            })
            .pipe(Effect.asVoid),
      })
    })
  }),
})
