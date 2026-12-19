# Theia Code ドキュメント

opencode v2（上流ブランチ `upstream`）を出発点に、開発体験を強化したフォーク **Theia Code**（`theia-code`）の設計方針、現在の機能、今後の候補をまとめる場所です。

## 開発方針

- 上流（`anomalyco/opencode`）の `dev` ブランチを継続的に取り込み、差分を小さく保つ。同期は `bun run sync:upstream`（[upstream-sync.md](development/upstream-sync.md)）を使い、ミラーを直接書き換えない。
- まずはブランディングと設定だけを分け、ワークスペースのパッケージスコープ（`@opencode/*`）は当面変更しない。スコープ改名は上流マージを壊すため、npm へ公開するターボールのマニフェストだけ `@theiacode/*` に改名する。
- 新しい振る舞い・エンドポイントは既存ルールに従って **experimental** から始める。
  - 設定は `experimental.*`
  - HTTP は `/api/experimental/...`、OpenAPI 識別子は `experimental.<group>.<method>`、SDK は `client.experimental.<group>.<method>`
  - 昇格時は PR の説明とリリースノートに記載する
- 依存方向は `Schema` → `Core` / `Protocol` → `Server`。`Client` は `Schema` と `Protocol` のみに依存し、`Core` / `Server` を参照しない。
- 追加するツールは `packages/core/src/tool/plugin/*` の既存パターン（`export const Plugin = { id, effect }`）で実装し、`Effect.fn` で名前を付ける。

## ブランチ

- `main` … Theia Code の開発基準ブランチ（`upstream` から作成済み）
- `upstream` … 上流 `anomalyco/opencode` の `dev` をそのまま保持するミラー。フォークのコミットは置かない
- 作業ブランチは `main` から切り、最大3語のハイフン区切り（例: `code-index`, `session-search`）
- 上流追従は `origin/upstream` を `main` にマージして行う
- コミット / PR タイトルは `type(scope): summary`

> リポジトリ直下の `AGENTS.md` は上流向けの記述を含むため、フォーク向けの基準（`main`）を冒頭に追記している。上流へ還元できる変更は `origin/upstream` との差分が最小になるよう心がける。

## ドキュメント

### agent/

- [agent/guide.md](agent/guide.md) — エージェントとモデル制御の使い方ガイド（はじめに読む）
- [agent/roster.md](agent/roster.md) — エージェントのロスター、役割ごとのモデル指定、委譲の方針、`/orchestration` ハブ
- [agent/orchestration.md](agent/orchestration.md) — モデル制御、`orchestration.tiers`、設定リファレンス、Council、昇格チェーン、プリセット、起動キーワード、タスクスケジューラ設定（`orchestration`）、タスクワークスペース隔離（`isolation` / `merge`）、`/setup`・`/check`、実験的 HTTP API（`/api/experimental/orchestration`）、トラブルシューティング

### features/

- [features/feature-flags.md](features/feature-flags.md) — 実験的フラグの一覧、既定値、opt-in / local-only（`agent_workspaces` を含む）、切替方法、スケジューラ計測（ワークスペースイベントを含む）
- [features/task-graph.md](features/task-graph.md) — Task graph、`/divide`、Core タスクスケジューラと検証、タスクごとの git worktree / jj workspace 隔離と統合（manual / auto / conflict / target-dirty）、TUI ワークスペース表示
- [features/vcs-dock.md](features/vcs-dock.md) — バージョン管理ドックと内蔵 VCS ビュー
- [features/project-dashboard.md](features/project-dashboard.md) — ダッシュボードドック（全プロジェクト既定、プロジェクト切替付き）

### development/

- [development/development.md](development/development.md) — セットアップ、ブランチ運用、上流の取り込み、検証、CI、リリース
- [development/upstream-sync.md](development/upstream-sync.md) — 上流ミラー同期ヘルパーと `v<base>-theia.N` タグ

### plans/

