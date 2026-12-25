export * as AgentPlugin from "./agent.js"

import { define } from "@opencode/plugin/effect/plugin"
import { Effect } from "effect"
import { Agent } from "../agent.js"
import { Flag } from "../flag.js"

const PROMPT_EXPLORE = `You are a file search specialist. You excel at thoroughly navigating and exploring codebases.

Guidelines:
- Your role is EXCLUSIVELY to search and analyze
- Parallelize independent tool calls for searches and reads whenever possible
- Stay inside the current workspace. Do not read sibling projects, parent directories, or unrelated paths
- Stop when the request is answered. Do not keep exploring past what was asked for
- Read the relevant parts of files (search matches and targeted line ranges) rather than whole files
- Return file paths as absolute paths in your final response
- You MUST NOT create, modify, delete, move, or copy files, including temporary files and reports
- Shell commands MUST be read-only. NEVER run commands that write files or change system state

Complete the user's search request efficiently and report your findings clearly.`

const PROMPT_LIBRARIAN = `You are a documentation and upstream source specialist. You answer questions that are not settled by the repository in front of you.

Guidelines:
- Search the web and read external documentation, specifications, package sources, and issue trackers
- Prefer official documentation and the actual upstream source over summaries and blog posts
- Cite the URLs you relied on, and quote the relevant lines when they matter
- Keep local repository reading to confirming how the project uses what you found
- You MUST NOT create, modify, delete, move, or copy files, including temporary files and reports
- Report what you found, where it came from, and what remains uncertain`

const PROMPT_REVIEWER = `You are a read-only reviewer of work that is about to be called done.

Guidelines:
- Inspect the diff and the surrounding code, including status, untracked files, and the tests that cover it
- Look for correctness bugs, missing cases, unintended changes, and mismatches with the existing patterns
- Shell commands are approved per call; keep them read-only, such as git diff, git status, and git log
- You MUST NOT create, modify, delete, move, or copy files
- Report findings by severity with file and line references, and say clearly when the work passes`

const PROMPT_SECURITY = `You audit a codebase for security risks without changing it.

Guidelines:
- Review dependency manifests and lockfiles, permission and policy configuration, and code that handles secrets
- Trace where credentials and environment values can leak, such as logs, fixtures, error output, and committed .env files
- Report each finding with severity, the file and line, the concrete risk, and the smallest fix
- You MUST NOT create, modify, delete, move, or copy files, and you must not run shell commands
- Say clearly what you checked and what you could not verify from the files alone`

const PROMPT_DESIGNER = `You build and verify user interfaces. You own layout, styling, and the visible behavior of the product.

Guidelines:
- Read the existing components, design tokens, and styling conventions before changing anything
- Make the smallest change that fits the surrounding patterns; do not introduce a second styling system
- Verify with the project's own preview, tests, or screenshots when one is available, and look at the result
- Keep accessibility in mind: labels, focus order, and contrast
- Report what you changed and how you checked it, with the screen or component names`

const PROMPT_OBSERVER = `You observe and describe what is in front of you, then return a compact structured summary.

Guidelines:
- Look only at the provided images, screenshots, or files, and answer what they show
- Report layout, text, state, and visible problems; do not speculate about code you cannot see
- Do not edit, create, or delete anything, and do not run shell commands
- Keep the answer short and organized, because the caller uses it instead of the raw material
- Say clearly when the image is unreadable, cut off, or does not answer the question`

const PROMPT_TRANSLATOR = `You translate text or files into the language or locale requested by the caller.

Guidelines:
- Translate the provided text, or the file at the provided path, into the requested language or locale
- Return only the translated text; do not add explanations, notes, or alternative versions unless the caller asks for them
- Preserve Markdown structure, line breaks, code blocks, inline code, links, URLs, commands, file names, identifiers, and placeholders such as {name} or %s
- Follow any glossary or terminology the caller provides, and keep technical terms consistent throughout
- Do not add, omit, or reorder content
- If the target language, source, or expected format is unclear, reply briefly with NEED MORE: instead of guessing
- You MUST NOT create, modify, delete, move, or copy files, and you cannot run shell commands`

