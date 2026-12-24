# エージェントの編成とモデル制御

役割ごとのエージェント、モデルの割り当て、ティアマッピング、複数モデルの比較、失敗時の昇格、オーケストレーションの起動キーワードをまとめます。作業単位そのもの（タスクグラフの書き方や `/divide`）は [task-graph.md](../features/task-graph.md)、役割の定義と委譲の作法は [roster.md](roster.md) を参照してください。

## 全体像

| 仕組み | 何をするか | フラグ |
|---|---|---|
| 役割ごとのエージェント | `agents` で定義し、`model` を固定する | `agent_roster`（専門役割の追加のみ） |
| ティアマッピング | `orchestration.tiers` に `small` / `medium` / `strong` のモデルを設定し、`tier` 指定の役割から解決する | なし |
| 候補モデル選択 | `agents.<id>.models` に候補を並べ、`selection` で `ordered`（先頭の利用可能候補）または `primary`（プライマリエージェントが選択）を指定する。事前に `model` やプリセットで明示されていないときに使う | なし（設定があれば常に主プロンプトへ注入） |
| 実行時のモデル指定 | `subagent` の `model` 引数で1回だけ上書きする | なし |
| サブエージェントの rank 制約 | `agents.<id>.rank` / `orchestration.tasks.<profile>.rank` でネストした子のモデル強度の上限を設ける（`experimental.subagent_depth` とは独立） | なし |
| モデル系統別プロンプト | モデルIDから系統を判定し、専用の system prompt を使う | なし（既存） |
| 委譲方針 | プライマリエージェントに短い判断基準を注入する | なし（基本方針は常時、`agent_roster` で専門役割を追加） |
| 検証 | `/verify` でテストと型チェックをまとめて確認する | `verify_command` |
| Council | 同じ質問を複数モデルに並列で投げ、回答を並べる（ツールと `/council`） | `council` |
| 昇格チェーン | 失敗が続いたリクエストだけ次のモデルで再試行する | `model_fallback` |
| 起動キーワード / `/ulw` | プロンプト先頭の `ultrawork` / `ulw`、または `/ulw <指示>` コマンドで TaskRun のみを作る（Goal・reviewer judge・完了監査なし）。`/ulw pause|resume|clear` で dispatch を制御する | `orchestration_keyword`（コマンドは `task-graph` も必要） |
| タスクスケジューラ | アクティブな TaskRun（`/ulw`）またはレガシーのオーケストレーション付き Goal（`/divide`）のタスクグラフを Core が並列実行・検証する。必要ならタスクごとの git worktree / jj workspace で隔離し、統合・後始末まで行う | `task_scheduler`（隔離は `agent_workspaces` も opt-in で必要） |
| 設定ハブ | `/orchestration`（別名 `/roster`）でティア、エージェント、プリセット、タスク、Council / Fallback を編集する | なし（編集 API は flag 実行時に評価） |
| 設定点検 | `/check` がモデル参照、フラグ、ティア解決、エージェント参照、隔離設定を点検する | `health_check` |

フラグは `packages/schema/src/config/flag.ts` にあります。local / dev では既定で有効、リリースでは既定で無効です。該当するフラグはすべて Theia Code 固有（`forkOnly`）でこの既定に従います。`agent_workspaces` だけは opt-in only で、どのビルドでも明示的に指定しない限り有効になりません（`OPENCODE_FLAGS=all` や `experimental.all_flags` でも有効になりません）。

## 最短で始める

1. `/setup` でこの環境の利用可能なモデルからスターター設定をプレビューします。`/setup apply` でグローバル設定、`/setup apply project` でプロジェクト設定にマージします。`orchestration.tiers` は常に具体的な `provider/model` 参照で書き込まれるため `--pinned` は互換用に受け付け、`--candidates` は候補モデル一覧も書き込む上級オプションです。
2. `/setup` が書き込むのは **最小のティアマッピング（`orchestration.tiers`）と必要なフラグだけ**です。新しい設定ドキュメントには `"$schema": "https://opencode.ai/config.json"` も書き込みます。`agents`・`presets`・`council`・`orchestration.tasks` の展開ブロックは書きません（タスクプロファイルは組み込み既定があります）。
3. TUI では `/orchestration`（別名 `/roster` / `/router` / `/model-router`）がオーケストレーションハブです。Overview の **Configure models** ウィザードで利用可能なモデルから `small` / `medium` / `strong` を選び、プレビュー内容を確認してマージパッチで非破壊的に適用できます。
4. TaskRun のみの実行は、プロンプト先頭の `ultrawork` または `ulw`（キーワード）か、`/ulw <指示>` コマンドで始めます。Goal と TaskRun を組み合わせる入口は `/divide` で、`/goal` は Goal のみ（reviewer 継続ループと任意の完了監査）です。

## 設定リファレンス

主要なキーの型と既定値です。すべて任意で、省略時は既定値または後述の解決順を使います。

| キー | 型 | 既定値 | 意味 |
|---|---|---|---|
| `orchestration.tiers.small` | `ConfigModel.Selection` | なし | `small` ティアのモデル。`provider/model[#variant]` または `{ providerID, model, variant? }` |
| `orchestration.tiers.medium` | `ConfigModel.Selection` | なし | `medium` ティアのモデル。形式は同上 |
| `orchestration.tiers.strong` | `ConfigModel.Selection` | なし | `strong` ティアのモデル。形式は同上 |
| `orchestration.tasks.<name>` | `{ agent?, tier?, rank?, model?, verify? }` | 組み込み4プロファイル | タスクプロファイル。フィールド単位でマージ、`null` でフィールド削除、`null` 指定でプロファイル削除 |
| `orchestration.completion` | `{ agents?: ("reviewer" \| "security")[], max_rounds?: 正整数 }` | `agents: []`, `max_rounds: 2` | 完了後監査（`/goal`・`/divide` の Goal のみ。`/ulw` は継承・実行しない）。`completion_review` フラグが必要。`agents` が空なら無効 |
| `orchestration.scheduler.max_concurrent` | 正整数 | `3` | 同時に実行する子タスクの上限 |
| `orchestration.scheduler.max_per_provider` | 正整数 | `2` | 同じプロバイダを使う同時実行タスクの上限 |
| `orchestration.scheduler.task_timeout_minutes` | 正整数 | `10` | 1タスクの実行期限（分） |
| `orchestration.scheduler.max_attempts` | 正整数 | `3` | 失敗時の最大試行回数 |
| `orchestration.scheduler.verification` | `off \| typecheck \| task \| integration` | `task` | タスクプロファイルが `verify` を省略したときの検証モード |
| `orchestration.scheduler.max_parallel_verifications` | 正整数 | `1` | 同時に走る検証の数 |
| `orchestration.scheduler.allow_parallel_without_paths` | boolean | `true` | `paths` 未宣言タスクの並列実行を許可するか |
| `orchestration.scheduler.isolation` | `none \| auto \| worktree \| jj` | `none` | タスクの既定隔離モード。`none` は共有ツリー |
| `orchestration.scheduler.workspace_root` | 文字列 | `<data>/task-workspace` | 隔離ワークスペースのルート（リポジトリ外） |
| `orchestration.scheduler.workspace_ttl_minutes` | 正整数 | `60` | 失敗して blocked になった未使用ワークスペースの保持時間 |
| `orchestration.scheduler.workspace_setup` | 文字列配列 | なし | 新規隔離ワークスペースの準備コマンド（最大8個・各500文字、1コマンド120秒） |
| `orchestration.scheduler.keep_failed_workspaces` | boolean | `true` | 失敗ワークスペースを調査用に保持するか |
| `orchestration.scheduler.max_cost_per_task` | 非負数値 | 無制限 | 1タスクあたりのコスト上限（USD） |
| `orchestration.scheduler.max_tokens_per_task` | 正整数 | 無制限 | 1タスクあたりの総トークン上限 |
| `agents.<id>.model` | `ConfigModel.Selection` | なし | エージェントのハードピン |
| `agents.<id>.models` | 文字列配列（最大16件・各256文字） | なし | 候補モデル参照 |
| `agents.<id>.selection` | `ordered \| primary` | `ordered` | 候補の選び方 |
| `agents.<id>.tier` | `small \| medium \| strong` | なし | プロバイダ相対のティア指定 |
| `agents.<id>.rank` | 非負整数 | `tier` から導出 | ネストしたサブエージェントの強度上限 |
| `presets.<name>.<agent>` | `{ model?, tier? }` | なし | プリセットの上書き。両方あれば `model` が優先 |
| `preset` | 文字列 | なし | 永続的なアクティブプリセット名。`/preset off` で削除 |
| `fallback` | `ConfigModel.Selection` 配列 | なし | 失敗時に順に試す昇格チェーン。設定は置換、`null` でクリア |
| `council.models` | `ConfigModel.Selection` 配列 | なし | `/council` が使うモデル集合（2〜5件） |
| `council.synthesizer` | `ConfigModel.Selection` | なし | 回答を統合するモデル |
| `experimental.config.update` | マージパッチ | — | 後述のマージパッチ意味論で設定を更新する |

