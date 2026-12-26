# オーケストレーションとモデル制御

このドキュメントでは、エージェントとモデルの割り当て、Goal / TaskRun / Task graph の実行モデル、Conductor / Planner、完了監査をまとめます。タスクグラフの詳細と Scheduler 設定は [features/task-graph.md](../features/task-graph.md)、エージェントロスターと委譲は [roster.md](roster.md) を参照してください。

## モデル選択の基本

モデル選択は明示的・役割ベースです。タスク種別を推定してモデルを自動差し替えするルーターは使いません。

- `agents.<id>.model`: `provider/model` または `provider/model#variant` のハードピン
- `agents.<id>.models`: 最大16件の候補。`selection: "ordered"`（省略時、先頭の利用可能候補）または `primary`（プライマリが taskwrite / subagent で候補を選ぶ）
- `agents.<id>.tier`: `small` / `medium` / `strong`
- `orchestration.tiers`: tier 名 → `provider/model#variant` のマップ
- `agents.<id>.rank`: ネストした subagent の強さ上限（既定は tier から導出）
- `presets` / トップレベル `preset` / `/preset`: モデル一式を永続的に切り替える（フラグ卒業済みで無条件）
- `council` ツール / `/council`: 複数モデルへ同じ質問を並列に投げ、独立回答を返す（`council` フラグは実験的なまま維持）
- `fallback`: リクエスト失敗時に次のモデルへ順に切り替える（フラグ卒業済みで無条件）

解決順序（詳細は [roster.md](roster.md)）: 呼び出し時上書き → active preset → agent `model` → agent `models` → agent `tier` → 役割既定 → tier 解決 → セッションのモデル。設定不備でリクエストを落とさず、次の候補へフォールバックします（候補外の明示指定は除く）。

### `/orchestration` ハブ
`/orchestration`（別名 `/roster`, `/router`, `/model-router`）は、解決済みモデル、tier、候補、選択理由、プリセット、タスクプロファイル、Council、フォールバックを確認・編集する TUI ハブです。Overview では設定状態を確認でき、Configure models ウィザードで利用可能モデルから `small` / `medium` / `strong` を割り当ててマージパッチを適用できます。ウィザードは `/setup` と同じ `Orchestration.planPatch` の検証・出力を共有します: 既定は既存設定を保持し、`--overwrite` 相当の明示置き換えのときだけ既存キーを上書きし、対象スコープ・ファイルパス、追加・変更・保持キー、実効値を表示してから検証します。実行中の Goal / TaskRun の状態は TUI の Orchestration status pill / dialog と `/ulw` / `/goal` コマンド側で扱います。

`/setup`（既定プレビュー、`apply` で書き込み、`--global` / `--project`、tier / role / task / council / fallback の各オプション、`--overwrite`、`--fallback-heuristic`）も同じ共有検証を使います。異なる利用可能モデルが2つ以上のときだけ council を自動生成し、スターター フラグは `agent_roster`, `council`, `completion_review`, `task-graph`, `orchestration_agents` のみです（`agent_workspaces` は自動有効化せず、卒業済みフラグは出力しません）。詳細は [guide.md](guide.md) の「セットアップと点検」を参照してください。

## オーケストレーションコマンド

| コマンド | 役割 |
| --- | --- |
| `/ulw [--task-only] [--reviewer] [--security] [--] <instruction>` | タスクグラフ実行の統一入口。既定は Goal + TaskRun + Task graph + Scheduler。`--task-only` は Goal / 監査なしの TaskRun のみ。 |
| `/ulw pause\|resume\|clear` | セッション全体のオーケストレーション制御（Goal / TaskRun / Scheduler）。 |
| `/goal [--reviewer] [--security] [--] <objective>` | タスクグラフなしの Goal 継続ループ（goal judge／完了ジャッジと任意の完了監査）。 |
| `/review [target]` / `/security [target]` | `reviewer` / `security` subagent を子セッションで直接起動する組み込みコマンド。対象省略時は未コミット変更、commit / range / branch / PR を指定可能。`agent_roster` 不要（両エージェントは常時登録の subagent 専用）。 |
| `/commit [--all] [--amend] [--signoff] [--message <text>] [--push]` | 組み込み TUI コマンド。プレビュー・確認のうえコミットする（既定はステージ済みのみ、`--all` は明示確認、プッシュは明示 `--push` のみ）。Goal / TaskRun / Scheduler / 検証 / 完了監査の状態をプレビューに表示し、未検証・実行中なら警告して明示確認を求め、完了時に Commit changes を提案する。自動コミット／プッシュはしない。 |
| `/goal pause\|resume\|clear` | `/ulw` と同じ制御経路。 |
| `/divide ...` | 非推奨・非表示の互換エイリアス（`/ulw` と同じ動作、`pause\|resume\|clear` も受理）。 |