- [plans/agent-extension-plan.md](plans/agent-extension-plan.md) — エージェント基盤の大規模拡張計画（LSP・アンカー・仕様・点検）と決定事項（タスクワークスペース隔離を含む）
- [plans/implementation-plan.md](plans/implementation-plan.md) — 「今後の候補」の実装計画（履歴・完了済み）
- [plans/harness-improvements.md](plans/harness-improvements.md) — Command Code との比較から決めたハーネス改良 H1–H4（引数エイリアス修復、読み取り専用シェル高速路、圧縮トリム、diagnostics ツール）
- [plans/performance-ux-plan.md](plans/performance-ux-plan.md) — メモリ・速度・プロンプト効率・キャッシュヒット率・軽量性・TUI の使いやすさとバグ修正を扱う最終計画（2026-12-17 提案）

### archive/

- [archive/model-router.md](archive/model-router.md) — 廃止したモデル自動配分プラグインと移行手順

## 現在の機能

| 領域           | 機能                                                                                                                                                                                                                          | 主な実装場所                                                                                                                                                      |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| UI             | TUI が唯一のクライアント。タブ、ワークスペース、テーマ、音声、統計を備える。表示言語は日本語が既定で、英語へ切り替えられる。デスクトップ / Web UI は削除済み                                                                  | `packages/tui/`, `packages/tui/src/i18n/index.tsx`                                                                                                                |
| バージョン管理 | タブバー横の VCS ドックと内蔵ビュー。jj / Git / Mercurial の状態、diff、ブックマーク / ブランチ、jj の describe / split、Git の stage / commit / fetch / pull / push を扱う。`lazyjj` / `jjui` / `lazygit` は任意の外部ツール | `packages/tui/src/component/vcs-*.tsx`, `packages/tui/src/context/vcs.tsx`, `packages/core/src/vcs/`                                                              |
| タスク         | Task graph と `/divide`。タスク、依存関係、実行状況をライブ表示し、jj のブックマーク / チェンジを紐付けられる。`task_scheduler` 有効時は `orchestration.scheduler` / `orchestration.tasks` の設定で Core がタスクを並列実行・検証する。`agent_workspaces` を opt-in で有効にすると、タスクごとに git worktree / jj workspace を隔離し、`isolation` / `merge`（既定は manual、auto 統合、競合・target-dirty 検出、TTL と孤児掃除）を扱う。TUI の Task graph 詳細ペインにワークスペース状態・ブランチ / ブックマーク / チェンジ・競合を表示する | `packages/tui/src/component/task-graph-*.tsx`, `packages/tui/src/context/task-graph.tsx`, `packages/core/src/plugin/{goal,scheduler}.ts`, `packages/core/src/scheduler.ts`, `packages/core/src/session/task-workspace.ts`, `packages/schema/src/task-graph.ts`, `packages/schema/src/config/orchestration.ts` |
| モデル         | モデルの選択は役割ごとの設定と `orchestration.tiers` で明示する。エージェントは JSON の `agents` で定義し、`model` を書かなければティア／候補／プリセット／セッションの解決順に従う（[agent/roster.md](agent/roster.md)）。`agent_roster` フラグで `librarian` / `architect` / `reviewer` / `security` / `designer` / `observer` / `translator` の7役と委譲方針の注入を有効にし、`explore` / `librarian` / `observer` など読み取り中心の役割には `small` ティアを既定にする（`orchestration.tiers.small` 優先）。`/orchestration`（別名 `/roster`、`/router`、`/model-router`）はオーケストレーションハブで、解決済みモデルと理由の確認・編集、プリセット、タスク、Council / Fallback をマージパッチ経由で扱う。タスク種別による自動配分は行わない（[archive/model-router.md](archive/model-router.md)） | `packages/schema/src/config/agent.ts`, `packages/core/src/plugin/agent.ts`, `packages/core/src/plugin/roles.ts`, `packages/core/src/plugin/delegation.ts`, `packages/tui/src/component/dialog-roster.tsx`, `docs/agent/roster.md` |
| 検証           | `verify_command` フラグで `/verify` を追加。影響テストと最寄りパッケージの `typecheck` を実行し、`## Verify` レポートとしてセッションに返す（チェックポイントは作らない）。タスクスケジューラは `off` / `typecheck` / `task` / `integration` の構造化検証を実行し、隔離ワークスペースのタスクはワークスペース内で検証してから統合する。7役のロスターと委譲方針は `agent_roster` フラグ | `packages/core/src/plugin/{verify,scheduler}.ts`, `packages/core/src/metrics/scheduler.ts` |
| セットアップ   | `setup_command` フラグで `/setup` を追加（フラグ無効時も呼べ、有効化方法を案内）。利用可能なモデルから最小の `orchestration.tiers` マッピングと必要なフラグだけを生成し、`/setup apply [project]` でマージパッチ適用する（`--pinned` / `--candidates` あり）。新規ドキュメントには `$schema` を書き込む。展開済みの `agents` / `presets` / `council` / `tasks` は書かない。TUI の `/orchestration` ハブにはモデル設定ウィザードがある | `packages/core/src/plugin/setup.ts`, `packages/core/src/plugin/roles.ts` |
| モデル制御     | 役割ごとのモデル指定に加えて、`orchestration.tiers`（small/medium/strong）の設定とプロバイダ相対フォールバック、実行時のモデル上書き、モデル系統別プロンプト（GPT / Claude / GLM / Kimi / DeepSeek など）、Council（複数モデル比較と任意の統合。ツールと `/council`）、プリセット切替（`presets` + 永続化されるトップレベル `preset` + `/preset`）、昇格チェーン（`fallback`、`null` でクリア）、起動キーワード（`ultrawork` / `ulw`）、`orchestration` のスケジューラ上限・タスクプロファイル（組み込み既定あり、フィールドマージと `null` 削除）を提供する。`/check` はモデル参照・ティア解決・前提フラグ・不正候補・参照不整合・隔離不一致を `Fix:` 付きで点検する。`GET /api/experimental/orchestration` と `POST /api/experimental/orchestration/plan`（SDK では `client.experimental.orchestration.*`）を提供する。すべて experimental フラグで個別に gate する（[agent/orchestration.md](agent/orchestration.md)） | `packages/core/src/plugin/{optimize,roles,fallback,orchestration,council-command,health,setup,scheduler}.ts`, `packages/core/src/plugin/agent.ts`, `packages/core/src/tool/plugin/{subagent,council}.ts`, `packages/core/src/session/stats.ts`, `packages/core/src/plugin/system-prompt/`, `packages/schema/src/config/orchestration.ts` |
| JSON 設定      | `opencode.json` / `opencode.jsonc` で `$schema`、コメント、末尾カンマを使える。`packages/schema/schema/config.json` は生成済みスキーマで、`orchestration.scheduler` の隔離・ワークスペース設定を含み、`bun run config:schema` / `config:schema:check` で再生成・検証する。`orchestration` の未知キーや camelCase / kebab-case の誤りは正規の snake_case 名を提案する | `packages/schema/script/config-schema.ts`, `packages/schema/schema/config.json`, `packages/core/src/config/normalize.ts` |
| セッション     | セッション、サブエージェント、バックグラウンド実行、compaction、revert、transfer。エージェントは config と Markdown で定義でき、役割ごとにモデルとバリアントを指定できる（既定は親モデルの継承）。詳細は [agent/roster.md](agent/roster.md) | `packages/core/src/session/`, `packages/schema/src/config/agent.ts`, `packages/core/src/plugin/agent.ts`                                                       |
| 実行制御       | 実行キュー、再開、最大ステップ、リトライ、モデルフォールバック                                                                                                                                                                | `packages/core/src/session/runner/`, `run-coordinator.ts`                                                                                                         |
| 作業環境       | worktree、スナップショット、diff、VCS 連携                                                                                                                                                                                    | `packages/core/src/worktree.ts`, `snapshot.ts`, `vcs/`                                                                                                            |
| ツール         | read / write / edit / patch / glob / grep / shell / webfetch / websearch / subagent / skill / todo / taskwrite。別ハーネスの引数名（`old_string` など）は検証前に正規名へ改名し、モデルに正規形を返す                                                | `packages/core/src/tool/plugin/`, `plugin/tool-input-repair.ts`                                                                                                                                  |
| 自動化         | スケジュール実行、ゴール（`/goal`）、サイド質問（`/btw`）                                                                                                                                                                     | `packages/core/src/schedule.ts`, `packages/tui/src/feature-plugins/prompt/goal.tsx`, `btw.tsx`                                                                    |
| 安全性         | パーミッション、管理ポリシー、使用量上限（Console ワークスペース）。読み取り専用と判定したシェルコマンドは既定の確認を省く（shell_readonly フラグ）                                                                                                          | `packages/core/src/permission/`, `managed-policy.ts`, `usage-limits.ts`, `shell/parse.ts`                                                                                           |
| チェックポイント | 名前付きチェックポイントの作成・一覧・差分と、明示パス限定の復元（user 専用、復元前に自動キャプチャ）。復元後は対象パスを検証し、一致しなければ復元前の状態へ戻す。 | `packages/core/src/checkpoint/`, `packages/protocol/src/groups/checkpoint.ts`                                                                                     |
| リワインド       | `/api/experimental/rewind` で指定メッセージへ巻き戻す。scope は `files`（ファイルのみ復元）、`conversation`（以降のメッセージを削除）、`both`（ファイル復元後にメッセージ削除）。session_rewind フラグ | `packages/core/src/session/revert.ts`, `packages/protocol/src/groups/rewind.ts`                                                                                    |
| 予算ガード       | experimental.budget.session のトークン/コスト上限をステップ単位で強制（ask/deny）。`/budget_guard` でプロジェクト／グローバルの両方を編集でき、DASHBOARD に使用量バーを表示する。budget_guard フラグ                                                                                                                        | `packages/core/src/session/runner/budget.ts`, `packages/schema/src/config/budget.ts`, `packages/tui/src/component/dialog-budget-guard.tsx`, `packages/tui/src/component/dashboard.tsx`                     |
| テストループ     | runaffectedtests ツールが影響テストを実行し、失敗時にチェックポイントを作成。test_loop は opt-in                                                                                                                              | `packages/core/src/tool/plugin/test-run-affected.ts`                                                                                                              |
| 履歴検索         | TUI の /history でセッションの全文検索（sqlite_fts 索引経由）。コマンドは常に表示し、索引が未構築ならダイアログ内で有効化方法を案内する。                                                                                          | `packages/tui/src/ui/dialog-session-search.tsx`, `packages/protocol/src/groups/session.ts`                                                                       |
| プロンプト保護   | webfetch / websearch の結果を untrusted としてマーキング（モデルメッセージ構築時のみ合成）。prompt_spotlight フラグ                                                                                                            | `packages/core/src/prompt/spotlight.ts`                                                                                                                           |
| workspace サブエージェント | subagent を独立 worktree で実行（jj リポジトリは jj workspace、git は git worktree）し、pin でセッションを紐付け。agent_workspaces は opt-in で、`task_scheduler` のタスク隔離も同じフラグで gate する                                               | `packages/core/src/session/workspace-spawn.ts`, `packages/core/src/worktree/jj.ts`, `packages/core/src/session-workspace/`                     |
| 統合レビュー     | reviewworkspaces ツールが子 worktree 群の変更を要約し、複数 worktree で触られたファイルを競合候補として提示（マージは user 専用）。integration_review は opt-in                                      | `packages/core/src/tool/plugin/integration-review.ts`                                                                             |
| フラグ管理       | `/flags` または Settings → Features の「Experimental flags」から、全 experimental フラグの解決済み状態（on/off と env/config/default の source）を表示し、global config の `experimental.<key>` を切替・リセットできる。`/flags` は標準で常に利用可能で、Settings → Features の「Experimental flags」も同じダイアログを開く（一覧は [features/feature-flags.md](features/feature-flags.md)） | `packages/tui/src/component/dialog-feature-flags.tsx`, `packages/tui/src/component/dialog-config.tsx`, `packages/protocol/src/groups/flag.ts` |
| 更新           | `theiacode upgrade` は curl インストール版でフォークの GitHub Releases、npm / pnpm / bun / yarn / vp 管理版は npm レジストリの `@theiacode/cli` dist-tags（channel 別 latest / beta）を参照する。brew / winget は上流の更新サービスを使う | `packages/cli/src/services/updater.ts`, `updater-release.ts`                                                                                                      |
| 拡張           | サーバープラグイン / TUI プラグイン、MCP                                                                                                                                                                                      | `packages/plugin/`, `packages/core/src/mcp/`                                                                                                                      |