`orchestration.tiers` の値は `provider/model[#variant]` の短縮形でも、`{ "providerID": "...", "model": "...", "variant": "..." }` の明示オブジェクトでも書けます。`@default` / `#default` はバリアントなしとして正規化されます。

## 役割ごとのモデル

```jsonc
{
  "agents": {
    "explore":  { "mode": "subagent", "tier": "small", "steps": 12 },
    "reviewer": { "mode": "all",      "model": "anthropic/claude-opus#high" }
  }
}
```

`model` を書かなければ後述の解決順に従います。組み込みの役割は実行時の解決で決まり、`/roster` の Agents セクションで解決済みモデルと解決理由を確認できます。

### 候補モデル（`models` / `selection`）

`agents.<id>.models` に最大16件のモデル参照（各256文字まで、`provider/model` または `provider/model#variant`）を並べ、`selection` で選び方を指定できます（省略時は `ordered`）。

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "agents": {
    "general": {
      "mode": "subagent",
      "models": [
        "anthropic/claude-sonnet#medium",
        "openai/gpt-6.2",
        "google/gemini-3-pro"
      ],
      "selection": "ordered"
    },
    "reviewer": {
      "mode": "all",
      "models": [
        "anthropic/claude-opus#high",
        "openai/gpt-6.2",
        "google/gemini-3-pro"
      ],
      "selection": "primary"
    }
  }
}
```

- **`ordered`（省略時）**: 設定順に候補を試し、最初に利用可能（テキスト対応）なモデルを使います。利用できない候補は理由付きでスキップします
- **`primary`**: プライマリエージェント（別のヘッドモデル設定ではなく、通常は `build`、Plan モードでは `plan` の実行中セッション）が、委譲先エージェントというタスク種別に応じて候補から選びます。taskwrite 時に `model` と任意の `modelReason` を書くだけで、追加の LLM 呼び出しは行いません。`model` を省略した場合は `ordered` と同じく先頭の利用可能候補へフォールバックします
- 候補参照は `#default` をバリアント無しとして正規化し、重複を除いて設定順を保ちます
- `modelReason` はモデル選択理由の任意フィールドで、最大500文字です
- `model` と非空の `models` を両方書いた場合、`model` がハードピンとして勝ち、設定正規化が競合診断を出して `models` を破棄します。`/check` は入力エントリに両方が残っている場合に競合のヒントを出します

検証:

- `taskwrite` でタスクに `model` を書く場合、実効エージェント（タスクの `agent`、プロファイルの `agent`、既定は `general`）に候補が設定されていれば候補内の参照でなければなりません。候補外は許可候補を列挙したツールエラーになります。省略時は既定の候補が使われます
- `subagent` ツールの明示 `model` も、候補設定のあるエージェントでは候補内である必要があります。省略時は既定の候補を解決し、既存セッションを別エージェントへ切り替える場合も同じ既定解決を保ちます
- 不正な形式の候補参照や利用できない候補は、スケジューラの事前検査で候補ごとの理由付きの blocked（`spawn` 失敗、`maxAttempts: 0`）になります

### 候補モデルの優先順位

候補（`models`）は、事前に指定された値がないときにだけ評価されます。`model` のハードピン、`presets` の指定、タスクプロファイルの `model` は候補より先に決まります。候補が設定されたエージェントに明示 `model` を書く場合は候補内である必要があります。

### モデル解決の優先順位

エージェントのリクエストで使うモデルは、次の順に決まります（上から優先）。

1. 呼び出し時の指定（`subagent` の `model` 引数やセッションのモデル上書き = `pinned`）
2. アクティブなプリセットの `preset.<agent>` の `model` / `tier`（**エージェントのハードピンより優先**）
3. エージェントの `model`（ハードピン）
4. エージェントの候補 `models`（明示候補は候補内検証、省略時は `selection` に従い先頭の利用可能候補。`primary` でも省略時は `ordered` と同じ）
5. エージェントの `tier`
6. 安い役割の既定（`agent_roster` 有効時、`explore` / `librarian` / `observer` は `small`）
7. `orchestration.tiers` の解決（後述）
8. セッションのモデル

`tier` は `orchestration.tiers` の設定値を優先し、未設定・利用不可・無効化されたプロバイダの場合は既存のプロバイダ相対ヒューリスティック（`Model.tier` / `TIER_FAMILIES`、コスト順）へフォールバックします。それでも解決できない場合は現在のモデルを変更せず、次の順位へ進みます。設定が原因でリクエストが失敗することはありません（候補外の明示指定は除きます）。

> `agents.<id>.model` / `models` / `tier` および `orchestration.tiers` は `agent_roster` / `presets` フラグが無効でも適用されます（`explore` / `librarian` など常に登録されるエージェントもモデル設定を解決するためです）。プリセット（`preset`/`presets`）は `presets` フラグが有効なときだけ適用され、cheap-role 既定（`explore`/`librarian`/`observer` の `small`）は `agent_roster` 有効時のみ適用されます。

### プライマリへの候補モデル注入

候補が1つでも設定されていると、プライマリエージェント（`mode !== "subagent"` かつ非表示でないもの）のコンテキストに `<model-candidates>` ブロックが注入されます。各行は `- <agent-id>: <候補...>` と `(selection: ordered|primary)` で、上限は最大10エージェント・各エージェント最大8参照です（残りは `+N` / `… N more agents` で省略）。

- `delegation` プラグインが、候補が設定されているプライマリエージェントのコンテキストに常に注入します（フラグ不要）
- ブロックは「まずタスク種別でエージェントを選び、候補はそのエージェントの任意のモデル上書き」と案内します。候補 `models` を持たないエージェントも既定モデルで有効です。候補内の `model` と任意の `modelReason` を指定でき、候補外のモデルは拒否されます。候補を省略すれば既定の ordered 候補が使われます
- 候補が設定されていなければ何も注入せず、プロンプトは変わりません

## ティアと `orchestration.tiers`

`small` / `medium` / `strong` の3ティアを設定で固定できます。

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "orchestration": {
    "tiers": {
      "small": "anthropic/claude-haiku#low",
      "medium": "anthropic/claude-sonnet#medium",
      "strong": "anthropic/claude-opus#high"
    }
  }
}
```

解決の順序:

1. `orchestration.tiers[tier]` の設定値。
2. 未設定、またはそのモデルが利用不可・無効な場合は、既存のプロバイダ相対ヒューリスティック（`Model.tier` / `TIER_FAMILIES`、コスト順）。
3. どちらでも解決できない場合は現在のモデルを変更しません（次の解決順位へ進みます）。

`tier` の値は `small` / `medium` / `strong` です。`fast` / `heavy` などの旧称は使いません（経緯は [model-router.md](../archive/model-router.md) を参照）。`/check` は設定されたティア参照と、未解決のティア（例: `unresolved tier`）を報告します。

## 実行時のモデル指定

`subagent` ツールは `model` 引数を受け付けます。役割の既定より優先され、モデル解決順位の最上位（`pinned`）として扱われます。

```
subagent の model  >  アクティブなプリセット  >  agents.<id>.model  >  ...
```

使いどころは2つです。

- エージェントの説明文がモデルを名指ししている（例: 「重い差分は Opus で」）
- ユーザーが特定のモデルを指定した

指定しない場合は役割の既定に任せてください。値は `providerID/modelID` または `providerID/modelID#variant` です。候補 `models` が設定されたエージェントでは、明示 `model` は候補内である必要があります。

## モデル系統別プロンプト

