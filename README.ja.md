# Theia Code

[English](README.md) | 日本語

コードベースを理解し、予算を守り、自分の作業を検証し、大きな並列タスクを指揮できるコーディングエージェントを目指す、[opencode](https://github.com/anomalyco/opencode) のフォーカスしたフォークです。

> Theia Code（`theia-code` プロジェクト）は独立したフォークであり、Anomaly Innovations とは提携していません。OpenCode は Anomaly Innovations, Inc. の商標です。上流の変更を継続的にマージできるよう、上流のランタイムと `@opencode/*` パッケージ名前空間を維持しています。コマンドは `theiacode` で、`opencode` も互換エイリアスとして残ります。現在の追従先は上流 v2.6.3 です。

## 状態

早期開発中です。Theia Code は上流 opencode v2 を追従しています。TUI が主クライアントで、`packages/desktop` の実験的な Rune デスクトップアプリはソースまたは `release-tag.yml` がビルドするリリース成果物から実行できます。TUI は既定で日本語表示です。言語は **Settings → Language** で切り替えられます。

| ブランチ          | 用途                                                                     |
| ----------------- | ------------------------------------------------------------------------ |
| `main`            | Theia Code の開発ブランチ。フォーク機能はここに入ります。                |
| `upstream`        | 上流 `anomalyco/opencode` `dev` のクリーンなミラー。フォーク作業は禁止。 |
| `origin/upstream` | 同期用に取得する上流 `dev`。                                            |

## 機能

TUI は有効な実験機能を既定でオンにします。**Settings → Features** または Experiments ダイアログから個別に切り替えられます。

| 機能 | 内容 | ドキュメント |
| --- | --- | --- |
| Version control dock | タブバー横に jj / Git / Mercurial の状態を表示し、内蔵 VCS ビューを開きます。差分確認、bookmark / branch 管理、jj change の describe / split、Git の stage / commit / fetch / pull / push を TUI 内で行えます。`lazyjj` / `jjui` / `lazygit` は任意です。実験キー: `vcs-dock`。 | [docs/features/vcs-dock.md](docs/features/vcs-dock.md) |
| Task graph | オーケストレーション実行の宣言タスク・依存関係・実行状況を表示します。統一コマンドは `/ulw <instruction>`（既定で Goal + TaskRun + Core task scheduler、`--task-only` でタスクグラフのみ、任意で `--reviewer` / `--security` 完了監査）。`/goal <objective>` はタスクグラフなしの Goal 継続ループ、`/divide` は `/ulw` の互換エイリアスです。`/ulw pause\|resume\|clear` と `/goal pause\|resume\|clear` はセッション全体のオーケストレーションを制御します。TUI dock の実験キーは `task-graph-dock`、サーバー機能フラグは `task-graph`。jj リポジトリではタスクに bookmark と change を紐付けられます。 | [docs/features/task-graph.md](docs/features/task-graph.md) |
| File manager | 現在のセッションのロケーションを閲覧・プレビューする読み取り専用ブラウザ。`<leader>f` または `/files` で開きます。 | — |
| TUI tools | エージェントが実行中の TUI でターミナルを開けるようにします（サーバー対応が必要）。実験キー: `client-mcp`。 | — |
| Project dashboard | TASKS / VCS / FILES dock と並ぶフルペインのダッシュボード。使用量、アクティビティ、トップモデル、トークン使用量、予算、最近のセッションを全プロジェクトまたは単一プロジェクトで表示します。`/dashboard`（`/stats` 別名）、`<leader>d`、Dashboard ランチャーで開き、`esc` でチャットに戻ります。実験キー: `project-dashboard`。 | [docs/features/project-dashboard.md](docs/features/project-dashboard.md) |
| Desktop（実験的） | `packages/desktop` のネイティブ Rune デスクトップクライアント（`bun run dev:desktop`）。Theia Code のアイデンティティ、日本語既定、チャネル認識の `theiacode` サービスディスカバリ、`/orchestration` 編集（tier / candidates / presets / council / fallback / task profiles）、Settings › Theia Code Flags、読み取り専用の Project Dashboard / Task graph / Version control プラグインを含みます。 | [docs/features/desktop.md](docs/features/desktop.md) |

TUI の `new-designs` 実験は卒業済みで、再設計されたダイアログ・ピッカー・フッターが常に有効です。旧 `todo` / `todowrite` ツールは削除しましたが、TUI は旧セッションの `todowrite` 履歴表示を維持しています。プロンプト先頭の `ulw` / `ultrawork` キーワード起動と `task_scheduler` フラグは削除し、Core scheduler は `task-graph` が有効な間は常に動きます。旧 `prompt_spotlight`、`diagnostics`、`read_dedup`、`verify_command`、`health_check`、`setup_command`、`presets`、`model_fallback` フラグは卒業して無条件に有効になりました（機能自体は残ります）。`test_loop` / `runaffectedtests` と `session_rewind` / rewind ルートは削除し、`integration_review` は `agent_workspaces` に統合しました（ワークスペースレビューツールは `agent_workspaces` の下で動作します）。`agent_roster` は実験的なまま、`council` は実験フラグとして維持します。

モデル選択は役割ごとに明示します。エージェントは JSON の `agents` で定義し、`orchestration.tiers` が `small` / `medium` / `strong` をマップし、エージェントは順序付き候補モデル（`models` と `selection: "ordered" | "primary"`）や `provider/model#high` のようなバリアントを指定できます。`explore` と `librarian` は常に利用可能な読み取り専用の調査専門役で、同じ調査の追い質問には同じ子セッションを再利用できます。opt-in の `orchestration_agents` は `build` を **Conductor**（ファイルを直接編集せず task graph を所有し委譲する）、`plan` を **Planner**（読み取り専用で実行可能な task graph ハンドオフを作る）に置き換えます。portable scanner が読み取り専用と証明した shell コマンドは既定の確認を省略し（`shell_readonly` 有効時は Conductor の wildcard shell ask も越える）、変更を伴うコマンドは ask のままです。明示的な allow / ask / deny と resource 固有ルールが優先され、Conductor は `edit` / `write` / `patch` を拒否されます。opt-in の `auto_allow` は本来 ask の permission 判断を allow に変換しますが、明示的な deny ルールは常に優先され回避されません。全ビルドで既定 OFF で、`OPENCODE_FLAGS=auto_allow` または `experimental.auto_allow: true` で有効化します。`reviewer` / `security` / `designer` は常時登録の subagent 専用組み込みエージェント（primary では選べず、`agent_roster` にも依存しません）で、組み込み `/review [target]` は `reviewer` を、`/security [target]` は `security` を subagent 子セッションとして実行します。実験的な `agent_roster` は `observer` と `translator` だけを追加し（cheap-role の `small` 既定、委譲方針、候補プロンプト注入も含む）、実験的な `council` / `/council` は維持します。組み込み TUI `/commit [--all] [--amend] [--signoff] [--message <text>] [--push]` はプレビューと確認のうえコミットします（既定はステージ済みのみ、プッシュは明示 `--push` のときだけ）。preset（`/preset`）、`fallback` チェーン、`/verify`、`/setup`、`/check` は無条件に有効になりました。`/setup` は既定でプレビューし（`/setup apply [--global|--project]`、`--candidates`、tier / role / task / council / fallback ごとのオプション）、`--overwrite` を付けない限り既存の tier / agent / task / council / fallback / preset を保持し、利用可能な異なるモデルが2つ以上ある場合にだけ council を自動生成し、スターター フラグとして `agent_roster`、`council`、`completion_review`、`task-graph`、`orchestration_agents` を有効化します（`agent_workspaces` は自動有効化せず、卒業済みフラグは出力しません）。`/spec` は実験的なままです。詳細は [docs/features/feature-flags.md](docs/features/feature-flags.md) を参照してください。

フォーク固有の変更には、日本語インターフェース、スタンドアロンインストール向けのフォーク対応アップデート確認、復元された実験的 Rune デスクトップクライアントが含まれます。

## インストール

ビルド済み CLI バイナリは [releases ページ](https://github.com/TeamFlaxia/theia-code/releases) で公開されています。Linux は `opencode-<version>-<target>.tar.gz`、macOS / Windows は `.zip` をダウンロードし、`SHA256SUMS.txt` で検証して `theiacode` を `PATH` に置いてください（`opencode` も互換エイリアスとして使えます）。

設定は `~/.config/opencode` にあります。初回起動時に旧 `~/.config/theiacode` が存在すれば一度だけマージされます。

curl インストール版は `theiacode upgrade` でこのフォークの GitHub Releases を確認します。既定の更新方針は通知のみです。`"update": "auto"` をグローバル設定に書くと自動インストールします。npm / pnpm / Bun / Yarn / Vite+ インストールは npm の `@theiacode/cli` dist-tags を読み、Homebrew / WinGet は上流の更新サービスを使います。

ソースから実行するには Bun 1.4.4（`.bun-version` で固定）を入れます。

```bash
curl -fsSL https://bun.sh/install | bash -s "bun-v1.4.4"
bun install
bun run dev
```

## 開発

```bash
bun run dev            # ローカルビルドで V2 CLI + TUI
bun run dev:live       # インストール済み theiacode サービスに接続する開発 TUI
bun run dev:desktop    # packages/desktop の実験的 Rune デスクトップアプリ（Rust が必要）
bun run check          # lint + typecheck
```

`dev:live` は選出されたバックグラウンドサーバーを検出し、ローカル認証情報を注入します。開始ディレクトリを渡せます:

```bash
bun run dev:live /path/to/project
```

テストは必ずパッケージディレクトリから実行します（リポジトリルートでは実行しません）:

```bash
cd packages/core
bun run test
bun typecheck
```

`bun run test:fast` は `--parallel=4 --no-isolate` で並列実行します。`bun run test:affected` は影響パッケージを実行します。CI は `bun turbo test --affected --concurrency=2 -- --parallel=2 --no-isolate` を使います。ルートの `test` スクリプトは意図的に exit 1 します。

リポジトリ構成:

| パス                | 役割                                                    |
| ------------------- | ------------------------------------------------------- |
| `packages/schema`   | 共有スキーマ、永続イベント、設定型                      |
| `packages/core`     | ドメインロジック、永続化、ツール、セッション実行        |
| `packages/protocol` | 公開 HTTP API 定義                                      |
| `packages/server`   | HTTP サーバーとランタイム構成                           |
| `packages/client`   | 生成クライアントと SDK 向け型                           |
| `packages/cli`      | CLI、サービスライフサイクル、ACP                        |
| `packages/tui`      | ターミナル UI（主クライアント）                         |
| `packages/desktop`  | 実験的 Rune デスクトップクライアント（Cargo workspace） |
| `packages/plugin`   | サーバー / TUI プラグイン API                           |
| `docs/`             | フォークの設計ノートと運用ガイド                        |

セットアップ、CI、リリース、機能追加場所は [docs/development/development.md](docs/development/development.md) を参照してください。

## フォークでの作業

`main` から3語以内の短いハイフン区切り名でブランチを切ります。

```bash
git switch main
git switch -c code-index
```

コミット / PR タイトルは `feat(core): add symbol index` や `docs: update roadmap` のような conventional commit 形式にし、ブランチ名に `feat/` などの type 接頭辞を付けません。

新しい振る舞いは experimental から始めます:

- 設定は `experimental.*`
- HTTP は `/api/experimental/...`、OpenAPI 識別子は `experimental.<group>.<method>`
- SDK メソッドは `client.experimental.<group>.<method>`
- プラグインフックは `experimental.*`

依存方向は `Schema` → `Core` / `Protocol` → `Server` を守ります。Client runtime は `Schema` と `Protocol` に依存できますが、`Core` / `Server` には依存できません。公開 Protocol や Server `HttpApi` を変更したら `packages/client` で `bun run generate` を実行し、生成ファイルを直接編集しません。Rust 側の再生成には `rustfmt` が必要です。

このフォークは Changesets を使いません。`.changeset` ファイルを追加しないでください。

## 上流への追従

クリーンな `main` から同期ヘルパーを実行します:

```bash
bun run sync:upstream --tag v2.6.3   # 安定版まで同期
bun run sync:upstream                # upstream/dev まで同期
```

上流を fetch し、ローカル `upstream` ミラーを fast-forward し、`upstream-sync` ブランチ経由で `main` にマージし、コンフリクト時は推測せず停止します。解決後は `--continue`、ミラーも公開する場合は `--push-mirror` を使います。上流構造を取り込みつつフォーク機能を維持してください。詳細は [docs/development/upstream-sync.md](docs/development/upstream-sync.md)。`upstream` の書き換えやフォーク作業のコミットは禁止です。

## リリース

タグを push すると全対応ターゲット向け CLI をビルドし、GitHub Release を公開します:

```bash
git switch main
git pull
git tag v2.6.3-theia.1
git push origin v2.6.3-theia.1
```

## ドキュメント

- [docs/README.md](docs/README.md) — ドキュメント一覧
- [docs/agent/guide.md](docs/agent/guide.md) — エージェント・モデル・フラグの実践ガイド
- [docs/agent/orchestration.md](docs/agent/orchestration.md) — モデル、tier、preset、council、fallback
- [docs/agent/roster.md](docs/agent/roster.md) — エージェントロスター、権限、モデル選択、委譲
- [docs/features/task-graph.md](docs/features/task-graph.md) — `/ulw`、`/goal`、task graph、scheduler、検証、workspace
- [docs/features/feature-flags.md](docs/features/feature-flags.md) — すべての experimental フラグと設定フィールド
- [docs/features/vcs-dock.md](docs/features/vcs-dock.md) — VCS dock
- [docs/features/project-dashboard.md](docs/features/project-dashboard.md) — project dashboard
- [docs/features/desktop.md](docs/features/desktop.md) — 実験的デスクトップクライアント
- [docs/development/development.md](docs/development/development.md) — 開発、テスト、TUI プラグイン、リリース
- [docs/development/upstream-sync.md](docs/development/upstream-sync.md) — 上流同期ワークフロー
