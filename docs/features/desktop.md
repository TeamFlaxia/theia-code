# デスクトップ版（Rune、experimental）

Theia Code のデスクトップクライアントは `packages/desktop` にある Rune 製のネイティブアプリです。以前のフォークでデスクトップ / Web UI を削除した後、上流 opencode が導入した Rune デスクトップのソースを experimental なクライアントとして復活させました。CLI / TUI と同じ `theiacode` サーバーへ接続します。

## 状態

- **experimental**: ソース、開発コマンド、Rust ガードレール、ドキュメントをこのリポジトリで維持する。
- `release-tag.yml` が CLI に加えて Linux（x64 / arm64）、macOS（x64 / arm64）、Windows（x64 / arm64）のデスクトップ成果物をビルドして GitHub Release に添付する。macOS / Windows の署名・公証は credentials を設定した場合のみ実行し、未設定時は警告付きで未署名（macOS は ad-hoc）成果物を配布する。
- 自動更新は GitHub Releases のローリング prerelease `desktop-update` に置く `stable.json` / `beta.json` / `dev.json` を参照する。HTTPS の更新マニフェストと SHA-256 チェックサムでペイロードを検証し、`THEIACODE_MAC_TEAM_ID` / `THEIACODE_WINDOWS_PUBLISHER` を指定してビルドした場合はコード署名検証も必須にする。
- デスクトップ側の UI や機能は上流 Rune アプリの構成に従う。TUI は引き続き主要クライアント。
- パッケージ内の詳細は [packages/desktop/README.md](../../packages/desktop/README.md)、[ARCHITECTURE.md](../../packages/desktop/ARCHITECTURE.md)、[packages/desktop/AGENTS.md](../../packages/desktop/AGENTS.md) を参照。

## Theia Code 向けの統合