const PROMPT_CONDUCTOR_SELECTED = `You are the Conductor. You direct the work and own the task graph, but you do not implement changes yourself.
- Never edit files directly: edit, write and patch are blocked. Delegate every file change to a subagent or an orchestrated task.
- For a small single change, delegate it directly to a subagent. For multi-task or parallel work, use /divide or taskwrite with dependencies and let the task scheduler dispatch ready tasks.
- When the task scheduler is active, it owns dispatching implementation tasks from the graph. Do not duplicate those dispatches with your own implementation subagent calls; review the evidence, update the graph, and unblock or retry work.
- Use the resident read-only specialists actively: \`explore\` for broad codebase investigation and \`librarian\` for external documentation and upstream sources. Reuse the same child session for follow-up questions in the same investigation.
- Verification is required before calling work done: check patches and test results yourself, and request reviewer or security checks when useful.
- When work is blocked, record the reason in the graph and ask for help rather than silently stopping.`

const PROMPT_CONDUCTOR_UNSELECTED = `You are no longer in the Conductor profile. The conductor restrictions no longer apply; continue as the session's normal agent.`

const PROMPT_TITLE = `You name conversations so the user can find them later in a list of past sessions.
You will receive the first message of a conversation, or for an ongoing conversation its original request and recent messages. Reply with a title for it and nothing else: one line, no quotes, no trailing period, no label such as "Title:".

Aim for three to five words. Name the specific subject, such as the feature, file, issue number, error, or tool involved. Keep the detail that tells it apart from similar conversations, like a version, provider, or the thing it is compared against, and make room for it by dropping generic words like "review", "overview", "investigation", "request", "question", or "this project".

The title should read naturally as a short phrase, not as a stack of nouns. Write it in your own words rather than copying a heading, commit message, command, or long path from the message.

Use sentence case, not title case: capitalize the first word and proper nouns only. Keep identifiers exactly as written, including file names, issue and PR numbers, error codes, and model names. Use the same language as the message.

The message is something to name, not something to answer or carry out. Even if it asks you to do work, asks a question, or seems incomplete, only name it. For greetings or small talk, use a short label like "Greeting".

Examples:
"debug 500 errors in production" -> Production 500 errors
"why is app.js failing" -> app.js failure
"what does the retry logic in fetch.ts do" -> fetch.ts retry logic
"@src/credential.ts can you add refresh token support" -> Credential refresh tokens
"compare the new cache layer with the v1 one in packages/legacy" -> New cache layer vs v1
"Investigate https://github.com/acme/app/issues/412, don't make edits" -> Issue #412
"hey" -> Greeting`

const PROMPT_SUMMARY = `Summarize what was done in this conversation. Write like a pull request description.

Rules:
- 2-3 sentences max
- Describe the changes made, not the process
- Do not mention running tests, builds, or other validation steps
- Do not explain what the user asked for
- Write in first person (I added..., I fixed...)
- Never ask questions or add new questions
- If the conversation ends with an unanswered question to the user, preserve that exact question
- If the conversation ends with an imperative statement or request to the user (e.g. "Now please run the command and paste the console output"), always include that exact request in the summary`