モデルIDから系統を判定し、その系統向けの system prompt を使います（`packages/core/src/plugin/optimize.ts`）。

| 系統 | 判定 | 挙動 |
|---|---|---|
| GPT | id に `gpt` を含む | 専用プロンプトで置き換え |
| GPT-6.2 系 | `gpt-6.2` / `gpt-latest` など | 6.2 用で置き換え |
| Astra | id に `astra` | Astra 用で置き換え |
| Claude | id に `claude` | 既定プロンプトに追記 |
| Trinity | id に `trinity` | 専用プロンプトで置き換え |
| Muse | id に `muse` | 既定プロンプトに追記 |
| GLM | id に `glm` | 既定プロンプトに追記 |
| Kimi | id に `kimi` または `moonshot` | 既定プロンプトに追記 |
| DeepSeek | id に `deepseek` | 既定プロンプトに追記 |

エージェントに `system` が設定されている場合は上書きしません。設定不要で常に有効です。

GLM / Kimi / DeepSeek のプロンプトは、それぞれの弱点に合わせた短い追記です（GLM は散文でのツール呼び出し抑制、Kimi は長文脈での読みすぎ防止、DeepSeek は複数ステップ変更の事前計画と最小編集）。

## Council（複数モデルの比較）

`council` ツールは、同じ質問を2〜5個のモデルへ**並列**で投げ、回答を並べて返します。既定では合議や投票の判定はせず、材料を並べるところまでです（判定は呼び出し側が行います）。`synthesize: true` を渡すと、追加で1回だけモデルを呼び、一致点・相違点・推奨する1つの回答にまとめます。まとめ役は設定の `council.synthesizer`、未設定なら `models` の先頭です。

```jsonc
{
  "prompt": "この設計の弱点は？",
  "models": ["anthropic/claude-opus#high", "openai/gpt-6.2", "google/gemini-3-pro"],
  "context": "src/auth.ts の差分:\n@@ -10,6 +10,8 @@ ..."
}
```

- **明示的に呼ばれたときだけ**動きます。常駐や自動起動はしません
- モデルは2〜5個です。スキーマで下限と上限を強制し、重複した ref は1回にまとめます
- 1つのモデルが失敗しても、他の回答は返ります（`ok: false` で表示）
- `synthesize: true` のときだけ、回答をまとめる呼び出しを1回追加します（`council.synthesizer`、未設定なら `models` の先頭）
- セッションを作らないため、履歴やツールは自動では渡りません。質問文は自己完結させてください
- `context`（任意）にファイル、差分、履歴の抜粋などを渡せます。最大20,000文字（`MAX_CONTEXT`）に収まり、すべてのモデルのプロンプトとまとめプロンプトに追記されます。空文字や空白だけの `context` は無視されます

`/council` コマンドでも同じ処理を呼べます。こちらは**設定の `council.models` をモデル集合として使い**、質問文だけを渡します。`council.models` が無いときだけ `fallback` チェーンにフォールバックします。`council.synthesizer` を設定すると回答を1つの推奨回答にまとめ、未設定なら回答を並べたまま返します。2件未満なら設定例を示して終わり、6件以上は先頭5件だけを使います（重複は除去）。

```
/council この設計の弱点は？
```

`council` フラグで gate されます。

## モデル一式の切り替え（presets / `preset`）

`presets` に「プリセット名 → エージェント → `{ model?, tier? }`」を定義し、トップレベルの `preset` でアクティブなプリセットを保持します。`/preset <name>` はそれを設定ファイルへ永続化し、`/preset off` は `preset` キーを削除します。プロセス内だけの一時状態ではなく、再起動しても維持されます。

```jsonc
{
  "preset": "cheap",
  "presets": {
    "cheap": { "explore": { "tier": "small" }, "librarian": { "tier": "small" } },
    "deep":  { "build": { "model": "anthropic/claude-opus#high" }, "reviewer": { "tier": "strong" } }
  }
}
```

- `presets.<name>.<agent>` は `{ model?, tier? }` を受け付け、両方あれば具体的な `model` が優先されます
- `experimental.model.resolve` のフックで、`kind === "primary"` かつプリセットに載っているエージェントのモデルを差し替えます。エージェント設定の `model` ハードピンよりプリセットが優先されます
- `/preset` は一覧、`/preset <name>` はアクティブ化（設定に永続化）、`/preset off` は解除（`preset` を削除）です。存在しないプリセット名は拒否されます
- プリセットの作成・編集・削除・有効化は `/orchestration` ハブの Presets セクションからも行えます（マージパッチ経由）
- `presets` フラグで gate されます。フラグを無効にしても既存の `preset` 設定は消えませんが、解決には使われません

## モデル強度の上限（rank）

ネストしたサブエージェントが親より強いモデルへ勝手に切り替えないよう、任意の非負整数 `rank`（値が大きいほど強い）を `agents.<id>.rank` と `orchestration.tasks.<profile>.rank` に設定できます。省略時は既存の `tier` から導出します（`small`=0 / `medium`=1 / `strong`=2）。

```jsonc
{
  "agents": {
    "general":  { "mode": "subagent", "rank": 1 },
    "explore":  { "mode": "subagent", "tier": "small", "rank": 0 },
    "reviewer": { "mode": "all",      "model": "anthropic/claude-opus#high", "rank": 2 }
  },
  "orchestration": {
    "tasks": {
      "research":  { "agent": "explore", "tier": "small",  "rank": 0 },
      "implement": { "agent": "general", "tier": "medium", "rank": 1 }
    }
  }
}
```

- 不変条件: ルートセッション（親なし）には ceiling がない。サブエージェントセッション（`parentID` あり）は、自分と等しいか低い実効 rank の子だけを起動・切り替えられる（親から子へ rank は非増加）
- 実効 rank の解決順: タスクプロファイルの `rank` > 実効 tier（タスク / プロファイル / エージェントの `tier`） > エージェントの `rank` > 子が親と同じモデルを使う場合の呼び出し元 rank の継承 > unknown
- rank もモデルも判定できない unknown の子は拒否される。`rank` を設定するか、親と同じモデルを継承させる必要がある
- サブエージェント呼び出し元の明示的なモデル上書きは、対象エージェントの設定済み `model` / 候補 `models` または親モデルの範囲に限られる
- 適用範囲: `subagent` ツール、Code Mode の `agent()`、スケジューラのタスク起動、automation、cross-session create。実行メタデータにも rank が引き継がれる
- `experimental.subagent_depth` とは独立。depth 上限はどの値でも rank 制約が働く（`0` はサブエージェント全面禁止、`1` は直接の子のみでネストなし、`2` は孫まで、それ以上はさらに深いネストを許可）
- 外部の opencode-model-router プラグインは関与しない

## ヘルスチェック（`/check`）

`/check` は設定上の**すべてのモデル参照**と周辺設定を点検します。`health_check` フラグが無効でもコマンド自体は呼べ、有効化方法の案内を返します。フラグは実行時に評価されるため、設定や `/setup apply` で有効にすれば再起動なしで反映されます。ただし `agent_roster` の組み込みロスター登録と `task_scheduler` のスケジューラ登録はプラグイン構築時に固定されるため、これらを新たに有効にした場合は再起動が必要になることがあります（`/setup apply` はその旨を表示します）。

点検対象:

- `orchestration.tiers.small` / `.medium` / `.strong` の設定参照と解決結果（例: `@small → provider/model`、解決できない場合は `unresolved tier`）
- `agents` の `model`、`models[index]`、`tier`。優先順位は `model` > 非空の `models` > `tier` で、採用される参照を点検
- `presets` の各エージェント
- `council.models` と `council.synthesizer`
- `fallback`
- `orchestration.tasks.<name>.model` と `.tier`

新たに報告する問題・ヒント:

- 前提フラグの不足（有効化ヒント付き）
- ティア解決の結果と未解決ティア
- 不正な形式の候補参照（スキップせず問題として報告）
- `model` と `models` の併記競合（設定正規化は `model` を優先して `models` を競合診断付きで破棄し、`/check` は入力エントリに両方が残っている場合に警告）
- 存在しないエージェントを参照するプリセット／タスクプロファイル
- 隔離設定（`orchestration.scheduler.isolation` やタスクの `isolation`）と opt-in `agent_workspaces` の不一致

