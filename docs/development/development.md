# 開発ガイド

## 前提

- Bun 1.4.4（`.bun-version` で固定、`packageManager` も `bun@1.4.4`）
- Git
- ripgrep（`rg`）。`packages/core` の検索テストが使う。無いと多数のテストが失敗する
- 任意: `lsof`（サービス系テストのポート所有者表示）
- 任意: Rust ツールチェーン（`rustup`、`packages/desktop/rust-toolchain.toml` に従う）とデスクトップの OS 依存。`packages/desktop` を開発・実行する場合に必要
- 任意: インストール済みの `theiacode`（`bun run dev:live` を使う場合）

初回は Bun を導入してから依存をインストールする。

```bash
curl -fsSL https://bun.sh/install | bash -s "bun-v1.4.4"
bun install
```

`postinstall` で `packages/core` の `node-pty` 修正が走る。失敗した場合は Bun のバージョンを確認する。

## 起動

```bash
bun run dev              # ローカルビルドの CLI / TUI
bun run dev:live         # インストール済み theiacode サービスに接続
bun run dev:live /path   # 対象ディレクトリを指定
bun run dev:desktop      # 実験的 Rune デスクトップアプリ（packages/desktop）
```

`dev:live` は `theiacode service status` でサーバーを探し、`theiacode service get password` の資格情報を注入する。`opencode` コマンドは互換エイリアスとして引き続き使える。TUI のストレージチャネルは `dev` を使うため、インストール済みクライアントとタブ状態が揃う。

デスクトップアプリは experimental として `packages/desktop` に復活している。`bun run dev:desktop` で `cargo run -p opencode-desktop` を起動するか、`packages/desktop` で `cargo run -p opencode-desktop -- --live` を実行する。プラグインで `/orchestration` 編集、Theia Code Flags、Project Dashboard、Task graph、VCS ビューを提供し、Rune の日本語カタログは全 787 キーを翻訳済み。詳細と検証方法は [docs/features/desktop.md](../features/desktop.md) と [packages/desktop/README.md](../../packages/desktop/README.md) を参照。

明示的に `--server` を渡した場合は、クライアントバージョン差でサービスが置き換えられない。暗黙接続では置き換わることがあるため、ライブセッションを守りたいときは `dev:live` を使う。

## リポジトリ構成

| パス                | 役割                                |
| ------------------- | ----------------------------------- |
| `packages/schema`   | 共有スキーマ・永続イベント・設定型  |
| `packages/core`     | ドメインロジックと永続化            |
| `packages/protocol` | 公開 HTTP API 定義                  |
| `packages/server`   | HTTP サーバーとランタイム合成       |
| `packages/client`   | 生成クライアント                    |
| `packages/cli`      | CLI とサービスライフサイクル        |
| `packages/tui`      | ターミナル UI（主要クライアント）  |
| `packages/desktop`  | 実験的な Rune デスクトップクライアント（Cargo ワークスペース） |
| `packages/plugin`   | プラグイン API                      |
| `docs/`             | このフォークの設計・運用ガイド      |

## ブランチ

| ブランチ          | 用途                                                                              |
| ----------------- | --------------------------------------------------------------------------------- |
| `main`            | Theia Code の開発基準。機能追加はここから分岐する                                |
| `upstream`        | 上流 `anomalyco/opencode` の `dev` を保持するミラー。フォークのコミットを置かない |
| `origin/upstream` | 上流の `dev`。同期に使う                                                          |

作業ブランチは `main` から切り、3語以内のハイフン区切りにする（例: `code-index`, `test-loop`, `session-search`）。`feat/` や `fix/` の接頭辞は使わない。

ワークツリーを使う場合も基準は `main`:

```bash
git worktree add ../theia-code-index -b code-index main
```

## 上流の取り込み

クリーンな `main` で同期ヘルパーを実行する。

```bash
bun run sync:upstream --tag v2.6.3   # 安定リリースまで
bun run sync:upstream                # upstream/dev まで
```