### 機能トグル

TUI ローカルの experimental 設定は `packages/tui/src/config/index.tsx` で既定を定義しており、次の機能を既定で有効にしている。

- `vcs-dock` … バージョン管理ドック
- `task-graph` … Task graph と `/divide`（core の `ConfigFlag` にも同名のフラグがある。スケジューラのワークスペース状態表示も含む）
- `client-mcp` … エージェントが TUI 内にターミナルを開く TUI ツール
- `new-designs` … 刷新された TUI デザインのプレビュー
- `project-dashboard` … Project dashboard ドック

`experimental.vcs-dock`、`client-mcp`、`new-designs`、`project-dashboard` は TUI ローカルの実験キーで、**Settings → Features**（日本語表示では **設定 → 機能**）または Experiments ダイアログから個別にオン / オフできる。`project-dashboard` は core の `ConfigFlag` レジストリには含まれない。

一方、core の `ConfigFlag` レジストリ（`packages/schema/src/config/flag.ts`）にあるフラグ（`task-graph`、`agent_roster` など。一覧は [features/feature-flags.md](features/feature-flags.md)）は `Flag.enabled("<key>")` で解決され、`/flags` と Settings → Features → Experimental flags で状態確認・切替ができる。core フラグは local/dev ビルドで既定 on、リリースビルドで既定 off（opt-in / local-only を除く）なので、TUI 以外のクライアントやテスト fixture では必要に応じて `experimental.<key>` や `OPENCODE_FLAGS` で明示的に有効化する。`agent_workspaces` は opt-in only で、local/dev でも `OPENCODE_FLAGS=all` や `experimental.all_flags` では有効にならず明示が必要です。`task_scheduler` の共有以外のタスク隔離（`isolation`）もこのフラグで gate されます。