- プロンプト先頭の `ulw` / `ultrawork` キーワード起動は削除済みです。
- `/ulw` / `/goal` の `--reviewer` / `--security` は実行ごとの完了監査指定です。`orchestration.completion.agents` の設定既定値は非推奨・無視されます。
- `--task-only` と監査フラグの併用は usage error です。
- 監査フラグには `completion_review` フラグが必要です。
- `pause` / `resume` / `clear` は `/ulw`, `/goal`, `/divide` のどれからでも同じ処理に入ります。
  - pause: active な Goal / TaskRun を停止（理由 `Paused by the user`）
  - resume: paused な Goal / TaskRun を再開して continuation を wake。既に active なら状態を再発行して冪等成功
  - clear: Goal / TaskRun / Scheduler state を一括削除し、Conductor 切り替え前の agent を復元

## Goal / TaskRun / Scheduler の状態モデル

各セッションは plugin storage に次の独立した状態を持てます。

- **Goal.State** (`session:<sessionID>`): objective、status (`active` / `paused` / `complete`)、rounds / maxRounds、boot、orchestration、previousAgent、completion、pause/complete reason。
- **TaskRun.State** (`taskrun:<sessionID>`): objective、status、source (`ulw` / `divide`)、boot、contractInjected、previousAgent、reason。
- **Scheduler state** (`scheduler:<sessionID>`): タスク、子セッション、attempts、検証結果、ワークスペース、integration 状態。

`/goal` は Goal のみ、`/ulw --task-only` は TaskRun のみ、`/ulw` フル実行は Goal + TaskRun を作ります。`task-graph` 有効時は Core scheduler がアクティブな TaskRun とレガシーの `orchestration: true` Goal を実行します。通常の `/goal` は scheduler を起動しません。

### サーバー再起動と revert
- boot mismatch でアクティブな Goal / TaskRun は paused に戻り、`/ulw resume` / `/goal resume` で再開します。
- revert で Goal の kickoff が消えた場合、Goal / TaskRun / Scheduler state を片付け、Conductor を元の agent に戻します。
- 完了時は Goal / TaskRun の previousAgent を（現在も Conductor であれば）復元します。

## タスクグラフ契約と Scheduler

`task-graph` が有効な間、Scheduler は常に有効です（`task_scheduler` フラグは廃止）。`/ulw` は Goal と TaskRun の開始時に、オーケストレーション契約を synthetic メッセージとして一度だけ永続履歴に注入します。契約は繰り返し再注入されません。

契約は次を要求します。

- 実装タスクの dispatch は Scheduler が唯一の実行主体。親は同じ実装タスクを重複 dispatch せず、完了済みタスクを再実行しない。
- タスクは `taskwrite` で宣言し、依存関係・担当プロファイル・検証・停止理由を管理する。
- 読み取り専用調査は `explore`（コードベース）と `librarian`（外部ドキュメント・上流）を積極的に使い、対象に絞って whole-repo 探索や同じ検索を繰り返さない。同じ調査の追い質問は同じ child sessionID を再利用する。
- `done` は最小の対象検証を一度だけ実行して確認し、変更がなければ結果を再利用する。blocked / failed は理由付きで記録し、完了・blocked で停止する。
- 共有の効率ルール（`Efficiency.RULES`）はシステムプロンプトで一度だけ注入し、orchestration・タスク・goal・command のメッセージプロンプトには同じルール文を繰り返し埋め込まない。
- `/goal` や `/ulw` の制御は共通。

