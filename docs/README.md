# Theia Code ドキュメント

上流 `opencode` v2（`upstream`）を継続的に取り込むフォーク **Theia Code**（`theia-code`）の現在の機能、設計方針、運用ガイド、履歴をまとめる場所です。

## 開発方針

- 上流（`anomalyco/opencode`）の `dev` を `bun run sync:upstream` で取り込み、差分を小さく保つ。手順は [development/upstream-sync.md](development/upstream-sync.md) を参照。
- ワークスペースのパッケージスコープ（`@opencode/*`）は上流マージを壊さないため維持し、npm へ公開するタービルだけ `@theiacode/*` にする。
- 新しい振る舞い・エンドポイントは **experimental** から始める。
  - 設定は `experimental.*`
  - HTTP は `/api/experimental/...`、OpenAPI 識別子は `experimental.<group>.<method>`、SDK は `client.experimental.<group>.<method>`
  - 昇格時は PR の説明とリリースノートに記載する
- 依存方向は `Schema` → `Core` / `Protocol` → `Server`。`Client` は `Schema` と `Protocol` のみに依存し、`Core` / `Server` を参照しない。
- エージェントツールは `packages/core/src/tool/plugin/*` の `export const Plugin = { id, effect }` パターンで実装し、`Effect.fn` で名前を付ける。
- 機能フラグは新しい挙動を gate し、リリース後はフラグと分岐を削除する。既存のルールは [features/feature-flags.md](features/feature-flags.md) を参照。

## ブランチとリリース

| ブランチ          | 用途                                                                                             |
| ----------------- | ------------------------------------------------------------------------------------------------ |
| `main`            | Theia Code の開発基準ブランチ。フォークの機能はここに入る                                        |
| `upstream`        | 上流 `anomalyco/opencode` の `dev` をそのまま保持するミラー。フォークのコミットは置かない        |
| `origin/upstream` | 上流の `dev`。同期に使う                                                                         |