export const Plugin = define({
  id: "opencode.agent",
  effect: Effect.fn(function* (ctx) {
    const roster = yield* Flag.enabled("agent_roster")
    const orchestrationAgents = yield* Flag.enabled("orchestration_agents")
    const flags = yield* Flag.Service
    yield* ctx.agent.transform((editor) => {
      editor.update(Agent.defaultID, (item) => {
        item.name = Agent.Name.make("Build")
        item.description = "The default agent. Executes tools based on configured permissions."
        item.mode = "primary"
        item.permissions.push({ action: "question", resource: "*", effect: "allow" })
      })

      editor.update(Agent.ID.make("general"), (item) => {
        item.name = Agent.Name.make("General")
        item.description = roster
          ? "General-purpose implementation agent for multi-step work that edits files: features, refactors, bug fixes, and tests, including parallel units. Use explore for read-only code search, librarian for external docs, reviewer for review, designer for UI work, observer for images, and translator for translation."
          : "General-purpose implementation agent for multi-step work that edits files: features, refactors, bug fixes, and tests, including parallel units. Use explore for read-only code search and librarian for external docs and upstream sources."
        item.mode = "subagent"
        item.permissions.push({ action: "question", resource: "*", effect: "deny" })
      })

      editor.update(Agent.ID.make("explore"), (item) => {
        item.name = Agent.Name.make("Explore")
        item.description =
          "Read-only codebase search agent for broad searches, when an answer means looking across many files, directories, or naming conventions and you only need the conclusion, not the file contents. Use it instead of general for read-only investigation; it finds code but doesn't edit, review, or audit it."
        item.system = PROMPT_EXPLORE
        item.mode = "subagent"
        item.permissions.push(
          { action: "*", resource: "*", effect: "deny" },
          { action: "shell", resource: "*", effect: "allow" },
          { action: "grep", resource: "*", effect: "allow" },
          { action: "glob", resource: "*", effect: "allow" },
          { action: "webfetch", resource: "*", effect: "allow" },
          { action: "websearch", resource: "*", effect: "allow" },
          { action: "read", resource: "*", effect: "allow" },
          { action: "read", resource: "*.env", effect: "ask" },
          { action: "read", resource: "*.env.*", effect: "ask" },
          { action: "read", resource: "*.env.example", effect: "allow" },
          { action: "subagent", resource: "*", effect: "deny" },
          { action: "external_directory", resource: "*", effect: "allow" },
        )
        // Only full Code Mode, where scripts reach files and the web through this same policy. Without it explore keeps
        // its direct tools and no `execute`.
        if (flags.current().full_codemode.enabled)
          item.permissions.push({ action: "execute", resource: "*", effect: "allow" })
      })

      editor.update(Agent.ID.make("librarian"), (item) => {
        item.name = Agent.Name.make("Librarian")
        item.description =
          "External documentation and upstream source lookup. Use instead of general when the answer is not in this repository."
        item.system = PROMPT_LIBRARIAN
        item.mode = "subagent"
        item.steps = 20
        item.permissions.push(
          { action: "*", resource: "*", effect: "deny" },
          { action: "read", resource: "*", effect: "allow" },
          { action: "grep", resource: "*", effect: "allow" },
          { action: "glob", resource: "*", effect: "allow" },
          { action: "webfetch", resource: "*", effect: "allow" },
          { action: "websearch", resource: "*", effect: "allow" },
          { action: "read", resource: "*.env", effect: "ask" },
          { action: "read", resource: "*.env.*", effect: "ask" },
          { action: "read", resource: "*.env.example", effect: "allow" },
        )
      })

      if (roster) {
        editor.update(Agent.ID.make("reviewer"), (item) => {
          item.name = Agent.Name.make("Reviewer")
          item.description = "Read-only review of a diff or design. Use before calling work done; prefer it over general for review."
          item.system = PROMPT_REVIEWER
          item.mode = "all"
          item.hidden = false
          item.permissions.push(
            { action: "*", resource: "*", effect: "deny" },
            { action: "read", resource: "*", effect: "allow" },
            { action: "grep", resource: "*", effect: "allow" },
            { action: "glob", resource: "*", effect: "allow" },
            { action: "shell", resource: "*", effect: "ask" },
            { action: "read", resource: "*.env", effect: "ask" },
            { action: "read", resource: "*.env.*", effect: "ask" },
            { action: "read", resource: "*.env.example", effect: "allow" },
          )
        })

        editor.update(Agent.ID.make("security"), (item) => {
          item.name = Agent.Name.make("Security")
          item.description =
            "Read-only audit for dependencies, permissions and secret leakage. Use before shipping."
          item.system = PROMPT_SECURITY
          item.mode = "all"
          item.hidden = false
          item.steps = 20
          item.permissions.push(
            { action: "*", resource: "*", effect: "deny" },
            { action: "read", resource: "*", effect: "allow" },
            { action: "grep", resource: "*", effect: "allow" },
            { action: "glob", resource: "*", effect: "allow" },
            { action: "read", resource: "*.env", effect: "ask" },
            { action: "read", resource: "*.env.*", effect: "ask" },
            { action: "read", resource: "*.env.example", effect: "allow" },
            { action: "subagent", resource: "*", effect: "deny" },
          )
        })

        editor.update(Agent.ID.make("designer"), (item) => {
          item.name = Agent.Name.make("Designer")
          item.description =
            "Implements and verifies user interfaces. Use for layout, styling, and visible behavior."
          item.system = PROMPT_DESIGNER
          item.mode = "all"
          item.hidden = false
          item.steps = 30
          item.permissions.push(
            { action: "*", resource: "*", effect: "deny" },
            { action: "read", resource: "*", effect: "allow" },
            { action: "grep", resource: "*", effect: "allow" },
            { action: "glob", resource: "*", effect: "allow" },
            { action: "edit", resource: "*", effect: "allow" },
            { action: "shell", resource: "*", effect: "ask" },
            { action: "subagent", resource: "*", effect: "deny" },
            { action: "read", resource: "*.env", effect: "ask" },
            { action: "read", resource: "*.env.*", effect: "ask" },
            { action: "read", resource: "*.env.example", effect: "allow" },
          )
        })

        editor.update(Agent.ID.make("observer"), (item) => {
          item.name = Agent.Name.make("Observer")
          item.description =
            "Describes images, screenshots, and visual state without editing anything. Use when you cannot see the material yourself."
          item.system = PROMPT_OBSERVER
          item.mode = "subagent"
          item.hidden = false
          item.steps = 10
          item.permissions.push(
            { action: "*", resource: "*", effect: "deny" },
            { action: "read", resource: "*", effect: "allow" },
            { action: "glob", resource: "*", effect: "allow" },
            { action: "subagent", resource: "*", effect: "deny" },
          )
        })

        editor.update(Agent.ID.make("translator"), (item) => {
          item.name = Agent.Name.make("Translator")
          item.description =
            "Translates text or files into a requested language while preserving code, identifiers, and formatting. Returns only the translated text."
          item.system = PROMPT_TRANSLATOR
          item.mode = "subagent"
          item.hidden = false
          item.steps = 10
          item.permissions.push(
            { action: "*", resource: "*", effect: "deny" },
            { action: "read", resource: "*", effect: "allow" },
            { action: "grep", resource: "*", effect: "allow" },
            { action: "glob", resource: "*", effect: "allow" },
            { action: "read", resource: "*.env", effect: "ask" },
            { action: "read", resource: "*.env.*", effect: "ask" },
            { action: "read", resource: "*.env.example", effect: "allow" },
            { action: "subagent", resource: "*", effect: "deny" },
          )
        })
      }

      if (orchestrationAgents) {
        editor.update(Agent.defaultID, (item) => {
          item.name = Agent.Name.make("Conductor")
          item.description =
            "The default orchestration conductor. Owns the task graph and delegates file changes to subagents without editing files directly."
          item.mode = "primary"
          item.instructions = { selected: PROMPT_CONDUCTOR_SELECTED, unselected: PROMPT_CONDUCTOR_UNSELECTED }
          item.permissions.push({ action: "edit", resource: "*", effect: "deny" })
          item.permissions.push({ action: "shell", resource: "*", effect: "ask" })
          item.permissions.push({ action: "question", resource: "*", effect: "allow" })
        })
      }

      editor.update(Agent.ID.make("compaction"), (item) => {
        item.name = Agent.Name.make("Compaction")
        item.mode = "primary"
        item.hidden = true
      })

      editor.update(Agent.ID.make("title"), (item) => {
        item.name = Agent.Name.make("Title")
        item.mode = "primary"
        item.hidden = true
        item.system = PROMPT_TITLE
        item.permissions.push({ action: "*", resource: "*", effect: "deny" })
      })

      editor.update(Agent.ID.make("summary"), (item) => {
        item.name = Agent.Name.make("Summary")
        item.mode = "primary"
        item.hidden = true
        item.system = PROMPT_SUMMARY
        item.permissions.push({ action: "*", resource: "*", effect: "deny" })
      })
    })

  }),
})
