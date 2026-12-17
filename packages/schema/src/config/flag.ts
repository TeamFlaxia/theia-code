export * as ConfigFlag from "./flag.js"

/** The `OPENCODE_FLAGS` entry that enables all flags except opt-in-only flags, as in `all,-media_blob`. */
export const wildcard = "all"

/**
 * Flags default to on in local and dev builds and off in releases, except for `optInOnly` flags, which must be
 * named explicitly in `experimental.<key>` or `OPENCODE_FLAGS`. Read a flag with Core's `Flag.enabled("<key>")`.
 */
export const registry = {
  todo: "Enable the experimental todowrite tool. Off by default in every build, including local and dev; opt in with OPENCODE_FLAGS=todo or experimental.todo: true.",
  media_blob: "Store new session media once in a deduplicated blob table instead of inline in every message row.",
  artifacts: "Enable experimental artifacts backed by pluggable providers.",
  console_watches:
    "Watch Slack threads, GitHub pull requests, issues, commits and Actions runs, and the workspace's MCP servers' events through OpenCode Console, and wake sessions when they change.",
  model_speeds:
    "Offer a model's faster and slower service tiers (fast, flex…) as speeds of that model: one entry in the model picker with a speed selector, instead of a separate entry per tier such as gpt-5.5-fast.",
  full_codemode: "Enable the full Code Mode work in progress.",
  codemode_agents:
    "Let Code Mode scripts start subagents with agent() and make single model calls with llm(), each optionally returning a value checked against a schema, so one script can fan work out, verify it and combine the results.",
  machines: "Let a tool path name a machine, as in gpu:/work/train.py, and act on that machine's files and processes.",
  home_memory:
    "Give sessions a shared global memory/, docs/ and scripts/ workspace the agent can use freely, tidied by a daily maintenance session that reads recent conversations across projects.",
  project_overlay:
    "Load a personal config dir for each project from ~/.config/opencode/project/<project-id>/, read like an extra .opencode dir that ranks above the repo's own.",
  opencode_api:
    'Let Code Mode scripts call the OpenCode HTTP API with fetch("opencode:///api/..."), in-process and already signed in, with calls checked as the equivalent opencode api shell command. On by default in local and dev builds and unavailable in releases.',
  mcp_resilience:
    "Keep MCP tools available through dropped connections and reconnect on demand, using saved tool listings during startup.",
  mcp_skills:
    "Load skills from MCP servers that offer them (the io.modelcontextprotocol/skills extension), named <server>:<skill>. A server that offers skills no longer has its instructions included.",
  compaction_jobs:
    "List a session's subagents, with their session IDs, and its running background jobs in its compaction checkpoints, so the agent can still continue or account for them after compacting.",
  sqlite_fts:
    "Build an SQLite full-text index of session titles and message text in the background, and enable the opencode.session.search and opencode.session.read tools. The index covers every session in the database and starts while any loaded location enables it; SQLite keeps it current from then on, also after this is turned off.",
  google_ai_plan:
    "Offer Sign in with Google (AI Ultra), which runs Gemini models on the user's Google AI plan instead of an API key.",
  browser_stream_tunnel:
    "Stream remote desktop browser TCP traffic over one prewarmed, ticket-authenticated binary WebSocket per live browser attachment instead of per-chunk RPC.",
  "task-graph":
    "Enable the experimental task graph: /divide splits an instruction into a task graph the session works through, and the taskwrite tool lets it record the graph.",
  task_scheduler:
    "Let Core schedule ready tasks in an orchestrated goal's task graph as subagent children, verify completed tasks, and retry or block failed tasks.",
  budget_guard:
    "Enforce per-session token and cost budgets from config at each model step, asking before or denying the continuation when a budget is exceeded.",
  test_loop:
    "Run the repository's affected tests with the runaffectedtests tool, creating a checkpoint when they fail. Off by default in every build, including local and dev; opt in with OPENCODE_FLAGS=test_loop or experimental.test_loop: true.",
  prompt_spotlight:
    "Mark content fetched from the web (webfetch and websearch results) as untrusted in model messages, wrapped in clear delimiters, so instructions inside fetched pages are not mistaken for the user's own.",
  prompt_trim:
    "Replace old tool results in model requests with a short notice once the prompt fills half the model window, keeping the newest 20, and keep only the newest 10 past four fifths, so less is sent without the request being summarized.",
  native_tool_updates:
    "Keep a session's initial top-level tool declarations fixed and send late tool additions, removals and redefinitions as native Message.tools update markers where the route supports them, instead of rewriting the leading tool list.",
  shell_readonly:
    "Skip the default permission ask for a shell command the portable scanner can prove read-only, such as ls, git status, rg, or a pipeline of read-only commands. Explicit allow, ask, and deny rules for the command still win.",
  agent_workspaces:
    "Let the subagent tool run a child in its own worktree (a jj workspace when the repo uses jj, a git worktree otherwise), reporting back with the worktree, bookmark and diff. Off by default in every build, including local and dev; opt in with OPENCODE_FLAGS=agent_workspaces or experimental.agent_workspaces: true.",
  integration_review:
    "Add a read-only review tool that summarizes each workspace child's changes, flags files touched in more than one worktree as merge-conflict candidates, and leaves merging to the user. Off by default in every build, including local and dev; opt in with OPENCODE_FLAGS=integration_review or experimental.integration_review: true.",
  diagnostics:
    "Enable the diagnostics tool, which runs the nearest package's typecheck script and returns only the diagnostics that mention the given files, so the model can self-correct instead of waiting for errors to be pasted. Off by default in releases.",
  session_rewind:
    "Enable the experimental rewind route, which restores the files changed after a chosen message, drops the messages from it onward, or both.",
  agent_roster:
    "Add the librarian, architect, reviewer, designer, and observer built-in agents, give explore, librarian, and observer the provider's small model when they have none, and tell the primary agent when to delegate to each. Off by default in releases.",
  verify_command:
    "Add the /verify command, which runs the affected tests and the nearest package typecheck together and reports both without creating a checkpoint. Off by default in releases.",
  health_check:
    "Add the /check command, which resolves every configured model reference against the available models and reports what would fail. Off by default in releases.",
  council:
    "Add the council tool, which asks several models the same question in parallel and returns each answer for the caller to compare. Explicit only: it runs once per call and never on its own. Off by default in releases.",
  presets:
    "Switch the models named in a configured preset with /preset, per request only and for this process. Off by default in releases.",
  orchestration_keyword:
    "Recognize an orchestration keyword at the start of a prompt and prepend a plan-delegate-verify directive for that turn. Off by default in releases.",
  model_fallback:
    "Switch to the next model in the configured fallback chain when a request keeps failing, then retry. Off by default in releases.",
  setup_command:
    "Add the /setup command, which previews a starter agent, preset, fallback and council configuration from the models this installation can use, and can write it to a config document. Off by default in releases.",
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
  read_dedup:
    "Return a short unchanged notice when a session reads the same unchanged file range again instead of repeating its content.",
} as const satisfies Record<string, string>
export type Key = keyof typeof registry

/** Flags the server reports to clients at `GET /api/experimental/flag`, so they can adapt their UI. */
export const ui: readonly Key[] = ["full_codemode", "sqlite_fts"]

export const optInOnly: ReadonlySet<Key> = new Set(["todo", "test_loop", "agent_workspaces", "integration_review"])

/** Flags that stay off outside local and dev builds, whatever `OPENCODE_FLAGS` or config say. */
export const localOnly: ReadonlySet<Key> = new Set(["opencode_api"])

/** Flags that exist only in Theia Code, so clients can tell them apart from upstream OpenCode flags. */
export const forkOnly: ReadonlySet<Key> = new Set([
  "task-graph",
  "task_scheduler",
  "budget_guard",
  "test_loop",
  "prompt_spotlight",
  "prompt_trim",
  "native_tool_updates",
  "shell_readonly",
  "agent_workspaces",
  "integration_review",
  "diagnostics",
  "session_rewind",
  "agent_roster",
  "verify_command",
  "health_check",
  "council",
  "presets",
  "orchestration_keyword",
  "model_fallback",
  "setup_command",
  "spec_command",
  "lsp_tool",
  "lsp_after_edit",
  "ast_tool",
  "hash_anchors",
  "read_dedup",
])
