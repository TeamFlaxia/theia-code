# Theia Code Desktop (Rune) (`packages/desktop`)

Theia Code Desktop is the experimental native desktop client in `packages/desktop`, restored from the upstream Rune desktop app that ships with OpenCode. It is a native Rust application (Metal / DX12 / Vulkan, with a WebGPU web target inside the same workspace) and connects to a running `theiacode` server.

> **Status:** experimental in Theia Code. The source, development workflow and guardrails are maintained here; current `release-tag.yml` archives still ship only the CLI. Treat desktop changes as experimental until release packaging and signing are wired for the fork.

## Theia Code integration

- Product name/window title/publisher/homepage and URL schemes use Theia Code (`theiacode:`), while config/data/state/cache roots stay `opencode` so they are shared with the TUI and CLI.
- Local service discovery reads the standard registration plus Theia Code channel registrations (`service-<channel>.json`, newest first) from the state/config roots, so the desktop app finds custom `theiacode` service channels.
- The default display language is Japanese (headless captures stay English); Settings → Language overrides it and missing translations fall back to English.
- `plugins/orchestration` adds `/orchestration` (hidden slash aliases `/roster`, `/router`, `/model-router`) and Settings › Orchestration, showing the server's resolved tiers/agents/candidates/variants/presets/council/fallback/tasks/flags and editing tier selections through `PATCH /api/experimental/config`.
- `plugins/theia-flags` adds Settings › Theia Code Flags, listing resolved experimental flags with their channel/source and toggling config-sourced flags through the same config patch API (env-sourced flags stay read-only). These are desktop plugin UIs only; no new server endpoints or web-only features.

## Run from source

Run all `cargo` and `scripts/*` commands from `packages/desktop` (or use `bun run dev:desktop` from the monorepo root):

```sh
cd packages/desktop
cargo run -p opencode-desktop -- --live
```

`--live` connects to a local server (`http://127.0.0.1:4096`, or the registered service; override with `--server URL` or `OPENCODE_SERVER_URL`). Use `--fixture apps/desktop/assets/fixture.json --scene session` to run offline against the bundled fixture.

For fast local iteration (skips debuginfo, Office fonts, and standalone story modules, and enables Psychoscript JS `--plugin-hot` live reload):

```sh
scripts/dev-fast.sh          # macOS / Linux
pwsh scripts/dev-fast.ps1    # Windows
```

The desktop workspace has its own detailed docs under `packages/desktop/docs/`, including [fast builds](docs/fast-builds.md), [memory and performance rules](docs/memory-and-performance.md), [Rust best practices](docs/rust-best-practices.md), and [upstream release notes](docs/releasing.md).

## Checks

This workspace has **no automated tests by design** (see [AGENTS.md](AGENTS.md)); verify changes by building/running the app and the cheap Rust guardrails:

```sh
scripts/guardrails.sh          # macOS / Linux / Git Bash
pwsh scripts/guardrails.ps1    # Windows PowerShell
```

`scripts/guardrails.sh` checks crate layers and cycles, file/folder limits, dialog sizes, generated tables/i18n, plugin contracts, network trust, and more. `scripts/clippy.sh` runs the slower workspace clippy checks; `cargo run -p opencode-desktop -- --snap` can render scenes headlessly for visual checks. CI runs the cheap guardrails in `.github/workflows/check-desktop.yml` for pull requests touching `packages/desktop`.

## Architecture

The workspace is organized in four tiers — see [ARCHITECTURE.md](ARCHITECTURE.md) for the complete crate inventory, dependency graph, and wiring guide:

| Tier | Path | Purpose |
| --- | --- | --- |
| **Tier 1** | `plugins/*` | Built-in Psychoscript JS plugins (panels, dialogs, commands, server sources), hot-reloaded without Rust edits |
| **Tier 2** | `features/*` | Decoupled Rust feature crates (`opencode-feature-*`) with zero cross-feature dependencies |
| **Tier 3** | `crates/*` | Kernel, UI foundation, headless runtime, storage/i18n/search, and embeddable view crates (`session-view`, `opencode-code-view`, `opencode-kit`, `rune-parts`, `terminal`, …) |
| **Tier 4** | `apps/*` | `apps/desktop` (desktop library + thin binary), `apps/web` (wasm32/WebGPU target), `apps/installer` (Windows setup), and engine sidecars |

The desktop app is developed in tandem with the TUI server and protocol. Keep protocol/client changes compatible with both clients; see [AGENTS.md](AGENTS.md) for the Rust, state-machine, motion, and performance conventions that apply inside `packages/desktop`.
