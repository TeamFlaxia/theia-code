# タスクグラフとオーケストレーション実行

タスクグラフは、エージェントの作業を単なる todo リストではなく依存グラフとして記録・可視化します。サーバー側のオーケストレーション機能は `experimental.task-graph` フラグで制御され、TUI の表示 dock は別の実験キー `experimental.task-graph-dock` で制御されます。TUI では `task-graph-dock` が既定 ON、サーバー側の `task-graph` はリリース既定 OFF（明示的に有効化が必要）です。

```json
{
  "experimental": {
    "task-graph": true
  }
}
```

`task-graph` が有効な間、Core task scheduler も常に有効です。以前の `task_scheduler` フラグは廃止しました。プロンプト先頭の `ulw` / `ultrawork` キーワード起動も廃止し、コマンド入力だけを使います。

## コマンド

| コマンド | 役割 |
| --- | --- |
| `/ulw [--task-only] [--reviewer] [--security] [--] <instruction>` | 統一オーケストレーション入口。既定は Goal + TaskRun + Task graph + Scheduler。 |
| `/ulw pause\|resume\|clear` | セッション全体のオーケストレーション操作（Goal / TaskRun / Scheduler）。 |
| `/goal [--reviewer] [--security] [--] <objective>` | タスクグラフなしの Goal 継続ループ（goal judge／完了ジャッジと任意の完了監査）。 |
| `/review [target]` / `/security [target]` | `reviewer` / `security` subagent を直接起動する組み込みコマンド（`agent_roster` 不要）。 |
| `/commit [...]` | 組み込みコマンド（TUI / デスクトップ）。完了した Goal / TaskRun に対して未コミット変更があれば Commit changes を提案し、プレビュー・確認付きで実行する（自動コミット・プッシュしない）。 |
| `/goal pause\|resume\|clear` | `/ulw` と同じセッション全体の制御経路。 |
| `/divide ...` | 非表示・非推奨の互換エイリアス。`/ulw` と同じ動作をし、`pause\|resume\|clear` も受理する。 |

### `/ulw` オプション
- `--task-only`: Goal judge と完了監査を持たない TaskRun のみを開始する。
- `--reviewer` / `--security`: その run の完了監査を有効化する。`--task-only` との併用は usage error。`completion_review` フラグが必要。
- `--reviewer` / `--security` は `/goal` でも同じ per-run 監査フラグとして使う。
- `--`: オプション解析を終了し、残りを instruction / objective として扱う。

`orchestration.completion.agents` の設定既定値は非推奨で無視されます。完了監査は実行ごとに明示フラグを付けた場合だけ有効です。`max_rounds` などループ上限の設定は引き続き使われます。

### 制御の統一
`/ulw`, `/goal`, `/divide` の `pause|resume|clear` は同じ制御処理に入ります。

- `pause`: active な Goal と TaskRun を一括で停止し、理由を `Paused by the user` にする。
- `resume`: paused な Goal / TaskRun を一括再開して継続を wake する。すでに active なら状態を再発行するだけで冪等に成功する。
- `clear`: Goal / TaskRun / Scheduler state を一括削除し、Conductor が切り替え前の agent を復元する。
- 操作対象が無い場合は統一エラー。`clear` の TUI 操作は二段階確認。

### 起動時の復元
サーバー再起動で boot が変わると、アクティブだった Goal / TaskRun は paused に戻ります。`/ulw resume` または `/goal resume` で再開できます。revert で Goal の kickoff が消えた場合は Goal / TaskRun / Scheduler を片付け、Conductor を復元します。

## Goal / TaskRun / Scheduler

- **Goal**: objective と reviewer 継続ループを保持。`/goal` は Goal のみ。`/ulw` フル実行と `/divide` は Goal と TaskRun の両方を作る。
- **TaskRun**: タスクグラフ実行の単位。`/ulw --task-only` は TaskRun のみ。
- **Scheduler**: `task-graph` 有効時、アクティブな TaskRun（またはレガシーの `orchestration: true` Goal）に対してタスクを dispatch・検証・再試行・ブロックする。通常の `/goal` は起動しない。

## Conductor / Planner
`orchestration_agents` は opt-in フラグです。

