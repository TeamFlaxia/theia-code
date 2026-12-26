# 使い方ガイド: エージェント・モデル・オーケストレーション

Theia Code でエージェントとモデルを役割ごとに使い分け、大きな作業を並列実行するための実践ガイドです。設計の詳細は [orchestration.md](orchestration.md), [roster.md](roster.md), [../features/task-graph.md](../features/task-graph.md) を参照してください。

## まず有効にする

最短で始めるには `/setup` を実行します（既定はプレビュー、書き込みは `/setup apply`）。`--overwrite` を付けない限り既存設定を保持します。詳細は後述の「セットアップと点検」を参照してください。TUI の `/orchestration` ハブにある Configure models ウィザードからも、同じ `Orchestration.planPatch` の検証・出力共有で `small` / `medium` / `strong` を設定できます。

機能は experimental フラグで制御します。local/dev では既定 ON、release では既定 OFF です。opt-in only フラグ（`agent_workspaces`, `orchestration_agents`, `codemode_wait`, `env_secrets`, `model_speeds`, `idle_compaction`, `auto_allow`）は、どのビルドでも明示指定しない限り有効になりません（`OPENCODE_FLAGS=all` / `experimental.all_flags` でも有効になりません）。

```sh
OPENCODE_FLAGS=agent_roster,council,spec_command,lsp_tool,ast_tool,task-graph,orchestration_agents theiacode
```

TUI の `/flags` で状態を確認・切替できます。コマンドやフックは実行時にフラグを評価しますが、`agent_roster` の追加エージェント登録などプラグイン構築時に固定されるものは、新たに有効化すると再起動が必要なことがあります。`/setup` / `/check` / `/verify`、preset（`/preset`）、`fallback` チェーン、spotlight、diagnostics ツール、重複読み込み省略はフラグ卒業済みで無条件に利用できます（旧フラグ名は不要です）。`agent_roster` は実験的なまま、`council` は実験フラグとして維持します。全フラグの一覧は [../features/feature-flags.md](../features/feature-flags.md) を参照してください。

### 主要フラグ

| フラグ | 有効にすると |
| --- | --- |
| `task-graph` | `/ulw`（Goal + TaskRun + Scheduler; `--task-only` で Goal なし）と `/goal`（Goal のみ）のオーケストレーション、`taskwrite` ツール、task graph UI。Scheduler はこのフラグで常に有効 |
| `orchestration_agents` (opt-in) | `build` を Conductor、`plan` を Planner に置き換える。`/ulw` / `/divide` は Conductor を確保。Conductor は `edit`/`write`/`patch` 拒否、`shell` は既定 ask だが `shell_readonly` 有効時は scanner 証明済み read-only コマンドを自動許可（変更を伴うコマンドは ask、明示的 deny / resource 固有ルール優先） |
| `shell_readonly` | scanner が読み取り専用と証明した shell コマンドの既定 ask を省略（明示的な allow / ask / deny と resource 固有ルール優先） |
| `auto_allow` (opt-in) | 本来 ask になる permission リクエスト（shell・ファイル・外部ディレクトリ確認）を自動で allow に変換。明示的な deny は常に優先され回避しない。既定 OFF、`OPENCODE_FLAGS=auto_allow` または `experimental.auto_allow: true` で有効化 |
| `completion_review` | `/goal` / `/ulw` の `--reviewer` / `--security` による完了監査 |
| `agent_workspaces` (opt-in) | subagent の独立 worktree / jj workspace と task graph のタスク隔離 |
| `agent_roster` | `observer` / `translator` を追加し、委譲方針と読み取り役の `small` 既定、候補プロンプト注入を設定。`reviewer` / `security` / `designer` は常時登録の subagent 専用でこのフラグは不要 |
| `council` | `council` ツールと `/council`（実験フラグとして維持） |
| `spec_command` | `/spec` による仕様インタビューと `SPEC.md` |
| `lsp_tool` / `lsp_after_edit` | `lsp` ツール、編集後の language server 診断 |
| `ast_tool` | `ast` 構造検索ツール（ast-grep が必要） |
| `hash_anchors` | read anchor の検証 |
| `prompt_trim` | 長いプロンプトの tool result 短縮 |

