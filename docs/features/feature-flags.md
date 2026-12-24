# Experimental feature flags

Every entry in the flag registry is experimental: a flag can change behavior or be
removed without a deprecation cycle, and flags are deleted once their feature ships.
Local and dev builds default every non-opt-in flag on; release builds default them
off, so a flag never turns on by accident outside development.

Two safety nets narrow that rule. **Opt-in-only** flags stay off on every channel,
including local and dev, until they are named explicitly. **Local-only** flags are
forced off outside local and dev builds, whatever the environment or config says.

Flags are read with `Flag.enabled("<key>")` from `@opencode/core/flag`, and the
registry lives in `packages/schema/src/config/flag.ts`.

## Resolving a flag

Resolution runs once per flag, highest priority first:

1. `OPENCODE_FLAGS`, a comma-separated list such as `artifacts,-media_blob`.
2. `experimental.<key>` from the highest-priority config document that sets that key.
3. `experimental.all_flags: true` from the highest-priority document that sets it.
4. The build default: on for local and dev channels, off for releases.

Because config is resolved one key at a time, an unrelated `experimental` block in a
higher-priority document does not shadow a flag set lower down. `all_flags: false`
falls through to the build default rather than turning flags off.

Each resolved flag reports a `source` of `env`, `config`, or `default`, which is what
`/flags` and `GET /api/experimental/flag` show.

Wildcards are deliberately incomplete. `OPENCODE_FLAGS=all` and
`experimental.all_flags: true` skip opt-in-only flags, and a `-key` entry in the same
environment list wins over `all`, as in `all,-media_blob`.

## Flags

