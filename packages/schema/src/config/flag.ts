export * as ConfigFlag from "./flag.js"

/** The `OPENCODE_FLAGS` entry that enables all flags except opt-in-only flags, as in `all,-media_blob`. */
export const wildcard = "all"

/**
 * Flags default to on in local and dev builds and off in releases, except for `optInOnly` flags, which must be
 * named explicitly in `experimental.<key>` or `OPENCODE_FLAGS`. Read a flag with Core's `Flag.enabled("<key>")`.
 */
export const registry = {
  media_blob: "Store new session media once in a deduplicated blob table instead of inline in every message row.",
  session_asset:
    "List the images, videos, audio and documents a session shows at GET /api/experimental/session/:sessionID/asset, from a server-side index that session.asset.* events keep current.",
  artifacts: "Enable experimental artifacts backed by pluggable providers.",
  console_watches:
    "Watch Slack threads, GitHub pull requests, issues, commits and Actions runs, and the workspace's MCP servers' events through OpenCode Console, and wake sessions when they change.",
  model_promotions:
    "Send a model's promotion from models.dev with it (free, or a share off its price until a day), for the model picker to show what's on offer.",
  model_speeds:
    "Offer a model's faster and slower service tiers (fast, flex…) as speeds of that model: one entry in the model picker with a speed selector, instead of a separate entry per tier such as gpt-5.5-fast.",
  full_codemode: "Enable the full Code Mode work in progress.",
  codemode_wait:
    "Offer the wait tool for background jobs. Requires full Code Mode and explicit opt-in on every channel.",
  subagent_join:
    "Let subagent work join before it reports: mark a shell persistent to keep it running after its session reports, and stop offering the wait tool.",
  codemode_repl:
    "Keep Code Mode top-level declarations alive across execute calls within a session, persisted to SQLite with lazy unloading of cold bindings. Requires full_codemode.",
  codemode_shell_timeout:
    "Give the shell tool in Code Mode a `timeout` (default 10 minutes, max 2 hours) that stops the command and returns its output so far with `timedOut: true`, instead of letting it run until it exits.",
  codemode_agents:
    "Let Code Mode scripts start subagents with agent() and make single model calls with llm(), each optionally returning a value checked against a schema, so one script can fan work out, verify it and combine the results.",
  machines: "Let a tool path name a machine, as in gpu:/work/train.py, and act on that machine's files and processes.",
  home_memory:
    "Give sessions a shared global memory/, docs/ and scripts/ workspace the agent can use freely, tidied by a daily maintenance session that reads recent conversations across projects.",
  project_overlay:
    "Load a personal config dir for each project from ~/.config/opencode/project/<project-id>/, read like an extra .opencode dir that ranks above the repo's own.",
  opencode_api:
    'Let Code Mode scripts call the OpenCode HTTP API with fetch("opencode:///api/..."), in-process and already signed in, with calls checked as the equivalent opencode api shell command. On by default in local and dev builds and unavailable in releases.',
  idle_compaction:
    "Prepare a summary for idle sessions with at least 200k input tokens before the prompt cache expires and use it on a cold resume. Off by default in every build.",
  compaction_jobs:
    "List a session's subagents, with their session IDs, and its running background jobs in its compaction checkpoints, so the agent can still continue or account for them after compacting.",
  sqlite_fts:
    "Build an SQLite full-text index of session titles and message text in the background, and enable the opencode.session.search and opencode.session.read tools. The index covers every session in the database and starts while any loaded location enables it; SQLite keeps it current from then on, also after this is turned off.",
  portkey:
    "Offer Portkey in /connect and load the models a Portkey API key can use from its Model Catalog, with limits, capabilities and prices from models.dev.",
  bifrost:
    "Offer Bifrost in /connect and load the models a Bifrost virtual key can use from the gateway, with its limits and prices and capabilities from models.dev.",
  identity_status:
    "Report a provider that signs in through an OpenID Connect identity as needing a sign-in while nobody is signed in to that identity, before the first sign-in and after signing out, so /connect and the desktop app ask for one.",
  browser_stream_tunnel:
    "Stream remote desktop browser TCP traffic over one prewarmed, ticket-authenticated binary WebSocket per live browser attachment instead of per-chunk RPC.",
  "task-graph":
    "Enable the experimental task graph: /ulw orchestrates a parallel task graph with a goal, --task-only runs the graph without one, /divide remains a compatibility alias, and the task scheduler is always active with this flag.",
  orchestration_agents:
    "Replace Build with Conductor and Plan with Planner: Build becomes a conductor that owns task graphs, never edits files directly and delegates work to subagents, while Plan produces execution-ready task graphs under the usual read-only plan rules. /ulw and /goal use the conductor when orchestration starts. Off by default in every build; opt in with OPENCODE_FLAGS=orchestration_agents or experimental.orchestration_agents: true.",
  completion_review:
    "Run optional reviewer and security audits after a goal's work is otherwise complete, before accepting completion. Enable them per run with --reviewer and/or --security on /goal or /ulw; blocked audits send findings back for fixes and pause after the round limit.",
  budget_guard:
    "Enforce per-session token and cost budgets from config at each model step, asking before or denying the continuation when a budget is exceeded.",
  prompt_trim:
    "Replace old tool results in model requests with a short notice once the prompt fills half the model window, keeping the newest 20, and keep only the newest 10 past four fifths, so less is sent without the request being summarized.",
  native_tool_updates:
    "Keep a session's initial top-level tool declarations fixed and send late tool additions, removals and redefinitions as native Message.tools update markers where the route supports them, instead of rewriting the leading tool list.",
  shell_readonly:
    "Skip the default permission ask for a shell command the portable scanner can prove read-only, such as ls, git status, rg, or a pipeline of read-only commands. Explicit allow, ask, and deny rules for the command still win.",
  auto_allow:
    "Automatically reply allow to permission requests that would otherwise ask, including shell, file, and external-directory prompts; explicit deny rules are still enforced and never bypassed. Off by default in every build; opt in with OPENCODE_FLAGS=auto_allow or experimental.auto_allow: true.",
  agent_workspaces:
    "Let the subagent tool run a child in its own worktree (a jj workspace when the repo uses jj, a git worktree otherwise), reporting back with the worktree, bookmark and diff. Off by default in every build, including local and dev; opt in with OPENCODE_FLAGS=agent_workspaces or experimental.agent_workspaces: true.",
  agent_roster:
    "Add the observer and translator built-in agents (translator inherits the parent model by default), give explore/librarian/observer the small tier default when they have none (orchestration.tiers.small first, then the provider heuristic), and add those specialist roles to the delegation policy in primary agents' system prompt. reviewer, security, and designer are always-registered subagent-only built-ins and do not require this flag; /review runs reviewer and /security runs security as subagent children. Candidate agents.<id>.models with selection ordered or primary are injected into the primary prompt, and the /orchestration hub (alias /roster) shows and edits candidates, selection, resolved models and resolution reasons. Off by default in releases.",
  council:
    "Add the council tool, which asks several models the same question in parallel and returns each answer for the caller to compare. Explicit only: it runs once per call and never on its own. Off by default in releases.",
  spec_command:
    "Add the /spec command, which runs a short structured interview with the question tool and writes the agreed requirements to SPEC.md. Off by default in releases.",
  lsp_tool:
    "Add the lsp tool, which starts the language server configured for a file's extension and returns its diagnostics. Off by default in releases.",
  lsp_after_edit:
    "Attach language-server diagnostics to edit, write and patch results, starting the server if needed. Off by default in releases.",
  ast_tool:
    "Add the ast tool, which runs a structural ast-grep search when the ast-grep binary is installed. Off by default in releases.",
  hash_anchors:
    "Make read emit per-line anchors by default and let edit, write, and patch verify them.",
  rich_media:
    "In the TUI, show videos inline, in a fullscreen viewer and in picture-in-picture, and attach videos to prompts.",
  mcp_apps:
    "Show MCP Apps (the io.modelcontextprotocol/ui extension) in the desktop app: the interactive view an MCP server attaches to a tool draws in a sandboxed frame under the call, and can call that server's tools with the session's permissions. Tools the server shows only to its app are hidden from the model.",
  no_project: "Start desktop sessions without choosing a project, each in its own persistent working directory.",
  sidebar_multi_select:
    "In the desktop and web app sidebar, select several sessions or tabs with shift-click and cmd/ctrl-click and act on them together: archive, delete, pin, mute, mark read, regenerate titles and close tabs.",
  env_secrets:
    "Store write-only environment secrets, inject them into shell commands and scrub them from tool output. Off by default in every build, including local and dev; opt in with OPENCODE_FLAGS=env_secrets or experimental.env_secrets: true.",

} as const satisfies Record<string, string>
export type Key = keyof typeof registry

/** Flags the server reports to clients at `GET /api/experimental/flag`, so they can adapt their UI. */
export const ui: readonly Key[] = ["full_codemode", "sqlite_fts", "mcp_apps", "env_secrets", "sidebar_multi_select", "no_project"]

export const optInOnly: ReadonlySet<Key> = new Set([
  "agent_workspaces",
  "codemode_wait",
  "env_secrets",
  "model_speeds",
  "idle_compaction",
  "orchestration_agents",
  "auto_allow",
])

/** Flags that stay off outside local and dev builds, whatever `OPENCODE_FLAGS` or config say. */
export const localOnly: ReadonlySet<Key> = new Set(["opencode_api"])

/** Flags that exist only in Theia Code, so clients can tell them apart from upstream OpenCode flags. */
export const forkOnly: ReadonlySet<Key> = new Set([
  "task-graph",
  "orchestration_agents",
  "completion_review",
  "budget_guard",
  "prompt_trim",
  "native_tool_updates",
  "shell_readonly",
  "auto_allow",
  "agent_workspaces",
  "agent_roster",
  "council",
  "spec_command",
  "lsp_tool",
  "lsp_after_edit",
  "ast_tool",
  "hash_anchors",
])