卒業して無条件に使える機能（フラグなし）: `presets` 設定とトップレベル `preset` / `/preset`、`fallback` チェーンによるモデル切替、`/verify`（影響テスト + typecheck）、`/setup` / `/check`、重複読み込み省略（`read_dedup` の旧フラグなし）、指定ファイルの型診断ツール（`diagnostics` の旧フラグなし）、web 取得内容の untrusted 区切り（`prompt_spotlight` の旧フラグなし）。

`todo` / `todowrite` ツールとフラグは削除されました。タスク管理は `taskwrite` と task graph に統一しています（TUI は旧セッションの todowrite 履歴を表示できます）。`task_scheduler` フラグと先頭 `ulw` / `ultrawork` キーワード起動も削除済みです。`test_loop` / `runaffectedtests` ツールと `session_rewind` / rewind ルートも削除しました（影響テストは無条件の `/verify`、セッション復元は通常の履歴・revert 経路を使います）。`integration_review` は `agent_workspaces` に統合され、ワークスペースレビューは `agent_workspaces` 有効時にだけ登録されます。

## 何ができるようになるか

| やりたいこと | 使うもの |
| --- | --- |
| 設定の雛形を作る | `/setup`（`/setup apply`） |
| 探索・レビューを別エージェントに任せる | `/orchestration` で編集し、`subagent` で委譲。`explore` / `librarian` は常設の読み取り専用調査役 |
| ティア別モデルを設定する | `orchestration.tiers`（`small` / `medium` / `strong`） |
| 役割ごとにモデルを固定 / 候補を持たせる | `agents.<id>.model` / `models` + `selection` |
| その場だけ別モデルで走らせる | `subagent` の `model` 引数 |
| 複数モデルの意見を並べる | `council` ツール / `/council` |
| モデル一式を切り替える | `presets` + `/preset <name>` |
| 障害時に別モデルへ逃がす | `fallback` |
| 並列タスクグラフで大きな作業を進める | `/ulw <instruction>`（既定で Goal + Task graph; `--task-only` で Goal なし）、監査は `--reviewer` / `--security` |
| タスクグラフなしで目的達成まで続ける | `/goal <objective>` |
| 途中停止・再開・破棄 | `/ulw pause\|resume\|clear` または `/goal pause\|resume\|clear` |
| 終わる前にテストと型を確認する | `/verify` |
| 設定の不整合を見つける | `/check` |
| 仕様を固めてから実装する | `/spec <目的>`、`/spec done`、`/spec from <file>` |

## セットアップと点検

```
/setup                                    # 既定はプレビュー（global を想定表示）
/setup apply                              # global へ書き込み
/setup apply --project                    # project へ書き込み（旧記法 apply project も互換）
/setup apply --global --overwrite         # 既存キーを置き換え
/setup --candidates --provider anthropic
/setup apply --small anthropic/claude-haiku --medium anthropic/claude-sonnet#high --strong anthropic/claude-opus
/setup apply --role reviewer=anthropic/claude-opus#high --role explore=small
/setup apply --task implement=general --task review=strong --task docs=general:verify=off
/setup apply --council anthropic/claude-sonnet,openai/gpt-5 --council-synthesizer anthropic/claude-opus
/setup apply --fallback anthropic/claude-sonnet,openai/gpt-5 --fallback-heuristic
```

