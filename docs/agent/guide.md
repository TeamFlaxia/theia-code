# 使い方ガイド: エージェント・モデル・オーケストレーション

Theia Code でエージェントとモデルを役割ごとに使い分け、大きな作業を並列実行するための実践ガイドです。設計の詳細は [orchestration.md](orchestration.md), [roster.md](roster.md), [../features/task-graph.md](../features/task-graph.md) を参照してください。

## まず有効にする

最短で始めるには `/setup` を実行します。この環境で使えるモデルからスターター設定をプレビューし、`/setup apply`（グローバル）または `/setup apply project`（プロジェクト）でマージします。TUI の `/orchestration` ハブにある Configure models ウィザードからも `small` / `medium` / `strong` を設定できます。

機能は experimental フラグで制御します。local/dev では既定 ON、release では既定 OFF です。opt-in only フラグ（`agent_workspaces`, `orchestration_agents`, `test_loop`, `integration_review`, `codemode_wait`, `env_secrets`, `model_speeds`, `idle_compaction`）は、どのビルドでも明示指定しない限り有効になりません。

```sh
OPENCODE_FLAGS=agent_roster,verify_command,council,presets,setup_command,health_check,spec_command,lsp_tool,ast_tool,model_fallback,task-graph,orchestration_agents theiacode
```

TUI の `/flags` で状態を確認・切替できます。コマンドやフックは実行時にフラグを評価しますが、`agent_roster` の追加エージェント登録などプラグイン構築時に固定されるものは、新たに有効化すると再起動が必要なことがあります。`/setup` / `/check` はフラグ無効でも呼べて有効化方法を案内します。全フラグの一覧は [../features/feature-flags.md](../features/feature-flags.md) を参照してください。

### 主要フラグ

| フラグ | 有効にすると |
| --- | --- |
| `task-graph` | `/ulw`（Goal + TaskRun + Scheduler; `--task-only` で Goal なし）と `/goal`（Goal のみ）のオーケストレーション、`taskwrite` ツール、task graph UI。Scheduler はこのフラグで常に有効 |
| `orchestration_agents` (opt-in) | `build` を Conductor、`plan` を Planner に置き換える。`/ulw` / `/divide` は Conductor を確保 |
| `completion_review` | `/goal` / `/ulw` の `--reviewer` / `--security` による完了監査 |
| `agent_workspaces` (opt-in) | subagent の独立 worktree / jj workspace と task graph のタスク隔離 |
| `agent_roster` | `reviewer` / `security` / `designer` / `observer` / `translator` を追加し、委譲方針と読み取り役の `small` 既定を設定 |
| `presets` | `presets` 設定、トップレベル `preset`、`/preset` |
| `council` | `council` ツールと `/council` |
| `model_fallback` | `fallback` チェーンによるモデル切替 |
| `verify_command` | `/verify`（影響テスト + typecheck） |
| `setup_command` / `health_check` | `/setup` / `/check` |
| `spec_command` | `/spec` による仕様インタビューと `SPEC.md` |
| `lsp_tool` / `lsp_after_edit` | `lsp` ツール、編集後の language server 診断 |
| `ast_tool` | `ast` 構造検索ツール（ast-grep が必要） |
| `hash_anchors` / `read_dedup` | read anchor と重複読み込みの省略 |
| `diagnostics` | 指定ファイルの型診断ツール |
| `prompt_spotlight` / `prompt_trim` | web 取得内容の untrusted 区切り、長いプロンプトの tool result 短縮 |

`todo` / `todowrite` ツールとフラグは削除されました。タスク管理は `taskwrite` と task graph に統一しています（TUI は旧セッションの todowrite 履歴を表示できます）。`task_scheduler` フラグと先頭 `ulw` / `ultrawork` キーワード起動も削除済みです。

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
/setup
/setup apply
/setup apply project
/setup --candidates
```

`/setup` は利用可能なチャットモデルから `orchestration.tiers` の concrete な `provider/model` マッピングと、生成設定に必要なフラグ（`agent_roster`, `presets`, `council`, `model_fallback`, `verify_command`, `health_check`, `task-graph`）を提示します。`agent_workspaces` / `orchestration_agents` は opt-in のため自動有効化しません。適用はマージパッチで、既存の `presets` / `orchestration` / `council` ブロックを壊しません。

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

`/spec` は設計を変える質問だけを1問ずつ最大5問し、`# Goal` / `## Non-goals` / `## Requirements` / `## Acceptance` / `## Open questions` の固定構成80行以内で `SPEC.md` を書きます。`/spec done` は見出しを検査し、`/ulw` での実行を案内します。

## オーケストレーションを使う

```
/ulw Add a parser, cover it with tests, and update the changelog
/ulw --task-only Refactor the loader
/ulw --reviewer --security Fix the auth flow
/ulw pause
/ulw resume
/ulw clear
```

- `/ulw` 既定: Goal + TaskRun + Task graph + Scheduler。作業完了後に reviewer judge / 任意監査で完了を判定します。
- `/ulw --task-only`: Goal reviewer judge・完了監査なし。タスクグラフが全終端（done / blocked / cancelled）かつ Core 検証済みで完了します。
- `--reviewer` / `--security`: 実行ごとの完了監査。`completion_review` フラグが必要で、`--task-only` とは併用不可。
- `/goal <objective>`: タスクグラフなしの Goal 継続ループ。監査フラグを同じようにつけられます。
- `/divide`: `/ulw` の非表示・非推奨互換エイリアス。
- 制御は `/ulw pause|resume|clear` と `/goal pause|resume|clear` が同じ全体操作に入ります。サーバー再起動後は paused になるため resume します。
- `orchestration_agents` ON では Build が Conductor（直接編集不可、task graph と委譲を担当）、Plan が Planner（read-only の実行可能 task graph ハンドオフ）になります。`/ulw` / `/divide` は必要なら Conductor に切り替えて元 agent を保存し、clear / 完了 / revert で復元します。

サブエージェントの `explore` / `librarian` は読み取り専用の常設調査役です。広いコード調査は `explore`、外部ドキュメントや上流ソースは `librarian` に投げ、同じ調査の追い質問には同じ child sessionID を再利用します。

## エージェントとモデルの編集

```
/orchestration
```

`/orchestration`（別名 `/roster`, `/router`, `/model-router`）で、エージェント、tier、候補モデル、選択理由、プリセット、タスクプロファイル、Council、フォールバックを確認・編集できます。エージェント定義は JSON の `agents` を推奨し、`model` / `models` / `selection` / `tier` / `rank` / `permissions` / `skills` / `mcps` などを指定できます。詳細は [roster.md](roster.md) を参照してください。
