# Releasing Theia Code Desktop (Rune)

Theia Code releases desktop builds from the fork-local `.github/workflows/release-tag.yml` workflow. The upstream `anomalyco/opencode` `release.yml` pipeline and `opencode.ai/update` feed are not used by this fork.

## Trigger and channels

A release is published by pushing a `v*` tag (or dispatching `release-tag.yml` with an existing tag). Tags use the upstream semver core plus `-theia.N`; the tagged commit must be an ancestor of `main` (or `experimental` for experimental tags).

| Release tag channel | Desktop build channel | Manifest asset |
| --- | --- | --- |
| `latest` (no hyphen) | `stable` | `stable.json` |
| `beta` (contains a hyphen; prerelease) | `beta` | `beta.json` |
| `experimental` | `dev` | `dev.json` |

The prepare job maps the release channel to `desktop_channel` and `desktop_manifest_asset`. The desktop build jobs export `OPENCODE_RUNE_BUILD_CHANNEL` from that mapping.

## Workflow jobs

- `build` builds the 12 CLI targets as before.
- `build-desktop-linux` builds Linux x64 and arm64 on `ubuntu-24.04` / `ubuntu-24.04-arm`, using `apps/desktop/scripts/package-linux.sh`.
- `build-desktop-macos` builds macOS arm64 and x64 on GitHub-hosted macOS runners, using `apps/desktop/scripts/build-app.sh`, optional signing, and packaging into `.tar.zst`, `.zip`, and `.dmg`.
- `build-desktop-windows` builds Windows x64 and arm64 (arm64 is cross-built) with `apps/installer/scripts/package.ps1`.
- Each desktop job downloads the same-run `cli-<target>` artifact from the CLI `build` job and injects that binary (`OPENCODE_RUNE_CLI_BIN`, `OPENCODE_RUNE_BUNDLE_CLI=0`). Desktop builds do not download the upstream npm CLI.
- `package` collects CLI and desktop artifacts, verifies all canonical desktop files, generates the update manifest with `.github/release/desktop-update-manifest.mjs`, and writes `SHA256SUMS.txt`.
- `publish` uploads everything to the release tag and updates the rolling prerelease `desktop-update` with the channel manifest asset.
- `publish-npm` continues to publish the npm packages.

## Canonical desktop artifacts

All desktop files use the `theia-desktop-*` prefix:

- Linux x64/arm64: `theia-desktop-linux-x86_64.tar.zst`, `.AppImage`, `.rpm`; `theia-desktop-linux-amd64.deb`; arm64 equivalents (`theia-desktop-linux-arm64.*` / `.deb`).
- macOS x64/arm64: `theia-desktop-macos-{x64,arm64}.tar.zst`, `.zip`, `.dmg`.
- Windows x64/arm64: `theia-desktop-windows-{x64,arm64}.tar.zst`, `.zip`, `theia-desktop-windows-{x64,arm64}-setup.exe`.

Archive layouts match the desktop updater expectations: macOS archives have `<AppName>.app` at the root; Linux `.tar.zst` contains the package layout (`bin/<slug>`, `share/...`); Windows archives contain the install folder contents.

## Identity in packages

Packaging scripts use Theia Code product names and URL schemes while keeping the existing bundle IDs and internal roots:

- Stable: product/app/exe `Theia Code`, bundle id `ai.opencode.desktop`, scheme `theiacode`, Linux slug `theiacode-desktop`.
- Dev: `Theia Code Dev`, `ai.opencode.desktop.dev`, `theiacode`, `theiacode-desktop-dev`.
- Beta: `Theia Code (Rune) Beta`, `anomaly.opencode-rune.beta`, `theiacode-beta`, `theiacode-desktop-beta`.
- Local/other: `Theia Code Dev`, `ai.opencode.desktop.local`, `theiacode-local`, `theiacode-desktop-dev-local`.

Windows executables remain `opencode-desktop.exe` / `opencode-desktop.dll` (see `crates/win-install/src/product.rs`). Config/data/state/cache roots remain `opencode` and are shared with the TUI and CLI. The updater's Linux package names/schemes in `features/updater/src/config_os.rs` match the packaging slugs above.

