# 開発ガイド

Theia Code は上流 opencode v2 のモノレポを維持し、`main` にフォーク機能を載せています。依存方向は **Schema → Core / Protocol → Server** です。Client runtime は Schema と Protocol に依存できますが Core / Server には依存できません。

## 環境

- Bun 1.4.4（`.bun-version`）
- Rust ツールチェーン（デスクトップと `cli-rs`、`packages/desktop/rust-toolchain.toml`）
- `rustfmt`（`packages/client` の `bun run generate` が `cli-rs` の Rust 生成型も再生成するため。未導入だと Rust 生成部分はスキップされる）

```sh
bun install
bun run dev            # ローカルビルドで CLI / TUI
bun run dev:live       # インストール済み theiacode サービスに接続
bun run dev:desktop    # packages/desktop のデスクトップアプリ
bun run check          # lint + typecheck
```

`dev:live` は選出されたバックグラウンドサーバーを検出し、ローカル認証情報と `dev` ストレージチャンネルを注入します。`bun run dev:live /path/to/project` で開始ディレクトリを指定できます。

## テストと CI

テストは必ず所有パッケージのディレクトリから実行します（ルートでは guard で失敗します）。

```sh
cd packages/core
bun run test
bun typecheck
bun run typecheck:tsc   # 公式 TypeScript。bun check と差があればこちらが正

cd packages/tui
bun run test
bun typecheck
```

- `bun run test:fast`: `--parallel=4 --no-isolate` で高速反復
- `bun run test:affected`: 影響パッケージだけ実行
- CI: `bun turbo test --affected --concurrency=2 -- --parallel=2 --no-isolate`
- `bun run check`: ルートの canonical lint + typecheck
- UI パッケージを触ったら `bun run lint:changed`（`anti-slop` の warn で CI が落ちる）
- ルートの `test` スクリプトは意図的に exit 1 します

テスト方針:
- mock より実装をテストする。`globalThis.*` は原則使わない
- Effect ジェネレータではサービスを名前付き変数へ束縛してからメソッドを呼ぶ
- 時間を制御する（sleep ではなく注入 clock / 待機条件）。TUI テストは `tui-tests` スキル、単体テストは `unit-tests` スキルの規則に従う
- 新しい動作はまず experimental にし、フラグは `packages/schema/src/config/flag.ts`（`Flag.enabled`）で宣言する。local/dev 既定 ON、release 既定 OFF、opt-in only は明示指定必須
- 実験卒業は登録・gate・旧分岐・テスト・docs をまとめて削除し、core フラグは全ビルド常時有効を原則とする

## 生成物

公開 Protocol / Server `HttpApi` や設定スキーマを変更したら `packages/client` で再生成します。

```sh
cd packages/client
bun run generate
```

`packages/cli-rs` の Rust API 型と言語バンドル要求も再生成されます（`rustfmt` が必要）。生成ファイルを手で編集しません。`packages/ai` と `packages/ai-rs` は常に同期します（各 AGENTS.md 参照）。

## リポジトリ構成

| パス | 役割 |
| --- | --- |
| `packages/schema` | 共有スキーマ、設定型、永続イベント |
| `packages/core` | ドメインロジック、SQLite 永続化、ツール、セッション実行、プラグイン |
| `packages/protocol` | 公開 HTTP API 定義 |
| `packages/server` | HTTP サーバー、ハンドラ、ランタイム構成 |
| `packages/client` | 生成クライアント、SDK 向け型、MCP client |
| `packages/cli` | CLI、サービスライフサイクル、ACP |
| `packages/tui` | ターミナル UI（主クライアント） |
| `packages/desktop` | 実験的 Rune デスクトップクライアント（Cargo workspace） |
| `packages/plugin` | サーバー / TUI プラグイン API |
| `packages/util` | 共有ユーティリティ |
| `docs/` | 設計ノートと運用ガイド（`docs/archive` は歴史的メモ） |

## オーケストレーションと TUI

