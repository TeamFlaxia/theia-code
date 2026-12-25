# Theia Code ドキュメント

Theia Code の設計、機能、開発手順をまとめた索引です。歴史的な設計メモは `docs/archive/` に残しています（現行仕様ではありません）。

## エージェントとモデル

- [agent/guide.md](agent/guide.md) — フラグの有効化、モデル設定、`/setup` / `/check`、アンカー、LSP / AST、`/spec` の実践ガイド
- [agent/orchestration.md](agent/orchestration.md) — モデル選択、tier、候補モデル、preset、council、fallback、`/orchestration` ハブ、オーケストレーションの状態モデル
- [agent/roster.md](agent/roster.md) — エージェント定義、権限、model / tier / rank 解決、`explore` / `librarian` の再利用、Conductor / Planner

## 機能

- [features/task-graph.md](features/task-graph.md) — `/ulw`、`/goal`、互換 `/divide`、Goal / TaskRun、task graph、Core scheduler、検証、task workspace、UI
- [features/feature-flags.md](features/feature-flags.md) — 現在の experimental フラグと設定、廃止・削除済みの項目
- [features/vcs-dock.md](features/vcs-dock.md) — VCS dock と内蔵 jj / Git / Mercurial ビュー
- [features/project-dashboard.md](features/project-dashboard.md) — Project dashboard、使用量・予算・最近のセッション
- [features/desktop.md](features/desktop.md) — 実験的 Rune デスクトップクライアントとプラグイン

## 開発

- [development/development.md](development/development.md) — 開発環境、テスト、TUI / デスクトップ / プラグイン構成、CI、リリース
- [development/upstream-sync.md](development/upstream-sync.md) — 上流 opencode の同期ワークフロー

## 現行の機能概要

| 領域 | 現行仕様 |
| --- | --- |
| オーケストレーションコマンド | `/ulw [--task-only] [--reviewer] [--security] [--] <instruction>` が統一入口。既定は Goal + TaskRun + Task graph + Scheduler。`--task-only` は Goal なしの TaskRun のみ。`/goal [--reviewer] [--security] [--] <objective>` はタスクグラフなしの Goal 継続ループ。`/divide` は `/ulw` の互換エイリアス。 |
| 制御 | `/ulw pause\|resume\|clear` と `/goal pause\|resume\|clear` は同じセッション全体の制御経路に入り、Goal / TaskRun / Scheduler を一括で扱う。 |
| Scheduler | `task-graph` 有効時は常に有効。`task_scheduler` フラグは廃止。先頭 `ulw` / `ultrawork` キーワード起動も廃止。 |
| 完了監査 | `/goal` / `/ulw` の `--reviewer` / `--security`（完了監査）で実行ごとに指定。`orchestration.completion.agents` の設定既定値は非推奨・無視。`--task-only` とは併用不可。監査は常時利用可能な `reviewer` / `security` subagent を使う（`/goal` の継続判定はコードレビュアーとは別の goal judge／完了ジャッジ）。 |
| レビュー / コミット | 組み込み `/review [target]` は `reviewer`、`/security [target]` は `security` を subagent 子として直接起動する（`agent_roster` 不要）。組み込み TUI `/commit` はステージ済み既定・プレビュー確認・`--all`/`--amend`/`--signoff`/`--message`/`--push`。旧プロジェクト内コミットコマンドは削除済み。 |
| エージェント | 既定は `build` / `plan` / `explore` / `librarian` など。`reviewer` / `security` / `designer` は常時登録の subagent 専用。opt-in の `orchestration_agents` で `build` が Conductor（`edit`/`write`/`patch` 拒否、`shell` 既定 ask、`shell_readonly` 有効時は scanner 証明済み read-only シェルを自動許可、明示的 deny / resource 固有ルール優先）、`plan` が Planner になる。opt-in の `auto_allow` は本来 ask の permission リクエストを allow に変換するが明示的 deny は回避しない（全ビルド既定 OFF、`OPENCODE_FLAGS=auto_allow` または `experimental.auto_allow: true`）。実験的な `agent_roster` は `observer` / `translator` 等だけを追加する。 |
| TUI 実験 | `vcs-dock`、`task-graph-dock`、`client-mcp`、`project-dashboard` が既定 ON。`new-designs` は卒業済みで gate なし。TUI の `task-graph-dock` とサーバー側 `task-graph` は別物。 |
| ツール | `taskwrite` がタスクグラフの記録を担当。`todo` / `todowrite` ツールとフラグは削除済み（TUI は旧セッション履歴の `todowrite` を表示可能）。 |
| 卒業・削除（現行） | `prompt_spotlight`、`diagnostics`、`read_dedup`、`verify_command`、`health_check`、`setup_command`、`presets`、`model_fallback` は卒業して無条件（preset / fallback / `/verify` / `/setup` / `/check`、spotlight、diagnostics ツール、重複読み込み省略は残る）。`test_loop` / `runaffectedtests` と `session_rewind` / rewind ルートは削除。`integration_review` は `agent_workspaces` に統合（ワークスペースレビューはその下で動作）。`agent_roster` は実験的なまま、`council` は実験フラグとして維持。 |
| `/setup` | 既定プレビュー、`apply` で書き込み。`--overwrite` 無しでは既存設定を保持し、異なる利用可能モデルが2つ以上のときだけ council を自動生成。スターターは `agent_roster`、`council`、`completion_review`、`task-graph`、`orchestration_agents`（`agent_workspaces` は自動有効化しない）。 |