| Key                  | Default                  | What it enables                                                                                                                                                                                                |
| -------------------- | ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `todo`               | opt-in only              | The experimental todowrite tool. Off in every build until enabled explicitly.                                                                                                                                  |
| `media_blob`         | local/dev                | Store new session media once in a deduplicated blob table instead of inline in every message row.                                                                                                              |
| `session_asset`      | local/dev                | List the images, videos, audio and documents a session shows at `GET /api/experimental/session/:sessionID/asset`, from a server-side index that `session.asset.*` events keep current.                                                                                             |
| `artifacts`          | local/dev                | Experimental artifacts backed by pluggable providers.                                                                                                                                                          |
| `console_watches`    | local/dev                | Watch Slack threads, GitHub pull requests, issues, commits and Actions runs, and the workspace's MCP servers' events through OpenCode Console, and wake sessions when they change.                              |
| `model_promotions`   | local/dev                | Send a model's promotion from models.dev with it (free, or a share off its price until a day), for the model picker to show what's on offer.                                                                  |
| `model_speeds`       | opt-in only              | Offer a model's faster and slower service tiers (fast, flex…) as speeds of that model: one entry in the model picker with a speed selector, instead of a separate entry per tier such as gpt-5.5-fast. Off in every build until enabled explicitly. |
| `full_codemode`      | local/dev, client-reported | Enable the full Code Mode work in progress.                                                                                                                                                                  |
| `codemode_wait`      | opt-in only              | Offer the `wait` tool for background jobs. Requires full Code Mode and explicit opt-in on every channel.                                                                                                       |
| `subagent_join`      | local/dev                | Let subagent work join before it reports: mark a shell persistent to keep it running after its session reports, and stop offering the `wait` tool.                                                             |
| `codemode_repl`      | local/dev                | Keep Code Mode top-level declarations alive across `execute` calls within a session, persisted to SQLite with lazy unloading of cold bindings. Requires `full_codemode`.                                     |
| `codemode_shell_timeout` | local/dev            | Give the shell tool in Code Mode a `timeout` (default 10 minutes, max 2 hours) that stops the command and returns its output so far with `timedOut: true`, instead of letting it run until it exits.            |
| `codemode_agents`    | local/dev                | Let Code Mode scripts start subagents with `agent()` and make single model calls with `llm()`, each optionally returning a value checked against a schema, so one script can fan work out, verify it and combine the results. |
| `portkey`            | local/dev                | Offer Portkey in `/connect` and load the models a Portkey API key can use from its Model Catalog, with limits, capabilities and prices from models.dev.                                                         |
| `bifrost`            | local/dev                | Offer Bifrost in `/connect` and load the models a Bifrost virtual key can use from the gateway, with its limits and prices and capabilities from models.dev.                                                  |
| `identity_status`    | local/dev                | Report a provider that signs in through an OpenID Connect identity as needing a sign-in while nobody is signed in to that identity, before the first sign-in and after signing out, so `/connect` and the desktop app ask for one. |
| `machines`           | local/dev                | Let a tool path name a machine, as in `gpu:/work/train.py`, and act on that machine's files and processes.                                                                                                      |
| `home_memory`        | local/dev                | Give sessions a shared global `memory/`, `docs/` and `scripts/` workspace, tidied by a daily maintenance session that reads recent conversations across projects.                                               |
| `project_overlay`    | local/dev                | Load a personal config dir for each project from `~/.config/opencode/project/<project-id>/`, ranking above the repo's own `.opencode` dir.                                                                     |
| `opencode_api`       | local only               | Let Code Mode scripts call the OpenCode HTTP API with `fetch("opencode:///api/...")`, in-process and already signed in. Forced off outside local and dev builds.                                                |
| `read_dedup`         | local/dev                | Return a short unchanged notice when a session reads the same unchanged file range again instead of repeating its content.                                                                                      |
| `rich_media`         | local/dev                | In the TUI, show videos inline, in a fullscreen viewer and in picture-in-picture, and attach videos to prompts.                                                                                                 |
| `mcp_apps`           | local/dev, client-reported | Show MCP Apps (the `io.modelcontextprotocol/ui` extension) in the desktop app: the interactive view an MCP server attaches to a tool draws in a sandboxed frame under the call, and can call that server's tools with the session's permissions. |
| `no_project`         | local/dev, client-reported | Start desktop sessions without choosing a project, each in its own persistent working directory.                                                                                                             |
| `sidebar_multi_select` | local/dev, client-reported | In the desktop and web app sidebar, select several sessions or tabs with shift-click and cmd/ctrl-click and act on them together: archive, delete, pin, mute, mark read, regenerate titles and close tabs.     |
| `env_secrets`        | opt-in only, client-reported | Store write-only environment secrets, inject them into shell commands and scrub them from tool output. Off in every build until enabled explicitly with `OPENCODE_FLAGS=env_secrets` or `experimental.env_secrets: true`. |
| `compaction_jobs`    | local/dev                | List a session's subagents, with their session IDs, and its running background jobs in its compaction checkpoints, so the agent can still continue or account for them after compacting.                         |
| `idle_compaction`    | opt-in only              | Prepare a summary for idle sessions with at least 200k input tokens before the prompt cache expires and use it on a cold resume. Off in every build until enabled explicitly.                                   |
| `sqlite_fts`         | local/dev, client-reported | Build an SQLite full-text index of session titles and message text in the background and enable the `opencode.session.search` and `opencode.session.read` tools.                                              |
| `native_tool_updates` | local/dev               | Keep a session's initial top-level tool declarations fixed and send late tool additions, removals and redefinitions as native `Message.tools` update markers where the route supports them, instead of rewriting the leading tool list. |
| `browser_stream_tunnel` | local/dev             | Stream remote desktop browser TCP traffic over one prewarmed, ticket-authenticated binary WebSocket per live browser attachment instead of per-chunk RPC.                                                       |
| `task-graph`         | local/dev                | The experimental task graph: `/divide` (Goal + TaskRun) and `/ulw` (TaskRun only, command or leading `ulw` / `ultrawork` keyword) split an instruction into a graph the session works through, and the `taskwrite` tool records it. A `/ulw` TaskRun completes only when the graph is all terminal and Core-verified; for a `/divide` goal, `done` is accepted only when a graph was declared and has no pending or active tasks. |
| `task_scheduler`     | local/dev                | For an active TaskRun (`/ulw`) or a legacy orchestrated goal (`/divide`) with a `task-graph`, let Core spawn ready pending tasks as subagent children with configurable concurrency, per-provider limits, timeout, attempts, verification mode, optional cost/token caps, and optional per-task git worktree / jj workspace isolation (`orchestration.scheduler`), using named task profiles (`orchestration.tasks`, with optional numeric `rank` on profiles/agents for the nested-subagent ceiling). Built-in defaults exist even when `orchestration.tasks` is omitted: `research` (`explore`, `small`), `implement` (`general`, `medium`, verify `task`), `review` (`reviewer`, `strong`, verify `typecheck`), and `docs` (`general`, `small`, verify `off`); setting `orchestration.tasks.<name>` merges fields onto a built-in/default profile, custom names add profiles, and `null` deletes a field or profile. Omitted `verify` falls back to scheduler `verification` (default `task`). Scheduler defaults are unchanged (`max_concurrent` 3, `max_per_provider` 2, `task_timeout_minutes` 10, `max_attempts` 3, `max_parallel_verifications` 1, `allow_parallel_without_paths` true, `isolation` `"none"`, `workspace_ttl_minutes` 60, `keep_failed_workspaces` true, optional `workspace_root` / `workspace_setup` up to 8 commands of 500 chars, optional cost/token caps). Candidate-configured agents resolve through `ModelSelection` (`ordered` default or `primary` fallback; explicit candidates validated, preflight failures blocked, transient retries rotate candidates then the global `fallback` chain), and `tier` resolves through `orchestration.tiers` first, then the provider heuristic, else keeps the current model. Core verifies completions and retries or blocks failures; model-declared `done` is untrusted without Core verification. Workspace isolation requires the opt-in `agent_workspaces` flag when a task resolves to a non-shared mode (plus optional `workspace_setup`); the default isolation `"none"` keeps shared execution. Requires `task-graph`; an ordinary `/goal` does not start it, and it is unchanged when off. See [task-graph.md](task-graph.md) and [orchestration.md](../agent/orchestration.md). |
| `completion_review`  | local/dev                | Run optional reviewer/security audits after a goal (`/goal` or `/divide`) is otherwise complete, before accepting completion; `/ulw` TaskRuns never run completion audits. Configure with `orchestration.completion.agents` / `max_rounds` or enable per run with `/divide --reviewer --security`; blocked audits feed findings back for fixes and pause after the round limit. Off when absent; see [task-graph.md](task-graph.md) and [orchestration.md](../agent/orchestration.md). |
| `budget_guard`       | local/dev                | Enforce per-session token and cost budgets from config at each model step, asking before or denying the continuation when a budget is exceeded.                                                                |
| `test_loop`          | opt-in only              | Run the repository's affected tests with the `runaffectedtests` tool, creating a checkpoint when they fail. Off in every build until enabled explicitly.                                                        |
| `prompt_spotlight`   | local/dev                | Mark content fetched from the web (`webfetch` and `websearch` results) as untrusted in model messages, wrapped in clear delimiters.                                                                             |
| `prompt_trim`        | local/dev                | Replace old tool results in model requests with a short notice past half the model window, keeping the newest 20, and keep the newest 10 past four fifths, without summarizing.                                |
| `shell_readonly`     | local/dev                | Skip the default permission ask for a shell command the portable scanner proves read-only. Explicit allow, ask, and deny rules for the command still win.                                                      |
| `agent_workspaces`   | opt-in only              | Let the subagent tool run a child in its own worktree (a jj workspace for jj repos, a git worktree otherwise), reporting back the worktree, bookmark and diff. Also gates per-task isolation in `task_scheduler`: non-shared `isolation` requests are blocked while the flag is off; config isolation `"none"` keeps shared execution. Off in every build until enabled explicitly. |
| `integration_review` | opt-in only              | Add a read-only review tool that summarizes each workspace child's changes, flags files touched in more than one worktree as merge-conflict candidates, and leaves merging to the user. Off in every build until enabled explicitly. |
| `diagnostics`        | local/dev                | Run the nearest package's typecheck script with the `diagnostics` tool and return only the diagnostics that mention the given files, so the model can self-correct.                                              |
| `session_rewind`     | local/dev                | Enable the experimental `rewind` route, which restores the files changed after a chosen message, drops the messages from it onward, or both.                                                                    |
| `agent_roster`       | local/dev                | Built-in `explore` and `librarian` are always available; this flag adds the `reviewer`, `security`, `designer`, `observer`, and `translator` built-in agents (the read-only `translator` subagent translates provided text or files and returns only the translated text, inheriting the parent model), gives `explore`/`librarian`/`observer` the `small` tier default when they have none (`orchestration.tiers.small` first, then the provider heuristic), and adds those specialist roles to the delegation policy in primary agents' system prompt. Candidate `agents.<id>.models` with `selection: "ordered" | "primary"` are injected into the primary prompt whenever configured (bounded to 10 agents / 8 refs per line), and the `/orchestration` hub (alias `/roster`) shows and edits candidates, selection, resolved models, and resolution reasons. See [roster.md](../agent/roster.md). |
| `presets`            | local/dev                | Add `/preset`, which switches the models named in a configured `presets` entry per request. The active preset is stored persistently in the top-level `preset` config key: `/preset <name>` writes it, `/preset off` deletes it, and unknown names are rejected. Create, edit, delete, and activate presets from the `/orchestration` hub; all edits use the merge patch. |
| `verify_command`     | local/dev                | Add the `/verify` command, which runs the affected tests and the nearest package `typecheck` script and reports both without creating a checkpoint.                                                             |
| `council`            | local/dev                | Add the `council` tool and the `/council` command, which ask several models the same question in parallel and return each independent answer without voting. `context` optionally appends bounded diff/file/history snippets to every model prompt. Explicit only; they never run on their own. `/council` uses `council.models` as its model set and reconciles the answers when `council.synthesizer` is set. See [orchestration.md](../agent/orchestration.md). |
| `orchestration_keyword` | local/dev             | Recognize `ultrawork` or `ulw` as the first token of a prompt and arm a TaskRun (task-graph scheduler dispatch; no Goal reviewer judge and no completion audits) for the stripped instruction, injecting the plan-delegate-verify contract once as a synthetic step message rather than the system prompt. The run completes when the graph is all terminal and Core-verified; `/ulw pause|resume|clear` controls dispatch and an active run restarts paused. Without `task-graph`, the keyword falls back to a one-turn plain orchestration directive without a TaskRun. See [orchestration.md](../agent/orchestration.md). |
| `model_fallback`     | local/dev                | Switch to the next model in the configured `fallback` chain when a request keeps failing, then retry.                                                                                                          |
| `setup_command`      | local/dev                | Make `/setup` callable (when the flag is off it returns guidance on how to enable it). `/setup` previews a starter configuration from the models this installation can use and `/setup apply` (`/setup apply project` for the project document) merges it; tier refs are always concrete `provider/model` selections, `--pinned` is accepted for compatibility, and `--candidates` also writes candidate agent lists. It writes only the minimal tier mapping (`orchestration.tiers`) plus the flags the generated config needs (`agent_roster`, `presets`, `council`, `model_fallback`, `orchestration_keyword`, `verify_command`, `health_check`, `task_scheduler`, `task-graph`; `agent_workspaces` is never auto-enabled) and sets `"$schema": "https://opencode.ai/config.json"` for new documents. It no longer writes expanded `agents`, `presets`, `council`, or `tasks` blocks, and applies via the merge patch. |
| `health_check`       | local/dev                | Make `/check` callable (when the flag is off it returns guidance on how to enable it). Resolves every configured model reference (`orchestration.tiers`, `agents` `model` > non-empty `models[index]` > `tier`, presets, council, fallback, `orchestration.tasks.<name>.model` / `.tier`) and also reports missing prerequisite flags (with an enable hint), tier resolution (`@small → provider/model` or `unresolved tier`), malformed candidate refs as problems rather than skipping them, `model` + `models` conflicts when both fields remain in an entry, invalid preset/task agent references, and isolation vs `agent_workspaces` mismatches. Status lines use `where = value: status`, the summary is `N references, M problems, K hints`, and every problem includes a `Fix:` suggestion. `--live` sends one minimal request per usable model (15s timeout, 10-minute dedupe cache), and `--live --probe tools` requires a real `health_probe` tool call instead of text. |
| `spec_command`       | local/dev                | Add `/spec`, a short structured interview that writes `SPEC.md` with Goal, Non-goals, Requirements, Acceptance and Open questions.                                                                        |
| `lsp_tool`           | local/dev                | Add the `lsp` tool, which starts the language server configured for a file's extension and returns its diagnostics.                                                                                        |
| `ast_tool`           | local/dev                | Add the `ast` tool, which runs a structural ast-grep search when the ast-grep binary is installed.                                                                                                          |
| `hash_anchors`       | local/dev                | Make `read` emit per-line hashes by default and let `edit`/`write`/`patch` verify them, so a stale edit is refused instead of applied.                                                                     |
| `lsp_after_edit`     | local/dev                | Attach language-server diagnostics to `edit`/`write`/`patch` results, starting the server if needed. Warm servers are used either way; this flag allows a cold start.                                       |