`/setup` は構造化パーサーです: 先頭ワードは `preview`（省略時）か `apply`、対象は `--global` / `--project`（省略時は global、旧 `project` ワードも互換）、旧 `apply` / `project` / `candidates` / `--pinned` は互換として受理します。`--candidates`、`--provider <id>`、`--small` / `--medium` / `--strong <ref>`、`--role role=ref|tier`、`--task name=agent|tier|ref|verify=...`、`--council <refs>`、`--council-synthesizer <ref>`、`--fallback <refs>`、`--overwrite`、`--fallback-heuristic` に対応し、未知オプションや競合する指定（例: `--global` と `--project` の同時指定）は usage error です。

既定では既存の tiers / agents / tasks / council / fallback / presets を保持し（preserve）、新規キーだけをマージパッチとして追加します。`--overwrite` のときだけ既存キーを選んだ値で置き換えます。選択値の検証は `Orchestration.planPatch` の診断を共有します: 不正・利用不可な選択は `--fallback-heuristic` を付けない限り失敗し、ヒーリスティックへフォールバックしません。Configure models ウィザードと `/setup` は同じ検証・出力を共有します。

既定生成は tiers に加え、異なる利用可能モデルが2つ以上ある場合にだけ council を自動生成します（1つだけなら council フラグも設定も出力せず警告します）。スターター フラグは `agent_roster`, `council`, `completion_review`, `task-graph`, `orchestration_agents` のみです。`agent_workspaces` は自動有効化せず、卒業済みフラグ（preset / fallback / verify / setup / check 系）は出力しません。

プレビュー / 適用の出力には対象スコープとファイルパス、追加・変更・保持されたキー、実効 tiers / agents / task profiles / council、書き込み後の検証結果、次の `/check`、`/check --live`、`/ulw`、`/orchestration` の案内を含みます。再起動が必要なのは `agent_roster` が新規に有効化された場合だけです。

```
/check
/check --live
/check --live --probe tools
```

`/check` は `orchestration.tiers`、エージェントの `model` / `models` / `tier`、`presets`、`council`、`fallback`、`orchestration.tasks` の参照を検証し、不足フラグ・候補形式・競合・隔離設定の不一致を `Fix:` 付きで報告します。`--live` は各参照へ最小リクエストを送り、結果を10分キャッシュします。`--probe tools` は tool calling 対応も確認します。

## 編集アンカー（`hash_anchors`）

```
read: { "path": "src/auth.ts", "anchors": true }
edit: { "path": "src/auth.ts", "anchor": "3f9a1c2b", "oldString": "...", "newString": "..." }
```

`hash_anchors` が有効なら `read` は行頭に短いハッシュを付け（`anchors` は省略可）、`edit` / `write` / `patch` で `anchor` を検証します。行内容が変わっていれば編集せず読み直しを返します。複数行の `oldString` は全行を検証し、インデントや行末空白の差は無視します。

## LSP と AST

`lsp_tool` は設定済み language server をファイル拡張子に合わせて再利用し、`diagnostics` / `definition` / `references` / `hover` / `symbols` / `workspace-symbols` を返します（1始まりの行・桁）。`line` などの設定は `lsp.<lang>` に書きます。`lsp_after_edit` は `edit` / `write` / `patch` 結果へ診断を添付します。

`ast_tool` は `ast-grep` がインストールされている場合に `pattern` / `rule` / `rewrite`（`apply: true` で適用）を提供します。プレビュー既定で、ファイルを書き換えるには明示が必要です。

## 仕様（`/spec`）

```
/spec 認証をトークン方式に移行したい
/spec from docs/notes.md
/spec done
```

`/spec` は設計を変える質問だけを1問ずつ最大5問し、トピックに関係するファイルだけを読んで、質問が設計を変えなくなったら止めます。`# Goal` / `## Non-goals` / `## Requirements` / `## Acceptance` / `## Open questions` の固定構成80行以内で `SPEC.md` を1回書き、whole-repo チェックはせず path と一行要約を返して停止します。`/spec done` は見出しを検査し、`/ulw` での実行を案内します。

## オーケストレーションを使う

```
/ulw Add a parser, cover it with tests, and update the changelog
/ulw --task-only Refactor the loader
/ulw --reviewer --security Fix the auth flow
/ulw pause
/ulw resume
/ulw clear
```

