# Experimental flags と設定

Theia Code の実験機能は `packages/schema/src/config/flag.ts` のフラグ registry と設定の `experimental` セクションで制御します。フラグの既定値は次の通りです。

- **通常のフラグ**: local / dev ビルドでは既定 ON、release ビルドでは既定 OFF
- **opt-in only**: どのビルドでも既定 OFF。`OPENCODE_FLAGS=all` / `experimental.all_flags` でも有効にならず、明示指定が必要
- **local only**: local / dev のみ有効で release では無効
- **forkOnly**: Theia Code 固有のフラグ（クライアントが上流フラグと区別するため）

有効化方法:

```sh
OPENCODE_FLAGS=task-graph,agent_roster theiacode
```

```json
{
  "experimental": {
    "task-graph": true
  }
}
```

コマンドやフックは実行時にフラグを評価します。ただしプラグイン構築時に固定される登録（`agent_roster` の追加エージェントなど）は、新規に有効化した場合に再起動が必要なことがあります。`/flags` は release ビルドでも使えます。

## オーケストレーションとタスク

| フラグ | 既定 | 内容 |
| --- | --- | --- |
| `task-graph` | local/dev | 実験的なタスクグラフとオーケストレーション。`/ulw [--task-only] [--reviewer] [--security] [--] <instruction>` が統一入口（既定は Goal + TaskRun + Task graph、`--task-only` は Goal なし）。`/divide` は互換エイリアス。先頭 `ulw` / `ultrawork` キーワードは削除済み。Core task scheduler はこのフラグが有効な間は常に有効で、独立した `task_scheduler` フラグは存在しない。 |
| `orchestration_agents` | opt-in only | `build` を **Conductor**、`plan` を **Planner** に置き換える。OFF では `conductor` エージェントは存在せず、旧 `conductor` セッションは Build にフォールバック。ON では Build が Conductor 名・直接編集拒否（`edit`/`write`/`patch`）・`shell` ask・委譲強制、Plan が Planner 名・read-only のまま実行可能な task graph ハンドオフと `explore`/`librarian` 再利用を行う。`/ulw`（`--task-only` 含む）と `/divide` は別 primary agent から実行された場合 default Conductor (`build`) に切り替えて previous agent を保存し、clear / 完了 / revert で復元する。`/goal` は agent を切り替えない。 |
| `completion_review` | local/dev | Goal の作業が完了した後の reviewer / security 監査を有効化する。監査は実行ごとに `/goal` / `/ulw` の `--reviewer` / `--security` で明示指定する。`orchestration.completion.agents` は非推奨・無視。`/ulw --task-only` と監査フラグは併用不可。 |
| `verify_command` | local/dev | `/verify` を追加し、影響テストと最寄りパッケージの typecheck をまとめて実行する。scheduler の `verify` と連携する。 |
| `budget_guard` | local/dev | 各モデルステップでセッションごとの token / cost budget を強制し、超過時に確認または継続拒否する。 |
| `test_loop` | opt-in only | `runaffectedtests` ツールで影響テストを実行し、失敗時に checkpoint を作る。 |
| `agent_workspaces` | opt-in only | subagent を独立 worktree / jj workspace で実行し、`task-graph` のタスク単位隔離を許可する。 |

### 関連する設定

- `orchestration.tiers`: `small` / `medium` / `strong`
- `orchestration.tasks`: タスクプロファイル（built-in は `research` / `implement` / `review` / `docs`）
- `orchestration.scheduler`: 同時実行数、provider 上限、timeout、attempts、verification、isolation、TTL、cost/token caps など
- `orchestration.completion.max_rounds`: 完了監査のラウンド上限
- `orchestration.completion.agents`: 非推奨・無視（`--reviewer` / `--security` を使用）

## エージェント・モデル