## Orchestration, setup, and runtime flags

Orchestration-related flags (`setup_command`, `health_check`, `verify_command`, `council`,
`presets`, `agent_roster`, `model_fallback`, `orchestration_keyword`, `task_scheduler`,
`task-graph`) are experimental/fork-only and default off in releases; `agent_workspaces`
is opt-in only and must be named explicitly in every build. Commands and hooks check flags
at execution time, so enabling a flag via config or `/setup apply` takes effect on the next
use without a restart, except that `agent_roster`'s built-in roster registration and
`task_scheduler`'s scheduler registration are fixed when plugins are constructed; enabling
either of those for the first time may require a restart (`/setup apply` reports this).
`/setup` and `/check` are always callable; when their flag (`setup_command` / `health_check`)
is off they return guidance on how to enable it.

The minimal starter config is `orchestration.tiers: { small?, medium?, strong? }`, where
each value is a `ConfigModel.Selection` (`provider/model[#variant]` or an explicit
`{ providerID, model, variant? }` object). `/setup` writes only this tier mapping plus the
flags its generated config needs (`agent_roster`, `presets`, `council`, `model_fallback`,
`orchestration_keyword`, `verify_command`, `health_check`, `task_scheduler`, `task-graph`;
`agent_workspaces` is never auto-enabled because it is opt-in only), and sets
`"$schema": "https://opencode.ai/config.json"` for new documents. `/setup apply` and
`/setup apply project` apply through the merge patch rather than replacing whole
`presets` / `orchestration` / `council` blocks. In the TUI, `/orchestration` (aliases
`/roster`, `/router`, `/model-router`) is the orchestration hub: its sections cover
Overview (3-tier mapping/resolved models, active preset, flags, config paths, a hint to run
`/check`, and a Configure models wizard), Agents (resolved model + resolution reason; edit tier, hard
pin, candidate `models`, `selection`; clear via `null`), Presets (create/edit/delete and
activate persistently), Tasks (built-in/custom profiles and scheduler), and Council &
Fallback. Every edit uses the merge patch endpoint.