- `/ulw` 既定: Goal + TaskRun + Task graph + Scheduler。作業完了後に goal judge（完了ジャッジ。コードレビュアーとは別役）/ 任意監査で完了を判定します。
- `/ulw --task-only`: Goal judge・完了監査なし。タスクグラフが全終端（done / blocked / cancelled）かつ Core 検証済みで完了します。
- `--reviewer` / `--security`: 実行ごとの完了監査。`completion_review` フラグが必要で、`--task-only` とは併用不可。
- `/goal <objective>`: タスクグラフなしの Goal 継続ループ。監査フラグを同じようにつけられます。
- `/divide`: `/ulw` の非表示・非推奨互換エイリアス。
- 制御は `/ulw pause|resume|clear` と `/goal pause|resume|clear` が同じ全体操作に入ります。サーバー再起動後は paused になるため resume します。
- `orchestration_agents` ON では Build が Conductor（`edit`/`write`/`patch` 拒否、task graph と委譲を担当）、Plan が Planner（read-only の実行可能 task graph ハンドオフ）になります。Conductor は実装タスクを重複 dispatch せず、各タスクを一度だけ dispatch して完了・blocked で停止します。Planner は対象を絞って調査し、各タスクに最小の検証コマンドを含めます。`/ulw` / `/divide` は必要なら Conductor に切り替えて元 agent を保存し、clear / 完了 / revert で復元します。
- Conductor の `shell` は wildcard で ask ですが、`shell_readonly`（local/dev 既定 ON）が有効なら portable scanner が読み取り専用と証明したコマンド（`ls`、`git status`、`rg`、`cat`、読み取り専用コマンドのパイプラインなど）は自動許可され、保留リクエストは作られません。変更を伴うコマンド（`rm`、`git commit`、リダイレクト、`find -delete` など）は ask のままです。明示的な deny は常に拒否され、resource 固有の ask / deny ルール（例: `git status*` の ask、`cat *` の deny）も fast path より優先されます。
- `auto_allow`（opt-in only、全ビルド既定 OFF）を有効にすると、本来 ask になる permission 判断（shell・ファイル・外部ディレクトリの確認や evaluate hook の ask）が自動で allow に変換され、pending リクエストを作りません。agent / session / managed policy / hook の明示的な deny は常に優先され、決して回避されません。OFF のときは従来の ask 挙動のままです。`OPENCODE_FLAGS=auto_allow` または `experimental.auto_allow: true` で有効化します（`all` / `all_flags` では有効になりません）。

直接レビュー／監査したいときは `/review [target]`（`reviewer` subagent を起動）や `/security [target]`（`security` subagent を起動）を使います。対象省略時は未コミット変更、commit / range / branch / PR を渡せます。`reviewer` / `security` / `designer` は常時登録の subagent 専用エージェント（primary では選べない）で、`agent_roster` は不要です。コミットは組み込み TUI `/commit [--all] [--amend] [--signoff] [--message <text>] [--push]` でプレビュー・確認してから行います（既定はステージ済みのみ、プッシュは明示 `--push` のときだけ。旧プロジェクト内コミットコマンドは削除済み）。

サブエージェントの `explore` / `librarian` は読み取り専用の常設調査役です。広いコード調査は `explore`、外部ドキュメントや上流ソースは `librarian` に投げ、同じ調査の追い質問には同じ child sessionID を再利用します。

## エージェントとモデルの編集

```
/orchestration
```

`/orchestration`（別名 `/roster`, `/router`, `/model-router`）で、エージェント、tier、候補モデル、選択理由、プリセット、タスクプロファイル、Council、フォールバックを確認・編集できます。エージェント定義は JSON の `agents` を推奨し、`model` / `models` / `selection` / `tier` / `rank` / `permissions` / `skills` / `mcps` などを指定できます。詳細は [roster.md](roster.md) を参照してください。