ヘルパーは上流を fetch し、ローカルの `upstream` ブランチを fast-forward で更新してから、
`upstream-sync` ブランチでマージし、成功すると `main` にマージする。ミラーをこのフォークの
`origin/upstream` にも公開する場合は `--push-mirror` を付ける。オプションとコンフリクト時の
手順は [upstream-sync.md](upstream-sync.md) を参照。

- コンフリクトは「上流の構造 + フォークの機能」を保つように解消する。
- `upstream` は上流の参照用に保ち、書き換えない。
- 大きな設計判断が変わった場合は、PR の説明か `docs/` に残す。

## 検証

```bash
bun run check          # lint + typecheck（リポジトリ全体）
```

反復中はパッケージ単位で実行する。

```bash
cd packages/core
bun typecheck
bun run test:fast      # テストファイルを並列実行（直列より約 2.8 倍速い）
bun run script/test.ts test/session-runner.test.ts   # 1ファイルだけ
```

`test:fast` は Bun の `--parallel=4 --no-isolate` でテストファイルを並列実行する。`test:affected` もリポジトリルートで同じテストランナー並列度（`--parallel=4 --no-isolate`）を使う（`bun turbo test --affected --concurrency=2 -- --parallel=4 --no-isolate`）。CI は `bun turbo test --affected --concurrency=2 -- --parallel=2 --no-isolate` を実行し、turbo の同時実行数 2、パッケージごとにテストランナー 2 並列で動かす。ルートの `test` は意図的に終了コード 1 で終了する（ルートからは実行しない）。

変更したファイルに関係するテストだけを回す場合は、パッケージディレクトリで `bun test --changed` を使う。1ファイルを監視する場合は `bun test example.test.ts --watch`、テスト名で絞る場合は `-t <pattern>` を使う。

- テストは必ずパッケージディレクトリから実行する（ルートからの `bun test` はブロックされる）。
- `packages/core` は HOME / XDG / TMPDIR を隔離するため、直接 `bun test` せず `bun run script/test.ts` を使う（`--changed` も `bun run script/test.ts --changed`）。
- 公開 Protocol / Server `HttpApi` を変えたら `packages/client` で `bun run generate`。
- `bun check` と `bun run typecheck:tsc` が食い違う場合は `tsc` を正とする。
- Changesets は使わない。

## CI

`.github/workflows/pr-check.yml` は `main` 向け PR と手動実行（`workflow_dispatch`）で動く。`main` への通常の push では動かない。GitHub ホストの `ubuntu-latest` を使い、次の3ジョブを並列で実行する。

| ジョブ  | 内容                                                                                                                     |
| ------- | ------------------------------------------------------------------------------------------------------------------------ |
| `check` | `bun run lint`、`bun turbo typecheck:tsc --affected`、変更ファイルの lint、生成クライアント / OpenAPI の差分確認         |
| `test`  | 変更の影響を受けるパッケージのユニットテスト（`bun turbo test --affected --concurrency=2 -- --parallel=2 --no-isolate`） |
| `build` | CLI が依存するワークスペースライブラリのビルド（`--affected`）                                                           |

- ドラフト PR ではジョブをスキップする。`ready_for_review` で再実行される。
- 同じ PR への追加コミットは古い実行をキャンセルする。
- `workflow_dispatch` では影響範囲を絞らず、全パッケージの型チェック・全テスト・全ビルドを実行する。
- PR の `check` / `test` / `build` は変更されたパッケージとその依存先だけを対象にする。未変更パッケージは `main` で検証済みという前提。
- `upstream-sync-pr.yml` は毎時 17 分 UTC に上流の安定タグを確認し、未同期なら `main` 向けの同期 PR を自動作成する（詳細: [upstream-sync.md](upstream-sync.md)）。
- 上流由来のデプロイ・トリアージ workflow は削除済み。現在の workflow は `pr-check.yml`、`release-tag.yml`、`dist-tag.yml`、`check-desktop.yml`、`upstream-sync-pr.yml`、`check-process-daemon.yml`、`check-ai-rs.yml`。
- `check-desktop.yml` は `packages/desktop` を触る PR と手動実行で Rune の軽量ガードレール（`packages/desktop/scripts/guardrails.sh`）を実行する。`release-tag.yml` は CLI に加えて Linux / macOS / Windows（x64 / arm64）のデスクトップ成果物をビルドし、任意の macOS / Windows 署名と更新マニフェスト生成を実行する。