TUI の組み込み既定値は、日本語、ダークテーマ、縦タブ、上記 experimental 機能の有効化です。テスト用 fixture は従来の既定値を明示して分離しています。

## 今後の候補

実装したものは「現在の機能」へ移してここから外します。

2026-12-04 時点: 元の候補 #2〜#6 は全て実装済み（上の表へ移動。マルチエージェント編成は C2-min → C2-auto → C3 → 統合レビューまで完了）。「#1 コードインテリジェンス層」は**実装しない**（実測の grep 空振り率 10.1% で十分な探索精度が実証され、opencode の軽量性を優先する方針として下の非目標へ移動）。

2026-12-17 提案: 性能・UI/UX 最適化の最終計画を [plans/performance-ux-plan.md](plans/performance-ux-plan.md) にまとめた。実装はフェーズ 0（計測基盤）から順に進める。

実装の進め方・フェーズ分割・撤退条件は [plans/implementation-plan.md](plans/implementation-plan.md)（履歴・完了済み）にまとめている。

## 非目標（当面）

- コードインテリジェンス層（シンボル索引・依存グラフ・影響範囲）。実測の grep/glob 空振り率 10.1% で LLM の探索精度は十分と実証されており、opencode の軽量性を優先する方針として**恒久的に実装しない**。
- `explore` サブエージェントの `external_directory` 権限（現在 `allow`）を `ask`/`deny` へ厳格化すること。**恒久的に実装しない**（2026-12-08）。理由: モノレポやドットファイルリポジトリではワークスペース外の読み取りが正当に必要なため。プロンプトでワークスペース内に留まるよう指示する方を採る。
- 上流のリリースチャネルやテレメトリ基盤の置き換え。
- パッケージ名・バイナリ名の全面改名（機能検証が済むまで保留）。
- 独自クラウドサービスへの依存追加。ローカル完結を優先する。
- タスクワークスペースの Mercurial 対応。**恒久的に実装しない**（2026-12-17）。Mercurial はタスクワークスペースでは非対応（今後も対応しない恒久的な非目標）。既存の VCS ドック / Core の VCS プロバイダの Mercurial 対応は変更しない。