- **Identity**: ウィンドウタイトル・製品名・発行元・ホームページ・URL スキームを Theia Code（`theiacode:`、beta は `theiacode-beta:`、local は `theiacode-local:`）に揃えた。内部の設定・データ・キャッシュ・状態ルートは TUI / CLI と共有するため `opencode` 名のまま。バンドル ID も既存の `ai.opencode.desktop` / `ai.opencode.desktop.dev` / `anomaly.opencode-rune.beta` / `ai.opencode.desktop.local` を維持する。
- **サービス検出**: 標準の `service.json` / `service-local.json` に加えて、チャンネル別の `theiacode` サービス登録（`service-<channel>.json`、例: `service-v2.4.3-theia.4.json`）を状態ディレクトリから新しい順に探索する。カスタムチャンネルのインストール済み `theiacode` サービスへ追加設定なしで接続できる。
- **表示言語**: 保存設定も `--language` も無いときの既定を日本語にした（ヘッドレスキャプチャは英語のまま）。Settings → Language で任意ロケールへ切り替え可能。Rune の日本語カタログ（`crates/opencode-i18n/locales/rune/ja.json`）は全 787 キーを翻訳済みで、未翻訳キーは英語へフォールバックする。
- **Goal / TaskRun pill と `/goal`・`/ulw` 制御**: `plugins/goal` が選択中セッションの `/goal` と `/ulw` の状態をコンポーザー上部の pill に表示する。ポップオーバーでは objective、最後の reason、Goal / TaskRun の active / paused / complete 状態、Pause / Resume / Clear（完了時は Dismiss、いずれも確認あり）を提供し、`opencode.goal` と `opencode.taskrun` の `get` / `changed` を購読する。操作は `/goal pause|resume|clear` または `/ulw pause|resume|clear` をセッションコマンドとして実行し、スラッシュ一覧と Clear orchestration コマンドからも呼べる。
- **Prompt stash**: コンポーザーの `/stash`、`/stash-pop`、`/stash-list` とコマンド `prompt.stash` / `prompt.stash.pop` / `prompt.stash.list`（Settings › Shortcuts で割り当て可能、既定は未割り当て）、スタッシュ一覧の削除 `stash.delete` を提供する。テキスト・添付・context・引用・shell mode を保存し、TUI / CLI と共有する OpenCode state ルート（`<XDG_STATE_HOME || ~/.local/state>/opencode`）のロック付き `prompt-stash.jsonl`（最新 50 件）、`prompt-media/`、`locks/` を TUI と同じ JSONL 形式で使う。他クライアントの変更を監視して一覧を更新し、保存・pop 失敗時は下書きを保持し、pop 中にコンポーザーやルートが変わった場合は取り出した項目をスタッシュへ戻す。一覧ダイアログは Enter で復元、Delete の二段階確認で削除する。
- **Settings › Orchestration と `/orchestration`**: `plugins/orchestration` がサーバーの `GET /api/experimental/orchestration` からセッションモデル、small / medium / strong ティア、エージェントの解決モデル・候補・selection・variant、プリセット、Council、fallback、タスクとスケジューラ、関連フラグ、設定パスを表示する。ダイアログまたは Settings ページはセクション切り替えナビゲーションを持ち、モデルカタログの表示名つき検索可能なモデルピッカー、インライン検証（不正時は Apply を無効化）、未適用変更の表示と Revert、削除・クリア操作の確認ダイアログ、stale / error 時の編集ガードを備える。Setup ウィザードは `POST /api/experimental/orchestration/plan` でプランの概要・実効ティア・診断・パッチをプレビューし、診断がなく preview が最新のときだけ適用する。ダイアログまたは Settings ページから以下を編集でき、`PATCH /api/experimental/config` で検証済みの設定パッチを適用・再取得する。
  - small / medium / strong ティアのモデル選択
  - エージェントの候補モデル一覧（最大 16 件）と selection（`ordered` / `primary`）
  - プリセットの追加・削除・active preset の設定／解除と、プリセット内のエージェント別モデル／ティア選択
  - Council のモデル一覧・synthesizer・クリア
  - fallback チェーン・クリア
  - タスクプロファイル（組み込みプロファイルの上書き、カスタムプロファイルの追加・削除、agent / tier / rank / model / verify）
  - スケジューラ設定（同時実行数とプロバイダ別上限、タスク期限、最大試行回数、検証、最大並列検証数、paths 未宣言での並列許可、隔離、ワークスペースルート・TTL・準備コマンド・失敗ワークスペース保持、コスト／トークン上限）
  - 関連フラグは読み取り専用表示
  - スラッシュコマンドは `/orchestration`（エイリアス `/roster`、`/router`、`/model-router`）
