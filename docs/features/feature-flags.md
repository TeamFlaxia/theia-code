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
| `orchestration_agents` | opt-in only | `build` を **Conductor**、`plan` を **Planner** に置き換える。OFF では `conductor` エージェントは存在せず、旧 `conductor` セッションは Build にフォールバック。ON では Build が Conductor 名・直接編集拒否（`edit`/`write`/`patch`）・`shell` は既定 ask・委譲強制。Conductor の wildcard `shell` ask は既定 ask として扱うため、`shell_readonly` が ON なら portable scanner が読み取り専用と証明したコマンドだけ自動許可され、変更を伴うコマンドは ask のままになる（明示的な deny と resource 固有ルールが優先）。Plan は Planner 名・read-only のまま実行可能な task graph ハンドオフと `explore`/`librarian` 再利用を行う。`/ulw`（`--task-only` 含む）と `/divide` は別 primary agent から実行された場合 default Conductor (`build`) に切り替えて previous agent を保存し、clear / 完了 / revert で復元する。`/goal` は agent を切り替えない。 |
| `completion_review` | local/dev | Goal の作業が完了した後の reviewer / security 監査を有効化する。監査は実行ごとに `/goal` / `/ulw` の `--reviewer` / `--security` で明示指定する。`orchestration.completion.agents` は非推奨・無視。`/ulw --task-only` と監査フラグは併用不可。 |
| `budget_guard` | local/dev | 各モデルステップでセッションごとの token / cost budget を強制し、超過時に確認または継続拒否する。 |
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
| `agent_roster` | local/dev（実験的なまま） | `observer` / `translator` を追加し、`explore` / `librarian` / `observer` に `small` tier 既定を与え、委譲方針と候補プロンプト注入を拡張する。`reviewer` / `security` / `designer` は常時登録の subagent 専用組み込みエージェントで、このフラグは不要（`/review` = `reviewer`、`/security` = `security`）。卒業していないため、`/setup` のスターターにも含まれます。 |
| `council` | local/dev（維持） | 複数モデルに同じ質問を並列実行する `council` ツールと `/council` を追加する。実験フラグとして維持します。 |
| `model_speeds` | opt-in only | モデルの faster / slower service tier を speed selector として提供する。 |
| `model_promotions` | local/dev | models.dev のモデル promotion 情報を model picker に表示する。 |
| `spec_command` | local/dev | `/spec` で質問ベースの仕様インタビューを行い `SPEC.md` を作成する。 |

## コンテキスト・ツール・安全性

| フラグ | 既定 | 内容 |
| --- | --- | --- |
| `prompt_trim` | local/dev | プロンプトが半分以上を占めたら古い tool result を短い通知に置換し、新しい20件を保持する（4/5以上では10件）。 |
| `native_tool_updates` | local/dev | セッション開始時の tool 宣言を固定し、追加・削除・再定義を native の更新マーカーで送る。 |
| `shell_readonly` | local/dev | portable scanner が読み取り専用と証明できる shell コマンド（`ls`、`git status`、`rg`、読み取り専用コマンドのパイプラインなど）の既定 permission ask を省略する。Conductor の wildcard `shell` ask は既定 ask として扱うため、Conductor でも証明済み read-only コマンドは自動許可される。変更を伴うコマンドは ask のままで、明示的な allow / ask / deny ルールと resource 固有ルールが優先される。 |
| `auto_allow` | opt-in only | 本来 ask になる permission リクエスト（shell・ファイル・外部ディレクトリの確認を含む）を自動で allow に変換し、保留リクエストを作らない。明示的な deny（agent / session / managed policy / hook の deny）は常に優先され、決して回避されない。既定はすべてのビルドで OFF。`OPENCODE_FLAGS=auto_allow` または `experimental.auto_allow: true` で有効化する。 |
| `hash_anchors` | local/dev | `read` に line anchors を既定付与し、`edit` / `write` / `patch` で検証する。 |
| `env_secrets` | opt-in only | write-only 環境 secret を保存し、shell へ注入して tool 出力から scrub する。 |
| `idle_compaction` | opt-in only | 入力を 200k 以上使った idle セッションを prompt cache 期限前に要約し、cold resume で使う。 |
| `compaction_jobs` | local/dev | compaction checkpoint に subagent と実行中 background job を記載する。 |
| `sqlite_fts` | local/dev | SQLite full-text index を構築し、`opencode.session.search` / `read` ツールを有効化する。 |

### 読み取り専用シェルと自動許可