ブランチ保護で `check` / `test` / `build` を必須チェックにすると、PR のマージ前に検証を強制できる。

## リリース

`v` で始まるタグを push すると `.github/workflows/release-tag.yml` が動作する。

```bash
git switch main
git pull
git tag v2.6.3-theia.1
git push origin v2.6.3-theia.1
```

- フォークのタグは上流の semver 本体に `-theia.N` を付ける。`N` は上流のベースバージョンごとに 1 から始める（例: `v2.6.3-theia.1`）。
- タグは `v<major>.<minor>.<patch>[-prerelease]` の形式のみ受け付ける。
- `-` を含むタグは GitHub Release 上で prerelease として扱う。
- タグのコミットが `main` の祖先であることを確認する（`main` 以外からのリリースを防ぐ）。ただし `-experimental.N` のタグは `experimental` ブランチの祖先であればよく、`main` へのマージを待たずにリリースできる。

### experimental 版をリリースする

`experimental` ブランチの内容を、安定版に影響させずに試せる版として出します。

```bash
git switch experimental
git pull
bun run release:experimental            # タグを作成して push
bun run release:experimental --dry-run  # 付くタグだけ確認
```

- タグは `v<現在のベース>-experimental.<N>`。`N` は同じベースの experimental タグを数えて自動で決まる
- ブランチが `experimental` でない、または未コミットの変更がある場合は中止する
- npm には `experimental` の dist-tag で publish され、GitHub Release では prerelease になる
- 利用側は `experimental` チャネルで追従できる。CLI はこのチャネルで `-experimental.` のタグだけを選ぶので、beta や安定版を拾わない
- 昇格させる場合は通常の prerelease と同じく `dist-tag.yml` を使う