The top-level `preset` config key stores the active preset name persistently:
`/preset <name>` writes it, `/preset off` deletes it, and unknown names are rejected.
`presets.<name>.<agent>` accepts `{ model?, tier? }`, and a concrete `model` wins inside
a choice. `fallback` is replaced when set and cleared with `null`. The agent resolution
precedence is: call/session override (`pinned`) → active preset → agent `model` hard pin
→ agent candidate `models` (`ordered` default or `primary`) → agent `tier` → cheap-role
default (`explore`, `librarian`, `observer` = `small` when `agent_roster` is on) → tier
resolution (`orchestration.tiers` first, then the existing provider heuristic, else keep
the current model) → session model. The active preset therefore wins over an agent's
`model` hard pin.

Config updates (`experimental.config.update`) are merge patches: objects merge
recursively; `null` deletes a field, entry, or block; arrays and scalars replace;
`agents.<id>: null` deletes that agent; empty objects left by deletion are pruned; the
legacy single-`model` agent patch behavior is preserved; and `$schema` can be set in a
patch. `/setup`, `/roster`, and the hub all use this merge patch.

Experimental orchestration endpoints are exposed under OpenAPI identifiers
`experimental.orchestration.get` (`GET /api/experimental/orchestration`, returning a state
snapshot with resolved model + resolution source per agent, tier resolution, active
preset, presets, tasks/scheduler, fallback/council, relevant flags, and config paths) and
`experimental.orchestration.plan` (`POST /api/experimental/orchestration/plan`, accepting
chosen small/medium/strong refs and returning the setup patch preview and
diagnostics; the TUI applies it via the existing config update endpoint). SDK callers
use `client.experimental.orchestration.*`. See
[orchestration.md](../agent/orchestration.md) for the config reference and
troubleshooting.