Scheduler は pending タスクを ready な順に子セッションへ dispatch し、同時実行数・provider 上限・timeout・attempts・検証・コスト/トークン上限を管理します。モデルが taskwrite で宣言した `done` は Core 検証前は信頼せず、pending / active に補正します。active タスクは部分更新で省略されても暗黙に中断せず、明示的 `cancelled` だけが停止になります。

設定の詳細は [features/task-graph.md](../features/task-graph.md) を参照してください。

## Conductor / Planner（`orchestration_agents`）

`orchestration_agents` は opt-in only のフラグです。

- OFF:
  - `build` = 通常の Build（編集可能）
  - `plan` = 通常の Plan
  - `conductor` エージェントは登録されない。旧セッションの `agent: "conductor"` は Build プロファイルにフォールバックする
- ON:
  - `build` の表示名・プロファイルが **Conductor**
    - `edit` / `write` / `patch` を拒否（runtime guard が委譲を案内する `ToolFailure` に変換）
    - `shell` は wildcard で ask。`shell_readonly`（local/dev 既定 ON）が有効なら portable scanner が読み取り専用と証明したコマンド（`ls`、`git status`、`rg`、`cat`、読み取り専用コマンドのパイプラインなど）はこの既定 ask を越えて自動許可され、変更を伴うコマンドは ask のまま。明示的な deny と resource 固有の ask / deny ルールは引き続き優先される
    - `auto_allow`（opt-in only、全ビルド既定 OFF、`OPENCODE_FLAGS=auto_allow` / `experimental.auto_allow: true`）を有効にすると本来 ask の permission 判断を allow に変換するが、明示的な deny（agent / session / managed policy / hook）は常に優先され回避されない
    - task graph を所有し、ファイル変更は subagent または `/ulw` に委譲する
    - `taskwrite` を先頭で書き、Scheduler 有効時は実装タスクを重複 dispatch せず、各タスクを一度だけ dispatch して完了・blocked で止まる
    - `explore` / `librarian` を対象を絞って再利用し、検証は最小の対象チェックを一度だけ実行する。必要なら reviewer / security を使う
  - `plan` の表示名・プロファイルが **Planner**
    - Plan の read-only 制約（plan ディレクトリ以外に書かない、mutating subagent 禁止）を維持
    - `explore` / `librarian` を再利用し、実行順・依存・並列レイヤー・担当 agent profile・共有ファイル/競合・最小の対象検証・リスクを含む実行可能な task graph ハンドオフを出力する

`/ulw`（`--task-only` を含む）と `/divide` は、`orchestration_agents` ON のとき default Conductor (`build`) を確保します。別 primary agent から実行された場合は `build` に切り替え、元の agent を `Goal.previousAgent` または `TaskRun.previousAgent` に保存し、clear / 完了 / revert 時に復元します。Already `build` で実行した場合は切り替えも previousAgent 保存も行いません。`/goal` は agent を切り替えません。

## 完了監査

Goal を持つ実行（`/goal` と `/ulw` フル実行）は、作業・検証完了後に読み取り専用の完了監査を実行できます。

- 指定: `/goal --reviewer --security <objective>` または `/ulw --reviewer --security <instruction>`（`--task-only` では不可）
- `completion_review` フラグが必要
- 監査は常時利用可能な `reviewer` / `security` subagent の子セッションで実行し、blocking findings を修正のため差し戻す（Goal の継続判定を行う goal judge／完了ジャッジとは別役で、監査プロンプトは手順を重複させず必要な証拠と JSON 契約だけを渡す）
- ラウンド上限超過で Goal を paused にする
- `orchestration.completion.max_rounds` はラウンド上限設定として使用。`orchestration.completion.agents` は非推奨・無視
- `/ulw --task-only` には完了監査は付かない

## 設定例

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "experimental": {
    "task-graph": true,
    "completion_review": true,
    "orchestration_agents": true
  },
  "orchestration": {
    "tiers": {
      "small": "anthropic/claude-haiku",
      "medium": "anthropic/claude-sonnet",
      "strong": "anthropic/claude-opus"
    },
    "scheduler": {
      "max_concurrent": 3,
      "verification": "task"
    }
  }
}
```

```bash
/ulw --reviewer Add a parser, cover it with tests, and update the changelog
/ulw --task-only Refactor the loader without a goal audit
/ulw pause
/ulw resume
/ulw clear
/goal --security Audit the auth flow
```