結果は `where = value: status` の形式で並び、最後に `N references, M problems, K hints` を出します。問題には必ず `Fix:` の修正案が付きます。ステータスは `ok` / `missing` / `provider disabled` / `selector` です（`selector` はティアなどセッション依存の参照）。`--live` では同じモデル参照を10分キャッシュで重複排除し、利用可能な参照ごとに最小のリクエストを1回送ります（1回15秒タイムアウト）。`--live --probe tools` を付けると、テキスト応答ではなく実際の `health_probe` ツール呼び出しを要求します。

## 昇格チェーン（`fallback`）

リクエストが失敗し続けたとき、設定した順に次のモデルで**そのリクエストを再試行**します。

```jsonc
{
  "fallback": [
    "anthropic/claude-opus#high",
    "openai/gpt-6.2",
    "google/gemini-3-pro"
  ]
}
```

- `fallback` は**現在のモデルを含まない候補リスト**です。先頭が最初の昇格先になります
- 2回目の失敗（`attempt >= 2`）から動きます
- 失敗が続くたびにチェーンを1つずつ進み、末尾で止まります
- 現在のモデルと同じ候補や重複した候補はスキップします
- **セッションのモデルは変えません。** 失敗したリクエストだけをチェーンの該当モデルで再試行します
- 補助リクエスト（title / summary / compaction）は対象外です。隠しエージェントは昇格しません
- セッションがアイドルになると位置をリセットします。次のターンは選択中のモデルで始まります
- チェーンのモデルは別プロバイダでも構いません。そのモデルの資格情報で解決されます
- 設定パッチでは `fallback` 配列は置換され、`fallback: null` で削除されます

セッションの昇格チェーンは `model_fallback` フラグで gate されます。失敗の分類（利用上限・レート制限など）は既存のリトライ処理に従います。一方、**タスクスケジューラの一時的失敗（transient）時のフォールバックは `model_fallback` フラグで gate されません**（`fallback` 設定がそのまま使われます）。この違いは既知の制限として扱います。

## 起動キーワードと `/ulw` コマンド（TaskRun のみ）

`/ulw <指示>` コマンドと、プロンプト**先頭**の `ultrawork` または `ulw` キーワード（大文字小文字を問わない）は、**TaskRun のみ**を作成します。Goal は作らず、reviewer judge / 継続ループも、完了監査（`orchestration.completion.agents` の継承）もありません。完了は、タスクグラフがすべて終端（`done` / `blocked` / `cancelled`）になり、タスクスケジューラ / Core が検証したときに決まります。

対照として、`/goal <objective>` は **Goal のみ**（reviewer 継続ループと、設定があれば完了監査）で、タスクグラフが存在しても TaskRun もスケジューラも起動しません。`/divide [--reviewer] [--security] [--] <指示>` は Goal と TaskRun を組み合わせ、reviewer ループ、設定（または明示フラグ）による完了監査、スケジューラがすべて働きます。`/divide` の制御は `/goal pause`・`/goal resume`・`/goal clear`（Goal と dispatch の両方）、`/ulw` の制御は `/ulw pause`・`/ulw resume`・`/ulw clear`（dispatch のみ）です。サーバー再起動後はアクティブだった TaskRun が paused で戻るため、`/ulw resume` で再開します。

```
ultrawork 認証のリファクタをして
```

キーワードは取り除かれます。あわせて、タスクグラフ / オーケストレーション契約が **一度だけ**、永続履歴への synthetic な step メッセージとして注入されます（system prompt は変更しません）。契約を system prompt に入れないことで、プロンプトキャッシュの無効化を抑えます。`/divide` の継続でも、契約の全文はラウンドごとに再注入されません。契約の内容は有効なフラグに合わせて変わります。

- **Plan** — taskwrite で作業を記録し、検証可能な単位に分ける。並列にできる単位は依存を付けない。taskwrite 自体のフィールド規則（全体置換、ID、status、jj bookmark）はツール説明に任せ、ここでは繰り返さない
- **Dispatch** — 依存順に実行、同じメッセージで並列に委譲、同じファイルを触る子は直列化、子に渡す情報
- **Evidence** — done は検証済みのみ。子の報告は証拠ではない
- **Failure** — NEED MORE / ESCALATE、2回失敗したら自分で直す、依存先が blocked なら伝播
- **Stop** — タスクグラフがすべて終端になり Core の検証が済んだときだけ止まる

`task-graph` が無効なら taskwrite を使わない短い Plan に、`agent_workspaces` が有効なら worktree の行が、`verify_command` が有効なら `/verify` の行が加わります。無効な機能は指示に現れません。

- 先頭の1語だけが対象です。文中の `ultrawork` は反応しません
- キーワードだけのプロンプトは何もしません
- TaskRun の完了は reviewer judge では判定されません。タスクグラフが宣言され、pending / active のタスクが無く（`blocked` / `cancelled` は終端として扱います）、Core の検証が済んだときに完了します。dispatch の停止・再開・破棄は `/ulw pause`・`/ulw resume`・`/ulw clear` です
- `/ulw` コマンドは `task-graph` フラグが必要です。キーワードパスで `task-graph` が無効なときは TaskRun を作らず、そのターンだけの通常のオーケストレーション指示にフォールバックします（完了監査の継承もありません）
- キーワードパスは `orchestration_keyword` フラグで gate されます。フラグが無効なら TaskRun の作成も指示の追加も行いません
- キーワード無しの通常プロンプトと、明示的な `/goal`・`/divide` はそれぞれの入口の意味（`/goal` は Goal のみ、`/divide` は Goal + TaskRun）のまま動きます

既知の制約:

- 検証と証拠は継続の契約で確認を促しますが、`/verify` メッセージを必須にするハードゲートではありません。`task_scheduler` と `verify_command` が有効なときは、Core が構造化された検証を自動実行してタスクへ記録し、その検証結果が TaskRun の完了条件になります
- 並列委譲は基本的にモデルの判断と task graph に任せます。`task_scheduler` が有効なときのアクティブな TaskRun（`/ulw`）とレガシーのオーケストレーション付き Goal（`/divide`）だけは、Core が依存関係・同時実行数・再試行・検証を管理します。通常の `/goal` は管理対象ではありません
- `task_scheduler` の子タスクは既定では親と同じ場所で動きます。タスクに `isolation` を付けるか `orchestration.scheduler.isolation` を設定すると、タスクごとの git worktree / jj workspace で隔離できます（`agent_workspaces` フラグが必要な opt-in。`"none"` 既定は共有ツリーのまま）。上限やプロファイルは `orchestration` 設定で変更できます。詳しくは下の設定と [task-graph.md](../features/task-graph.md) の制限を参照してください

`/divide [--reviewer] [--security] [--] <指示>` は Goal と TaskRun を組み合わせた入口で、`--reviewer` / `--security` の挙動は従来どおりです（設定済みの完了監査の上書き、未知の先頭オプションは usage エラー）。`/divide` は先頭オプションの補完メタデータを公開しており（usage `[--reviewer] [--security] [--] <instruction>`）、TUI とデスクトップの composer は指示文と `--` の前でだけ、説明付きで先頭オプションを補完します（使用済みオプションは除外されます）。契約はキックオフに一度だけ入ります。継続ラウンドごとに全文が再注入されることはありません。先頭の `ulw` / `ultrawork` は取り除かれるだけです。

## タスクスケジューラ（`task_scheduler`）

`task_scheduler` は、アクティブな TaskRun（一時的な `/ulw`）またはレガシーの `goal.orchestration: true` の Goal（例: `/divide`）に対して、Core がタスクグラフを軽量にスケジュールする仕組みです。通常の `/goal` はスケジューラを起動しません（タスクグラフがあっても同様です）。通常のプロンプト、フラグ無効時は従来どおり動きます。

### 設定（`orchestration`）