## Task scheduler

`task_scheduler` is a Theia Code-only (`forkOnly`) flag, so it defaults on in local
and dev builds and off in release builds like the other non-opt-in flags. It has no
effect without `task-graph`, and it only activates for an active TaskRun
(temporary `/ulw`, command or leading keyword) or a legacy Goal marked
`orchestration: true` (for example `/divide`). An ordinary `/goal` does not start
it, even when a task graph exists; ordinary prompts keep model-owned task
statuses and unchanged behavior.

When enabled, Core caches the latest task graph incrementally (invalidated by
`taskwrite`, compaction, revert, and cancelled inbox items) instead of replaying
the full transcript every tick, and merges it with durable scheduler
state stored per session in the scheduler plugin's KV storage under `scheduler:<sessionID>`,
preserving attempt counts, results, last failures, verification records, workspace
metadata, and runtime metadata and recovering malformed state from the graph. Core is
the completion authority: a model-declared `done` is not trusted unless scheduler-owned
verification passed or was skipped.

The scheduler is configured under `orchestration.scheduler` (snake_case, all optional):
`max_concurrent` 3, `max_per_provider` 2, `task_timeout_minutes` 10, `max_attempts` 3,
`verification` `"task"`, `max_parallel_verifications` 1,
`allow_parallel_without_paths` true, `isolation` `"none"`,
`workspace_ttl_minutes` 60, `keep_failed_workspaces` true, plus optional
`workspace_root` (default `<data>/task-workspace`, must be outside the repository),
`workspace_setup` (up to 8 commands of 500 characters each, 120s timeout per command),
`max_cost_per_task`, and `max_tokens_per_task`. `orchestration.tasks` defines named
profiles with `agent`, `tier`, `model`, optional numeric `rank`, and `verify`. Built-in
defaults exist even when `orchestration.tasks` is omitted: `research` (`explore`, `small`),
`implement` (`general`, `medium`, verify `task`), `review` (`reviewer`, `strong`, verify
`typecheck`), and `docs` (`general`, `small`, verify `off`). Setting
`orchestration.tasks.<name>` merges fields onto those defaults (explicitly set fields override,
omitted fields inherit, custom names add profiles), and `null` deletes a field or profile;
omitted `verify` falls back to scheduler `verification` (default `task`). Optional
numeric `rank` on agents/profiles enforces the nested-subagent ceiling: a root session
is unrestricted, while any subagent session may only spawn or switch to a child with an
equal or lower effective rank. Values default from `tier` when omitted
(`small`=0, `medium`=1, `strong`=2); precedence is task profile rank > effective tier
(task/profile/agent tier) > agent rank > inherited caller rank when the child uses the
parent model > unknown. Unknown rank/model requires configuring rank or inheriting the
parent model, and explicit model overrides for subagent callers are limited to the
target agent's configured model/candidates or the parent model. The ceiling is
independent of `experimental.subagent_depth` (default 2; 0 disables subagents, 1 allows
direct subagents without nesting, 2 allows grandchildren, higher allows deeper
nesting) and applies across subagent, Code Mode `agent()`, scheduler task spawn,
automation, and cross-session creation; the external opencode-model-router plugin is
not involved. Tiers resolve to the configured `orchestration.tiers[tier]` selection
first; if unset or its model is unavailable/disabled they fall back to the provider
heuristic for the agent or parent model (family preference then cost), and if still
unresolved the current model is left unchanged. The full agent request precedence is
call/session override (`pinned`) > active preset > agent `model` hard pin > agent
candidates > agent `tier` > cheap-role default (`explore` / `librarian` / `observer` =
`small`) > tier resolution > session model. Task fields (including
`isolation`, `merge`, and `modelReason`) override the selected profile, which
overrides agent and scheduler defaults; tiers resolve against the provider of the
agent or parent model. Agents with candidate `models` resolve through `ModelSelection`:
an agent `model` pin wins, explicit task/profile models must be configured candidates,
`ordered` picks the first usable candidate, and `primary` without an explicit candidate
uses the same ordered default. Invalid/unavailable candidates block preflight with the
candidate list and reasons (`maxAttempts: 0`, spawn failure). Execution metadata keeps
`profile` / `selection` / `modelReason` / `fallbackFrom` alongside agent/model/provider;
transient retries rotate candidates then the global `fallback` chain, while verification
failures retry the same model/workspace and provider limits/workspace isolation are
unchanged. Ready tasks respect higher `priority`, serialize conflicting `paths`, and
respect the concurrent and per-provider limits. Isolated tasks may parallelize
overlapping paths; shared-vs-isolated path conflicts still serialize, and tasks without
`paths` keep the `allow_parallel_without_paths` rule.

