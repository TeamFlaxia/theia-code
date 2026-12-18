# エージェントの編成とモデル制御

役割ごとのエージェント、モデルの割り当て、複数モデルの比較、失敗時の昇格、オーケストレーションの起動キーワードをまとめます。作業単位そのもの（タスクグラフの書き方や `/divide`）は [task-graph.md](../features/task-graph.md)、役割の定義と委譲の作法は [roster.md](roster.md) を参照してください。

## 全体像

| 仕組み | 何をするか | フラグ |
|---|---|---|
| 役割ごとのエージェント | `agents` で定義し、`model` を固定する | `agent_roster`（既定3役のみ） |
| 候補モデル選択 | `agents.<id>.models` に候補を並べ、`selection` で `ordered`（先頭の利用可能候補）または `primary`（プライマリエージェントが選択）を指定する。`model` の固定指定が最優先 | なし（プロンプト注入は `agent_roster` / `task_scheduler` 連動） |
| 実行時のモデル指定 | `subagent` の `model` 引数で1回だけ上書きする | なし |
| サブエージェントの rank 制約 | `agents.<id>.rank` / `orchestration.tasks.<profile>.rank` でネストした子のモデル強度の上限を設ける（`experimental.subagent_depth` とは独立） | なし |
| モデル系統別プロンプト | モデルIDから系統を判定し、専用の system prompt を使う | なし（既存） |
| 委譲方針 | プライマリエージェントに短い判断基準を注入する | `agent_roster` |
| 検証 | `/verify` でテストと型チェックをまとめて確認する | `verify_command` |
| Council | 同じ質問を複数モデルに並列で投げ、回答を並べる（ツールと `/council`） | `council` |
| 昇格チェーン | 失敗が続いたリクエストだけ次のモデルで再試行する | `model_fallback` |
| 起動キーワード | `ultrawork` / `ulw` で Core の Goal を起動し、reviewer / judge で計画的に進める | `orchestration_keyword` |
| タスクスケジューラ | オーケストレーション付き Goal のタスクグラフを Core が並列実行・検証する。必要ならタスクごとの git worktree / jj workspace で隔離し、統合・後始末まで行う | `task_scheduler`（隔離は `agent_workspaces` も opt-in で必要） |

フラグは `packages/schema/src/config/flag.ts` にあります。local / dev では既定で有効、リリースでは既定で無効です。`task_scheduler` は Theia Code 固有（`forkOnly`）なので、この既定に従います。

## 役割ごとのモデル

```jsonc
{
  "agents": {
    "explore":  { "mode": "subagent", "model": "anthropic/claude-haiku#low", "steps": 12 },
    "reviewer": { "mode": "all",      "model": "anthropic/claude-opus#high" }
  }
}
```

`model` を書かなければ親セッションのモデルを継承します。既定は単一モデルで、書いた役割だけが別のモデルで動きます。

### 候補モデル（`models` / `selection`）

`agents.<id>.models` に最大16件のモデル参照（各256文字まで、`provider/model` または `provider/model#variant`）を並べ、`selection` で選び方を指定できます（省略時は `ordered`）。既存の `model` はハードピンとして `models` より優先されます。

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

解決の優先順位:

| 順位 | 設定 | 挙動 |
|---|---|---|
| 1 | `agents.<id>.model` | ハードピン。`models` は無視され、設定正規化で競合診断が出ます |
| 2 | `agents.<id>.models` | 候補。明示 `model` が候補内なら採用し、候補外は拒否して許可候補を列挙します。省略時は `selection` の既定解決 |
| 3 | `agents.<id>.tier` | 候補が無い場合の従来フォールバック |