- OFF: 通常の `build` / `plan`。`conductor` エージェントは登録されず、旧セッションの `conductor` agent は Build にフォールバックする。
- ON: `build` が **Conductor**（表示名も Conductor、`edit`/`write`/`patch` 拒否、`shell` は wildcard で ask だが `shell_readonly` 有効時は scanner が読み取り専用と証明したコマンドだけ自動許可、変更を伴うコマンドは ask、明示的 deny / resource 固有ルール優先、サブエージェントや `/ulw` への委譲を強制）、`plan` が **Planner**（Plan の read-only 制約を維持し、実行可能な task graph ハンドオフを作る）になる。opt-in の `auto_allow` は本来 ask の permission 判断を allow に変換するが、明示的な deny は常に優先され回避しない（全ビルド既定 OFF、`OPENCODE_FLAGS=auto_allow` または `experimental.auto_allow: true`）。
- `/ulw` と `/divide` は別 primary エージェントから実行された場合、default Conductor (`build`) に切り替えて元の agent を `Goal.previousAgent`（フル実行）または `TaskRun.previousAgent`（`--task-only`）に保存し、`clear` / 完了 / revert 時に復元する。
- `/goal` はタスクグラフを扱わないため agent を切り替えない。

## タスクグラフの書き方（`taskwrite`）
エージェントは `taskwrite` ツールでタスクを宣言します。

- 指示を 2〜8 の独立して検証可能なタスクに分割する。
- 依存関係は「前のタスクの出力が必要」または「同じファイルを編集する」場合だけ付ける。無関係なタスクは同じレイヤーで並列実行できる。
- 各タスクは stable ID、title、status、dependsOn、任意の agent / tier / model / bookmark / change / verify を持つ。
- ツール結果には宣言グラフの全一覧が返るので、次の更新で現在状態を推測しなくてよい。
- モデルが宣言する `done` は Core の検証なしでは信用されない（scheduler が pending / active に補正する）。
- scheduler が active なタスクを部分更新で省略しても、暗黙に中断しない。停止は明示的な `cancelled` のみ。
- Task graph が active な TaskRun の完了を制御する。モデル宣言の status は Core / scheduler の状態と統合される。

## Core task scheduler

設定は `orchestration.scheduler`（既定値: concurrency 3、provider ごと 2、task timeout 10分、max attempts 3、並列 verification 1、既定 isolation `none`、workspace TTL 60分、failed workspace 保持 true、cost/token caps 任意）。デスクトップの Settings › Orchestration からも同時実行数・プロバイダ別上限、期限、試行回数、検証、隔離、ワークスペース、コスト／トークン上限を編集して `PATCH /api/experimental/config` で適用できます。

### タスクプロファイル
`orchestration.tasks.<name>` で agent / tier / model / verify / rank / timeout / attempts / concurrency / cost/token caps / isolation などを定義できます。省略時の組み込み既定:
- `research` — agent `explore`, tier `small`
- `implement` — agent `general`, tier `medium`, verify `task`
- `review` — agent `reviewer`, tier `strong`, verify `typecheck`
- `docs` — agent `general`, tier `small`, verify `off`

設定は既定プロファイルへマージされ、カスタム名は追加、`null` はフィールドまたはプロファイル削除になります。

### 検証とリトライ
- `verify` は `off` / `typecheck` / `task` / `integration` やコマンド指定。無条件に使える `/verify`（旧フラグなし）と連携する。旧 `test_loop` / `runaffectedtests` ツールは削除したため、影響テストの実行は `/verify` を使います。
- 子タスク成功後に Core が検証を実行し、結果をタスクへ記録する。
- 失敗・中断・タイムアウト・検証失敗・予算超過は `max_attempts` まで再試行し、その後は理由付き `blocked` にする。
- 失敗分類は `transient` / `verification` / `timeout` / `execution` / `spawn` / `unknown`。
- タスク確定時は親セッションを synthetic メッセージで wake する。

### タスクワークスペース
- `agent_workspaces` は opt-in only フラグ。タスク単位の non-shared isolation を使う場合に必要。
- 旧 `integration_review` は `agent_workspaces` に統合しました: ワークスペース子の変更要約と競合候補提示（`reviewworkspaces` ツール）は、`agent_workspaces` 有効時にだけ登録されます。マージはユーザー専用です。
- 隔離は git worktree / jj workspace。競合検出、自動統合、手動統合待ち、TTL 掃除、failed workspace 保持を扱う。
- 既定の isolation は `"none"`（共有実行）で、`agent_workspaces` なしでも動く。
- ワークスペースが `integrated` / `removed` になるまで完了を待機し、`conflict` や保持された `failed` は完了を妨げる。

