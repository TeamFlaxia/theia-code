export * as SpecPlugin from "./spec.js"

import { define } from "@opencode/plugin/effect/plugin"
import { SessionMessage } from "@opencode/schema/session-message"
import { Effect } from "effect"
import path from "path"
import { Flag } from "../flag.js"

const description = "interview for the gaps that change the design, then write SPEC.md"

export const SPEC_PATH = "SPEC.md"

const sections = ["# Goal", "## Non-goals", "## Requirements", "## Acceptance", "## Open questions"]

const steps = [
  "1. Ask up to 5 clarifying questions **one at a time** with the `question` tool, and only about gaps that change the implementation. Read only the files needed to answer them; do not scan the whole repository.",
  "2. Stop asking once the remaining questions would not change the design.",
  `3. Write \`${SPEC_PATH}\` at the project root with exactly these sections, in this order:`,
  ...sections.map((section) => `   - \`${section}\``),
  "4. Keep it under 80 lines, use bullet points, and do not modify any other file.",
  `5. Stop after replying with the \`${SPEC_PATH}\` path and a one-line summary. Do not run whole-repo checks.`,
]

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
  return ["## Spec", "", `Draft a spec for **${subject}**.`, "", ...steps].join("\n")
}

/** The interview instruction for `/spec from <path>`, which uses the file as the topic context. */
export function fromInstruction(file: string, text: string) {
  const content = text.trim().slice(0, 4000)
  return [
    "## Spec",
    "",
    `Draft a spec using \`${file}\` as the topic context.`,
    "",
    "```",
    content,
    "```",
    "",
    ...steps,
  ].join("\n")
}

/** The headings that make `/spec done` accept a spec, reported by name so the reply can be fixed directly. */
export function validateSpec(text: string) {
  const headings = new Set(text.split("\n").map((line) => line.trim()))
  return { missing: sections.filter((section) => !headings.has(section)) }
}

/** The `# Goal` body, flattened for the `/divide` handoff. */
export function goalOf(text: string) {
  const lines = text.split("\n")
  const start = lines.findIndex((line) => line.trim() === "# Goal")
  if (start === -1) return undefined
  const end = lines.slice(start + 1).findIndex((line) => /^#{1,6}\s/.test(line.trim()))
  const body = (end === -1 ? lines.slice(start + 1) : lines.slice(start + 1, start + 1 + end))
    .map((line) => line.trim())
    .filter((line) => line !== "")
    .join(" ")
  return body === "" ? undefined : body
}

/** The `/spec done` reply; a missing file is a message, not a failure. */
export function doneReport(text: string | undefined) {
  if (text === undefined)
    return ["## Spec", "", `No \`${SPEC_PATH}\` found at the project root. Run \`/spec <topic>\` first.`].join("\n")
  const missing = validateSpec(text).missing
  if (missing.length > 0)
    return [
      "## Spec",
      "",
      `\`${SPEC_PATH}\` is missing ${missing.length} required heading${missing.length === 1 ? "" : "s"}:`,
      ...missing.map((heading) => `- \`${heading}\``),
      "",
      `Add ${missing.length === 1 ? "it" : "them"} and run \`/spec done\` again.`,
    ].join("\n")
  const goal = goalOf(text)
  return [
    "## Spec",
    "",
    `\`${SPEC_PATH}\` is ready.`,
    ...(goal === undefined ? [] : ["", `Objective: ${goal}`]),
    "",
    goal === undefined
      ? "Run `/divide` to break it into tasks."
      : "Run `/divide` with this objective to break it into tasks.",
  ].join("\n")
}

type Parsed =
  | { readonly type: "topic"; readonly topic: string }
  | { readonly type: "done" }
  | { readonly type: "from"; readonly file: string }
  | { readonly type: "from-missing" }

const parse = (text: string): Parsed => {
  const trimmed = text.trim()
  const [head, ...rest] = trimmed.split(/\s+/)
  if (head === "done" && rest.length === 0) return { type: "done" }
  if (head === "from") {
    const file = rest.join(" ").trim()
    return file === "" ? { type: "from-missing" } : { type: "from", file }
  }
  return { type: "topic", topic: trimmed }
}

const read = (file: string) =>
  Effect.tryPromise(() => Bun.file(file).text()).pipe(
    Effect.match({
      onFailure: () => undefined,
      onSuccess: (text) => text,
    }),
  )

const reply = (directory: string, text: string) => {
  const parsed = parse(text)
  if (parsed.type === "done")
    return read(path.join(directory, SPEC_PATH)).pipe(Effect.map((content) => doneReport(content)))
  if (parsed.type === "from-missing")
    return Effect.succeed(
      ["## Spec", "", "Provide a path after `from`, for example `/spec from docs/brief.md`."].join("\n"),
    )
  if (parsed.type === "from")
    return read(path.isAbsolute(parsed.file) ? parsed.file : path.join(directory, parsed.file)).pipe(
      Effect.map((content) =>
        content === undefined
          ? ["## Spec", "", `Could not read \`${parsed.file}\` under the project directory.`].join("\n")
          : fromInstruction(parsed.file, content),
      ),
    )
  return Effect.succeed(instruction(parsed.topic))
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
          Effect.gen(function* () {
            const text = yield* reply(ctx.location.project.directory, input.prompt.text)
            yield* ctx.session.synthetic({
              sessionID: input.sessionID,
              id: SessionMessage.ID.make(`msg_spec_${input.sessionID}_${Date.now()}`),
              text,
              description: "Spec interview",
              metadata: { source: "command" },
              resume: false,
            })
          }).pipe(Effect.asVoid),
      })
    })
  }),
})