- 作業ブランチは `main` から切り、最大3語のハイフン区切りにする（`feat/` などの接頭辞は使わない）。
- コミット / PR タイトルは `type(scope): summary`（例: `fix(tui): ...`, `docs: ...`）。
- リリースは `v<upstream-base>-theia.N` のタグで行い、手順は [development/development.md](development/development.md#リリース) を参照する。

## ドキュメント

### 使い方・リファレンス

- [agent/guide.md](agent/guide.md) — エージェントとモデル制御の使い方ガイド（まず読む）
- [agent/roster.md](agent/roster.md) — エージェントのロスター、役割ごとのモデル・バリアント、委譲の方針、`/orchestration` ハブ
- [agent/orchestration.md](agent/orchestration.md) — `orchestration.tiers`、モデル選択、Council、フォールバック、プリセット、起動キーワード、スケジューラ、タスクワークスペース隔離、`/setup`・`/check`、実験的 API
- [features/feature-flags.md](features/feature-flags.md) — 実験的フラグの一覧、既定値、opt-in / local-only、切替方法
- [features/task-graph.md](features/task-graph.md) — Task graph、`/divide`、Core タスクスケジューラ、検証、タスクごとの worktree / jj workspace 隔離と統合
- [features/vcs-dock.md](features/vcs-dock.md) — バージョン管理ドックと内蔵 VCS ビュー
- [features/project-dashboard.md](features/project-dashboard.md) — プロジェクトダッシュボードドック
- [features/desktop.md](features/desktop.md) — experimental Rune デスクトップアプリ（`packages/desktop`）の起動、ガードレール、プラグイン、リリース・自動更新
- [development/development.md](development/development.md) — セットアップ、起動、ブランチ運用、上流の取り込み、検証、CI、リリース、設定スキーマ
- [development/upstream-sync.md](development/upstream-sync.md) — 上流ミラー同期ヘルパーと `v<base>-theia.N` タグ

### 履歴・アーカイブ

- [archive/model-router.md](archive/model-router.md) — 廃止したモデル自動配分プラグインと移行手順
- [archive/agent-extension-plan.md](archive/agent-extension-plan.md) — エージェント基盤拡張（LSP・アンカー・仕様・点検）の実装済み計画と決定事項
- [archive/implementation-plan.md](archive/implementation-plan.md) — 旧「今後の候補」の実装計画（完了済み）
- [archive/harness-improvements.md](archive/harness-improvements.md) — Command Code との比較から決めたハーネス改良 H1–H4（完了済み）
- [archive/performance-ux-plan.md](archive/performance-ux-plan.md) — 性能・UI/UX 最適化の計画と実装記録（完了済み）

## 現在の機能

| 領域                   | 概要                                                                                                                                                                                                                                                                             | 詳細・主な実装                                                                                                                                        |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| UI                     | TUI が主要クライアント。タブ、ワークスペース、テーマ、音声、統計を備える。表示言語は日本語が既定で英語へ切り替え可能。実験的な Rune デスクトップクライアント（`packages/desktop`）も利用でき、Theia Code 名・既定日本語・全 787 キーの日本語カタログ・チャンネル別サービス検出・`/orchestration` 編集ハブ・Theia Code Flags・Project Dashboard・Task graph・VCS ビューをプラグインで統合。`release-tag.yml` が CLI とデスクトップ成果物をビルドし、GitHub Releases の `desktop-update` フィードで自動更新（署名は任意設定） | `packages/tui/`, `packages/desktop/`, `packages/desktop/plugins/`, [features/desktop.md](features/desktop.md) |
| バージョン管理         | VCS ドックと内蔵 VCS ビュー。jj / Git / Mercurial の状態、diff、ブックマーク / ブランチ、jj の describe / split、Git の stage / commit / fetch / pull / push を扱う。`lazyjj` / `jjui` / `lazygit` は任意の外部ツール。デスクトップでは `plugins/vcs` がブランチ・変更ファイル・差分プレビューを読み取り専用表示 | [features/vcs-dock.md](features/vcs-dock.md), `packages/tui/src/context/vcs.tsx`, `packages/core/src/vcs/`, `packages/desktop/plugins/vcs/` |
| ダッシュボード         | Project dashboard ドック。使用量、アクティビティカレンダー、モデル別トークン、最近のセッションを全プロジェクトまたはプロジェクト単位で表示する。デスクトップでは `plugins/dashboard` が `/dashboard` と Settings › Project Dashboard を提供 | [features/project-dashboard.md](features/project-dashboard.md), `packages/tui/src/component/dashboard*.tsx`, `packages/desktop/plugins/dashboard/` |
| Task graph             | タスク、依存関係、実行状況のライブ表示。`/divide` で分割し、`task_scheduler` 有効時は Core が並列実行・検証・再試行・ブロックを行う。`agent_workspaces` 有効時はタスクごとに git worktree / jj workspace を隔離し、競合検出・auto 統合・TTL 掃除を扱う。デスクトップでは `plugins/task-graph` が宣言タスク・スケジューラ・ゴール・リンクを読み取り専用表示 | [features/task-graph.md](features/task-graph.md), `packages/core/src/scheduler.ts`, `packages/core/src/session/task-workspace.ts`, `packages/desktop/plugins/task-graph/` |
| エージェント・モデル   | `agents` の役割定義、`orchestration.tiers`（small / medium / strong）、候補モデル `models` と `selection`（`ordered` / `primary`）、プリセット、Council、`fallback` チェーン、`ultrawork` / `ulw` キーワード、モデル系統別プロンプト。`explore` / `librarian` は常に組み込まれ、`agent_roster` で 5 役の専門エージェントと委譲方針の拡張を追加 | [agent/guide.md](agent/guide.md), [agent/roster.md](agent/roster.md), [agent/orchestration.md](agent/orchestration.md)                               |
| フラグ・設定           | `/flags` と Settings → Features で experimental フラグの解決状態を確認・切替。`opencode.jsonc` の設定は `$schema`、コメント、末尾カンマ対応。`orchestration` の未知キーや命名誤りは正規名を提案                                                                                    | [features/feature-flags.md](features/feature-flags.md), `packages/schema/schema/config.json`, `packages/core/src/config/normalize.ts`                  |
| 検証・安全性           | `verify_command` の `/verify`、`diagnostics` ツール、`/check` のモデル参照検査、`test_loop` の `runaffectedtests`、予算ガード（`budget_guard`）、パーミッション、読み取り専用シェルの高速路、プロンプト保護（`prompt_spotlight`）                                          | `packages/core/src/plugin/{verify,health,scheduler,fallback}.ts`, `packages/core/src/permission/`, `packages/core/src/prompt/spotlight.ts`             |
| セッション             | セッション、サブエージェント、バックグラウンド実行、compaction、チェックポイントの作成・一覧・差分と明示パス限定復元、revert / rewind、transfer、履歴全文検索（`sqlite_fts`）、ワークスペースサブエージェント、統合レビュー                                                       | `packages/core/src/session/`, `packages/core/src/checkpoint/`, `packages/tui/src/ui/dialog-session-search.tsx`                                        |
| ツール・自動化         | read / write / edit / patch / glob / grep / shell / webfetch / websearch / subagent / skill / todo / taskwrite / council。スケジュール実行、`/goal`、`/btw`、`/spec`                                                                                                          | `packages/core/src/tool/plugin/`, `packages/core/src/schedule.ts`, `packages/tui/src/feature-plugins/prompt/`                                          |
| 更新・拡張             | `theiacode upgrade` は curl 版でフォークの GitHub Releases、npm / pnpm / bun / yarn / vp 管理版は `@theiacode/cli` の dist-tags、brew / winget は上流の更新サービスを参照する。サーバー / TUI プラグインと MCP をサポート                                                              | `packages/cli/src/services/updater*.ts`, `packages/plugin/`, `packages/core/src/mcp/`                                                                 |

## 非目標（当面）

- コードインテリジェンス層（シンボル索引・依存グラフ・影響範囲）。実測の grep/glob 空振り率 10.1% で LLM の探索精度は十分と実証されており、opencode の軽量性を優先する方針として**恒久的に実装しない**。
- `explore` サブエージェントの `external_directory` 権限を `ask`/`deny` へ厳格化すること。**恒久的に実装しない**（2026-12-08）。モノレポやドットファイルリポジトリではワークスペース外の読み取りが正当に必要なため、プロンプトでワークスペース内に留まるよう指示する方を採る。
- 上流のリリースチャネルやテレメトリ基盤の置き換え。
- パッケージ名・バイナリ名の全面改名（機能検証が済むまで保留）。
- 独自クラウドサービスへの依存追加。ローカル完結を優先する。
- タスクワークスペースの Mercurial 対応。**恒久的に実装しない**（2026-12-17）。既存の VCS ドック / Core の VCS プロバイダの Mercurial 対応は変更しない。