| フラグ | 既定 | 内容 |
| --- | --- | --- |
| `agent_roster` | local/dev | `reviewer` / `security` / `designer` / `observer` / `translator` を追加し、`explore` / `librarian` / `observer` に `small` tier 既定を与え、委譲方針を拡張する。 |
| `presets` | local/dev | `presets` 設定、トップレベル `preset`、`/preset` を有効化する。 |
| `council` | local/dev | 複数モデルに同じ質問を並列実行する `council` ツールと `/council` を追加する。 |
| `model_fallback` | local/dev | 設定された `fallback` チェーンで失敗時に次のモデルへ切り替える。 |
| `model_speeds` | opt-in only | モデルの faster / slower service tier を speed selector として提供する。 |
| `model_promotions` | local/dev | models.dev のモデル promotion 情報を model picker に表示する。 |
| `setup_command` | local/dev | `/setup`（`/setup apply`）で利用可能モデルからスターター設定を生成・マージする。 |
| `health_check` | local/dev | `/check` で設定済みモデル参照と周辺設定を一括点検する（`--live` で疎通確認）。 |
| `spec_command` | local/dev | `/spec` で質問ベースの仕様インタビューを行い `SPEC.md` を作成する。 |

## コンテキスト・ツール・安全性

| フラグ | 既定 | 内容 |
| --- | --- | --- |
| `prompt_spotlight` | local/dev | web 取得内容を untrusted な区切りでモデルに渡す。 |
| `prompt_trim` | local/dev | プロンプトが半分以上を占めたら古い tool result を短い通知に置換し、新しい20件を保持する（4/5以上では10件）。 |
| `native_tool_updates` | local/dev | セッション開始時の tool 宣言を固定し、追加・削除・再定義を native の更新マーカーで送る。 |
| `shell_readonly` | local/dev | portable scanner が読み取り専用と証明できる shell コマンドの既定 permission ask を省略する（明示ルールは優先）。 |
| `hash_anchors` | local/dev | `read` に line anchors を既定付与し、`edit` / `write` / `patch` で検証する。 |
| `read_dedup` | local/dev | 同一セッションで未変更ファイル範囲を再度読んだとき、内容の代わりに短い通知を返す。 |
| `diagnostics` | local/dev | `diagnostics` ツールを追加し、最寄りパッケージの typecheck から指定ファイルの診断だけを返す。 |
| `session_rewind` | local/dev | experimental rewind API route を有効化する。 |
| `integration_review` | opt-in only | worktree 子の変更を読み取り専用で要約し、複数 worktree の同一ファイルを競合候補として示す review ツール。 |
| `env_secrets` | opt-in only | write-only 環境 secret を保存し、shell へ注入して tool 出力から scrub する。 |
| `idle_compaction` | opt-in only | 入力を 200k 以上使った idle セッションを prompt cache 期限前に要約し、cold resume で使う。 |
| `compaction_jobs` | local/dev | compaction checkpoint に subagent と実行中 background job を記載する。 |
| `sqlite_fts` | local/dev | SQLite full-text index を構築し、`opencode.session.search` / `read` ツールを有効化する。 |

## LSP / AST / メディア

| フラグ | 既定 | 内容 |
| --- | --- | --- |
| `lsp_tool` | local/dev | 設定済み language server の診断・定義・参照・hover・symbols を返す `lsp` ツール。 |
| `lsp_after_edit` | local/dev | `edit` / `write` / `patch` 結果に language server 診断を添付する。 |
| `ast_tool` | local/dev | ast-grep が入っていれば構造検索を行う `ast` ツールを追加する。 |
| `rich_media` | local/dev | TUI で動画を inline / fullscreen / PiP 表示し、プロンプトに添付できるようにする。 |
| `media_blob` | local/dev | 新規セッションのメディアを重複排除 blob table に一度だけ保存する。 |
| `session_asset` | local/dev | session が表示する画像・動画・音声・文書を `/api/experimental/session/:id/asset` で列挙する。 |

## Code Mode / コンピュート