## Optional macOS signing and notarization

Configure these repository secrets/variables to ship signed and notarized macOS apps:

- secrets: `THEIACODE_MACOS_CERTIFICATE` (base64 `.p12`), `THEIACODE_MACOS_CERTIFICATE_PASSWORD`, optional `THEIACODE_MACOS_KEYCHAIN_PASSWORD`, and notary credentials `THEIACODE_MACOS_NOTARY_APPLE_ID` / `THEIACODE_MACOS_NOTARY_PASSWORD`.
- variables: `THEIACODE_MACOS_SIGNING_IDENTITY` (optional; otherwise derived from the imported Developer ID Application identity), `THEIACODE_MAC_TEAM_ID`.

The signing script `.github/release/desktop-sign-macos.sh` imports the certificate into a temporary keychain, signs all Mach-O files and nested frameworks/apps inside-out with hardened runtime, signs the CLI with JIT entitlements, verifies with `codesign --verify --deep --strict`, notarizes with `notarytool submit --wait`, and staples/validates the app before packaging. When `THEIACODE_MACOS_CERTIFICATE` is absent, the step emits a warning and keeps the ad-hoc signed app.

## Optional Windows signing

Configure these repository secrets/variables to ship Authenticode-signed Windows artifacts:

- secrets: `THEIACODE_WINDOWS_PFX` (base64 `.pfx`), `THEIACODE_WINDOWS_PFX_PASSWORD`.
- variable: `THEIACODE_WINDOWS_PUBLISHER`.

`apps/installer/scripts/package.ps1` invokes `.github/release/desktop-sign-windows.ps1` to sign every staged `.exe`/`.dll` (including `opencode-cli.exe`) and the setup executable with `signtool` (`/fd sha256`, RFC 3161 timestamp) when the PFX secret is present. When absent, the workflow emits a warning and ships unsigned artifacts.

Linux packages are unsigned, matching the existing Linux packaging behavior.

## Update feed and auto-update

The desktop updater in `packages/desktop/features/updater` fetches by default:

```text
https://github.com/TeamFlaxia/theia-code/releases/download/desktop-update/<stable|beta|dev>.json
```

The manifest generator accepts:

```sh
node .github/release/desktop-update-manifest.mjs \
  --tag <release-tag> --channel <stable|beta|dev> --version <version> \
  --sequence <number> --dir <artifact-dir> --out <manifest.json> [--notes <text>]
```

It writes a `rune-update` schema 1 manifest (`schema`, `app: "theia-code"`, `artifact: "desktop"`, `channel`, `sequence`, `release { version, rollout_percent, required, notes?, targets }`). Payloads contain absolute URLs to the release tag assets, byte sizes, and lowercase SHA-256 checksums. Target keys cover the updater's primary and legacy names for Linux tar.zst/AppImage/deb/rpm, macOS tar.zst/zip/dmg, and Windows tar.zst/zip/setup.

Installed clients verify HTTPS and the manifest SHA-256 checksums. Code-signature verification is compiled in only when the build has `THEIACODE_MAC_TEAM_ID` (macOS team ID) or `THEIACODE_WINDOWS_PUBLISHER` (Windows publisher); unsigned fork builds use checksum verification with the signature policy disabled. Local debug builds can override the feed with `OPENCODE_RUNE_UPDATE_FEED` / `OPENCODE_RUNE_RELEASE_URL` and keep the legacy `AnomalyFeed` adapter for harness testing.

## Verification

- Run `bash scripts/guardrails.sh` (or `pwsh scripts/guardrails.ps1`) from `packages/desktop`.
- Shell/PowerShell scripts should be syntax-checked where the platform tool is available (`bash -n`, PowerShell parser).
- `cargo check -p opencode-feature-updater -p opencode-desktop` from `packages/desktop` verifies the updater configuration and app wiring.
- Full desktop release builds and signing/notarization require macOS/Windows runners and configured credentials; dry-run/local Linux packaging can be tested from source.
