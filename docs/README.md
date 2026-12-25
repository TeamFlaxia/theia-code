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
| 完了監査 | `/goal` / `/ulw` の `--reviewer` / `--security` で実行ごとに指定。`orchestration.completion.agents` の設定既定値は非推奨・無視。`--task-only` とは併用不可。 |
| エージェント | 既定は `build` / `plan` / `explore` / `librarian` など。opt-in の `orchestration_agents` で `build` が Conductor、`plan` が Planner になる。 |
| TUI 実験 | `vcs-dock`、`task-graph-dock`、`client-mcp`、`project-dashboard` が既定 ON。`new-designs` は卒業済みで gate なし。TUI の `task-graph-dock` とサーバー側 `task-graph` は別物。 |
| ツール | `taskwrite` がタスクグラフの記録を担当。`todo` / `todowrite` ツールとフラグは削除済み（TUI は旧セッション履歴の `todowrite` を表示可能）。 |