### Task workspace isolation

Task isolation requires the opt-in `agent_workspaces` flag when any task resolves to a
non-shared mode. When the flag is off, such tasks are blocked with a reason instead of
falling back to the shared tree. The default `orchestration.scheduler.isolation` is
`"none"` (shared), so existing shared execution works without the flag.

A task's `isolation` (`share`, `worktree`, `jj`, `auto`) wins over the scheduler default;
omitted uses the scheduler setting, and `"none"` maps to `share`. `auto` detects the
repository: jj (including colocated jj + git) uses a `jj-workspace`, and git uses a
`git-worktree`. Explicit `worktree` in jj or `jj` in git fails as an unsupported preflight;
Mercurial and non-Git/jj directories are rejected; Mercurial support for task workspaces is a permanent non-goal and will not be added (existing VCS dock and core VCS provider Mercurial behavior is unchanged). Workspaces get deterministic,
traversal-safe names (bounded slug + 8-character task digest, collision suffixes),
`task/<name>` branches/bookmarks, metadata under
`<root>/.opencode-task-workspaces/<name>.json`, and repository-scoped locks for
create/finalize/integrate/remove. `workspace_setup` commands run sequentially only when
creating a workspace; failures roll back the workspace, branch/bookmark, and metadata.

Isolated children are pinned and moved into their workspace before the prompt is sent.
Execution or verification retries reuse the same workspace; a missing workspace before
retry is cleaned and recreated. Dependent workspaces start from the target state at
creation, so a task created after a predecessor's automatic integration includes it.
After success the workspace is finalized (Git commits changes with a built-in author,
or keeps the base revision when clean; jj describes/sets `task/<name>` only for a
non-empty change and keeps the base revision when empty) and verified inside the
workspace. `merge` defaults to `manual`: the workspace stays `verified`, the task stays
active, the parent is notified once with path/branch/bookmark/change/result revision,
and a later tick marks the task done once external integration is detected. `merge:
"auto"` merges the Git branch or rebases the jj change onto target `@` locally (no
fetch/push). A dirty target returns `target-dirty` without touching it and retries on
later ticks without respawning the task; in colocated jj any non-empty target `@` is
treated as target-dirty. Conflicts restore the target, record `conflict` with
`conflictFiles`, block the task immediately, and keep the workspace for inspection.
Successful integration marks the workspace `integrated` and removes it (`removed`);
failed workspaces are kept when `keep_failed_workspaces` is true, TTL cleanup removes
expired failed blocked workspaces after `workspace_ttl_minutes`, and recovery removes
owned orphans only. Goal completion waits while any task workspace is not `integrated`
or `removed`.