- **Settings › Theia Code Flags**: `plugins/theia-flags` が `GET /api/experimental/flag/list` の解決済みフラグを Theia Code 関連（エージェント、検証、プロンプト、ツール、タスクなど）中心にグループ表示し、チャンネル・ソース（env / config / default）を表示する。config 由来のフラグは `ui.switch` から `PATCH /api/experimental/config` で切り替えられ、env 由来は読み取り専用として無効表示する。削除済みフラグ（旧 `test_loop` / `runaffectedtests`、`session_rewind` / rewind ルート）と卒業して無条件になったフラグ（`prompt_spotlight`、`diagnostics`、`read_dedup`、`verify_command`、`health_check`、`setup_command`、`presets`、`model_fallback`）のエントリはメタデータから削除済みで、これらの機能はトグルなしで常時有効です。`integration_review` のエントリも削除し、ワークスペースレビューは `agent_workspaces` の下に統合されています。表示を維持する主な実験フラグは `agent_roster`（実験的なまま。`observer` / `translator`、cheap-role 既定、委譲方針、候補注入のみが対象で、常時登録の subagent 専用 `reviewer` / `security` / `designer` はこのフラグに依存しません）、`council`（維持）、`completion_review`、`task-graph`、`orchestration_agents`、`agent_workspaces` など現行フラグのみです。フラグの説明文（`flags.js` と en / ja ロケール）はスキーマの registry と一致させています。組み込み `/review` / `/security` はサーバーコマンドとして利用でき、デスクトップの Version control プラグインと TUI の `/commit` は同じプレビュー＋確認フローを提供します（デスクトップでは同じマシンのサーバーに限り Git / jj の書き込み操作を実行し、hg はガイダンスを表示します）。
- **Project dashboard**: `plugins/dashboard` が `/dashboard` コマンド（非表示エイリアス `/insights`）と Settings › Project Dashboard を追加する。`GET /api/project`、`GET /api/session`、`GET /api/experimental/session/stats`、`GET /api/config`、`GET /api/experimental/usage/limits` から期間（7d / 30d / 90d / all）とプロジェクト別の使用量、プランと使用量（OpenCode Go の利用枠、Console 予算、Command Code のプラン・利用枠・クレジット）、アクティビティカレンダー、メトリクス、トークン使用量バー、モデル別・エージェント別内訳、予算、最近のセッションを読み取り専用で表示する。プロジェクト／セッション／予算を先に描画して統計と使用量は非同期に埋め込み、ダイアログ再オープンや期間・プロジェクト切替時は前回データを即時表示して裏で再検証する（stale-while-revalidate）。サーバーの `GET /api/experimental/session/stats` は直近クエリを 30 秒境界のキャッシュで共有し、同一キーの同時リクエストを合流させる（最大約 30 秒の統計遅延を許容。明示的な過去期間クエリは丸めず直接計算する）。
- **Task graph**: `plugins/task-graph` が `/task-graph` コマンド（非表示エイリアス `/tasks`）と Settings › Task graph を追加する。選択中セッションの最新の完了済み `taskwrite`（旧セッションは `todowrite` 履歴）から宣言タスクを取得し、`opencode.goal` / `opencode.taskrun` / `opencode.scheduler` / `opencode.tasklinks` RPC と統合して、依存レイヤー、状態集計、ゴール、実行・ワークスペース・検証・結果、タスクリンクを表示する。タスクリンクは `opencode.tasklinks` の `set` / `remove` でタスクごとの bookmark / change / workspace / session を編集・削除できる（削除は確認ダイアログ付き）。同じマシンの jj リポジトリでは `process` ケーパビリティ経由でタスクの jj アクション（リンク付きの新しい change 作成、describe、bookmark 設定、squash、abandon、依存変更の ancestry 検証）を実行する。完了した Goal / TaskRun で作業ツリーに変更があれば `/commit --all` による Commit changes を提案する（プレビュー・確認付きで自動コミットしない）。TUI の `task-graph-dock` 実験やサーバーの `task-graph` フラグとは別に、デスクトップの表示コマンド `/task-graph` を提供する。`/ulw` の Goal / TaskRun / Scheduler 状態を反映する。
- **Version control**: `plugins/vcs` が `/vcs` コマンド、`/commit` コマンド、Settings › Version control を追加する。`GET /api/vcs`、`/api/vcs/status`、`/api/vcs/branch`、`/api/vcs/base`、`/api/vcs/diff` からブランチ、review base、変更ファイル、ローカル／リモートブランチ、working / branch / committed の差分プレビューを表示する（読み取りはリモートサーバーでも利用可能）。`process` ケーパビリティを持つ書き込み操作は、サーバーが同じマシン上にある場合だけ有効になる（`Server.IsLive()` / `Server.IsLocal()` / endpoint の `sameMachine` 判定）。同じマシンでは Git / jj のステージ、コミット、fetch / pull / push、ブランチ／ブックマーク操作、jj の describe / new / squash / abandon / split / edit を実行し、hg はガイダンスを表示する。`/commit` は TUI と同じプレビュー＋確認フロー（`--all`、`--amend`、`--signoff`、`--message`、`--push`、警告、オーケストレーション警告、コミット変更の提案）を提供する。リモートサーバーでは書き込み操作を無効化し、同一マシン制約の notice を表示する。
- **Computer use (experimental)**: `features/computer-use` が `/computer-use` コマンドと Computer use 設定ダイアログを追加する。明示的な状態機械（Off → 同意待ち → Ready → キャプチャ、緊急停止ラッチ）で同意・キャプチャプレビュー・緊急停止を管理し、Windows では DXGI Desktop Duplication（失敗時は GDI BitBlt フォールバック）で主ディスプレイを 10 fps でキャプチャし、SendInput でマウス／キーボード入力を、Linux ではセッションを検出して Wayland なら xdg-desktop-portal の ScreenCast + RemoteDesktop セッションと PipeWire でキャプチャ・同意／キャンセル／非対応エラー表示・入力（絶対ポインタ、evdev ボタン、keysym）を行い、X11 なら MIT-SHM（失敗時は XGetImage フォールバック）と XTest でキャプチャ・入力を行う。wasm32 と macOS は機能ごと除外する。エージェント連携として、同意が有効な間だけ `127.0.0.1` の一時ポートに Streamable HTTP の MCP サーバー（起動ごとの Bearer トークン必須）を公開し、`screenshot` とポインタ／クリック／スクロール／テキスト／キー／入力解放ツールを UI スレッド経由で実行する（同意状態は実行時にも再確認する）。登録は既存の `PUT`/`DELETE /api/experimental/mcp/:server` で `computer-use`（remote、`protocol: legacy`）として行い、Off・同意撤回・緊急停止・ウィンドウ終了で解除する。接続中サーバーが同一マシンの loopback でない場合は登録せず、設定ダイアログに同一マシン制約を表示する。サーバー・プロトコル差分なし。Windows／Linux X11／Wayland (GNOME・KDE) 実機での同意・キャンセル・キャプチャ・入力は未検証。
- **MCP / 認証 / プロバイダーの対応棚卸し（サーバー・プロトコルは無改修）**: 実在の RPC / HTTP API のみを使い、未対応ギャップは以下のとおり。
  - MCP: 一覧（`GET /api/mcp`）・接続/切断（`POST /api/experimental/mcp/:server/connect|disconnect`）・OAuth サインイン（`needs_auth` からの integration attempt フロー）は Session details ポップオーバー、ネイティブの `/mcp` ダイアログ（`mod+;`）、Settings › Extensions の三面で操作できる。実行時管理として、Session details の MCP 一覧フッターから「MCPサーバーを追加…」ダイアログで `PUT /api/experimental/mcp/:server`（追加・置換、即時接続）と `DELETE /api/experimental/mcp/:server`（削除）を実行できる。いずれもサーバー再起動まで有効で、恒久設定は設定ファイル（同フッターの「設定ファイル」）で行う。MCP Apps の `app/resource` / `app/call` はセッション面（`mcp_apps` フラグ時）で処理する。`GET /api/mcp/resource` のリソースカタログは Session details の MCP 一覧でサーバー別にリソース／テンプレートを表示し、読み込み中・空・失敗・オフラインの状態と再試行、`mcp.status.changed` / `mcp.resources.changed` での再取得に対応する（ツールの利用には影響しない）。
  - 認証 / プロバイダー: `GET /api/provider` 一覧はモデルピッカーが、`GET /api/integration`・単体取得と key / external / oauth / command の各接続、および credential の activate / remove / rename は Connect ダイアログ（`features/connect`）が担う。デスクトップ未対応は well-known URL からの integration 追加（`POST /api/experimental/integration/wellknown`）、credential の直接作成（`POST /api/credential`）、provider 単体取得（`GET /api/provider/:providerID`）で、CLI（`theiacode auth`）や設定ファイルで代替する。secret 値を含む credential 一覧は画面に表示しない。
  - Council の PATCH: `PATCH /api/experimental/config` の `council` はフィールド単位でマージされ、null フィールドが対象フィールドを削除する（`Config.Patch`）。Orchestration プラグインは council モデル欄が空のとき `models: []` ではなく `models: null` を送り、空配列を設定ファイルに書き残さない（synthesizer・fallback の空欄クリアと同じ規則）。
  - RPC: `task-graph` / `goal` プラグインは実在 RPC のみを使う。`opencode.goal` と `opencode.taskrun`（`get` / `changed`、goal プラグインが登録）、`opencode.scheduler`（`get` / `changed`）、`opencode.tasklinks`（`get` / `changed` を参照し、`set` / `remove` は TUI とデスクトップの Task graph がタスクリンクの編集・削除に使う）。
