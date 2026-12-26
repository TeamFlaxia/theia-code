# Theia Code Desktop (Rune) (`packages/desktop`)

Theia Code Desktop is the experimental native desktop client in `packages/desktop`, restored from the upstream Rune desktop app that ships with OpenCode. It is a native Rust application (Metal / DX12 / Vulkan, with a WebGPU web target inside the same workspace) and connects to a running `theiacode` server.

> **Status:** experimental in Theia Code. The source, development workflow and guardrails are maintained here. `release-tag.yml` builds desktop artifacts for Linux, macOS and Windows alongside the CLI; macOS/Windows code signing is optional and unsigned builds are shipped with a warning until signing secrets and variables are configured.

## Theia Code integration

- Product name/window title/publisher/homepage and URL schemes use Theia Code (`theiacode:`, beta `theiacode-beta:`, local `theiacode-local:`), while config/data/state/cache roots stay `opencode` so they are shared with the TUI and CLI. Bundle IDs (`ai.opencode.desktop`, `ai.opencode.desktop.dev`, `anomaly.opencode-rune.beta`, `ai.opencode.desktop.local`) and internal updater slugs remain unchanged for compatibility.
- Local service discovery reads the standard registration plus Theia Code channel registrations (`service-<channel>.json`, newest first) from the state/config roots, so the desktop app finds custom `theiacode` service channels.
- The default display language is Japanese (headless captures stay English); Settings → Language overrides it and missing translations fall back to English. The Rune Japanese catalog (`crates/opencode-i18n/locales/rune/ja.json`) covers all 787 keys.
- `plugins/orchestration` adds `/orchestration` (hidden slash aliases `/roster`, `/router`, `/model-router`) and Settings › Orchestration, showing the server's resolved tiers/agents/candidates/variants/presets/council/fallback/tasks/flags and editing tiers, agent candidate models/selection, presets and active preset, council, fallback, and task profiles through `PATCH /api/experimental/config`.
- `plugins/theia-flags` adds Settings › Theia Code Flags, listing resolved experimental flags with their channel/source and toggling config-sourced flags through the same config patch API (env-sourced flags stay read-only).
- `plugins/dashboard` adds `/dashboard` (hidden alias `/insights`) and Settings › Project Dashboard: read-only usage totals, top models and agents, project/global budgets, and recent sessions for 7d/30d/90d/all ranges and per project. Fast data renders first while stats load independently; cached snapshots render immediately and revalidate in the background, and the server's session stats handler caches recent queries in 30-second buckets with in-flight coalescing (bounded ~30s stats staleness; explicit historical ranges are computed exactly).
- `plugins/task-graph` adds `/task-graph` (hidden alias `/tasks`) and Settings › Task graph: read-only dependency layers, status counts, goal progress, scheduler execution/workspace/verification details, and task links for the selected session.
- `plugins/vcs` adds `/vcs` and Settings › Version control: read-only branch/current/default/review-base summary, changed files, local/remote branches, and working/branch/committed diff previews.
- `features/computer-use` adds `/computer-use` and the Computer use settings dialog: explicit Off → Awaiting consent → Ready → Capture preview state machine with a latched emergency stop (and an always-visible stop bar while capturing), a 10 fps capture preview, and on Windows DXGI Desktop Duplication with a GDI `BitBlt` fallback plus `SendInput` pointer/keyboard input. Linux detects Wayland sessions and uses the xdg-desktop-portal ScreenCast + RemoteDesktop session backed by PipeWire (consent/cancel/error reporting, absolute pointer, evdev buttons, keyboard keysyms), while X11 sessions use MIT-SHM (`XGetImage` fallback) capture plus XTest input. wasm32 and macOS exclude the feature. The agent bridge (`features/computer-use/src/bridge.rs`) listens on a loopback-only Streamable HTTP MCP endpoint (`http://127.0.0.1:<port>/mcp`, per-start bearer token) exposing `screenshot`, pointer/click/scroll/type/key tools; it is registered as the `computer-use` remote MCP server through the existing `PUT`/`DELETE /api/experimental/mcp/:server` routes exactly while consent is active, and removed on Off, consent revocation, emergency stop, or window close. Registration only happens when the connected server is itself on this machine — a remote server cannot reach the display or input, and the settings dialog says so. No server or protocol surface changed. Windows／Linux X11／Wayland (GNOME・KDE) 実機での同意・キャンセル・キャプチャ・入力確認は未実施。
- MCP runtime management: the Session details MCP list (`plugins/details`) toggles and signs in servers as before, and its footer now opens an add/remove dialog backed by the existing experimental `PUT`/`DELETE /api/experimental/mcp/:server` routes (runtime-only until restart; persistent servers stay in the config file). Auth/provider coverage and remaining gaps (well-known integration add, direct credential creation, single-provider fetch) are inventoried in [docs/features/desktop.md](../../docs/features/desktop.md); no server or protocol surface changed.
- These are desktop plugin UIs only; no new server endpoints or web-only features were added.

## Releases and auto-update