| フラグ | 既定 | 内容 |
| --- | --- | --- |
| `full_codemode` | local/dev | full Code Mode work in progress。 |
| `codemode_wait` | opt-in only | background job 用の `wait` ツールを提供する（`full_codemode` が必要）。 |
| `subagent_join` | local/dev | subagent の作業を report 前に join できるようにし、persistent shell を維持して `wait` ツールを提供しなくなる。 |
| `codemode_repl` | local/dev | execute 呼び出し間でトップレベル宣言を保持し SQLite に永続化する（`full_codemode` が必要）。 |
| `codemode_shell_timeout` | local/dev | Code Mode の shell に timeout（既定10分、最大2時間）を付ける。 |
| `codemode_agents` | local/dev | Code Mode script から `agent()` / `llm()` を呼べるようにする。 |
| `machines` | local/dev | `gpu:/work/train.py` のような machine 指定を扱えるようにする。 |
| `home_memory` | local/dev | global の `memory/` / `docs/` / `scripts/` workspace と日次 maintenance を提供する。 |
| `project_overlay` | local/dev | `~/.config/opencode/project/<project-id>/` を `.opencode` 上に重ねて読む。 |
| `opencode_api` | local only | Code Mode script から `opencode:///api/...` fetch を許可する（local/dev 既定 ON、release 不可）。 |

## プロバイダ・連携・UI

| フラグ | 既定 | 内容 |
| --- | --- | --- |
| `artifacts` | local/dev | pluggable provider による experimental artifacts。 |
| `console_watches` | local/dev | Slack / GitHub / MCP event を監視し session を wake する。 |
| `portkey` | local/dev | `/connect` に Portkey を追加し、Model Catalog からモデルを読み込む。 |
| `bifrost` | local/dev | `/connect` に Bifrost を追加し、gateway からモデルを読み込む。 |
| `identity_status` | local/dev | OpenID Connect identity の未サインイン状態を報告する。 |
| `browser_stream_tunnel` | local/dev | remote desktop browser の TCP を事前 warm な binary WebSocket で流す。 |
| `mcp_apps` | local/dev | desktop で MCP Apps (`io.modelcontextprotocol/ui`) view を sandbox 表示する。 |
| `no_project` | local/dev | desktop session を project 選択なしで専用作業ディレクトリに開始する。 |
| `sidebar_multi_select` | local/dev | desktop / web sidebar で複数 session / tab を修飾キー選択して一括操作する。 |

## TUI 実験キー

TUI ローカルの実験は `features.ts` の registry と `experimental` キーで制御します（サーバーの `ConfigFlag` とは別の設定面です）。既定 ON:

| キー | 内容 |
| --- | --- |
| `vcs-dock` | タブバー横の VCS dock と内蔵 VCS ビュー。 |
| `task-graph-dock` | タスクグラフの dock / view 表示（サーバー側 `task-graph` 機能とは別）。 |
| `client-mcp` | agent が実行中 TUI で terminal を開ける TUI tools（サーバー側 `/api/experimental/client-mcp` が必要）。 |
| `project-dashboard` | Project dashboard dock。 |

`new-designs` は卒業済みで registry と gate を削除しました。

## 廃止・削除履歴

削除済みのフラグ・設定:

- `task_scheduler` — `task-graph` 有効時に Scheduler が常に有効になったため削除。
- `orchestration_keyword` — 先頭 `ulw` / `ultrawork` キーワード起動の削除に伴い削除。
- `todo` — `todowrite` ツールとフラグを削除。旧セッション履歴の表示パーサーは TUI に残る。
- `conductor` — 現在は opt-in `orchestration_agents` が Build / Plan を Conductor / Planner に差し替える。
- `experimental.portable_shell_scanner`（常時有効）、`experimental.codemode_vm`（常時 VM）、`experimental.session_tools`（常時利用可能）— 削除。
- `experimental.new-designs` — 卒業に伴い削除。

非推奨・互換扱い:

- `experimental.policies` — トップレベル `policies` へ移行済み。互換のため normalize で吸収中。
- `experimental.part_rows` — 既定 true。false の旧メッセージ書き込み経路が残るため互換中。
- `orchestration.completion.agents` — 無視。per-run `--reviewer` / `--security` を使用。

## フラグの動作確認

`/flags` で現在のフラグ状態を確認・切替できます。`/setup` は生成設定に必要なフラグ（`agent_roster`, `presets`, `council`, `model_fallback`, `verify_command`, `health_check`, `task-graph`）を書き込みます。`agent_workspaces` と `orchestration_agents` は opt-in only のため自動では有効化しません。
