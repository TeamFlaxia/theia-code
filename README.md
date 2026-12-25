# Theia Code

English | [日本語](README.ja.md)

A focused fork of [opencode](https://github.com/anomalyco/opencode) for developers who want a coding agent that understands the codebase, respects a budget, verifies its own work, and can coordinate larger parallel tasks.

> Theia Code (the `theia-code` project) is an independent fork and is not affiliated with Anomaly Innovations. OpenCode is a trademark of Anomaly Innovations, Inc. The fork keeps the upstream runtime and the `@opencode/*` package namespace so that upstream changes can be merged continuously. The command is `theiacode`; `opencode` remains a compatible alias. It currently tracks upstream v2.6.3.

## Status

Early development. Theia Code tracks upstream opencode v2. The TUI is the primary client, and the experimental Rune desktop app in `packages/desktop` runs from source or from the release artifacts built by `release-tag.yml`. The TUI defaults to Japanese; switch language in **Settings → Language**.

| Branch            | Purpose                                                                            |
| ----------------- | ---------------------------------------------------------------------------------- |
| `main`            | Theia Code development. Fork features land here.                                   |
| `upstream`        | Clean mirror of upstream `anomalyco/opencode` `dev`. Do not commit fork work here. |
| `origin/upstream` | Upstream `dev`, fetched for synchronization.                                       |

## Features

The TUI enables its active experiments by default. Turn each one on or off in **Settings → Features**, or from the Experiments dialog.

| Feature | What it does | Docs |
| --- | --- | --- |
| Version control dock | Shows jj, Git, or Mercurial status beside the tab bar and opens the built-in version control view. Review diffs, manage bookmarks/branches, describe or split jj changes, and stage, commit, fetch, pull, or push Git changes without leaving the TUI. `lazyjj`, `jjui`, and `lazygit` remain optional. Experiment: `vcs-dock`. | [docs/features/vcs-dock.md](docs/features/vcs-dock.md) |
| Task graph | Shows declared tasks, dependencies, and live execution for orchestration runs. The unified command is `/ulw <instruction>` (Goal + TaskRun + Core task scheduler; `--task-only` runs only the task graph; optional `--reviewer` / `--security` completion audits). `/goal <objective>` is the Goal-only continuation loop; `/divide` is a compatibility alias for `/ulw`. `/ulw pause\|resume\|clear` and `/goal pause\|resume\|clear` control the whole session orchestration. TUI dock experiment: `task-graph-dock`; server feature flag: `task-graph`. In a jj repository, tasks can carry a bookmark and change. | [docs/features/task-graph.md](docs/features/task-graph.md) |
| File manager | Read-only browser and preview for the current session location. Open it with `<leader>f` or `/files`. | — |
| TUI tools | Lets the agent open a terminal in the running TUI (requires server support). Experiment: `client-mcp`. | — |
| Project dashboard | Full-pane dashboard dock alongside the TASKS / VCS / FILES docks. Summarizes usage, activity, top models, token usage, budgets, and recent sessions, scoped to all projects or one project. Open it with `/dashboard` (`/stats` alias), `<leader>d`, or the Dashboard launcher; `esc` returns to chat. Experiment: `project-dashboard`. | [docs/features/project-dashboard.md](docs/features/project-dashboard.md) |
| Desktop (experimental) | Native Rune desktop client in `packages/desktop` (`bun run dev:desktop`). Includes Theia Code identity, Japanese default, channel-aware `theiacode` service discovery, `/orchestration` editing (tiers, candidates, presets, council, fallback, task profiles), Settings › Theia Code Flags, and read-only Project Dashboard, Task graph, and Version control plugins. | [docs/features/desktop.md](docs/features/desktop.md) |

The TUI's `new-designs` experiment has graduated: the redesigned dialogs, pickers, and footers are always enabled. The former `todo` / `todowrite` tool was removed; TUI still renders historical `todowrite` messages in old sessions. The leading `ulw` / `ultrawork` prompt-keyword trigger and the `task_scheduler` flag were removed; the Core scheduler is active whenever `task-graph` is enabled. The former `prompt_spotlight`, `diagnostics`, `read_dedup`, `verify_command`, `health_check`, `setup_command`, `presets`, and `model_fallback` flags have graduated and are now unconditional (their features remain). `test_loop` / `runaffectedtests` and `session_rewind` / the rewind route were removed, and `integration_review` was merged into `agent_workspaces` (its workspace-review tool now runs under `agent_workspaces`). `agent_roster` remains experimental and `council` is retained as an experimental flag.

Model selection is explicit and role-based. Agents are defined in JSON `agents`; `orchestration.tiers` maps `small`, `medium`, and `strong`; agents can list ordered candidate models (`models` with `selection: "ordered" | "primary"`) and variants such as `provider/model#high`. `explore` and `librarian` are always available read-only research specialists; reuse the same child session for follow-up work. The opt-in `orchestration_agents` flag replaces `build` with the **Conductor** profile (no direct file edits; owns the task graph and delegates work) and `plan` with **Planner** (read-only execution-ready task graph handoff). Read-only shell commands proven by the portable scanner skip the default ask (including the Conductor's wildcard shell ask when `shell_readonly` is enabled); mutating commands still ask, and explicit allow, ask, and deny rules and resource-specific rules win. `edit`, `write`, and `patch` are denied for the Conductor. The opt-in `auto_allow` flag converts ask decisions to allow while explicit deny rules always win; it is off by default in every build and enabled with `OPENCODE_FLAGS=auto_allow` or `experimental.auto_allow: true`. `reviewer`, `security`, and `designer` are always-registered subagent-only built-ins (not primary-selectable and not gated by `agent_roster`); the built-in `/review [target]` runs `reviewer` and `/security [target]` runs `security` as subagent children. Experimental `agent_roster` adds only `observer` and `translator` (plus cheap-role `small` defaults, the delegation policy, and candidate-prompt injection); experimental `council` / `/council` is retained. The built-in TUI `/commit [--all] [--amend] [--signoff] [--message <text>] [--push]` previews and confirms before committing (staged-only by default, push only with explicit `--push`). Presets (`/preset`), the `fallback` chain, `/verify`, `/setup`, and `/check` are now unconditional. `/setup` previews by default (`/setup apply [--global|--project]`, `--candidates`, per-tier/role/task/council/fallback options); it preserves existing tiers, agents, tasks, council, fallback, and presets unless `--overwrite` is given, auto-generates council only with at least two distinct available models, and enables the starter flags `agent_roster`, `council`, `completion_review`, `task-graph`, and `orchestration_agents` (never `agent_workspaces`; graduated flags are absent). `/spec` remains experimental. See [docs/features/feature-flags.md](docs/features/feature-flags.md).

Fork-specific work also includes the Japanese interface, fork-aware update checks for standalone installs, and the experimental Rune desktop client.

## Install

Prebuilt CLI binaries are published on the [releases page](https://github.com/TeamFlaxia/theia-code/releases). Download `opencode-<version>-<target>.tar.gz` for Linux or `.zip` for macOS and Windows, verify it against `SHA256SUMS.txt`, and put `theiacode` on your `PATH` (`opencode` remains available as a compatible alias).

Configuration lives in `~/.config/opencode`; on first start, a legacy `~/.config/theiacode` configuration is merged into it once.

A curl-installed build checks this fork's GitHub releases on `theiacode upgrade`. The default update policy only notifies; set `"update": "auto"` in the global configuration to install automatically. npm, pnpm, Bun, Yarn, and Vite+ installs read the `@theiacode/cli` dist-tags from npm; Homebrew and WinGet use the upstream update service.

To run from source, install Bun 1.4.4 (pinned in `.bun-version`):

```bash
curl -fsSL https://bun.sh/install | bash -s "bun-v1.4.4"
bun install
bun run dev
```

## Development

```bash
bun run dev            # V2 CLI and TUI against the local build
bun run dev:live       # development TUI against the installed theiacode service
bun run dev:desktop    # experimental Rune desktop app from packages/desktop (needs Rust)
bun run check          # lint + typecheck
```

`dev:live` discovers the elected background server and injects its local credential. Pass a directory after the script to start there:

```bash
bun run dev:live /path/to/project
```

Tests run from the package that owns them, never from the repository root:

```bash
cd packages/core
bun run test
bun typecheck
```

`bun run test:fast` runs test files in parallel with `--parallel=4 --no-isolate` for local iteration; `bun run test:affected` runs affected packages. CI runs affected tests with `bun turbo test --affected --concurrency=2 -- --parallel=2 --no-isolate`. The root `test` script intentionally exits 1.

Repository layout:

| Path                | Role                                                    |
| ------------------- | ------------------------------------------------------- |
| `packages/schema`   | Shared schemas, durable events, and configuration types |
| `packages/core`     | Domain logic, persistence, tools, and session execution |
| `packages/protocol` | Public HTTP API definitions                             |
| `packages/server`   | HTTP server and runtime composition                     |
| `packages/client`   | Generated client and SDK-facing types                   |
| `packages/cli`      | CLI, service lifecycle, and ACP                         |
| `packages/tui`      | Terminal UI (primary client)                            |
| `packages/desktop`  | Experimental Rune desktop client (Cargo workspace)      |
| `packages/plugin`   | Server and TUI plugin APIs                              |
| `docs/`             | Fork design notes and operations guides                 |

See [docs/development/development.md](docs/development/development.md) for setup, CI, releases, and where to add features.

## Working on the fork

Branch from `main` with a short hyphenated name of at most three words:

```bash
git switch main
git switch -c code-index
```

Use conventional commit and PR titles such as `feat(core): add symbol index` or `docs: update roadmap`. Do not use type prefixes in branch names.

New behavior starts experimental:

- configuration under `experimental.*`
- HTTP under `/api/experimental/...` with `experimental.<group>.<method>` identifiers
- SDK methods as `client.experimental.<group>.<method>`
- plugin hooks named `experimental.*`

Follow the dependency direction `Schema` → `Core` / `Protocol` → `Server`. Client code may depend on `Schema` and `Protocol`, but never on `Core` or `Server`. After changing the public Protocol or Server `HttpApi`, run `bun run generate` from `packages/client`; do not edit generated files by hand. Rust regeneration requires `rustfmt`.

This fork does not use Changesets. Do not add `.changeset` files.

## Keeping up with upstream

Run the sync helper from a clean `main`:

```bash
bun run sync:upstream --tag v2.6.3   # sync up to a stable release
bun run sync:upstream                # sync up to upstream/dev
```

It fetches upstream, fast-forwards the local `upstream` mirror, merges into `main` through an `upstream-sync` branch, and stops on conflicts instead of guessing. Use `--continue` after resolving them, or `--push-mirror` to also publish the mirror to this fork's `upstream` branch. Keep fork features while adopting the upstream structure. See [docs/development/upstream-sync.md](docs/development/upstream-sync.md); never rewrite `upstream` or commit fork work to it.

## Releases

Push a tag to build the CLI for every supported target and publish a GitHub Release:

```bash
git switch main
git pull
git tag v2.6.3-theia.1
git push origin v2.6.3-theia.1
```

## Documentation

- [docs/README.md](docs/README.md) — documentation index
- [docs/agent/guide.md](docs/agent/guide.md) — practical guide to agents, models, and flags
- [docs/agent/orchestration.md](docs/agent/orchestration.md) — models, tiers, presets, council, fallback
- [docs/agent/roster.md](docs/agent/roster.md) — agent roster, permissions, model selection, delegation
- [docs/features/task-graph.md](docs/features/task-graph.md) — `/ulw`, `/goal`, task graph, scheduler, verification, workspaces
- [docs/features/feature-flags.md](docs/features/feature-flags.md) — every experimental flag and config field
- [docs/features/vcs-dock.md](docs/features/vcs-dock.md) — version control dock
- [docs/features/project-dashboard.md](docs/features/project-dashboard.md) — project dashboard
- [docs/features/desktop.md](docs/features/desktop.md) — experimental desktop client
- [docs/development/development.md](docs/development/development.md) — development, tests, TUI plugins, releases
- [docs/development/upstream-sync.md](docs/development/upstream-sync.md) — upstream sync workflow