The read-only `opencode.scheduler` RPC (`get` and `changed`) is registered only while the
scheduler plugin is active. The Task graph details pane shows declared `Agent` / `Model`
/ `Profile` / `Tier` metadata when no execution exists, an Execution section (`Agent`,
`Model`, `Provider`, `Profile`, `Selection`, `Model reason`, `Fallback from`) from the
latest execution, plus declared `Isolation` / `Merge` / `Bookmark` / `Change` metadata
and a Workspace section with state/kind, branch/bookmark/change, bounded path, reason,
conflict-files summary, and integration status; it hides gracefully when state is
unavailable. Scheduler metrics record optional `profile` / `selection` / `fallbackFrom`
/ `modelReason` on task events and add `workspace` events (`created`, `finalized`,
`integrated`, `conflict`, `target-dirty`, `removed`, `cleanup-failed`, `orphan-removed`,
`setup-failed`) with optional kind, task ID, ok, ms, and reason. Summary output adds
`selection:` counts (`primary` / `ordered` / `explicit` / `fallback` / `tier` /
`unknown`) and an `agent/models:` breakdown (status counts, tokens, cost, median/p90,
first 10 entries), alongside per-action counts, ok/failed results, success rate, and
median/p90 duration in `=== 5. Scheduler ===` of `cd packages/core && bun run metrics`
(use `--scheduler <path>` to read a specific file; `OPENCODE_TEST_HOME` suppresses writes
and `OPENCODE_METRICS_DIR` overrides the directory).

Verification resolves task `verify` > profile `verify` > scheduler `verification`:
`off`, `typecheck`, `task` (affected tests and nearest package `typecheck`), or
`integration` (deferred goal-level verification after tasks settle). With
`verify_command` off, verification is recorded as `skipped` and success marks the task
`done`. Failed verification, transient failure, timeout, execution failure, spawn
failure, deterministic workspace preflight errors, transient setup failures, or
exceeding a cost/token cap counts as an attempt failure and retries or blocks under
`max_attempts` (deterministic preflight errors block immediately). Transient retries
advance through the configured `fallback` chain; unlike the session fallback chain,
this scheduler path is not gated by `model_fallback`.

For `/divide` and legacy orchestrated goals, the goal judge is skipped when scheduler
state can decide wait or completion (no LLM call), including `scheduler-workspace`
while an un-integrated workspace remains, and falls back to the reviewer judge for
ambiguous or empty graphs. Creating a `/divide` goal or `/goal clear` clears its
scheduler state. A `/ulw` TaskRun has no judge: it completes when the graph is all
terminal and Core-verified, and `/ulw clear` clears its state. An ordinary `/goal`
never enters this path. Scheduler metrics are recorded as JSONL and shown in
`=== 5. Scheduler ===` of `cd packages/core && bun run metrics` (use `--scheduler <path>`
to read a specific file; `OPENCODE_TEST_HOME` suppresses writes and `OPENCODE_METRICS_DIR`
overrides the directory).

Limits: task workspaces are local-only (no fetch/push/remote sync), have no special
Git LFS or submodule handling (the underlying VCS behavior applies), and Mercurial is
unsupported for task workspaces as a permanent non-goal; colocated jj treats any non-empty target `@` as target-dirty. `workspace_setup`
is capped at 8 commands of 500 characters. Startup recovery scans KV entries in one
pass, integration verification is goal-level and runs after all tasks settle (failure
wakes the goal rather than retrying a task, and may rerun on a later tick until passed
or skipped), and workspace/scheduler behavior is covered by unit, tick/plugin, and TUI
tests rather than a live subagent E2E sandbox run.

## Shell read-only fast path

With `shell_readonly` enabled, a shell command the portable scanner proves read-only
does not ask under the default `ask` policy. The allowlist covers single commands such
as `ls`, `pwd`, `cat`, `head`, `tail`, `wc`, `stat`, `grep`, and `rg`; `find` without
`-delete`, `-exec`, or the other write flags; read subcommands of `git`; and pipelines
whose every command passes. Output redirection, wrappers such as `bash -c`, `env`,
`sudo`, and `xargs`, and commands whose word is a path are never read-only. A command
whose operand is an absolute, home-relative, or parent-relative path (such as
`cat /etc/passwd`, `ls ~`, or `grep x ../other/file`) still asks, matching the `read`
tool. Runtime expansion and options that write, including git's abbreviated long
options, also keep the ask.

An explicit permission rule for the command always wins: a matching `ask` still asks,
a matching `deny` still denies, and an `allow` keeps working. Configured rules for
other resources of the same action do not disable the fast path for this one.

## Prompt trim

With `prompt_trim` enabled, the model request drops the content of old tool results
before it is sent. At or above half the model window it keeps the newest 20 tool result
messages; at or above four fifths it keeps the newest 10. That count is per message, so
a multi-part result counts once. Older results stay in place as a single text notice
saying the result was removed, instead of being deleted, so every tool call still has
its result, message indices stay stable, and the pairing the provider expects is
preserved. Non-tool messages are untouched. Results from the newest assistant step are
never replaced, because the model is about to reason over them, even if that step has
more results than the keep count.

The fill is estimated from the untrimmed request messages with the same estimator
compaction uses, never from provider usage, so the decision is stable and monotonic
between compactions. The trim is applied only to the request, never to stored session
history, and it does not call the summarizer. The prefix therefore changes only when a
threshold is crossed as history grows; it never oscillates, because the decision does
not read the trimmed size.

Hosted tool results (`providerExecuted` / `executed: true`) live inline on assistant
messages and are never trimmed.