`.github/workflows/release-tag.yml` builds the CLI and desktop app on GitHub-hosted runners:

- Linux x64/arm64: `.tar.zst`, `.AppImage`, `.deb`, `.rpm` (`theia-desktop-linux-*`)
- macOS x64/arm64: `.tar.zst`, `.zip`, `.dmg` (`theia-desktop-macos-*`)
- Windows x64/arm64: `.tar.zst`, `.zip`, `-setup.exe` (`theia-desktop-windows-*`)

The desktop builds inject the same-run CLI binary instead of downloading the upstream npm CLI. `.github/release/desktop-update-manifest.mjs` generates a `rune-update` schema 1 manifest from the canonical artifacts; the package job uploads the artifacts and `SHA256SUMS.txt` to the release tag and the publish job copies the channel manifest to the rolling prerelease `desktop-update` as `stable.json`, `beta.json`, or `dev.json` (release channels `latest` → `stable`, prerelease/hyphen tags → `beta`, experimental → `dev`).

The desktop updater fetches `https://github.com/TeamFlaxia/theia-code/releases/download/desktop-update/<channel>.json` by default and verifies HTTPS + SHA-256 payload checksums. Optional code-signature verification is enabled when built with `THEIACODE_MAC_TEAM_ID` / `THEIACODE_WINDOWS_PUBLISHER`; otherwise it is disabled for unsigned/ad-hoc fork builds. Local debug feeds can still override the URL with `OPENCODE_RUNE_UPDATE_FEED` / `OPENCODE_RUNE_RELEASE_URL`.

Optional signing configuration (repository secrets and variables):

- macOS secrets `THEIACODE_MACOS_CERTIFICATE` (base64 `.p12`), `THEIACODE_MACOS_CERTIFICATE_PASSWORD`, optional `THEIACODE_MACOS_KEYCHAIN_PASSWORD`; variables `THEIACODE_MACOS_SIGNING_IDENTITY` (optional), `THEIACODE_MAC_TEAM_ID`, and notary credentials `THEIACODE_MACOS_NOTARY_APPLE_ID` / `THEIACODE_MACOS_NOTARY_PASSWORD` (secrets or variables). With them, the workflow signs with Developer ID, verifies, notarizes and staples the app; without them it warns and keeps the ad-hoc signed app.
- Windows secrets `THEIACODE_WINDOWS_PFX` (base64 `.pfx`) and `THEIACODE_WINDOWS_PFX_PASSWORD`; variable `THEIACODE_WINDOWS_PUBLISHER`. With them, staged `.exe`/`.dll` files and the setup are Authenticode signed with a timestamp; without them it warns and ships unsigned artifacts.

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

The desktop workspace has its own detailed docs under `packages/desktop/docs/`, including [fast builds](docs/fast-builds.md), [releasing](docs/releasing.md), [memory and performance rules](docs/memory-and-performance.md), and [Rust best practices](docs/rust-best-practices.md).

## Checks

This workspace has **no automated tests by design** (see [AGENTS.md](AGENTS.md)); verify changes by building/running the app and the cheap Rust guardrails:

```sh
scripts/guardrails.sh          # macOS / Linux / Git Bash
pwsh scripts/guardrails.ps1    # Windows PowerShell
```

`scripts/guardrails.sh` checks crate layers and cycles, file/folder limits, dialog sizes, generated tables/i18n, plugin contracts, network trust, and more. `scripts/clippy.sh` runs the slower workspace clippy checks; `cargo run -p opencode-desktop -- --snap` can render scenes headlessly for visual checks. CI runs the cheap guardrails in `.github/workflows/check-desktop.yml` for pull requests touching `packages/desktop`, and `.github/workflows/release-tag.yml` builds and packages the desktop targets on release tags.

## Architecture

The workspace is organized in four tiers — see [ARCHITECTURE.md](ARCHITECTURE.md) for the complete crate inventory, dependency graph, and wiring guide:

| Tier | Path | Purpose |
| --- | --- | --- |
| **Tier 1** | `plugins/*` | Built-in Psychoscript JS plugins (panels, dialogs, commands, server sources), hot-reloaded without Rust edits |
| **Tier 2** | `features/*` | Decoupled Rust feature crates (`opencode-feature-*`) with zero cross-feature dependencies |
| **Tier 3** | `crates/*` | Shell kernel, bottom-layer UI design-system foundation (`opencode-ui`, zero `session-view` dependency), headless runtime, platform/storage/search/i18n/plugin-runtime libraries, and embeddable crates (`session-view`, `opencode-code-view`, `opencode-kit`, `rune-parts`, `terminal`, …) |
| **Tier 4** | `apps/*` | `apps/desktop` (desktop library + thin binary), `apps/web` (wasm32/WebGPU target), `apps/installer` (Windows setup), and engine sidecars |

The desktop app is developed in tandem with the TUI server and protocol. Keep protocol/client changes compatible with both clients; see [AGENTS.md](AGENTS.md) for the Rust, state-machine, motion, and performance conventions that apply inside `packages/desktop`.
