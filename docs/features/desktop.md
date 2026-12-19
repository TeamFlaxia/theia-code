# デスクトップ版（Rune、experimental）

Theia Code のデスクトップクライアントは `packages/desktop` にある Rune 製のネイティブアプリです。以前のフォークでデスクトップ / Web UI を削除した後、上流 opencode が導入した Rune デスクトップのソースを experimental なクライアントとして復活させました。CLI / TUI と同じ `theiacode` サーバーへ接続します。

## 状態

- **experimental**: ソース、開発コマンド、Rust ガードレール、ドキュメントをこのリポジトリで維持する。
- `release-tag.yml` の配布物は現時点では CLI のみ。デスクトップのリリースパッケージ・署名・自動更新は未接続で、上流のデスクトップ配布構成を参照して別途整備する。
- デスクトップ側の UI や機能は上流 Rune アプリの構成に従う。TUI は引き続き主要クライアント。
- パッケージ内の詳細は [packages/desktop/README.md](../../packages/desktop/README.md)、[ARCHITECTURE.md](../../packages/desktop/ARCHITECTURE.md)、[packages/desktop/AGENTS.md](../../packages/desktop/AGENTS.md) を参照。

## 起動

前提: Rust ツールチェーン（`packages/desktop/rust-toolchain.toml` に従う）、Bun、デスクトップの OS 依存（macOS は Metal、Windows は DX12、Linux は Vulkan / WebGPU）。

```sh
# モノレポのルートから
bun run dev:desktop

# packages/desktop から引数付きで
cd packages/desktop
cargo run -p opencode-desktop -- --live
```

- `--live` はローカルの `theiacode` サーバーへ接続する（`--server URL` または `OPENCODE_SERVER_URL` で上書き可能）。
- `--fixture apps/desktop/assets/fixture.json --scene session` でオフラインフィクスチャ実行ができる。
- 高速開発ビルドは `scripts/dev-fast.sh`（macOS / Linux）または `pwsh scripts/dev-fast.ps1`（Windows）。
- 画面の見た目を確認する場合は `cargo run -p opencode-desktop -- --snap <scene>` でヘッドレスにレンダリングできる。

## 検証

デスクトップワークスペースは方針として自動テストを持ちません（`packages/desktop/AGENTS.md` 参照）。変更時はビルド・実行と軽量ガードレールで確認します。

```sh
cd packages/desktop
bash scripts/guardrails.sh      # macOS / Linux / Git Bash
pwsh scripts/guardrails.ps1     # Windows PowerShell
bash scripts/clippy.sh          # 重めの workspace clippy
```

`.github/workflows/check-desktop.yml` が `packages/desktop` を触る PR で軽量ガードレールを実行します。リリースタグの検証（`release-tag.yml`）にはまだデスクトップのビルド / 署名を含めていません。

## 構成

| ティア | 配置 | 役割 |
| --- | --- | --- |
| Tier 1 | `packages/desktop/plugins/*` | 組み込み Psychoscript JS プラグイン（パネル、ダイアログ、コマンド、サーバーソース） |
| Tier 2 | `packages/desktop/features/*` | 機能クレート（`opencode-feature-*`） |
| Tier 3 | `packages/desktop/crates/*` | カーネル、UI 基盤、ヘッドレスランタイム、ストレージ・i18n・検索、埋め込みビュークレート |
| Tier 4 | `packages/desktop/apps/*` | `desktop`、`web`（wasm32/WebGPU）、`installer`、エンジンサイドカー |

## 関連ドキュメント

- [docs/README.md](../README.md) — Theia Code の全体像
- [packages/desktop/README.md](../../packages/desktop/README.md)
- [packages/desktop/ARCHITECTURE.md](../../packages/desktop/ARCHITECTURE.md)
- [packages/desktop/docs/releasing.md](../../packages/desktop/docs/releasing.md) — 上流のデスクトップリリース手順（フォークへ接続する際の参考）
- [docs/development/development.md](../development/development.md) — 開発コマンドと検証