- `verify` … lint、`typecheck:tsc`、生成物の差分確認、全ユニットテスト
- `build` … 12ターゲット分の CLI バイナリをビルドし、Linux は `tar.gz`、macOS / Windows は `zip` にまとめる。Windows の x64 / arm64 はさらに NSIS 製の `opencode-<version>-windows-<target>-setup.exe` インストーラーを生成する
- `build-desktop-*` … Linux（x64 / arm64）、macOS（x64 / arm64）、Windows（x64 / arm64）のデスクトップをビルドし、同一 run の CLI バイナリを注入する。成果物は `theia-desktop-*` 名の `.tar.zst` / `.AppImage` / `.deb` / `.rpm`（Linux）、`.tar.zst` / `.zip` / `.dmg`（macOS）、`.tar.zst` / `.zip` / `-setup.exe`（Windows）。macOS と Windows は署名用 secrets/variables が設定されている場合のみ Developer ID 署名・notarization または Authenticode 署名を実行し、未設定時は警告付きで未署名（macOS は ad-hoc）のままビルドする
- `package` … CLI とデスクトップの全成果物をまとめ、`.github/release/desktop-update-manifest.mjs` で `rune-update` schema 1 の更新マニフェストを生成し、`SHA256SUMS.txt` を付ける
- `publish` … `SHA256SUMS.txt` と一緒に GitHub Release を作成する。既存 Release にはアセットを上書きアップロードする。あわせてローリング prerelease `desktop-update` を作成／更新し、更新マニフェストをチャンネル別（`stable.json` / `beta.json` / `dev.json`）にアップロードする
- デスクトップチャンネルは `latest` → `stable`、`-` を含む prerelease タグ → `beta`、experimental タグ → `dev`。デスクトップの自動更新クライアントは既定で `https://github.com/TeamFlaxia/theia-code/releases/download/desktop-update/<channel>.json` を参照し、HTTPS と SHA-256 でペイロードを検証する。署名付きビルドではビルド時環境変数 `THEIACODE_MAC_TEAM_ID` / `THEIACODE_WINDOWS_PUBLISHER` によりコード署名検証も有効になる
- 手動で再実行する場合は `workflow_dispatch` に既存タグを指定する
- `curl` インストール版（`~/.opencode/bin/opencode`）の更新確認とインストールは `TeamFlaxia/theia-code` の GitHub Releases を参照する。`latest` / `prod` チャネルは stable、それ以外は prerelease も対象にする
- `curl` インストール版の更新は `opencode-<version>-<target>.tar.gz` / `.zip` を取得し、`SHA256SUMS.txt` で検証してから現在のバイナリを置き換える
- 既定の更新ポリシーは通知のみ（`notify`）。自動インストールはグローバル設定の `"update": "auto"` で有効にする
- `v2.2.5-better.8` より前の `curl` インストール版は上流インストーラーを使うため自動更新できない。`.8` 以降へは一度手動で置き換える
- 現在の系列は `v2.6.3-theia.N`（最新リリースは `v2.6.3-theia.1`）。上流ベースが変わったため `N` は 1 から始まる
- npm / pnpm / bun / yarn / vp 経由の更新は `@theiacode/cli` の dist-tags を参照する。brew / winget は上流の更新サービスを参照する
- prerelease を `latest` に昇格する場合は `dist-tag.yml` を workflow_dispatch で実行する(例: `gh workflow run dist-tag.yml -f version=2.6.3-theia.1 -f tag=latest`)

現時点のリリース対象は CLI、CLI が使うワークスペースライブラリ、および Linux / macOS / Windows のデスクトップ成果物。`release-tag.yml` は CLI のアーカイブとインストーラーに加えてデスクトップ成果物と更新マニフェストを生成し、npm ターボール（`@theiacode/cli`、プラットフォーム別パッケージ、および `@theiacode/core` とその依存クロージャのライブラリパッケージ）も publish する。デスクトップの署名用 secrets / variables と更新フィードの詳細は [docs/features/desktop.md](../features/desktop.md) を参照。

## JSON 設定スキーマ

`opencode.json` / `opencode.jsonc` のエディタ補完・検証用スキーマは `packages/schema/schema/config.json` にコミットされています。`$schema` には確立済みの `https://opencode.ai/config.json` を使うか、ローカル解決できる環境ではこのファイルを指定します。説明は [packages/schema/schema/README.md](../../packages/schema/schema/README.md) にあります。

```sh
bun run config:schema        # packages/schema/schema/config.json を再生成
bun run config:schema:check  # スキーマの差分を確認
```

JSONC のコメントと末尾カンマは設定読み込みでサポートされます。`orchestration` 設定の未知キーは無視され、`maxConcurrent` / `max-concurrent` のような camelCase / kebab-case の誤りには正規の snake_case 名（`max_concurrent`）を提案する診断が `packages/core/src/config/normalize.ts` から出ます。スキーマには `orchestration.scheduler` のワークスペース隔離フィールド（`isolation`、`workspace_root`、`workspace_ttl_minutes`、`workspace_setup`、`keep_failed_workspaces`）と、タスクの `isolation` / `merge`、エージェントの候補モデル `agents.<id>.models`（`string[]`、最大16件・各モデル参照は256文字まで）と `agents.<id>.selection`（`"ordered"` / `"primary"`、省略時は `ordered`）も含まれます。設定を変更したら `bun run config:schema` で生成物を更新し、`bun run config:schema:check` で差分を確認してください（どちらも新しいフィールドを生成・検証の対象に含みます）。