- オーケストレーションコマンドは `/ulw [--task-only] [--reviewer] [--security] [--] <instruction>` が統一入口。`/goal [--reviewer] [--security] [--] <objective>` はタスクグラフなしの Goal 継続（継続判定は goal judge／完了ジャッジ）。`/divide` は `/ulw` の互換エイリアス。`reviewer` / `security` / `designer` は常時登録の subagent 専用組み込みエージェントで、組み込み `/review [target]` = `reviewer`、`/security [target]` = `security`（`agent_roster` 不要）。組み込み TUI `/commit [--all] [--amend] [--signoff] [--message <text>] [--push]` はプレビュー・確認付き（ステージ済み既定、自動コミット／プッシュなし。旧プロジェクト内コミットコマンドは削除済み）。
- `pause|resume|clear` は `/ulw` / `/goal` / `/divide` から同じ全体制御経路に入る。
- `task_scheduler` フラグと先頭 `ulw` / `ultrawork` キーワード起動は削除済み。Core scheduler は `task-graph` が有効な間は常に有効。
- 完了監査は実行ごとの `--reviewer` / `--security`（`completion_review` が必要）。`orchestration.completion.agents` は非推奨・無視。
- `orchestration_agents` (opt-in) は `build` を Conductor、`plan` を Planner に差し替える。OFF では `conductor` は存在せず旧セッションは Build にフォールバック。
- タスク管理ツールは `taskwrite`。`todo` / `todowrite` ツールとフラグは削除済み（TUI は旧セッション履歴を表示可能）。
- 削除・卒業の現行状態: `test_loop` / `runaffectedtests` ツールと `session_rewind` / rewind ルートは削除済み。`integration_review` は `agent_workspaces` に統合（`reviewworkspaces` は `agent_workspaces` 有効時のみ）。`prompt_spotlight`、`diagnostics`、`read_dedup`、`verify_command`、`health_check`、`setup_command`、`presets`、`model_fallback` は卒業して無条件（機能は残り、登録・gate・active table の行は削除し、履歴は [feature-flags.md](../features/feature-flags.md) の廃止・削除履歴に残す）。`agent_roster` は実験的なまま、`council` は実験フラグとして維持します。
- `/setup` は既定プレビュー、`apply` で書き込み。既存設定は `--overwrite` 無しでは保持し、異なる利用可能モデルが2つ以上のときだけ council を自動生成します。スターターは `agent_roster`, `council`, `completion_review`, `task-graph`, `orchestration_agents` のみで、`agent_workspaces` は自動有効化しません。`/setup` と Configure models ウィザードは `Orchestration.planPatch` の検証・出力を共有します。
- TUI ローカル experiment（`packages/tui/src/component/features.ts`）の既定 ON: `vcs-dock`, `task-graph-dock`, `client-mcp`, `project-dashboard`。`new-designs` は卒業済み。TUI の `task-graph-dock`（表示）とサーバーの `task-graph`（機能）は別キー。
- Experiments フレームワーク（registry / dialog / 設定永続化 / トグル）は registry が空でも永久インフラとして残す。卒業は registry 登録と feature 固有 gate の削除、廃止は gate と experimental 挙動の削除。

## デスクトップ

`packages/desktop` は上流 Rune デスクトップの Cargo workspace です。自動テストは方針として持たないため、変更時は実行とガードレールで確認します。

```sh
bun run dev:desktop
cd packages/desktop
bash scripts/guardrails.sh
bash scripts/clippy.sh
```

詳細は [docs/features/desktop.md](../features/desktop.md), `packages/desktop/AGENTS.md`, `packages/desktop/ARCHITECTURE.md`。

## 上流追従とリリース

ブランチは `main`（開発）、`upstream`（上流 `dev` のクリーンミラー、フォーク作業禁止）、`origin/upstream`（同期用）。同期は [upstream-sync.md](upstream-sync.md) を参照し、`bun run sync:upstream` を使います。

リリースは `main` に conventional commit を積み、`v<upstream>-theia.<n>` タグを push します。`release-tag.yml` が CLI 成果物（およびデスクトップ成果物）をビルドし、GitHub Release と更新マニフェストを公開します。Changesets は使いません。

## ドキュメント更新

機能を追加・変更・削除したら、少なくとも以下を確認します。

- ルート `README.md` / `README.ja.md` の機能表とフラグ説明
- `docs/README.md` の現行概要
- `docs/features/task-graph.md`（オーケストレーション変更時）
- `docs/features/feature-flags.md`（flag・experimental 設定の追加/卒業/削除時）
- `docs/agent/orchestration.md` / `roster.md` / `guide.md`（モデル・エージェント・コマンド変更時）
- `packages/tui/AGENTS.md` の TUI experiment 既定一覧