### イベントと再起動
`scheduler.<sessionID>` の KV state は plugin storage に保存されます。`session.execution.succeeded` / `failed` / `interrupted`, `session.step.ended`, 期限タイマー, SubagentJob 復旧, `session.tool.success` などのイベントで tick します。`taskwrite` の更新はツール結果が永続化された後に graph cache を invalidate するため、古い graph で tick することはありません。起動時にアクティブな TaskRun / レガシー orchestration Goal を復旧します。TaskRun は再起動後に paused になり、`/ulw resume` で再開します。

## Goal 連携
`/ulw` フル実行と `/divide` の Goal は、goal judge（完了ジャッジ。コードレビュアーの `reviewer` とは別役）がスケジューラの状態を読みます。scheduler の状態だけで判断できる場合（active タスク、検証待ち、workspace 統合待ち、実行可能な pending、integration 待ち、全タスク確定・検証済み）は LLM judge を呼ばずに待機または完了を決めます。曖昧なグラフや空のグラフでは goal judge にフォールバックします。新しい `/ulw` / `/goal clear` は古い scheduler state を消します。

## 完了監査
Goal を持つ実行（`/goal` と `/ulw` フル実行）は、作業完了後に `--reviewer` / `--security` で指定した読み取り専用監査を実行できます。

- 監査は per-run。指定フラグが無ければ実行しない。
- `completion_review` フラグが必要。`/ulw --task-only` には監査は付かない。
- 監査は常時利用可能な `reviewer` / `security` subagent の子セッションで実行し、blocking findings は修正のため差し戻す。ラウンド上限超過で paused にする。監査プロンプトには goal 目標・対象／証拠と JSON 契約だけを渡し、手順は各エージェントのシステムプロンプトを単一の情報源とする。

## TaskRun の完了
Task graph が宣言され、pending / active タスクが無く（`blocked` / `cancelled` は終端）、workspace が統合済みまたは削除済みで、Core の検証が済んだとき TaskRun が完了します。`/ulw --task-only` には goal judge はありません。完了した Goal / TaskRun に未コミット変更がある場合、TUI の `/commit` とデスクトップの Task graph / Version control は Commit changes を提案します（デスクトップは `/commit --all` を実行。プレビュー・確認付きで、自動コミット／プッシュしない）。

## TUI / Desktop
- TUI の `task-graph-dock` 実験（既定 ON）が task graph dock と view を表示する。`experimental.task-graph-dock: false` または Settings → Features でオフにできる。サーバー側 `experimental.task-graph` とは独立しており、機能自体を有効にしても表示だけ隠せる。
- TUI の Orchestration status pill / dialog は Goal と TaskRun を統合表示し、objective、状態、停止理由、`/ulw pause|resume|clear` の操作、clear 確認を提供する。
- Desktop の `plugins/goal` も `/goal` と `/ulw` の pill をコンポーザー上部に表示し、Goal / TaskRun の active / paused / complete、objective、最後の reason、Pause / Resume / Clear（完了時は Dismiss、確認あり）を提供する。`opencode.goal` / `opencode.taskrun` の `get` / `changed` を購読し、操作は `/goal pause|resume|clear` または `/ulw pause|resume|clear` を実行する。スラッシュ一覧と Clear orchestration コマンドからも制御できる。
- Task graph view は Goal と TaskRun の状態、停止理由、操作ヒント、空状態の `/ulw` / `--task-only` / `/goal` 案内を表示する。
- Desktop の `plugins/task-graph` は `/task-graph`（非表示エイリアス `/tasks`）と Settings › Task graph で、選択中セッションの taskwrite 宣言（旧セッションは todowrite 履歴フォールバック）・scheduler・goal・task run・task links を表示する。task links は `opencode.tasklinks` の `set` / `remove` で編集・削除でき（削除は確認あり）、同じマシンの jj リポジトリでは `process` ケーパビリティ経由でタスクの jj アクション（リンク付きの新しい change 作成、describe、bookmark 設定、squash、abandon、依存変更の ancestry 検証）を実行できる。完了した Goal / TaskRun で作業ツリーに変更がある場合は `/commit --all` の Commit changes を提案する。リモートサーバーでは jj アクションを無効化して同一マシン制約を表示する。