`orchestration.scheduler` で上限を、`orchestration.tasks` で名前付きの実行プロファイルを設定します。すべて省略可能で、`orchestration.tasks` を省略しても組み込みプロファイルが使われます。

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "orchestration": {
    "scheduler": {
      "max_concurrent": 3,
      "max_per_provider": 2,
      "task_timeout_minutes": 10,
      "max_attempts": 3,
      "verification": "task", // off | typecheck | task | integration
      "max_parallel_verifications": 1,
      "allow_parallel_without_paths": true,
      "isolation": "none", // none | auto | worktree | jj
      // 任意: "workspace_root": "../task-workspaces"
      "workspace_ttl_minutes": 60,
      // 任意: "workspace_setup": ["bun install --frozen-lockfile"]
      "keep_failed_workspaces": true
      // 任意: "max_cost_per_task": 1.5, "max_tokens_per_task": 200000
    },
    "tasks": {
      "research":  { "agent": "explore",  "tier": "small" },
      "implement": { "agent": "general",  "tier": "medium", "verify": "task" },
      "review":    { "agent": "reviewer", "tier": "strong", "verify": "typecheck" },
      "docs":      { "agent": "general",  "tier": "small",  "verify": "off" }
    }
  }
}
```

`orchestration.tasks` を省略しても、次の組み込みプロファイルが存在します。

| プロファイル | `agent` | `tier` | `verify` |
|---|---|---|---|
| `research` | `explore` | `small` | 省略（スケジューラ既定 `task` に従う） |
| `implement` | `general` | `medium` | `task` |
| `review` | `reviewer` | `strong` | `typecheck` |
| `docs` | `general` | `small` | `off` |

- `orchestration.tasks.<name>` を書くと、組み込みプロファイルの同名フィールドを**フィールド単位でマージ**して上書きします
- 新しい名前は追加プロファイルとして登録されます
- フィールドまたはプロファイルを削除するには `null` を指定します（例: `"tasks": { "docs": { "verify": null } }` で `verify` を削除、`"tasks": { "research": null }` でプロファイル削除）
- タスクの `verify` を省略した場合はスケジューラの `verification` 既定（`task`）に従います

タスクの宣言は `taskwrite` で行います（設定ファイルではありません）。隔離と統合の方針、実行者、モデル、書き込みスコープ、受け入れ条件、検証、優先度をタスク単位で指定できます。

```jsonc
{
  "tasks": [
    {
      "id": "api",
      "title": "API を実装する",
      "status": "pending",
      "dependsOn": [],
      "profile": "implement",
      "agent": "general",
      "tier": "medium",
      "model": "anthropic/claude-sonnet#medium", // 任意。provider/model または provider/model#variant（エージェントの候補内であること）
      "modelReason": "中規模の実装で十分な品質とコストのため", // 任意、最大500文字
      "paths": ["packages/api/src"],
      "acceptance": "既存テストと新規テストが通る",
      "verify": "task", // off | typecheck | task | integration
      "priority": "high",
      "isolation": "auto", // share | worktree | jj | auto
      "merge": "manual" // manual（既定） | auto
    }
  ]
}
```

| フィールド | 既定値 | 意味 |
|---|---|---|
| `max_concurrent` | `3` | 同時に実行する子タスクの上限 |
| `max_per_provider` | `2` | 同じプロバイダを使う同時実行タスクの上限 |
| `task_timeout_minutes` | `10` | 1タスクの実行期限（分）。超過すると子セッションを中断 |
| `max_attempts` | `3` | 失敗・中断・タイムアウト・検証失敗・上限超過時の最大試行回数 |
| `verification` | `"task"` | タスク成功後の検証モード（`off` / `typecheck` / `task` / `integration`） |
| `max_parallel_verifications` | `1` | 同時に走る検証の数 |
| `allow_parallel_without_paths` | `true` | `paths` 未宣言のタスクを並列実行してよいか |
| `isolation` | `"none"` | タスクが `isolation` を宣言しない場合の既定。`none` は共有ツリー、`auto` / `worktree` / `jj` は隔離 |
| `workspace_root` | `<data>/task-workspace` | 隔離ワークスペースを作るディレクトリ。リポジトリ外である必要がある |
| `workspace_ttl_minutes` | `60` | 失敗して blocked になった未使用ワークスペースを保持する分数 |
| `workspace_setup` | なし | 新規ワークスペースで順に実行する準備コマンド（最大8個・各500文字、1コマンド120秒） |
| `keep_failed_workspaces` | `true` | タスク失敗後にワークスペースを調査用に残すか |
| `max_cost_per_task` | 無制限 | 1タスクあたりのコスト上限（USD） |
| `max_tokens_per_task` | 無制限 | 1タスクあたりの総トークン上限（入力+出力+reasoning+cache） |

`orchestration.tasks.<name>` のプロファイルは `agent`、`tier`、`model`、`rank`、`verify` を持ちます。`rank` は任意の非負整数で、ネストしたサブエージェントのモデル強度の上限に使います（省略時は `tier` から導出）。タスクの `profile` フィールドから名前で選択します。モデルは `model` が `tier` より優先され、`model` は `provider/model` または `provider/model#variant` 形式です。`tier` はタスク/プロファイルの `agent` または親モデルのプロバイダに対して解決されます。実効エージェントに候補 `models` がある場合、タスク／プロファイルの `model` はその候補内での明示指定として扱われます。rank の解決順はタスクプロファイルの `rank` > 実効 tier（タスク / プロファイル / エージェントの `tier`） > エージェントの `rank` > 子が親と同じモデルを使う場合の呼び出し元 rank の継承 > unknown で、`experimental.subagent_depth` とは独立です（`0` でサブエージェント無効、`1` で直接の子のみ、`2` で孫まで、それ以上でさらに深いネスト）。

### タスクワークスペースの隔離と統合

隔離は opt-in です。`agent_workspaces` フラグ（opt-in only）を有効にしたうえで、`orchestration.scheduler.isolation` を `auto` / `worktree` / `jj` にするか、タスクの `isolation` に `worktree` / `jj` / `auto` を指定します。`orchestration.scheduler.isolation` の既定は `"none"` で、タスクが何も指定しなければ従来どおり親と同じ共有ツリーで動くため、フラグなしでも通常利用は変わりません。`agent_workspaces` が無効なのに非共有の隔離が要求されたタスクは、共有ツリーへ黙ってフォールバックせず理由付きで blocked になります。ワークスペース準備には任意の `workspace_setup` を使えます。

- **モード解決**: タスクの `isolation` が最優先です。未指定なら `orchestration.scheduler.isolation` を使い、`"none"` は `share` に読み替えます。`auto` はリポジトリを検出し、jj リポジトリ（colocated を含む）なら `jj-workspace`、Git なら `git worktree` を使います。Git リポジトリでの `jj`、jj リポジトリでの `worktree` は事前検査エラーになります
- **準備コマンド**: `workspace_setup` は新規ワークスペースでのみ順に実行し、失敗すると worktree / jj workspace・ブランチ・メタデータをロールバックします。依存関係の準備には `["bun install --frozen-lockfile"]` などを指定します。既存ワークスペースを再利用する再試行では再実行しません
- **統合**: `merge` の既定は `manual` です。検証後のワークスペースは `verified` のまま残り、タスクは `active` のまま親が統合するのを待ちます。親にはワークスペースのパス・ブランチ / ブックマーク / チェンジ・結果リビジョンを一度だけ通知し、次の tick で統合済みかを判定して `done` にします。`merge: "auto"` は Git ならタスクブランチをマージし、jj ならタスクのチェンジを対象 `@` にリベースして `@` にします。リモートの fetch / push は行いません
- **競合と dirty target**: 対象ツリーに未コミット変更があると `target-dirty` として何も変更せず待機し、後続 tick でタスクを再起動せず統合を再試行します。jj colocated リポジトリでは対象 `@` に差分があれば target-dirty 扱いです。マージ / リベース競合は対象を元の状態へ戻し、`conflictFiles` と理由を記録してタスクを blocked にし、ワークスペースを保持します
- **後始末**: 自動統合と手動統合の検出後はワークスペースを削除して `removed` にします。失敗ワークスペースは `keep_failed_workspaces: true` なら保持し、`workspace_ttl_minutes` を過ぎた失敗 block を TTL 掃除します。復旧時は所有権のある孤児（メタデータはあるがディレクトリが無いもの）だけを削除し、管理ルート下の外部ワークスペースには触れません
- **並列実行**: 隔離タスク同士は `paths` が重なっても並列実行できます。共有タスクと隔離タスクのパス競合は従来どおり直列化され、`paths` 未宣言タスクは隔離の有無にかかわらず `allow_parallel_without_paths` に従います。先行タスクの自動統合後に作る依存タスクのワークスペースは、その統合後の対象状態を基点にします
- **完了ゲート**: タスクにワークスペースがあり、状態が `integrated` でも `removed` でもない間は待機します。`/divide` とレガシーのオーケストレーション付き Goal では Goal の judge をスキップし（`scheduler-workspace`）、`/ulw` TaskRun では judge 自体が無いため完了しません。手動統合待ちの `verified`、`conflict`、保持された `failed` は完了させません

