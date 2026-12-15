# Theia Code

[English](README.md) | 日本語

コードベースを理解し、予算を守り、自分の作業を検証できるコーディングエージェントを求める開発者のための、[opencode](https://github.com/anomalyco/opencode) のフォーカスしたフォークです。

> Theia Code（`theia-code` プロジェクト）は独立したフォークであり、Anomaly Innovations とは提携していません。OpenCode は Anomaly Innovations, Inc. の商標です。上流の変更を継続的にマージできるよう、ランタイムと `@opencode/*` パッケージ名前空間は上流のまま維持しています。現在は上流 v2.4.2 を追従しています。

## ステータス

初期開発中です。Theia Code は上流の opencode v2 を追従しており、TUI ファーストです。デスクトップアプリと Web UI は削除済みで、ターミナルインターフェースが唯一のクライアントです。TUI の表示言語は既定で日本語です。英語に切り替えるには **設定 → 言語** を使います。

| ブランチ          | 用途                                                                                          |
| ----------------- | --------------------------------------------------------------------------------------------- |
| `main`            | Theia Code の開発ブランチ。フォークの機能はここに入ります。                              |
| `upstream`        | 上流 `anomalyco/opencode` の `dev` をそのまま保持するミラー。フォークのコミットは置きません。 |
| `origin/upstream` | 同期に使う上流の `dev`。                                                                      |

## 機能

バージョン管理ドック、タスクグラフ、ファイルマネージャーはこのフォークで実装した機能です。TUI ツールと新しいデザインは上流由来の機能で、このフォークでは設定画面に表示し、既定で有効にしています。

TUI では以下の機能がすべて既定で有効です。**設定 → 機能**、または「実験的機能」ダイアログから個別にオン・オフできます。

| 機能                 | 内容                                                                                                                                                                                                                                                                                                              | ドキュメント                                 |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------- |
| バージョン管理ドック | タブバーの横に jj・Git・Mercurial の状態を表示し、内蔵のバージョン管理ビューを開きます。TUI を離れずに diff の確認、ブックマーク／ブランチの管理、jj チェンジの describe や split、Git のステージ・コミット・fetch・pull・push ができます。`lazyjj`・`jjui`・`lazygit` は任意の外部ツールとして引き続き使えます。 | [docs/features/vcs-dock.md](docs/features/vcs-dock.md)         |
| タスクグラフ         | エージェントのタスク、依存関係、実行状況をグラフで表示します。`/divide <指示>` は指示をタスクグラフに分割し、依存順に作業を進めます。依存関係のないタスクはサブエージェントで並列に実行します。jj リポジトリではタスクにブックマークとチェンジを紐付けられます。                                                  | [docs/features/task-graph.md](docs/features/task-graph.md)     |
| ファイルマネージャー | 現在のセッションの場所を閲覧し、プレビューする読み取り専用ブラウザです。`<leader>f` または `/files` で開きます。                                                                                                                                                                                                  | —                                            |
| TUI ツール           | エージェントが実行中の TUI 内にターミナルを開けるようにします（サーバー側の対応が必要です）。                                                                                                                                                                                                                     | —                                            |
| 新しいデザイン       | 刷新された TUI の画面をプレビューします。                                                                                                                                                                                                                                                                         | —                                            |

モデルの選択は役割ごとに明示します。エージェントは JSON の `agents` で定義し、`model` を書かなければ親セッションのモデルを継承します。タスク種別による自動配分は行いません。役割ごとのモデルに加えて、experimental フラグで `subagent` の実行時モデル上書き、モデル系統別プロンプト（GPT / Claude / GLM / Kimi / DeepSeek など）、Council（同じ質問を複数モデルへ並列で投げ、必要なら統合モデルが回答をまとめる。ツールと `/council`）、失敗したリクエストだけを次のモデルで再試行する `fallback` 昇格チェーン、セッション中にモデル一式を切り替える `presets` と `/preset`、プロンプト先頭の `ultrawork` / `ulw` による計画的な実行を提供します。`agent_roster` フラグは `librarian` / `architect` / `reviewer` / `designer` / `observer` を追加し、読み取り中心の役割にはプロバイダの small モデルを既定にします。`/roster`（別名 `/model-router`、`/router`）は全エージェントを読み取り専用で一覧し、利用できないモデルには印を付けます。`verify_command` フラグは `/verify` を追加します。ダッシュボードの AGENTS にはエージェント別の steps・トークン・コストが出ます。詳しくは [docs/agent/guide.md](docs/agent/guide.md)、[docs/agent/orchestration.md](docs/agent/orchestration.md)、[docs/agent/roster.md](docs/agent/roster.md) を参照してください。

このほか、日本語インターフェース、スタンドアロンインストール向けのフォーク対応アップデート確認、デスクトップ／Web クライアントの削除もフォーク固有の変更です。

## インストール

ビルド済みの CLI バイナリは [リリースページ](https://github.com/TeamFlaxia/theia-code/releases) で公開しています。Linux は `opencode-<version>-<target>.tar.gz`、macOS と Windows は `.zip` を取得し、`SHA256SUMS.txt` で検証してから `theiacode` を `PATH` に置いてください（`opencode` コマンドも互換エイリアスとして使えます）。

設定ディレクトリは `~/.config/opencode` です（上流と同じ）。旧 `~/.config/theiacode` の設定は初回起動時に `~/.config/opencode` へ一度だけマージされます。

curl でインストールしたビルド（`~/.opencode/bin/opencode`）は、`theiacode upgrade` でこのフォークの GitHub Releases を確認します。既定の更新ポリシーは通知のみです。自動インストールを有効にするには、グローバル設定で `"update": "auto"` を指定します。パッケージマネージャー経由のインストールは、引き続き上流の更新サービスを使います。

ソースから実行する場合は、Bun 1.4.4（`.bun-version` で固定）を導入します。

```bash
curl -fsSL https://bun.sh/install | bash -s "bun-v1.4.4"
bun install
bun run dev
```

## 開発

```bash
bun run dev            # ローカルビルドの V2 CLI / TUI
bun run dev:live       # インストール済み theiacode サービスに接続する開発用 TUI
bun run check          # lint + typecheck
```

`dev:live` は選択中のバックグラウンドサーバーを検出し、ローカル資格情報を注入します。対象ディレクトリを指定する場合はスクリプトの後ろに渡します。

```bash
bun run dev:live /path/to/project
```

テストは必ずパッケージディレクトリから実行します。リポジトリルートからの実行はブロックされています。

```bash
cd packages/core
bun run test
bun typecheck
```

`bun run test:fast` はローカル反復向けにテストファイルを `--parallel=4 --no-isolate` で並列実行します。リポジトリルートの `bun run test:affected` も同じテストランナー並列度で、変更の影響を受けるパッケージだけをテストします。CI は `bun turbo test --affected --concurrency=2 -- --parallel=2 --no-isolate` を実行します（turbo の同時実行数 2、パッケージごとにテストワーカー 2 並列）。ルートの `test` は意図的に終了コード 1 で終了します（テストはパッケージディレクトリから実行してください）。

リポジトリ構成:

| パス                | 役割                                             |
| ------------------- | ------------------------------------------------ |
| `packages/schema`   | 共有スキーマ、永続イベント、設定型               |
| `packages/core`     | ドメインロジック、永続化、ツール、セッション実行 |
| `packages/protocol` | 公開 HTTP API 定義                               |
| `packages/server`   | HTTP サーバーとランタイム合成                    |
| `packages/client`   | 生成クライアントと SDK 向け型                    |
| `packages/cli`      | CLI、サービスライフサイクル、ACP                 |
| `packages/tui`      | ターミナル UI（唯一のクライアント）              |
| `packages/plugin`   | サーバー／TUI プラグイン API                     |
| `docs/`             | フォークの設計ノートと運用ガイド                 |

セットアップの詳細、上流の取り込み手順、CI、リリース、機能の追加場所は [docs/development/development.md](docs/development/development.md) を参照してください。

## フォークでの作業

`main` から、3語以内の短いハイフン区切り名でブランチを切ります。

```bash
git switch main
git switch -c code-index
```

コミットと PR のタイトルは `feat(core): add symbol index` や `docs: update roadmap` のような conventional commit 形式にします。ブランチ名には `feat/` などの種別接頭辞を付けません。

新しい振る舞いは experimental から始めます。

- 設定は `experimental.*`
- HTTP は `/api/experimental/...`、OpenAPI 識別子は `experimental.<group>.<method>`
- SDK は `client.experimental.<group>.<method>`
- プラグインフックは `experimental.*`

依存方向は `Schema` → `Core` / `Protocol` → `Server` に従います。クライアントコードは `Schema` と `Protocol` に依存できますが、`Core` と `Server` を参照してはいけません。公開 Protocol または Server の `HttpApi` を変更したら、`packages/client` で `bun run generate` を実行します。生成ファイルは手で編集しません。

このフォークは Changesets を使いません。`.changeset` ファイルを追加しないでください。

## 上流の取り込み

クリーンな `main` から同期ヘルパーを実行します。

```bash
bun run sync:upstream --tag v2.4.2   # 安定リリースまで取り込む
bun run sync:upstream                # upstream/dev まで取り込む
```

上流を fetch し、ローカルの `upstream` ミラーを fast-forward で更新してから、`upstream-sync` ブランチ経由で `main` にマージします。コンフリクトは推測せず停止するため、解消後に `--continue` を使います。`--push-mirror` を付けると、このフォークの `upstream` ブランチにもミラーを公開します。コンフリクトは上流の構造を保ちながら、このフォークの機能を優先して解消してください。詳しくは [docs/development/upstream-sync.md](docs/development/upstream-sync.md) を参照。`upstream` は上流の参照用に保ち、書き換えません。

## リリース

タグを push すると、対応するすべてのターゲット向けに CLI をビルドし、GitHub Release を公開します。

```bash
git switch main
git pull
git tag v2.4.2-theia.1
git push origin v2.4.2-theia.1
```

フォークのタグは上流の semver 本体に `-theia.N` を付けます。`N` は上流のベースバージョンごとに 1 から始めます。タグは `v<major>.<minor>.<patch>[-prerelease]` の形式で、タグのコミットが `main` の祖先である必要があります。`-` を含むタグは prerelease として公開されます。リリースワークフローは 12 ターゲット分の CLI をビルドし、Linux は `tar.gz`、macOS と Windows は `zip` にまとめ、`SHA256SUMS.txt` と一緒に公開します。ジョブ構成は [docs/development/development.md](docs/development/development.md#リリース) を参照してください。

## ドキュメント

- [docs/README.md](docs/README.md) — フォークの方針、現在の機能棚卸し、スコープ
- [docs/agent/guide.md](docs/agent/guide.md) — エージェントとモデル制御の使い方ガイド
- [docs/agent/roster.md](docs/agent/roster.md) — エージェントのロスター、役割ごとのモデルとバリアント、委譲の方針
- [docs/agent/orchestration.md](docs/agent/orchestration.md) — モデル制御、Council、昇格チェーン、起動キーワード
- [docs/features/feature-flags.md](docs/features/feature-flags.md) — 実験的フラグの一覧、既定値、opt-in / local-only、切替方法
- [docs/features/task-graph.md](docs/features/task-graph.md) — タスクグラフと `/divide`
- [docs/features/vcs-dock.md](docs/features/vcs-dock.md) — 内蔵バージョン管理ビュー
- [docs/features/project-dashboard.md](docs/features/project-dashboard.md) — ダッシュボードドック（全プロジェクト既定、プロジェクト切替付き）
- [docs/development/development.md](docs/development/development.md) — セットアップ、ブランチ運用、上流の取り込み、検証、リリース
- [docs/development/upstream-sync.md](docs/development/upstream-sync.md) — 上流ミラー用ヘルパー、コンフリクト対応、バージョンタグ
- [docs/plans/agent-extension-plan.md](docs/plans/agent-extension-plan.md) — エージェント基盤の大規模拡張計画（LSP・アンカー・仕様・点検）
- [docs/plans/implementation-plan.md](docs/plans/implementation-plan.md) — 「今後の候補」の実装計画（履歴・完了済み）
- [docs/plans/harness-improvements.md](docs/plans/harness-improvements.md) — Command Code との比較から決めたハーネス改良（H1–H4）
- [docs/archive/model-router.md](docs/archive/model-router.md) — 廃止したモデル自動配分プラグインと移行手順
- [AGENTS.md](AGENTS.md) — 実装とスタイルのルール
- [CONTRIBUTING.md](CONTRIBUTING.md) — コントリビューションの手順

## ライセンス

MIT。[LICENSE](LICENSE) を参照してください。