## スケジューラ計測

スケジューラは `$OPENCODE_METRICS_DIR/scheduler.jsonl`（既定は `<data>/opencode/metrics/scheduler.jsonl`）に JSONL を追記します。`OPENCODE_TEST_HOME` が設定されているテスト実行では書き込みません。計測は fire-and-forget で、失敗してもスケジューラの動作に影響しません。

```sh
cd packages/core && bun run metrics
cd packages/core && bun run script/metrics.ts --scheduler /path/to/scheduler.jsonl
```

`=== 5. Scheduler ===` の節にタスクの開始・完了・失敗・再試行・blocked・cancelled、検証結果（モード別）、judge の呼び出し/スキップ、spawn の成否、所要時間の中央値・p90、トークンとコストに加え、選択元別の件数（`selection: primary=… ordered=… explicit=… fallback=… tier=… unknown=…`）とエージェント×モデル別の内訳（`agent/models:`、先頭10件と started / completed / failed / retried / blocked / cancelled・トークン・コスト・中央値・p90）が表示されます。タスクイベントには任意で `profile` / `selection` / `fallbackFrom` / `modelReason` が記録されます。タスクワークスペースのイベント（created / finalized / integrated / conflict / target-dirty / removed / cleanup-failed / orphan-removed / setup-failed）も `workspace` イベントとして記録され、`workspaces:` 行にアクション別件数、`workspace results:` 行に ok / failed と成功率、中央値・p90 が表示されます。詳細は [feature-flags.md](../features/feature-flags.md) と [orchestration.md](../agent/orchestration.md) を参照してください。

## 機能を追加する場所

| 追加するもの               | 場所                                                                            |
| -------------------------- | ------------------------------------------------------------------------------- |
| エージェントツール         | `packages/core/src/tool/plugin/` + `packages/core/src/tool/runtime.ts` への登録 |
| 設定                       | `packages/schema/src/config/` + `packages/core/src/config/normalize.ts`         |
| 永続化                     | `packages/core/src/database/`（Drizzle、snake_case）                            |
| HTTP API                   | `packages/protocol/src/groups/` + `packages/server/src/handlers/`               |
| TUI                        | `packages/tui/src/feature-plugins/`、`packages/tui/src/component/`              |
| TUI プラグイン             | `packages/plugin/src/tui/`                                                      |
| TUI の機能トグル           | `packages/tui/src/component/features.ts` + `packages/tui/src/config/index.tsx`  |
| フォークの機能ドキュメント | `docs/`                                                                         |

新しい振る舞いは experimental から始める。設定は `experimental.*`、HTTP は `/api/experimental/...`、SDK は `client.experimental.*`。

## 機能トグル

TUI ローカルの experimental 設定は `packages/tui/src/config/index.tsx` で定義され、そこでは `vcs-dock`、`task-graph`、`client-mcp`、`new-designs`、`project-dashboard` を既定で有効にする。**Settings → Features**（日本語表示では **設定 → 機能**）または Experiments ダイアログから個別に切り替えられる。`experimental.vcs-dock`、`client-mcp`、`new-designs`、`project-dashboard` は TUI ローカルの実験キーで、`project-dashboard` は core の `ConfigFlag` レジストリには含まれない（`task-graph` は core のフラグにも同名の項目がある）。

core の設定スキーマにある `ConfigFlag` レジストリ（`packages/schema/src/config/flag.ts`）のフラグは `Flag.enabled` で解決され、`/flags` と Settings → Features → Experimental flags で一覧・切替できる。local/dev ビルドで既定 on、リリースビルドで既定 off（opt-in / local-only を除く）なので、TUI 以外のクライアントやテスト fixture では必要に応じて `experimental.<key>` や `OPENCODE_FLAGS` で明示的に有効化する。