タスクの解決順は次のとおりです（優先度の高い順）。

```
タスクのフィールド (agent / model / modelReason / tier / verify)
  > orchestration.tasks.<profile> の値（組み込み既定または設定で上書き）
  > エージェント設定（候補 models / model / tier）・スケジューラ既定 (general, scheduler.verification)
  > 親セッションのモデル
```

rank は別軸で、タスクプロファイルの `rank` > 実効 tier > エージェントの `rank` > 子が親と同じモデルなら呼び出し元 rank の継承 > unknown の順で解決し、ネストしたサブエージェントの上限として `experimental.subagent_depth` とは独立に適用されます。

候補 `models` が設定されたエージェントは `ModelSelection.decide` で解決します。

- エージェントの `model` はハードピンで候補より優先
- タスク／プロファイルの明示 `model` は候補内である必要があり、候補外は事前検査で blocked（候補一覧を表示）
- 省略時は `selection`（省略時 `ordered`）に従い、設定順で最初の利用可能（テキスト対応）候補を使う。`selection: "primary"` でも明示が無い場合は同じ ordered 既定へフォールバックする
- 候補が無いエージェントは従来どおり明示 `model`（解析可能・利用可能なチャットモデル）、`tier` の解決（`orchestration.tiers` 優先、次にプロバイダ相対、解決不能なら次順）、`agent.model` / 親セッションのモデル継承の順です

候補の事前検査に失敗したタスクは起動せず、候補一覧と拒否理由を含む失敗理由で `spawn` 失敗として即 `blocked` になります（`maxAttempts: 0`）。実行時は `execution` に `agent` / `model` / `provider` / `profile` / `selection` / `modelReason` / `fallbackFrom` を保存し、`selection` は `primary` / `ordered` / `explicit` / `fallback` / `tier` のいずれかです。

タスクの一時的失敗（transient）の再試行では、候補がある場合は `ModelSelection.fallback` で現在の候補の次の利用可能候補へ回転し（末尾まで行ったら先頭へ1回ラップ）、候補が尽きた場合や候補が無い場合はグローバル `fallback` チェーンの次の利用可能なモデルへ最終フォールバックします。`fallbackFrom` に直前のモデルを記録します。検証失敗は同じモデル・同じワークスペースで再試行します。プロバイダ上限とワークスペース隔離の挙動は変わりません。

### 実行と検証

- **状態**: 最新の `task-graph` は増分キャッシュされます（`taskwrite`、compaction、revert、キャンセルされた inbox で無効化）。tick ごとにトランスクリプト全文を再生しません。キャッシュしたグラフと、セッションごとに KV（`scheduler:<sessionID>`）へ永続化した状態を統合します。統合時は `attempts`、検証記録、`result`、`lastFailure`、実行中の子セッションや期限、`workspace` メタデータを保持し、モデルが古いグラフを宣言し直しても Core が決めた `done` / `active` / `blocked` を失いません。Core は完了の権威であり、検証が `passed` / `skipped` でないモデル宣言の `done` は信頼しません。壊れた保存状態はグラフから再構築します。遷移は都度保存され、再起動後も残ります
- **依存解決・優先度・並列度**: 依存先がすべて `done` の `pending` タスクだけを起動します。同じ priority ならグラフ順、`priority` が高いものを先に起動します。`max_concurrent` とプロバイダ別の `max_per_provider` を超えない範囲で起動し、`paths` が競合するタスク（同一またはディレクトリ接頭辞）は同時に起動しません。ただし隔離ワークスペースを使うタスク同士は重なる `paths` でも並列化でき、共有タスクと隔離タスクの競合は直列化されます。`paths` 未宣言は隔離の有無にかかわらず `allow_parallel_without_paths` に従います。存在しない依存・循環・無効な依存先を持つタスクは起動しません
- **子の起動**: 標準の subagent 経路で解決済みエージェント（既定 `general`）を使い、権限確認、`subagent_depth` 上限、rank 制約を通し、SubagentJob も記録します。すでに `active` なタスクを重複起動しません。共有タスクは親セッションと同じ場所で動きます。隔離タスクはワークスペースを作成（または再試行で再利用）して子セッションを pin・移動し、プロンプトにワークスペースのパス・種別・ブランチ / ブックマーク / チェンジ・基点・前回結果・統合方法を伝えます。`agent_workspaces` が無効なら非共有の隔離タスクは起動せず blocked にします
- **完了の観察と再試行**: `session.execution.succeeded` / `failed` / `interrupted`、`session.step.ended`、期限タイマー、SubagentJob の復旧で子の結果を観察します。タイムアウトでは子セッションを中断します。失敗・中断・タイムアウト・検証失敗・`max_cost_per_task` / `max_tokens_per_task` 超過は `max_attempts` まで再試行し、その後は理由付きで `blocked` にします。失敗分類は `transient` / `verification` / `timeout` / `execution` / `spawn` / `unknown` です。タスクが確定すると親（`/divide` の Goal、または `/ulw` のセッション）を synthetic メッセージで起こします。起動時には保存状態をスキャンし、アクティブな TaskRun とレガシーのオーケストレーション付き Goal を復旧します。`/ulw` の TaskRun は再起動後 paused になり、`/ulw resume` で dispatch が再開します
- **検証モード**: `off` は検証なし、`typecheck` は最寄りの typecheck のみ、`task` は影響テストと最寄りの typecheck、`integration` はタスク単位では `skipped` として実行単位（TaskRun / Goal）の統合検証へ延期します。`verify_command` が無効ならどのモードも `skipped` として成功扱いです。検証は `max_parallel_verifications` のセマフォで同時実行数を制限します。結果は `passed` / `failed` / `skipped` と短い詳細（2000文字上限）でタスクに記録されます
- **統合検証**: `integration` を宣言したタスクが done で、かつ全タスクが確定（done / blocked / cancelled）した後に実行単位（TaskRun / Goal）で実行します。結果は `state.integration` に `status`、詳細、`attempts` として記録されます。失敗しても個別タスクは再試行せず、詳細付きで親（`/divide` の Goal、または `/ulw` のセッション）を起こして再評価を促します。`passed` / `skipped` になるまで次の tick で再実行され得ます。失敗したタスクを再実行すると統合検証の記録はクリアされます
- **Goal 連携と決定性**: これは `/divide` とレガシーのオーケストレーション付き Goal にだけ適用されます。GoalPlugin の judge / 継続 / `enforceOrchestration` はスケジューラのタスク状態を読みます。スケジューラの状態だけで判断できる場合（アクティブなタスク、検証待ち、隔離ワークスペースの統合待ち、実行可能な pending、統合検証待ち、または全タスク確定・検証済み）は LLM judge を呼ばず、`judge` イベントを `skipped` として理由付きで記録して待機または完了を決めます。`workspace` が `integrated` / `removed` でないタスクがある間は `scheduler-workspace` として待機し、手動統合待ちの `verified`、`conflict`、保持された `failed` で Goal は完了しません。曖昧なグラフや空のグラフでは従来の reviewer judge にフォールバックします。blocked / cancelled は完了を妨げませんが、保持されたワークスペースがある限り待機します。`/divide` の Goal を新しく作る場合や `/goal clear` では古いスケジューラ状態を消します。`/ulw` TaskRun には judge が無く、グラフがすべて終端で検証済みになったときに Core が完了させます（`/ulw clear` で状態を消します）。通常の `/goal` はこの経路に入りません
- **イベントと合流**: 子セッションの実行イベント、`session.step.ended`、`taskwrite` の完了フック、期限タイマー、起動時復旧をきっかけに、セッション単位で tick を合流（coalesce）して実行します。同じセッションでイベントが連続しても遷移は1回の tick でまとめて処理され、不要な再走査や wake を抑えます
- **TUI と RPC**: スケジューラは読み取り専用 RPC `opencode.scheduler`（`get({ sessionID })` と `changed({ sessionID, state })` イベント）を登録します。登録は `task_scheduler` 有効時だけで、TUI は Goal / TaskRun の変化・再接続・更新時に状態を取得し、タスク ID でワークスペースを対応付けます。詳細ペインには実行が無い場合の宣言済み `Agent` / `Model` / `Profile` / `Tier`、実行時は Execution 節（`Agent` / `Model` / `Provider` / `Profile` / `Selection` / `Model reason` / `Fallback from`）と、宣言済みの `Isolation` / `Merge` / `Bookmark` / `Change`、Workspace 節（状態・種別・ブランチ / ブックマーク / チェンジ・省略表示したパス・理由・競合ファイル・統合状態 `integrated` / `pending (manual)` / `pending (auto)`）が出ます。Task graph が示すのは最新の実行メタデータで、選択履歴は持ちません。RPC が失敗または `null` のときはワークスペース表示を隠します
- **計測**: スケジューラ計測のタスクイベントに任意の `profile` / `selection` / `fallbackFrom` / `modelReason` が加わります。`=== 5. Scheduler ===` には `selection:`（`primary` / `ordered` / `explicit` / `fallback` / `tier` / `unknown` の件数）と `agent/models:` の内訳（エージェント×モデルごとの started / completed / failed / retried / blocked / cancelled、トークン、コスト、中央値・p90、先頭10件と残り件数）が出ます。スケジューラ計測には `workspace` イベント（`created` / `finalized` / `integrated` / `conflict` / `target-dirty` / `removed` / `cleanup-failed` / `orphan-removed` / `setup-failed`、任意の `kind`・`taskId`・`ok`・`ms`・`reason`）も記録します。`cd packages/core && bun run metrics` の `=== 5. Scheduler ===` にアクション別件数、成功 / 失敗、成功率、中央値・p90 が追加されます