## Opt-in only

`todo`, `test_loop`, `agent_workspaces`, `integration_review`, `codemode_wait`,
`env_secrets`, `model_speeds`, and `idle_compaction` are opt-in only.
They ignore `OPENCODE_FLAGS=all` and `experimental.all_flags`, and they ignore the
local/dev default. Enable one with `OPENCODE_FLAGS=<key>` or
`experimental.<key>: true` in every build, including local and dev.

The TUI asks for confirmation before enabling an opt-in-only flag from the flags
dialog, because the behavior is opt-in by design rather than merely unfinished.
`agent_workspaces` is also the gate for task workspace isolation in `task_scheduler`:
non-shared `isolation` requests are blocked while it is off, while the default config
isolation `"none"` keeps scheduler tasks in the shared tree. `/setup` leaves
`agent_workspaces` off unless isolation is explicitly chosen.

## Local-only

`opencode_api` is local-only. The resolver forces it off outside local and dev
channels, whatever `OPENCODE_FLAGS` or config say, so release builds never expose the
in-process API bridge. Inside local and dev builds it follows the normal precedence.

## Client-reported flags

`full_codemode`, `sqlite_fts`, `mcp_apps`, `env_secrets`, `sidebar_multi_select`,
and `no_project` are in the `ui` set. The server reports their resolved state at
`GET /api/experimental/flag` so clients can adapt their UI — hide a Code Mode
surface, show the session search entry point, or gate desktop-only affordances —
without guessing the channel. Reporting does not change resolution.

## Enabling a flag

In the TUI, open `/flags` or Settings → Features → Experimental flags. The dialog
lists every resolved flag with its on/off state and `source`, and writes
`experimental.<key>` to the global config when you toggle one. `/flags` is always
available, including on release builds.

From the environment, name the flags explicitly:

```sh
OPENCODE_FLAGS=task-graph,budget_guard opencode
```

Prefix an entry with `-` to turn it off, and combine it with the wildcard:

```sh
OPENCODE_FLAGS=all,-media_blob opencode
```

From config, set the experimental key. Keys are the registry keys verbatim, and
`task-graph` keeps its hyphen in JSON:

```json
{
  "experimental": {
    "task-graph": true,
    "budget_guard": true
  }
}
```

Per-flag config beats `all_flags`, so a document can enable everything except one
flag by setting `all_flags: true` and that flag to `false`.

## Related experimental settings

`packages/schema/src/config/experimental.ts` also holds settings that are not flags:

- `image_generate` / `video_generate` — enable the matching generate tool (with an
  optional default model) while a connected provider offers that modality.
- `part_rows` — write each assistant part as its own `session_part` row (default on).
- `subagent_depth` — maximum subagent nesting depth (default 2). `0` disables subagents
  entirely, `1` allows direct subagents without nesting, `2` allows grandchildren, and
  higher values allow deeper nesting. Adjustable from the TUI at Settings → Features →
  Subagent nesting depth.
- `budget` — per-session token and cost budgets, enforced by `budget_guard`.
- `location_idle_timeout` — how long a location may sit idle before its services
  unload (default `"60 minutes"`, or `false` to never unload).
- `all_flags` — the config equivalent of `OPENCODE_FLAGS=all`.

### Budget guard settings

`/budget_guard` in the TUI opens an editor with separate **Project** and **Global**
sections for the `budget_guard` flag and the `experimental.budget.session` /
`experimental.budget.fanout` values. Both scopes can be edited in one dialog; only
the sections you change are written. **Project** updates the nearest project config
document (creating `theiacode.jsonc` in the location directory when the project has
none) and **Global** updates the highest-precedence global document. Both targets
preserve unrelated JSONC content, and config reloads apply to the next model step.

The project dashboard shows a `BUDGET GUARD` card with token and cost bars for the
current session. It follows the project selected in the dashboard (All projects uses
the current folder's project budget). When both scopes define limits, the project
budget is shown first and the global budget is marked as overridden by the project.

`session.cost_microcents` is in microcents of a US dollar (1 USD = 100,000,000).
The dialog accepts the cost in dollars.

`portable_shell_scanner`, `codemode_vm`, and `policies` are deprecated: the shell
scanner is always on, Code Mode always runs on the VM, and policies are configured at
the top level.

## See also

- [task-graph.md](task-graph.md) — the task graph, `/divide` and `/ulw`, and the Core task scheduler, gated by `task-graph` and `task_scheduler`.
- [orchestration.md](../agent/orchestration.md) — `orchestration.scheduler`, task profiles, verification modes, and JSON config tips.
- [development.md](../development/development.md) — building, running, and verifying a development
  checkout where flags default on.
- [README.md](../README.md) — the documentation index.

Flags are temporary by design. When a feature ships, delete its registry entry, its
`optInOnly` / `localOnly` membership, and the `Flag.enabled` checks that read it.
