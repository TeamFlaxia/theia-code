# Theia Code

English | [日本語](README.ja.md)

A focused fork of [opencode](https://github.com/anomalyco/opencode) for developers who want the coding agent to understand the codebase, respect a budget, and verify its own work.

> Theia Code (the `theia-code` project) is an independent fork and is not affiliated with Anomaly Innovations. OpenCode is a trademark of Anomaly Innovations, Inc. The fork keeps the upstream runtime and the `@opencode/*` package namespace so that upstream changes can be merged continuously. The command is `theiacode`; `opencode` remains a compatible alias. It currently tracks upstream v2.6.3.

## Status

Early development. Theia Code tracks upstream opencode v2. The TUI is the primary client, and the experimental Rune desktop app in `packages/desktop` runs from source or from the release artifacts built by `release-tag.yml`. The TUI and desktop default to Japanese; switch to English in **Settings → Language**.

| Branch            | Purpose                                                                            |
| ----------------- | ---------------------------------------------------------------------------------- |
| `main`            | Theia Code development. Fork features land here.                                   |
| `upstream`        | Clean mirror of upstream `anomalyco/opencode` `dev`. Do not commit fork work here. |
| `origin/upstream` | Upstream `dev`, fetched for synchronization.                                       |

## Features

The version control dock, task graph, file manager, and project dashboard are built in this fork. TUI tools and New designs come from upstream; this fork surfaces them in Settings and enables them by default.

The TUI enables all of these features by default. Turn each one on or off in **Settings → Features**, or from the Experiments dialog.

| Feature              | What it does                                                                                                                                                                                                                                                                                          | Docs                                         |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------- |
| Version control dock | Shows jj, Git, or Mercurial status beside the tab bar and opens a built-in version control view. Review diffs, manage bookmarks/branches, describe or split jj changes, and stage, commit, fetch, pull, or push Git changes without leaving the TUI. `lazyjj`, `jjui`, and `lazygit` remain optional. | [docs/features/vcs-dock.md](docs/features/vcs-dock.md)         |
| Task graph           | Shows the agent's tasks, dependencies, and live execution as a chart. `/divide <instruction>` splits an instruction into a task graph and works through it in dependency order, running independent tasks in parallel through subagents; `/ulw <instruction>` (or the leading `ulw` / `ultrawork` keyword) runs a TaskRun only, without a Goal or completion audits. In a jj repository, tasks can carry a bookmark and change.   | [docs/features/task-graph.md](docs/features/task-graph.md)     |
| File manager         | Read-only browser and preview for the current session location. Open it with `<leader>f` or `/files`.                                                                                                                                                                                                 | —                                            |
| TUI tools            | Lets the agent open a terminal in the running TUI (requires server support).                                                                                                                                                                                                                          | —                                            |
| New designs          | Previews the redesigned TUI surfaces.                                                                                                                                                                                                                                                                 | —                                            |
| Project dashboard    | Adds a full-pane dashboard dock alongside the TASKS / VCS / FILES docks (not a top-level tab). It summarizes usage with an activity calendar, metrics, readable top-model names, a per-model token usage bar chart, and recent sessions, scoped to all projects by default (30-day range) or to one project via a picker opened with `⇆` or `p`. Open it with `/dashboard` (`/stats` alias), `<leader>d`, or the Dashboard launcher; `esc` returns to chat. | [docs/features/project-dashboard.md](docs/features/project-dashboard.md) |
| Desktop (experimental) | Native Rune desktop client restored from upstream in `packages/desktop` (Cargo workspace; `bun run dev:desktop`). Theia Code identity, Japanese default with a complete 787-key Japanese catalog, channel-aware `theiacode` service discovery, full `/orchestration` editing (tiers, candidates, presets, council, fallback, task profiles), Settings › Theia Code Flags, and read-only Project Dashboard, Task graph, and Version control plugins; connects to the same `theiacode` server. `release-tag.yml` builds Linux/macOS/Windows desktop artifacts with optional signing and publishes auto-update manifests to the `desktop-update` release feed. | [docs/features/desktop.md](docs/features/desktop.md) |

Model selection is explicit and role-based. Agents are defined in the JSON `agents` config; `orchestration.tiers` maps `small`, `medium`, and `strong` models; agents can also list ordered candidate models (`models` with `selection: "ordered" | "primary"`) and per-role variants such as `provider/model#high`. `explore` and `librarian` are built in by default; the `agent_roster` flag adds five specialist roles (`reviewer`, `security`, `designer`, `observer`, and `translator`), extends the delegation policy, and gives read-heavy roles the `small` tier by default. Experimental flags add a per-call `subagent` model override, model-family system prompts (GPT, Claude, GLM, Kimi, DeepSeek, and others), `council` and `/council`, a `fallback` chain, `presets` with `/preset`, `/ulw` and the leading `ulw` / `ultrawork` keyword (TaskRun only), `/divide` and `/goal`, `/setup` and `/check`, and the `/orchestration` hub (aliases `/roster`, `/router`, `/model-router`) for inspecting and editing resolved models, tiers, candidates, presets, tasks, councils, and fallbacks. Task-type automatic routing is not used. The `verify_command` flag adds `/verify`, and the dashboard shows per-agent steps, tokens, and cost under AGENTS. See [docs/agent/guide.md](docs/agent/guide.md), [docs/agent/orchestration.md](docs/agent/orchestration.md), and [docs/agent/roster.md](docs/agent/roster.md).

Fork-specific work also includes the Japanese interface, fork-aware update checks for standalone installs, and the restored experimental Rune desktop client (desktop artifacts in `release-tag.yml`, optional macOS/Windows signing, and GitHub Releases `desktop-update` auto-update manifests).

## Install

Prebuilt CLI binaries are published on the [releases page](https://github.com/TeamFlaxia/theia-code/releases). Download `opencode-<version>-<target>.tar.gz` for Linux or `.zip` for macOS and Windows, verify it against `SHA256SUMS.txt`, and put `theiacode` on your `PATH` (the `opencode` command remains available as a compatible alias).

Configuration lives in `~/.config/opencode`; on first start, a legacy `~/.config/theiacode` configuration is merged into it once.

A curl-installed build (`~/.opencode/bin/opencode`) checks this fork's GitHub releases on `theiacode upgrade`. The default update policy only notifies; set `"update": "auto"` in the global configuration to install automatically. npm, pnpm, Bun, Yarn, and Vite+ installs read the `@theiacode/cli` dist-tags from npm; Homebrew and WinGet continue to use the upstream update service.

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

`bun run test:fast` runs test files in parallel with `--parallel=4 --no-isolate` for local iteration; `bun run test:affected` from the repository root runs affected packages with the same runner parallelism. CI runs affected tests with `bun turbo test --affected --concurrency=2 -- --parallel=2 --no-isolate` (turbo concurrency 2, two test workers per package). The root `test` script intentionally exits 1; run tests from a package directory.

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

See [docs/development/development.md](docs/development/development.md) for setup details, the upstream sync workflow, CI, releases, and where to add features.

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

Follow the dependency direction `Schema` → `Core` / `Protocol` → `Server`. Client code may depend on `Schema` and `Protocol`, but never on `Core` or `Server`. After changing the public Protocol or Server `HttpApi`, run `bun run generate` from `packages/client`; do not edit generated files by hand.

This fork does not use Changesets. Do not add `.changeset` files.

## Keeping up with upstream

Run the sync helper from a clean `main`:

```bash
bun run sync:upstream --tag v2.6.3   # sync up to a stable release
bun run sync:upstream                # sync up to upstream/dev
```

It fetches upstream, fast-forwards the local `upstream` mirror, merges into `main` through an `upstream-sync` branch, and stops on conflicts instead of guessing. Use `--continue` after resolving them, or `--push-mirror` to also publish the mirror to this fork's `upstream` branch. Resolve conflicts in favor of this fork's features while keeping the upstream structure. See [docs/development/upstream-sync.md](docs/development/upstream-sync.md); never rewrite `upstream` or commit fork work to it.

## Releases

Push a tag to build the CLI for every supported target and publish a GitHub Release:

```bash
git switch main
git pull
git tag v2.6.3-theia.1
git push origin v2.6.3-theia.1
```

Fork tags use the upstream semver core plus `-theia.N`; `N` restarts at 1 for each upstream base version. Tags must look like `v<major>.<minor>.<patch>[-prerelease]`, and the tagged commit must be an ancestor of `main`. Tags containing `-` are published as prereleases. The release workflow builds 12 CLI targets plus desktop artifacts for Linux, macOS, and Windows (x64 and arm64), packages Linux archives as `tar.gz` and macOS/Windows archives as `zip`, publishes the GitHub Release with `SHA256SUMS.txt` and desktop artifacts, generates the `rune-update` schema 1 manifest, copies it to the rolling prerelease `desktop-update` as `stable.json` / `beta.json` / `dev.json`, and publishes `@theiacode/*` packages to npm. Desktop signing is optional: configure the macOS signing/notary secrets and variables or the Windows PFX secret and publisher variable to sign; otherwise the workflow warns and ships unsigned artifacts. Auto-update fetches `https://github.com/TeamFlaxia/theia-code/releases/download/desktop-update/<channel>.json`. Promote a prerelease to `latest` with the `dist-tag` workflow when needed. See [docs/development/development.md](docs/development/development.md#リリース) for the job layout.

## Documentation

- [docs/README.md](docs/README.md) — fork policy, current feature inventory, and scope
- [docs/agent/guide.md](docs/agent/guide.md) — a practical guide to agents and model control
- [docs/agent/roster.md](docs/agent/roster.md) — agent roster, per-role model and variant, and delegation guidance
- [docs/agent/orchestration.md](docs/agent/orchestration.md) — model control, Council, escalation chains, and startup keywords
- [docs/features/feature-flags.md](docs/features/feature-flags.md) — experimental flags, defaults, opt-in/local-only rules, and toggling
- [docs/features/task-graph.md](docs/features/task-graph.md) — task graph and `/divide`
- [docs/features/vcs-dock.md](docs/features/vcs-dock.md) — built-in version control view
- [docs/features/project-dashboard.md](docs/features/project-dashboard.md) — the usage dashboard dock (all projects by default, with a project picker)
- [docs/features/desktop.md](docs/features/desktop.md) — experimental Rune desktop app: run from source, plugins, checks, release artifacts, and auto-update
- [docs/development/development.md](docs/development/development.md) — setup, branch workflow, upstream sync, verification, and releases
- [docs/development/upstream-sync.md](docs/development/upstream-sync.md) — upstream mirror helper, conflict flow, and version tags
- [docs/archive/model-router.md](docs/archive/model-router.md) — retired model routing plugin and migration notes
- [docs/archive/agent-extension-plan.md](docs/archive/agent-extension-plan.md) — completed agent-platform extension plan (LSP, anchors, specs, checks)
- [docs/archive/implementation-plan.md](docs/archive/implementation-plan.md) — completed historical roadmap implementation plan
- [docs/archive/harness-improvements.md](docs/archive/harness-improvements.md) — completed harness improvements from the Command Code comparison (H1–H4)
- [docs/archive/performance-ux-plan.md](docs/archive/performance-ux-plan.md) — completed performance and UI/UX optimization plan
- [AGENTS.md](AGENTS.md) — implementation and style rules
- [CONTRIBUTING.md](CONTRIBUTING.md) — contribution workflow

## License

MIT. See [LICENSE](LICENSE).