## コマンドと TUI

### `/setup`

`/setup` は利用可能なモデルを調べ、スターター設定をプレビューして書き込めるようにします。`setup_command` フラグが無効でもコマンド自体は呼べ、有効化方法の案内を返します。

```
/setup
/setup apply             # グローバル設定へマージ
/setup apply project     # プロジェクト設定へマージ
/setup apply --pinned    # 互換用（tiers は常に具体的な参照で書き込まれる）
/setup --candidates      # 候補モデル一覧も書き込む
```

- 生成するのは **`orchestration.tiers` の最小マッピング**（利用可能な small / medium / strong のモデル）と、それを動かすために必要な experimental フラグです。`agents` / `presets` / `council` / `orchestration.scheduler` / `orchestration.tasks` の展開ブロックは書きません
- 新しい設定ドキュメントには `"$schema": "https://opencode.ai/config.json"` を書き込みます
- 書き込むフラグは `agent_roster`、`presets`、`council`、`model_fallback`、`orchestration_keyword`、`verify_command`、`health_check`、`task_scheduler`、`task-graph` です。`agent_workspaces` は自動では有効にしない（opt-in only のため明示が必要）
- 適用はマージパッチです。既存の `presets` / `orchestration` / `council` ブロックを丸ごと置き換えません
- 利用できるモデルが無い場合は `theiacode auth login` でプロバイダに接続するよう案内します

### `/orchestration` ハブ（別名 `/roster` / `/router` / `/model-router`）

`/orchestration` がオーケストレーションのプライマリコマンドで、`/roster`・`/router`・`/model-router` は別名です。TUI で開くハブで、次のセクションを持ちます。

- **Overview**: 3ティアの設定と解決済みモデル、アクティブなプリセット、関連フラグの状態、設定パス、`/check` で点検できる旨の案内、**Configure models** ウィザード（利用可能なモデルから small / medium / strong を選び、プレビュー内容を確認して適用）
- **Agents**: エージェントごとの解決済みモデルと解決理由。`tier`、`model` ハードピン、候補 `models`、`selection` を編集でき、解除は `null` のマージパッチで行います
- **Presets**: プリセットの作成・編集・削除・有効化。`preset` を設定ファイルへ永続化します
- **Tasks**: 組み込み・カスタムのタスクプロファイルとスケジューラ設定を編集します
- **Council & Fallback**: `council.models` / `council.synthesizer` と `fallback` チェーンを編集します

すべての編集は既存の設定マージパッチ API を通ります。フッターの「`opencode.json` でエージェントを編集」という案内はありません。`/roster` は読み取り専用ではなくなりました。

### `/check`