Task graph の TUI 表示は `task_scheduler` 有効時に `opencode.scheduler` RPC（`get` / `changed`）からワークスペース状態を取得し、詳細ペインに宣言済みの `Isolation` / `Merge` / `Bookmark` / `Change` と Workspace 節（状態・種別・ブランチ / ブックマーク / チェンジ・パス・理由・競合ファイル・統合状態）を表示します。RPC が使えない環境ではワークスペース表示を隠します。

各機能の詳細は [vcs-dock.md](../features/vcs-dock.md)、[task-graph.md](../features/task-graph.md) を参照。

## 日本語化

TUI の日本語訳は `packages/tui/src/i18n/index.tsx` の `ja` 辞書にある。デスクトップ（Rune）の日本語訳は `packages/desktop/crates/opencode-i18n/locales/` にあり、`rune/ja.json` は `rune/en.json` の全 787 キーを翻訳済み（`tables-check` がキーとプレースホルダーを検証する）。

- キーは英語の原文そのもの。`t("Settings")` のように呼び出す。
- 未訳の文字列は英語のまま表示されるため、翻訳を少しずつ追加できる。
- `{{name}}` などのプレースホルダーは `t("...", { name })` で渡す。
- 既定の表示言語は日本語。`~/.config/opencode/cli.json` の `language` を `"en"` にすると英語へ切り替わる。
- 設定画面では **設定 → 言語**（英語表示では Settings → Language）からも切り替えられる。
- `DialogHeader` / `DialogSelect` はタイトル・説明・カテゴリを自動で翻訳するので、個別のダイアログに毎回 `t` を足す必要はない。

変更後の確認:

```bash
cd packages/tui
bun typecheck
bun test --timeout 30000 test/cli/tui/dialog-select.test.tsx test/config.test.tsx
```

## ブランディングの境界

このプロジェクトは **`theia-code`**（表示名 **Theia Code**）です。ドキュメントとリポジトリメタデータはこの名前に合わせます。

コマンド名は `theiacode`、設定ディレクトリは上流と同じ `~/.config/opencode`。旧 `~/.config/theiacode` の設定は初回起動時に `~/.config/opencode` へ一度だけマージされる。`opencode` コマンドは互換エイリアスとして残る。

意図的に変更しないもの:

- `@opencode/*` のパッケージスコープ
- 環境変数（`OPENCODE_*`）と `data` / `cache` / `state` / `log` などのルートディレクトリ
- 上流のモデルプロバイダ名（`OpenCode` / `Anomaly / OpenCode`）
- バイナリ名 `opencode` / `opencode2` / `opencode-native`（主コマンドは `theiacode`、これらは互換エイリアス）
- リリース資産名 `opencode-<version>-<target>.tar.gz|.zip`（`packages/cli/src/services/updater-release.ts` と `.github/workflows/release-tag.yml` が同じ名前を参照するため）
- `.github/workflows` の上流由来リリース設定（フォークのリリースは `release-tag.yml`）

これらは上流とのマージコストと、モデルプロバイダ名との混同を避けるための判断。表示名や UI のブランディングは **Theia Code** に統一するが、これらの識別子の改名は行わない。全面改名は機能が固まった後に別ブランチで行う。

TUI は主要クライアントであり、デスクトップアプリは experimental として `packages/desktop` に復活している。UI の新規変更は原則 TUI を対象にし、デスクトップ側は上流 Rune アプリの構造とガードレールに従う。詳細は [docs/features/desktop.md](../features/desktop.md)、[packages/desktop/AGENTS.md](../../packages/desktop/AGENTS.md) を参照。

## 困ったとき

- `dev:live` が別サーバーに繋がる: `--server "$(theiacode service status)"` を明示する。
- 型チェックが遅い/差分が出る: `packages/<name>` で `bun typecheck`、必要なら `bun run typecheck:tsc`。
- テストがタイムアウトする: `.opencode/skills/unit-tests` と `tui-tests` の待機方法を確認する。
- 生成物の差分: `packages/client` で `bun run generate` を実行し、手編集を戻す。