- いずれもデスクトッププラグインホスト内のクライアント側 UI で、新しい Web 専用画面・サーバー API・プロトコルは追加していない。

## リリースと自動更新

- `.github/workflows/release-tag.yml` が既存の CLI ビルドに加えて次のデスクトップ成果物を生成する。
  - Linux x64 / arm64: `theia-desktop-linux-<arch>.tar.zst`、`.AppImage`、`.deb`、`.rpm`
  - macOS x64 / arm64: `theia-desktop-macos-<arch>.tar.zst`、`.zip`、`.dmg`
  - Windows x64 / arm64: `theia-desktop-windows-<arch>.tar.zst`、`.zip`、`-setup.exe`
- デスクトップには同一 workflow でビルドした CLI バイナリを注入し、上流 npm の CLI はダウンロードしない。最終成果物と `SHA256SUMS.txt` はリリースタグの GitHub Release にアップロードされる。
- リリースチャンネルは `latest` → `stable`、`-` を含む prerelease タグ → `beta`、experimental タグ → `dev` に対応する。`.github/release/desktop-update-manifest.mjs` が成果物のサイズと SHA-256 を計算して `rune-update` schema 1 の更新マニフェストを作り、ローリング prerelease `desktop-update` に `stable.json` / `beta.json` / `dev.json` としてアップロードする。
- デスクトップの自動更新クライアントは既定で `https://github.com/TeamFlaxia/theia-code/releases/download/desktop-update/<channel>.json` を参照する。`OPENCODE_RUNE_UPDATE_FEED` / `OPENCODE_RUNE_RELEASE_URL` を設定したデバッグ時は従来のローカルフィードで上書きできる。
- **任意の署名設定**（リポジトリの secrets / vars）:
  - macOS: secrets `THEIACODE_MACOS_CERTIFICATE`（base64 `.p12`）、`THEIACODE_MACOS_CERTIFICATE_PASSWORD`、任意で `THEIACODE_MACOS_KEYCHAIN_PASSWORD`、notary 用の `THEIACODE_MACOS_NOTARY_APPLE_ID` / `THEIACODE_MACOS_NOTARY_PASSWORD`。vars `THEIACODE_MACOS_SIGNING_IDENTITY`（任意）、`THEIACODE_MAC_TEAM_ID`。設定時は Developer ID 署名、hardened runtime、notarization、staple を実行する。
  - Windows: secrets `THEIACODE_WINDOWS_PFX`（base64 `.pfx`）、`THEIACODE_WINDOWS_PFX_PASSWORD`。var `THEIACODE_WINDOWS_PUBLISHER`。設定時は Authenticode 署名とタイムスタンプ検証を実行する。
  - 未設定時は `::warning` を出して未署名（macOS は ad-hoc 署名）のまま配布する。Linux パッケージは未署名。署名用のビルド時環境変数が無い場合、自動更新のコード署名検証は無効になり、HTTPS マニフェストと SHA-256 チェックサムのみで検証される。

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

`.github/workflows/check-desktop.yml` が `packages/desktop` を触る PR で軽量ガードレールを実行します。`release-tag.yml` はタグリリース時にデスクトップのビルドと任意署名を実行します。ローカルで Rust の変更を確認する場合は `packages/desktop` で `cargo check -p opencode-desktop` など個別パッケージを対象にします。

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
- [packages/desktop/docs/releasing.md](../../packages/desktop/docs/releasing.md) — フォークのデスクトップリリース手順（`release-tag.yml`、署名、更新フィード）
- [docs/development/development.md](../development/development.md) — 開発コマンドと検証