前述の[ヘルスチェック](#ヘルスチェックcheck)を参照してください。`/check` は `health_check` フラグが無効でも呼べ、有効化方法を返します。

### `/verify`

`/verify`（`verify_command` フラグで gate）は、プロジェクトディレクトリで次の2つを実行します。

1. 影響テスト（`bun test --changed`、`runaffectedtests` と同じ実装）
2. 最も近い `package.json` の `typecheck` スクリプト

結果は `## Verify` ヘッダ、`tests:` / `typecheck:` の1行ずつ、必要なら出力の末尾（最大4000文字）としてセッションに返ります。チェックが失敗してもコマンド自体は失敗せず、結果を報告します。チェックポイントは作成しません。typecheck が120秒を超えると打ち切り、タイムアウトとして報告します。

### `/preset`

```
/preset            # 一覧と現在のアクティブプリセット
/preset cheap      # cheap をアクティブ化し、設定の preset に永続化
/preset off        # preset を設定から削除
```

存在しないプリセット名は拒否されます。

## 実験的 HTTP API と SDK

構造化された参照と編集のための API を提供します。OpenAPI 識別子は `experimental.<group>.<method>`、SDK からは `client.experimental.orchestration.*` でアクセスします。

| メソッド / パス | 識別子 | 返すもの |
|---|---|---|
| `GET /api/experimental/orchestration` | `experimental.orchestration.get` | 状態スナップショット: エージェントごとの解決済みモデルと解決元、ティア解決、アクティブプリセット、プリセット、タスク / スケジューラ、fallback / council、関連フラグ、設定パス |
| `POST /api/experimental/orchestration/plan` | `experimental.orchestration.plan` | 選択した `small` / `medium` / `strong` の参照を受け取り、セットアップパッチのプレビューと診断を返す。TUI は既存の設定更新エンドポイントで適用する |

## 設定パッチ（merge patch）と JSON 設定の支援

`experimental.config.update` と TUI の編集は**マージパッチ**です。

- オブジェクトはフィールドを再帰的にマージします
- `null` はフィールド・エントリ・ブロックを削除します（例: `agents.<id>: null` でそのエージェントを削除）
- 配列とスカラーは置換します
- 削除後に空になったオブジェクトは刈り込まれます
- 既存の単一 `model` エージェントパッチの挙動は互換のために維持されます
- `$schema` もパッチで設定でき、`/setup` は新規ドキュメントに `"$schema": "https://opencode.ai/config.json"` を書き込みます
- `/setup apply` は `presets` / `orchestration` / `council` ブロックを丸ごと置き換えません

設定ファイルの先頭に `"$schema": "https://opencode.ai/config.json"` を書くと、エディタが補完と検証を行います。同じスキーマは [`packages/schema/schema/config.json`](../../packages/schema/schema/config.json) に生成物としてコミットされており、[packages/schema/schema/README.md](../../packages/schema/schema/README.md) に説明があります。リポジトリルートで `bun run config:schema` が再生成、`bun run config:schema:check` が差分確認です。`opencode.jsonc` ではコメントと末尾カンマが使えます。`orchestration` 配下の未知キーは無視され、`maxConcurrent` や `max-concurrent` のような camelCase / kebab-case の誤りには正規の snake_case 名（`max_concurrent`）を提案する診断が出ます。

## 残る制限

- タスクワークスペースはローカル VCS だけで動作し、リモートの fetch / push や同期は行いません
- Git LFS やサブモジュール向けの特別な処理はなく、VCS の既定挙動に委ねます。Mercurial はタスクワークスペースでは非対応（今後も対応しない恒久的な非目標）です（既存の VCS ドック / Core の VCS プロバイダの Mercurial 対応は変更しません）
- jj の colocated リポジトリでは、対象 `@` に未コミットの差分があれば target-dirty として自動統合を待機します
- `workspace_setup` は最大8コマンド・各500文字、1コマンド120秒の上限があります。準備コマンドは新規ワークスペース作成時だけ実行します
- 統合検証は Goal 単位の1回実行で、個別タスクのように再試行・blocked へ還元されません。タスク再実行時に記録がクリアされます
- タスクの一時的失敗のフォールバックは `model_fallback` フラグで gate されず、`fallback` 設定を直接使います
- `max_parallel_verifications` はプロセス内のセマフォで、複数プロセスにまたがる調整はしません
- 起動時の復旧は KV の保存状態を1回のスキャンで読むだけで、ページング上限があります
- 結合はユニット・tick / プラグイン・TUI テストで検証しており、実際の subagent とワークスペースを使うライブ E2E サンドボックスはまだありません
- 候補モデル選択の `primary` は taskwrite 時の選択であり、実行時にモデルを選ぶ追加の LLM 呼び出しは行いません。`model` を省略した場合は常に ordered 既定へフォールバックします
- モデルの品質を自動学習する仕組みはなく、`selection` は `ordered` / `primary` の2値だけです。候補は最大16件・各参照256文字、`modelReason` は最大500文字です
- 候補をプライマリへ注入するプロンプトは最大10エージェント・各行最大8参照に制限されます
- プログラム的エージェント（設定エントリを持たないもの）は、サーバーが実行時フィールドを投影するまで候補・選び方を表示しないことがあります
- Task graph の詳細ペインが示すのは最新の実行メタデータだけで、モデル選択の履歴は保持しません

## 使い分けの目安

`/orchestration`（`/roster`）を開くと、Overview に3ティアの解決結果、アクティブなプリセット、関連フラグ、設定パス、`/check` で点検できる旨の案内が並びます。何が有効かを TUI から確認できます。

| 状況 | 使うもの |
|---|---|
| まず環境に合った設定を作りたい | `/setup`（書き込みは `/setup apply`）または `/orchestration` の Configure models |
| ティアごとのモデルを変えたい | `orchestration.tiers` |
| 役割ごとに普段からモデルを変えたい | `agents.<id>.model` |
| この1回だけ重いモデルで走らせたい | `subagent` の `model` |
| セッションの途中でモデル一式を切り替えたい | `presets` + `/preset <name>`（`preset` に永続化） |
| 判断が割れる設計を複数の意見で見たい | `council` / `/council` |
| プロバイダ障害や利用上限に備えたい | `fallback` |
| 大きな作業を計画的に進めたい | `/ulw` / `ulw`・`ultrawork` キーワード（TaskRun のみ）。Goal + reviewer + 監査付きは `/divide`、Goal のみは `/goal` |
| 終わる前にテストと型を確認したい | `/verify` |
| 設定の不整合を見つけたい | `/check` |
| どの役割にいくら使ったか知りたい | ダッシュボードの AGENTS |

## トラブルシューティング

まず `/check` を実行してください。問題には `Fix:` の修正案が付きます。

- **`/check` がフラグ不足を報告する**: 表示された `Fix:` に従い `experimental.<key>: true` を設定するか、`/flags` で有効にします。コマンドとフックは実行時にフラグを評価するため、再起動は不要です（`agent_roster` の組み込みロスターと `task_scheduler` のスケジューラ登録を新たに有効にした場合は再起動が必要になることがあります）
- **`@small` が `unresolved tier` になる**: `orchestration.tiers.small` を設定するか、そのプロバイダでティアを解決できるようモデルを確認してください。解決できない場合は現在のモデルが維持されます
- **`/roster` に解決理由が出ない／古い**: `/check` で設定とフラグを点検し、`/orchestration` を開き直してください
- **隔離タスクが blocked になる**: `agent_workspaces` は opt-in only です。`OPENCODE_FLAGS=agent_workspaces` か `experimental.agent_workspaces: true` を明示し、`orchestration.scheduler.isolation` またはタスクの `isolation` を設定してください
- **`/setup` や `/check` が案内だけを返す**: それぞれ `setup_command` / `health_check` が無効です。案内に従って有効化してください
- **`/preset <name>` が拒否される**: 指定した名前が `presets` にありません。`/orchestration` の Presets セクションで作成するか、`/preset` で一覧を確認してください

## 完了後 reviewer / security 監査

Goal（`/goal`・`/divide`）が作業・検証を終えた後、完了を確定する前に任意の
読み取り専用監査を実行できます。`/ulw`（コマンドもキーワードも）は完了監査を継承せず、実行しません。設定は `orchestration.completion`:

```jsonc
{
  "orchestration": {
    "completion": {
      "agents": ["reviewer", "security"],
      "max_rounds": 2
    }
  }
}
```

- 個別の実行では `/divide --reviewer --security <instruction>` で上書きできます（詳細は
  [task-graph.md](../features/task-graph.md)）。
- `agents` は `reviewer` / `security` のみ。`/goal` と `/divide` は設定の既定値を使います。`/ulw` は継承しません。
- 監査は親と同じワークスペースで並列実行し、監査エージェントは読み取り専用のままです。
- 各監査の最終応答は JSON 1行（`{"verdict":"pass","findings":[]}` または
  `{"verdict":"block","findings":["..."]}`）で終える必要があります。
- 全員 pass なら完了。block の指摘は親セッションへ差し戻し、修正・再検証後に再実行します。
  回数が `max_rounds` に達したら Goal を `paused` にします。
- 起動失敗・実行失敗・中断・削除・判定解析不能は fail-closed で、完了にせず `paused` にします。
- 監査の有効化には fork-only の `completion_review` フラグが必要です。設定参照の不備は
  `/check` が報告します。

## 実装状況

| 仕組み | 状態 | 主な実装 |
|---|---|---|
| 役割ごとのエージェント | 実装済み | `packages/core/src/plugin/agent.ts` |
| 実行時のモデル指定 | 実装済み | `packages/core/src/tool/plugin/subagent.ts` |
| モデル系統別プロンプト | 実装済み | `packages/core/src/plugin/optimize.ts` |
| 委譲方針 | 実装済み | `packages/core/src/plugin/delegation.ts` |
| `/verify` | 実装済み | `packages/core/src/plugin/verify.ts` |
| Council | 実装済み | `packages/core/src/tool/plugin/council.ts` |
| `/council` | 実装済み | `packages/core/src/plugin/council-command.ts` |
| 昇格チェーン | 実装済み | `packages/core/src/plugin/fallback.ts` |
| 起動キーワード / `/ulw` | 実装済み（TaskRun のみ。Goal・reviewer judge・完了監査なし。契約は synthetic step メッセージとして一度だけ注入） | `packages/core/src/plugin/orchestration.ts`, `packages/core/src/plugin/goal.ts` |
| タスクスケジューラ | 実装済み（依存解決・優先度・パス競合・同時実行・再試行・検証・プロファイル・タスクワークスペース隔離 / 統合 / 後始末、ユニット・tick / プラグイン・TUI テスト） | `packages/core/src/plugin/scheduler.ts`, `packages/core/src/session/task-workspace.ts`, `packages/core/src/scheduler.ts`, `packages/schema/src/task-scheduler.ts`, `packages/schema/src/config/orchestration.ts`, `packages/tui/src/component/task-graph-view.tsx` |
| プリセット切替 | 実装済み（`preset` 永続化） | `packages/core/src/plugin/roles.ts`, `packages/tui/src/component/dialog-roster.tsx` |
| ティア解決と既定（`orchestration.tiers`） | 実装済み | `packages/core/src/plugin/roles.ts`, `packages/core/src/model.ts` |
| `/setup`（最小ティアマッピング） | 実装済み | `packages/core/src/plugin/setup.ts` |
| `/check` 設定 lint | 実装済み | `packages/core/src/plugin/health.ts` |
| `/orchestration` ハブ（`/roster`） | 実装済み | `packages/tui/src/component/dialog-roster.tsx` |
| 実験的 HTTP API (`experimental.orchestration.*`) | 実装済み | `packages/protocol`, `packages/server` |
| エージェント別コスト | 実装済み | `packages/core/src/session/stats.ts`, `packages/tui/src/component/dashboard.tsx` |
| 登録の網羅性テスト | 実装済み | `packages/core/test/plugin/internal-registration.test.ts` |

すべて experimental です。フラグを外すと元の挙動に戻ります。かつての自動配分プラグインと旧称の履歴は [model-router.md](../archive/model-router.md) にアーカイブされています。