`model` と `models` を両方書いた場合、`model` が勝ち、`models` は競合診断付きで無視されます。重複した候補は順序を保って除去され、競合診断が出ます。presets が有効な場合、候補モデルはプリセットの後に評価されます（[階層化の既定と解決順](#階層化の既定と解決順)）。

検証:

- `taskwrite` でタスクに `model` を書く場合、実効エージェント（タスクの `agent`、プロファイルの `agent`、既定は `general`）に候補が設定されていれば候補内の参照でなければなりません。候補外は許可候補を列挙したツールエラーになります。省略時は既定の候補が使われます
- `subagent` ツールの明示 `model` も、候補設定のあるエージェントでは候補内である必要があります。省略時は既定の候補を解決し、既存セッションを別エージェントへ切り替える場合も同じ既定解決を保ちます
- 無効な参照や利用できない候補は、スケジューラの事前検査で候補ごとの理由付きの blocked（`spawn` 失敗、`maxAttempts: 0`）になります

### プライマリへの候補モデル注入

候補が1つでも設定されていると、プライマリエージェント（`mode !== "subagent"` かつ非表示でないもの）のコンテキストに `<model-candidates>` ブロックが注入されます。各行は `- <agent-id>: <候補...>` と `(selection: ordered|primary)` で、上限は最大10エージェント・各エージェント最大8参照です（残りは `+N` / `… N more agents` で省略）。

- `agent_roster` または `task_scheduler` が有効なときは `delegation` プラグインが注入します。委譲方針自体は `agent_roster` 有効時だけ追加されます
- どちらも無効な場合は、キーワード起動ターンのコンテキストに `orchestration` プラグインがフォールバック注入します
- ブロックはタスク種別に合うエージェントを選び、その候補から `model` と任意の `modelReason` を書くよう案内します。候補外のモデルは拒否されます。候補を省略すれば既定の ordered 候補が使われます
- 候補が設定されていなければ何も注入せず、プロンプトは変わりません

## 実行時のモデル指定

`subagent` ツールは `model` 引数を受け付けます。役割の既定より優先され、次の順で解決されます。

```
subagent の model  >  agents.<id>.model  >  親セッションのモデル
```

使いどころは2つです。

- エージェントの説明文がモデルを名指ししている（例: 「重い差分は Opus で」）
- ユーザーが特定のモデルを指定した

指定しない場合は役割の既定に任せてください。値は `providerID/modelID` または `providerID/modelID#variant` です。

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

## モデル一式の切り替え（presets）

`presets` に「エージェント → モデル」の組を名前付きで定義し、`/preset <name>` で切り替えます。

```jsonc
{
  "presets": {
    "cheap": { "explore": { "tier": "small" }, "librarian": { "tier": "small" } },
    "deep":  { "build": { "tier": "strong" }, "reviewer": { "tier": "strong" } }
  }
}
```

- `experimental.model.resolve` のフックで、`kind === "primary"` かつプリセットに載っているエージェントだけモデルを差し替えます
- エージェントの設定・セッション状態は変更しません。プロセスの間だけ有効で、再起動で解除されます
- `/preset` は一覧、`/preset off` は解除です
- `presets` フラグで gate されます

## 階層化の既定と解決順

`roles.ts` が、プリセット・エージェントの候補モデル・`tier`・役割の既定を**1箇所**で解決します。順位は上からです。

1. 呼び出し時の上書き（`subagent` の `model` やセッションのモデル上書き）
2. 有効なプリセットの `model` / `tier`
3. エージェントの `model`（ハードピン。runner が既に解決済みなら維持）
4. エージェントの候補 `models`（明示候補は候補内検証、省略時は `selection` に従い先頭の利用可能候補。候補外の明示は拒否して許可候補を返す）
5. エージェントの `tier`
6. 役割の既定（`explore` / `librarian` / `observer` は `small`）
7. セッションのモデル

`tier` はセッションのプロバイダで解決します（`Model.tier`）。DeepSeek・GLM・Kimi・Qwen・Mistral・xAI・Muse・Beam などを family で判定し、未知の family はコスト順にフォールバックします。解決できないときは次の順位へ進むため、設定が原因で失敗しません。候補モデルも利用不可・テキスト非対応のものを理由付きでスキップします。

モデル強度の上限（rank ceiling）はこのモデル解決順とは別に `experimental.subagent_depth` と独立して適用されます。depth は任意の設定値で機能し、`0` はサブエージェント全面禁止、`1` は直接の子まで（ネストなし）、`2` は孫まで、それ以上はさらに深いネストを許可します。

## サブエージェントのモデル rank 制約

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

## ヘルスチェック

`/check` は設定上の**すべてのモデル参照**を点検します。

- `agents` の `model`、`models[index]`、`tier`。優先順位は `model` > 非空の `models` > `tier` で、採用される参照だけを点検します（候補は `agents.<id>.models[0]` のように個別ラベル、不正な形式の候補はスキップ）
- `presets` の各エージェント
- `council.models` と `council.synthesizer`
- `fallback`
- `orchestration.tasks.<name>.model` と `.tier`

結果は `ok` / `missing` / `provider disabled` / `selector`。`tier` はセッション依存なので `selector` として扱い、問題には数えません。`--live` では同じモデル参照を10分キャッシュで重複排除します。`/roster` も利用できない参照に ` · unavailable` を付け（候補は先頭3件と `+N more` で省略）、候補の `selection` モードを表示します。

## 昇格チェーン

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

セッションの昇格チェーンは `model_fallback` フラグで gate されます。失敗の分類（利用上限・レート制限など）は既存のリトライ処理に従います。一方、**タスクスケジューラの一時的失敗（transient）時のフォールバックは `model_fallback` フラグで gate されません**（`fallback` 設定がそのまま使われます）。この違いは既知の制限として扱います。

## 起動キーワード

プロンプトの**先頭**が `ultrawork` または `ulw`（大文字小文字を問わない）のとき、キーワードを除いた指示を objective とする Core の Goal を `orchestration: true` で永続的に起動します（`MAX_OBJECTIVE` を超える objective は切り詰めます）。

```
ultrawork 認証のリファクタをして
```

キーワードはユーザーメッセージと objective から除去されます。あわせて、次の契約がそのターンと Goal の継続プロンプトに追加されます。内容は `orchestration-prompt.ts` が生成し、有効なフラグに合わせて変わります。

- **Plan** — taskwrite で作業を記録し、検証可能な単位に分ける。並列にできる単位は依存を付けない。taskwrite 自体のフィールド規則（全体置換、ID、status、jj bookmark）はツール説明に任せ、ここでは繰り返さない
- **Dispatch** — 依存順に実行、同じメッセージで並列に委譲、同じファイルを触る子は直列化、子に渡す情報
- **Evidence** — done は検証済みのみ。子の報告は証拠ではない
- **Failure** — NEED MORE / ESCALATE、2回失敗したら自分で直す、依存先が blocked なら伝播
- **Stop** — 全タスクが done か blocked のときだけ止まる

`task-graph` が無効なら taskwrite を使わない短い Plan に、`agent_workspaces` が有効なら worktree の行が、`verify_command` が有効なら `/verify` の行が加わります。無効な機能は指示に現れません。

- 先頭の1語だけが対象です。文中の `ultrawork` は反応しません
- キーワードだけのプロンプトは何もしません
- 継続は GoalPlugin がアイドル時に reviewer / judge で判定します。`/goal` と同じ `MAX_ROUNDS` / `MAX_STALLS` / 待機上限と、`/goal pause`・`/goal resume`・`/goal clear` のセマンティクスを使います
- `task-graph` が有効なとき、`done` 判定はタスクグラフが宣言済みで pending / active のタスクが無い場合にだけ受け入れられます。グラフが未宣言なら継続し、未完了タスクがあれば `continue` に変換します。`blocked` / `cancelled` のタスクは完了を妨げません
- `task-graph` が無効なときはタスクグラフによる完了ゲートを適用せず、Goal の reviewer ループに戻ります
- `orchestration_keyword` フラグで gate されます。フラグが無効なら Goal の起動も指示の追加も行いません
- キーワード無しの通常プロンプトと、明示的な `/goal`・`/divide` は従来どおり動きます

既知の制約:

- 検証と証拠は reviewer のプロンプトと継続の契約で確認を促しますが、`/verify` メッセージを必須にするハードゲートではありません。`task_scheduler` と `verify_command` が有効なときは、Core が構造化された検証を自動実行してタスクへ記録します
- 並列委譲は基本的にモデルの判断と task graph に任せます。`task_scheduler` が有効なときのオーケストレーション付き Goal だけは、Core が依存関係・同時実行数・再試行・検証を管理します
- `task_scheduler` の子タスクは既定では親と同じ場所で動きます。タスクに `isolation` を付けるか `orchestration.scheduler.isolation` を設定すると、タスクごとの git worktree / jj workspace で隔離できます（`agent_workspaces` フラグが必要な opt-in。`"none"` 既定は共有ツリーのまま）。上限やプロファイルは `orchestration` 設定で変更できます。詳しくは下の設定と [task-graph.md](../features/task-graph.md) の制限を参照してください

`/divide` は、`orchestration_keyword` が有効ならキーワード無しでも**常に**同じ契約を内包します。つまり `/divide <instruction>` はそのままウルトラワークとして動きます。先頭の `ulw` / `ultrawork` は取り除かれるだけです。`/divide` では契約がキックオフ本文に直接入り、`<orchestration>` タグは付きません。

## タスクスケジューラ（`task_scheduler`）

`task_scheduler` は、`task-graph` を持つアクティブな `orchestration: true` の Goal（`ultrawork` / `ulw`、または `orchestration_keyword` 有効時の `/divide`）に対して、Core がタスクグラフを軽量にスケジュールする仕組みです。通常のプロンプト、明示的な `/goal`、フラグ無効時は従来どおり動きます。

### 設定（`orchestration`）

`orchestration.scheduler` で上限を、`orchestration.tasks` で名前付きの実行プロファイルを設定します。すべて省略可能で、既定値は次のとおりです。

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
      "research":  { "agent": "explore",  "tier": "small",  "rank": 0 },
      "implement": { "agent": "general",  "tier": "medium", "rank": 1, "verify": "task" },
      "review":    { "agent": "reviewer", "tier": "strong", "rank": 2, "verify": "typecheck" },
      "docs":      { "agent": "general",  "tier": "small",  "rank": 0, "verify": "off" }
    }
  }
}
```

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

隔離は opt-in です。`agent_workspaces` フラグを有効にしたうえで、`orchestration.scheduler.isolation` を `auto` / `worktree` / `jj` にするか、タスクの `isolation` に `worktree` / `jj` / `auto` を指定します。`orchestration.scheduler.isolation` の既定は `"none"` で、タスクが何も指定しなければ従来どおり親と同じ共有ツリーで動くため、フラグなしでも通常利用は変わりません。`agent_workspaces` が無効なのに非共有の隔離が要求されたタスクは、共有ツリーへ黙ってフォールバックせず理由付きで blocked になります。

- **モード解決**: タスクの `isolation` が最優先です。未指定なら `orchestration.scheduler.isolation` を使い、`"none"` は `share` に読み替えます。`auto` はリポジトリを検出し、jj リポジトリ（colocated を含む）なら `jj-workspace`、Git なら `git worktree` を使います。Git リポジトリでの `jj`、jj リポジトリでの `worktree` は事前検査エラーになります
- **準備コマンド**: `workspace_setup` は新規ワークスペースでのみ順に実行し、失敗すると worktree / jj workspace・ブランチ・メタデータをロールバックします。依存関係の準備には `["bun install --frozen-lockfile"]` などを指定します。既存ワークスペースを再利用する再試行では再実行しません
- **統合**: `merge` の既定は `manual` です。検証後のワークスペースは `verified` のまま残り、タスクは `active` のまま親が統合するのを待ちます。親にはワークスペースのパス・ブランチ / ブックマーク / チェンジ・結果リビジョンを一度だけ通知し、次の tick で統合済みかを判定して `done` にします。`merge: "auto"` は Git ならタスクブランチをマージし、jj ならタスクのチェンジを対象 `@` にリベースして `@` にします。リモートの fetch / push は行いません
- **競合と dirty target**: 対象ツリーに未コミット変更があると `target-dirty` として何も変更せず待機し、後続 tick でタスクを再起動せず統合を再試行します。jj colocated リポジトリでは対象 `@` に差分があれば target-dirty 扱いです。マージ / リベース競合は対象を元の状態へ戻し、`conflictFiles` と理由を記録してタスクを blocked にし、ワークスペースを保持します
- **後始末**: 自動統合と手動統合の検出後はワークスペースを削除して `removed` にします。失敗ワークスペースは `keep_failed_workspaces: true` なら保持し、`workspace_ttl_minutes` を過ぎた失敗 block を TTL 掃除します。復旧時は所有権のある孤児（メタデータはあるがディレクトリが無いもの）だけを削除し、管理ルート下の外部ワークスペースには触れません
- **並列実行**: 隔離タスク同士は `paths` が重なっても並列実行できます。共有タスクと隔離タスクのパス競合は従来どおり直列化され、`paths` 未宣言タスクは隔離の有無にかかわらず `allow_parallel_without_paths` に従います。先行タスクの自動統合後に作る依存タスクのワークスペースは、その統合後の対象状態を基点にします
- **完了ゲート**: タスクにワークスペースがあり、状態が `integrated` でも `removed` でもない間は Goal の judge をスキップして待機します。手動統合待ちの `verified`、`conflict`、保持された `failed` は Goal を完了させません

タスクの解決順は次のとおりです（優先度の高い順）。

```
タスクのフィールド (agent / model / modelReason / tier / verify)
  > orchestration.tasks.<profile> の値
  > エージェント設定（候補 models / model / tier）・スケジューラ既定 (general, scheduler.verification)
  > 親セッションのモデル