- `shell_readonly` は portable scanner が読み取り専用と証明した shell コマンド（`ls`、`git status`、`rg`、`cat`、読み取り専用コマンドのパイプラインなど）の既定 permission ask を省略します。scanner が証明できないコマンド（`rm`、`git commit`、リダイレクト、`find -delete`、`bash -c 'ls'` など）は ask のままです。
- 明示的な permission ルールは fast path より優先されます。明示的な deny は常に拒否され、同じ action の resource 固有ルール（例: `git status*` の ask、`cat *` の deny）も適用されます。他の resource 向けルール（例: `git push *` の ask）は `ls` をブロックしません。
- Conductor（`orchestration_agents` ON の `build`）は `edit` / `write` / `patch` を拒否されます（runtime guard が委譲を案内）。`shell` は wildcard で ask ですが、`shell_readonly` が ON なら scanner が読み取り専用と証明したコマンドだけはこの既定 ask を越えて自動許可されます。変更を伴うコマンドは ask のままです。Conductor の resource 固有ルールと明示的な deny は引き続き優先されます。
- `auto_allow` は opt-in only の fork 専用フラグで、既定はすべてのビルドで OFF です（OFF のときは既存の ask 挙動を保持）。ON のときは本来 ask になる permission 判断を allow に変換し、pending リクエストを作りません。shell・ファイル（例: `.env` の read）・外部ディレクトリの確認や permission evaluate hook が ask にした判断が対象です。一方、agent / session / managed policy / hook の明示的な deny は常に優先され、決して回避されません。`OPENCODE_FLAGS=auto_allow` または `experimental.auto_allow: true` で有効化します（`all` / `all_flags` では有効になりません）。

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
- `experimental.portable_shell_scanner`（scanner 自体は常時 built-in。read-only fast path は `shell_readonly` で制御）、`experimental.codemode_vm`（常時 VM）、`experimental.session_tools`（常時利用可能）— 削除。
- `experimental.new-designs` — 卒業に伴い削除。

卒業して無条件になったフラグ（機能は残り、フラグ・gate・active table の行は削除）:

- `prompt_spotlight` — web 取得内容の untrusted 区切りは常時有効。
- `diagnostics` — `diagnostics` ツール（指定ファイルの型診断）は常時利用可能。
- `read_dedup` — 未変更ファイル範囲の重複読み込み省略は常時有効。
- `verify_command` — `/verify` は常時利用可能。
- `health_check` — `/check` は常時利用可能。
- `setup_command` — `/setup` は常時利用可能（既定プレビュー、`apply` / `--global` / `--project` / `--overwrite` など構造化オプション、検証共有は [guide.md](../agent/guide.md) 参照）。
- `presets` — `presets` 設定、トップレベル `preset`、`/preset` は常時利用可能。
- `model_fallback` — `fallback` チェーンによるモデル切替は常時有効。

削除・統合済み:

- `test_loop` / `runaffectedtests` ツール — 削除。影響テストは無条件の `/verify` を使います。
- `session_rewind` フラグと experimental rewind ルート — 削除。
- `integration_review` — 削除し、ワークスペースレビュー（`reviewworkspaces`）は `agent_workspaces` に統合（`agent_workspaces` 有効時のみ登録）。`agent_workspaces` 自体は opt-in のままです。

`agent_roster` は卒業せず実験的なまま、`council` は実験フラグとして維持します（どちらも active table に残ります）。

非推奨・互換扱い:

- `experimental.policies` — トップレベル `policies` へ移行済み。互換のため normalize で吸収中。
- `experimental.part_rows` — 既定 true。false の旧メッセージ書き込み経路が残るため互換中。
- `orchestration.completion.agents` — 無視。per-run `--reviewer` / `--security` を使用。

## フラグの動作確認

`/flags` で現在のフラグ状態を確認・切替できます。`/setup` は既定プレビューで、`apply` のときだけ書き込みます。`--overwrite` 無しでは既存設定を保持し、異なる利用可能モデルが2つ以上のときだけ council を自動生成し（不足時は council フラグ・設定を省いて警告）、スターター フラグとして `agent_roster`, `council`, `completion_review`, `task-graph`, `orchestration_agents` だけを書き込みます（卒業済みフラグは出力しません）。`agent_workspaces` は opt-in only のため自動では有効化しません（`orchestration_agents` はスターターとして明示的に含まれます）。出力には対象スコープとファイルパス、追加・変更・保持キー、実効 tiers / agents / task profiles / council、書き込み後の検証、次手順の案内を含み、再起動が必要なのは `agent_roster` が新規に有効化された場合だけです。`/setup` と Configure models ウィザードは `Orchestration.planPatch` の検証・出力を共有します。