```

rank は別軸で、タスクプロファイルの `rank` > 実効 tier > エージェントの `rank` > 子が親と同じモデルなら呼び出し元 rank の継承 > unknown の順で解決し、ネストしたサブエージェントの上限として `experimental.subagent_depth` とは独立に適用されます。

候補 `models` が設定されたエージェントは `ModelSelection.decide` で解決します。

- エージェントの `model` はハードピンで候補より優先
- タスク／プロファイルの明示 `model` は候補内である必要があり、候補外は事前検査で blocked（候補一覧を表示）
- 省略時は `selection`（省略時 `ordered`）に従い、設定順で最初の利用可能（テキスト対応）候補を使う。`selection: "primary"` でも明示が無い場合は同じ ordered 既定へフォールバックする
- 候補が無いエージェントは従来どおり明示 `model`（解析可能・利用可能なチャットモデル）、`tier` のプロバイダ相対解決、`agent.model` / 親セッションのモデル継承の順です。`tier` は解決できない場合に次順へ進みます

候補の事前検査に失敗したタスクは起動せず、候補一覧と拒否理由を含む失敗理由で `spawn` 失敗として即 `blocked` になります（`maxAttempts: 0`）。実行時は `execution` に `agent` / `model` / `provider` / `profile` / `selection` / `modelReason` / `fallbackFrom` を保存し、`selection` は `primary` / `ordered` / `explicit` / `fallback` / `tier` のいずれかです。

タスクの一時的失敗（transient）の再試行では、候補がある場合は `ModelSelection.fallback` で現在の候補の次の利用可能候補へ回転し（末尾まで行ったら先頭へ1回ラップ）、候補が尽きた場合や候補が無い場合はグローバル `fallback` チェーンの次の利用可能なモデルへ最終フォールバックします。`fallbackFrom` に直前のモデルを記録します。検証失敗は同じモデル・同じワークスペースで再試行します。プロバイダ上限とワークスペース隔離の挙動は変わりません。

### 実行と検証

- **状態**: 最新の `task-graph` と、セッションごとに KV（`scheduler:<sessionID>`）へ永続化した状態を統合します。統合時は `attempts`、検証記録、`result`、`lastFailure`、実行中の子セッションや期限、`workspace` メタデータを保持し、モデルが古いグラフを宣言し直しても Core が決めた `done` / `active` / `blocked` を失いません。Core は完了の権威であり、検証が `passed` / `skipped` でないモデル宣言の `done` は信頼しません。壊れた保存状態はグラフから再構築します。遷移は都度保存され、再起動後も残ります
- **依存解決・優先度・並列度**: 依存先がすべて `done` の `pending` タスクだけを起動します。同じ priority ならグラフ順、`priority` が高いものを先に起動します。`max_concurrent` とプロバイダ別の `max_per_provider` を超えない範囲で起動し、`paths` が競合するタスク（同一またはディレクトリ接頭辞）は同時に起動しません。ただし隔離ワークスペースを使うタスク同士は重なる `paths` でも並列化でき、共有タスクと隔離タスクの競合は直列化されます。`paths` 未宣言は隔離の有無にかかわらず `allow_parallel_without_paths` に従います。存在しない依存・循環・無効な依存先を持つタスクは起動しません
- **子の起動**: 標準の subagent 経路で解決済みエージェント（既定 `general`）を使い、権限確認、`subagent_depth` 上限、rank 制約を通し、SubagentJob も記録します。すでに `active` なタスクを重複起動しません。共有タスクは親セッションと同じ場所で動きます。隔離タスクはワークスペースを作成（または再試行で再利用）して子セッションを pin・移動し、プロンプトにワークスペースのパス・種別・ブランチ / ブックマーク / チェンジ・基点・前回結果・統合方法を伝えます。`agent_workspaces` が無効なら非共有の隔離タスクは起動せず blocked にします
- **完了の観察と再試行**: `session.execution.succeeded` / `failed` / `interrupted`、`session.step.ended`、期限タイマー、SubagentJob の復旧で子の結果を観察します。タイムアウトでは子セッションを中断します。失敗・中断・タイムアウト・検証失敗・`max_cost_per_task` / `max_tokens_per_task` 超過は `max_attempts` まで再試行し、その後は理由付きで `blocked` にします。失敗分類は `transient` / `verification` / `timeout` / `execution` / `spawn` / `unknown` です。タスクが確定すると親 Goal を synthetic メッセージで起こします。起動時には保存状態をスキャンし、アクティブなオーケストレーション Goal を復旧します
- **検証モード**: `off` は検証なし、`typecheck` は最寄りの typecheck のみ、`task` は影響テストと最寄りの typecheck、`integration` はタスク単位では `skipped` としてゴール単位の統合検証へ延期します。`verify_command` が無効ならどのモードも `skipped` として成功扱いです。検証は `max_parallel_verifications` のセマフォで同時実行数を制限します。結果は `passed` / `failed` / `skipped` と短い詳細（2000文字上限）でタスクに記録されます
- **統合検証**: `integration` を宣言したタスクが done で、かつ全タスクが確定（done / blocked / cancelled）した後に Goal 単位で実行します。結果は `state.integration` に `status`、詳細、`attempts` として記録されます。失敗しても個別タスクは再試行せず、詳細付きで Goal を起こして再評価を促します。`passed` / `skipped` になるまで次の tick で再実行され得ます。失敗したタスクを再実行すると統合検証の記録はクリアされます
- **Goal 連携と決定性**: GoalPlugin の judge / 継続 / `enforceOrchestration` はスケジューラのタスク状態を読みます。スケジューラの状態だけで判断できる場合（アクティブなタスク、検証待ち、隔離ワークスペースの統合待ち、実行可能な pending、統合検証待ち、または全タスク確定・検証済み）は LLM judge を呼ばず、`judge` イベントを `skipped` として理由付きで記録して待機または完了を決めます。`workspace` が `integrated` / `removed` でないタスクがある間は `scheduler-workspace` として待機し、手動統合待ちの `verified`、`conflict`、保持された `failed` で Goal は完了しません。曖昧なグラフや空のグラフでは従来の reviewer judge にフォールバックします。blocked / cancelled は完了を妨げませんが、保持されたワークスペースがある限り待機します。Goal を新しく作る場合や `/goal clear` では古いスケジューラ状態を消します
- **イベントと合流**: 子セッションの実行イベント、`session.step.ended`、`taskwrite` の完了フック、期限タイマー、起動時復旧をきっかけに、セッション単位で tick を合流（coalesce）して実行します。同じセッションでイベントが連続しても遷移は1回の tick でまとめて処理され、不要な再走査や wake を抑えます
- **TUI と RPC**: スケジューラは読み取り専用 RPC `opencode.scheduler`（`get({ sessionID })` と `changed({ sessionID, state })` イベント）を登録します。登録は `task_scheduler` 有効時だけで、TUI は Goal の変化・再接続・更新時に状態を取得し、タスク ID でワークスペースを対応付けます。詳細ペインには実行が無い場合の宣言済み `Agent` / `Model` / `Profile` / `Tier`、実行時は Execution 節（`Agent` / `Model` / `Provider` / `Profile` / `Selection` / `Model reason` / `Fallback from`）と、宣言済みの `Isolation` / `Merge` / `Bookmark` / `Change`、Workspace 節（状態・種別・ブランチ / ブックマーク / チェンジ・省略表示したパス・理由・競合ファイル・統合状態 `integrated` / `pending (manual)` / `pending (auto)`）が出ます。Task graph が示すのは最新の実行メタデータで、選択履歴は持ちません。RPC が失敗または `null` のときはワークスペース表示を隠します
- **計測**: スケジューラ計測のタスクイベントに任意の `profile` / `selection` / `fallbackFrom` / `modelReason` が加わります。`=== 5. Scheduler ===` には `selection:`（`primary` / `ordered` / `explicit` / `fallback` / `tier` / `unknown` の件数）と `agent/models:` の内訳（エージェント×モデルごとの started / completed / failed / retried / blocked / cancelled、トークン、コスト、中央値・p90、先頭10件と残り件数）が出ます。スケジューラ計測には `workspace` イベント（`created` / `finalized` / `integrated` / `conflict` / `target-dirty` / `removed` / `cleanup-failed` / `orphan-removed` / `setup-failed`、任意の `kind`・`taskId`・`ok`・`ms`・`reason`）も記録します。`cd packages/core && bun run metrics` の `=== 5. Scheduler ===` にアクション別件数、成功 / 失敗、成功率、中央値・p90 が追加されます

### `/setup` と `/check`

`/setup` は利用可能なモデルから `orchestration` ブロックも生成します。既定プロファイルは `research`（`explore` / small）、`implement`（`general` / medium / `verify: "task"`）、`review`（`reviewer` / strong / `verify: "typecheck"`）、`docs`（`general` / small / `verify: "off"`）で、既定は `tier` 指定です。`--pinned` を付けると具体的な `provider/model` 参照になります。プレビューの JSON はそのままコピーして設定ファイルへ貼り付けられます。

`--candidates`（`candidates` も可）を付けると、具体的なモデルIDの候補リストを生成します。`/setup apply` や `/setup apply project`、`--pinned` と組み合わせられます。

- 利用可能な small / medium / strong の代表モデルを `models: [cheap, medium, strong]` として重複排除し最大3件で並べます
- `explore` / `librarian` / `observer` は `selection: "ordered"`、`build` / `plan` / `reviewer` / `architect` / `designer` / `security` は `selection: "primary"` になります
- 候補モードのエージェントには `model` と `tier` を書きません。既定の `/setup` の出力は変わりません
- プレビューには候補モードであることと各エージェントの選び方が表示され、`--candidates` の案内も更新されます

`/setup` の `orchestration.scheduler` には新しい隔離既定値も含まれます: `isolation: "none"`、`workspace_ttl_minutes: 60`、`keep_failed_workspaces: true`。`workspace_root` と `workspace_setup` は任意項目なので出力されません。プレビューには、隔離が opt-in であり `agent_workspaces` フラグと `isolation` の設定が必要なこと、`workspace_setup` で依存関係を準備できることが注記されます。`/check` は `agents` の `model` / `models[index]` / `tier`（優先順位は `model` > 非空の `models` > `tier`、不正形式の候補はスキップ）と `orchestration.tasks.<name>.model` / `.tier` を点検し、同じ参照は `--live` で重複排除します。

### JSON 設定の支援

設定ファイルの先頭に `"$schema": "https://opencode.ai/config.json"` を書くと、エディタが補完と検証を行います。同じスキーマは [`packages/schema/schema/config.json`](../../packages/schema/schema/config.json) に生成物としてコミットされており、[packages/schema/schema/README.md](../../packages/schema/schema/README.md) に説明があります。リポジトリルートで `bun run config:schema` が再生成、`bun run config:schema:check` が差分確認です。`opencode.jsonc` ではコメントと末尾カンマが使えます。`orchestration` 配下の未知キーは無視され、`maxConcurrent` や `max-concurrent` のような camelCase / kebab-case の誤りには正規の snake_case 名（`max_concurrent`）を提案する診断が出ます。

### 残る制限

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
- `/roster` は設定ドキュメントの `agents` から候補を表示するため、設定エントリを持たないプログラム的エージェントはサーバーが実行時フィールドを投影するまで候補・選び方を表示しないことがあります
- Task graph の詳細ペインが示すのは最新の実行メタデータだけで、モデル選択の履歴は保持しません

## 使い分けの目安

`/roster` を開くと、フッターに Council の有効状態と、設定されている昇格チェーン（`fallback`）も並びます。何が有効かを TUI から確認できます。

| 状況 | 使うもの |
|---|---|
| 役割ごとに普段からモデルを変えたい | `agents.<id>.model` |
| この1回だけ重いモデルで走らせたい | `subagent` の `model` |
| セッションの途中でモデル一式を切り替えたい | `presets` + `/preset` |
| 判断が割れる設計を複数の意見で見たい | `council` |
| プロバイダ障害や利用上限に備えたい | `fallback` |
| 大きな作業を計画的に進めたい | `ultrawork` / `ulw` |
| 終わる前にテストと型を確認したい | `/verify` |
| どの役割にいくら使ったか知りたい | ダッシュボードの AGENTS |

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
| 起動キーワード | 実装済み（Core Goal + reviewer / judge、`task-graph` 完了ゲート） | `packages/core/src/plugin/orchestration.ts`, `packages/core/src/plugin/goal.ts` |
| タスクスケジューラ | 実装済み（依存解決・優先度・パス競合・同時実行・再試行・検証・プロファイル・タスクワークスペース隔離 / 統合 / 後始末、ユニット・tick / プラグイン・TUI テスト） | `packages/core/src/plugin/scheduler.ts`, `packages/core/src/session/task-workspace.ts`, `packages/core/src/scheduler.ts`, `packages/schema/src/task-scheduler.ts`, `packages/schema/src/config/orchestration.ts`, `packages/tui/src/component/task-graph-view.tsx` |
| プリセット切替 | 実装済み | `packages/core/src/plugin/roles.ts` |
| 階層の解決と既定 | 実装済み | `packages/core/src/plugin/roles.ts`, `packages/core/src/model.ts` |
| ヘルスチェック | 実装済み | `packages/core/src/plugin/health.ts`, `packages/tui/src/component/dialog-roster.tsx` |
| エージェント別コスト | 実装済み | `packages/core/src/session/stats.ts`, `packages/tui/src/component/dashboard.tsx` |
| 登録の網羅性テスト | 実装済み | `packages/core/test/plugin/internal-registration.test.ts` |

すべて experimental です。フラグを外すと元の挙動に戻ります。
