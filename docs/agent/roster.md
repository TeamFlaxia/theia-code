# エージェントのロスターと委譲

サブエージェントを「仕事の種類」ごとに分け、必要な場合だけ役割ごとにモデルとバリアントを固定するための仕組みです。oh-my-opencode の多エージェント編成から、このリポジトリの機構に自然に収まる部分だけを採っています。

## 目的と非目的

採るもの:

- **役割の分離**。探索・設計・レビューを別の子セッションに分ける。子が大量のファイルを読んでも、その全文が親の履歴に入らない。
- **権限の絞り込み**。設計相談とレビューは読み取り専用にし、レビュー中に勝手に書き換えられないようにする。
- **役割ごとのモデル指定**。必要な場合だけ `model` を書き、書かなければ親のモデルを継承する。

採らないもの:

- 起動時に大きなプロンプトを注入すること。ロスターは短く保つ。
- タスク種別を推定してモデルを自動で差し替える決定論的ルーター。モデルの選択は `orchestration.tiers`、`agents.<id>.model`、明示的な候補 `models` + `selection`、永続化される `presets` / `preset`、または実行時の指定で明示する（`primary` も設定された候補リストの中からプライマリが選ぶだけで、品質を自動学習するものではない）。
- 委譲の同期化。子は常に独立したセッションとしてバックグラウンドで走る（[task-graph.md](../features/task-graph.md) の並列実行と同じ前提）。
- エージェントを十数個に増やすこと。`subagent` の説明文には呼び出し可能なエージェントが毎回列挙されるため、多すぎると選ぶ側の精度が落ちる。

## 定義は JSON を使う

エージェントは `opencode.json` / `opencode.jsonc` の `agents` に書きます。Markdown の frontmatter も読めますが、**新しく定義するときは JSON を使ってください。**

```jsonc
{
  "agents": {
    "reviewer": {
      "description": "差分と設計のレビュー。読み取り専用。",
      "mode": "all",
      "model": "anthropic/claude-opus#high",
      "permissions": [
        { "action": "*", "resource": "*", "effect": "deny" },
        { "action": "read", "resource": "*", "effect": "allow" }
      ]
    }
  }
}
```

### JSON を推奨する理由

Markdown の frontmatter は互換のために残ります。JSON と Markdown はどちらも `packages/core/src/config/agent-fields.ts` の同じ判定を使い、エージェントのフィールドを同じ正規化結果に変換します。

- ネイティブ専用フィールド（`permissions` / `request` / `system` / `disabled` / `tier` / `rank` / `skills` / `mcps`）のどれかがある場合は、ネイティブの `Config.Agent.Info` として解釈します。
- ネイティブ専用フィールドがなく、既知の旧フィールド（`permission` / `maxSteps` / `prompt` / `tools` / `disable` / `options` / `temperature` / `top_p`）がある場合は、両形式とも V1 スキーマでデコードして `ConfigMigrateV1.migrateAgent` で移行します。
- 同じ意味のネイティブキーと旧キーが両方ある場合（例: `permissions` と `permission`、`steps` と `maxSteps`、`system` と `prompt`、`disabled` と `disable`、`request` と `temperature` / `top_p` / `options`）は、**ネイティブキーを採用**し、旧キーを警告付きで無視します。
- どちらの経路でも、未知キーは警告付きで無視されます。警告にはエージェント ID、フィールド名、設定パス（Markdown ではファイルパス）が含まれます。JSON の設定ロードでは `configuration normalization diagnostic` の警告として出力されます。未知の旧キーも同じ扱いです。V1 の `options` フィールドは引き続き `request.body` に移行されます。
- 旧キーは両形式とも同じ形で解釈します。`permission` は `permissions` に、`maxSteps` は `steps` に、`prompt` は `system` に、`model` と別置きの `variant` は `model#variant` に正規化されます。

| 観点 | JSON | Markdown |
|---|---|---|
| スキーマ判定 | 共通のフィールド判定 | 共通のフィールド判定 |
| `permissions` / `permission` | ネイティブまたは V1 移行 | 同じ |
| `steps` / `maxSteps` | ネイティブまたは V1 移行 | 同じ |
| システムプロンプト | `system` または旧 `prompt` | `system` / 旧 `prompt`、空でない本文が暗黙に優先される |
| `mode` | 明示した値 | `mode/` / `modes/` 配下のファイルは強制的に `primary` |
| バリアント | `model` の `#variant` または別置き `variant` | 同じ（`model` の `#variant` / 構造化 `model` が優先） |
| エージェント名 | キー名 | ファイル名から導出（`name` 上書き可） |
| 差分レビュー | 変更が1行で読める | 本文とフロントマターが混在する |

> 現状の制約: 未知キーは警告して無視しますが、設定全体を拒否はしません。スキーマの型エラーは従来どおり拒否または該当エントリのスキップになります。未知キーをエラーにして設定を拒否したい場合は別途スキーマの厳格化が必要です。

### Markdown を使う場合

`system` を長く書きたい、あるいは既存の `.opencode/agent/*.md` をそのまま使いたい場合は Markdown も選べます。

- `.opencode/agent/*.md` … サブエージェント向け
- `.opencode/mode/*.md` … プライマリ向け（`mode` は強制的に `primary`）

```markdown
---
description: 差分と設計のレビュー。読み取り専用。
mode: all
steps: 20
permissions:
  - action: "*"
    resource: "*"
    effect: deny
  - action: read
    resource: "*"
    effect: allow
---

あなたはレビュー専用のエージェントです。対象の差分を読み、正しさ・抜け・
テストの弱さだけを報告します。ファイルは変更しません。
```

## フィールド

`Config.Agent.Info`（`packages/schema/src/config/agent.ts`）が受け取るキーです。

| キー | 内容 |
|---|---|
| `model` | `provider/model` または `provider/model#variant`。ハードピンで `models` より優先（ただしアクティブなプリセットがあればそちらが優先） |
| `models` | 最大16件の候補モデル参照（各256文字まで、`provider/model#variant`）。重複は順序を保って除去 |
| `selection` | `ordered`（省略時。先頭の利用可能候補）または `primary`（プライマリエージェントが taskwrite で候補から選択）。`models` 用 |
| `tier` | `small` / `medium` / `strong`。`orchestration.tiers` の設定を優先し、未設定・利用不可ならセッションのプロバイダで該当クラスを選ぶ（`model` / 非空の `models` があればそちらが優先） |
| `rank` | 任意の非負整数。値が大きいほど強いモデルとして扱う。省略時は `tier` から導出（`small`=0 / `medium`=1 / `strong`=2）。ネストしたサブエージェントの rank 上限に使う |
| `system` | システムプロンプト |
| `description` | 一覧に表示される説明。委譲先を選ぶ材料になるので具体的に書く |
| `mode` | `primary` / `subagent` / `all` |
| `hidden` | 一覧とピッカーから隠す |
| `steps` | ステップ上限 |
| `permissions` | 権限ルールセット |
| `skills` | このエージェントに表示するスキル ID。省略で全て |
| `mcps` | このエージェントが使える MCP サーバー。省略で全て |
| `request` | プロバイダーへのリクエストオプション |
| `color` | 表示色 |
| `disabled` | 定義を無効化する |

`variant` は JSON でも Markdown でも受け付け、`model#variant` に正規化されます。Markdown の frontmatter だけが追加で `name` を受け取ります。

### スキルと MCP の許可リスト

`skills` と `mcps` は、そのエージェントのセッションで見えるスキルと MCP サーバーを絞ります。どちらも省略が既定で、省略した場合は制限しません。

```jsonc
{
  "agents": {
    "reviewer": {
      "skills": ["review", "effect"],
      "mcps": ["github", "!sentry"]
    }
  }
}
```

- 省略（`undefined`）… すべて使える。
- 空配列 … 何も使えない。`skills: []` はスキル案内を出さず、`mcps: []` は MCP ツールを1つも出しません。
- `mcps` の `!name` … そのサーバーだけを除外します。`["!sentry"]` は sentry 以外すべて、`["github", "!sentry"]` は github のみです。

`skills` はシステムプロンプトのスキル案内（`<available_skills>`）を絞ります。`mcps` は MCP ツール（`<server>_<tool>`）を一覧から外します。どちらもそのエージェントのセッションだけに効き、他のエージェントやプロセス全体の権限は変わりません。

## モデルとバリアント

`model` は `providerID/modelID` の形で書き、バリアントは `#` で続けます。

```jsonc
{ "agents": { "reviewer": { "model": "anthropic/claude-opus#high" } } }
```

JSON と Markdown のどちらでも `variant:` を独立して書けますが、内部的には `model` の `#variant` に畳み込まれるため、表現は1つに正規化されます。`model` 側にすでに `#variant` がある場合や構造化された `model` に `variant` がある場合は、そちらが優先されます。

### 候補モデル（`models` / `selection`）

複数のモデルを候補として並べ、利用状況に応じて選ばせられます。

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "agents": {
    "explore": {
      "mode": "subagent",
      "models": [
        "anthropic/claude-haiku#low",
        "openai/gpt-6.2-mini",
        "google/gemini-3-flash"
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

- `ordered`（省略時）は設定順で最初の利用可能（テキスト対応）な候補を使います
- `primary` はプライマリエージェント（別のヘッドモデル設定ではなく、通常は `build`、Plan モードでは `plan` のセッション）が、taskwrite で委譲先エージェントに応じて候補を選びます。`model` と任意の `modelReason`（最大500文字）を書くだけで、追加の LLM 呼び出しはありません。省略時は `ordered` と同じ既定へフォールバックします
- `model` を書いた場合はハードピンで、`models` は競合警告付きで無視されます。`model` と `models` の重複は順序を保って除去され、警告が出ます
- taskwrite / `subagent` で明示 `model` を渡す場合、候補設定のあるエージェントでは候補内である必要があります。候補外は許可候補を列挙したエラーになります
- 不正な形式の候補参照はスキップされず、`/check` が問題として `Fix:` 付きで報告します

### 既定は継承

`model` も `models` も `tier` も書かなければ、子は解決順に従って親セッションのモデルで動きます（`packages/core/src/tool/plugin/subagent.ts` / `roles.ts`）。

ただし `agent_roster` が有効なときは、`explore` / `librarian` / `observer` だけ**`small` ティア**が既定になります（`packages/core/src/plugin/roles.ts`）。`small` はまず `orchestration.tiers.small` の設定値を使い、未設定・利用不可の場合はセッションのプロバイダ相対ヒューリスティック（`Model.tier` / `TIER_FAMILIES`、コスト順）で解決します。どちらでも解決できなければ現在のモデルを変更しません。候補 `models` があれば `tier` より優先されます。

解決の順位は `roles.ts` の `choose()` に集約されています。

1. 呼び出し時の上書き（`subagent` の `model` / セッションのモデル上書き = `pinned`）
2. アクティブなプリセットの `model` / `tier`（**エージェントの `model` ハードピンより優先**。両方あれば `model` が優先）
3. エージェントの `model`（ハードピン）
4. エージェントの候補 `models`（明示候補は候補内検証、省略時は `selection` に従う）
5. エージェントの `tier`
6. 役割の既定（`explore` / `librarian` / `observer` は `small`。`agent_roster` 有効時）
7. ティア解決（`orchestration.tiers[tier]` → プロバイダ相対ヒューリスティック → 解決不能なら現在のモデルを維持）
8. セッションのモデル

`tier` を解決できないときや候補が利用できないときは次の順位へ進むため、設定が原因でリクエストが失敗することはありません（候補外の明示指定は除きます）。

> `agents.<id>.model` / `models` / `tier` および `orchestration.tiers` は、`agent_roster` / `presets` フラグが無効でも適用されます（`explore` / `librarian` など常に登録されるエージェントもモデル設定を解決するためです）。プリセット（`preset`/`presets`）は `presets` フラグが有効なときだけ適用され、cheap-role 既定（`explore`/`librarian`/`observer` の `small`）は `agent_roster` 有効時のみ適用されます。

## ネストしたサブエージェントの rank 制約

`rank` は、ネストしたサブエージェントが親より強いモデルへ勝手に切り替えないための任意の非負整数です。値が大きいほど強く、`agents.<id>.rank` または `orchestration.tasks.<profile>.rank` で設定します。省略時は既存の `tier` から導出します（`small`=0 / `medium`=1 / `strong`=2）。

- ルートセッション（親を持たないセッション）には上限はありません
- サブエージェントセッション（`parentID` を持つセッション）は、自分と等しいか低い実効 rank の子だけを起動・切り替えできます。つまり親から子へ向かって rank は非増加です
- 実効 rank の解決順は、タスクプロファイルの `rank` > 実効 tier（タスク / プロファイル / エージェントの `tier`） > エージェントの `rank` > 子が親と同じモデルを使う場合の呼び出し元 rank の継承 > unknown です
- rank もモデルも判定できない unknown の子は拒否されます。`rank` を設定するか、親と同じモデルを継承させてください
- サブエージェントからの明示的なモデル上書きは、対象エージェントの設定済み `model` / 候補 `models` または親モデルの範囲に限られます
- この制約は `subagent` ツール、Code Mode の `agent()`、スケジューラのタスク起動、automation、cross-session create のすべてに適用されます
- `experimental.subagent_depth` とは独立です。depth 上限のどの値でも rank 制約は働きます（`0` はサブエージェント全面禁止、`1` は直接の子まででネストなし、`2` は孫まで、それ以上はさらに深いネストを許可）
- 外部の opencode-model-router プラグインは関与しません

```jsonc
{
  "agents": {
    "general":  { "mode": "subagent", "rank": 2 },
    "explore":  { "mode": "subagent", "tier": "small", "rank": 0 },
    "reviewer": { "mode": "all",      "model": "anthropic/claude-opus#high", "rank": 2 }
  },
  "orchestration": {
    "tasks": {
      "research":  { "agent": "explore", "tier": "small",  "rank": 0 },
      "implement": { "agent": "general", "tier": "medium", "rank": 2 }
    }
  }
}
```

## 既定のロスター

> 実装状況: `build` / `plan` / `general` / `explore` / `librarian` / `title` / `summary` / `compaction` は常に登録されます。`reviewer` / `security` / `designer` / `observer` / `translator` は `agent_roster` フラグが有効なときに追加されます。

| エージェント | mode | モデル | 権限 | 用途 |
|---|---|---|---|---|
| `build` | primary | ユーザー選択 | 既定 | オーケストレーター |
| `plan` | primary | ユーザー選択 | 編集なし | 計画 |
| `general` | subagent | 継承 | 既定 | ファイル編集を伴う複数単位の実装・テストを並列に実行 |
| `explore` | subagent | 継承（安いモデルが既定） | 読み取り + シェル | コードベースの探索 |
| `librarian` | subagent | 継承（安いモデルが既定） | 読み取り + websearch/webfetch | 外部ドキュメントの調査 |
| `reviewer` | all | 継承 | 読み取り専用（shell は都度承認） | 差分と設計のレビュー |
| `security` | all | 継承 | 読み取り専用 | 依存関係・権限・秘密情報の漏えい監査 |
| `designer` | all | 継承 | 編集可（shell は都度承認、子は不可） | UI の実装と画面検証 |
| `observer` | subagent | 継承（安いモデルが既定） | 読み取り専用 | 画像・スクリーンショットの観察と要約 |
| `translator` | subagent | 継承 | 読み取り専用 | テキストやファイルの翻訳（結果のみ返す） |

`explore` / `librarian` / `observer` は、エージェントに `model` を書かなければ `small` ティアで動きます（`agent_roster` 有効時）。`small` は `orchestration.tiers.small` を優先し、未設定・利用不可ならセッションのプロバイダ相対ヒューリスティックで解決します。明示的に `model` を書いた場合はそちらが優先されます。

### Plan の調査委譲

`plan` は読み取り専用の調査・設計エージェントです。Plan ディレクトリ以外の変更と、
サブエージェントへの変更依頼は禁止したまま、読み取り専用サブエージェント
（`explore` / `librarian` / `reviewer` / `security` / `observer` / `translator`）を
起動できます。複数ファイルのコードベース調査は `explore`、外部ドキュメント・上流調査は
`librarian` に委譲し、1ファイル・1回の確認は Plan 自身で行います。`general` と
`designer` は書き込みを伴うため Plan からは起動できません。

`mode` の意味:

- `primary` … エージェントピッカーに出る。サブエージェントとしては呼べない
- `subagent` … `subagent` ツールから呼べる。ピッカーには出ない
- `all` … 両方

`explore` はステップ上限を短めにしておくと、答えが出た後も読み続けるのを抑えられます。

## 委譲の方針

ロスターだけ増やしても、選ぶ側が「いつ・どう」任せるかを知らなければ機能しません。そこで次の方針を、プライマリエージェントの system prompt の末尾に常に注入します（`opencode.delegation`）。`agent_roster` が有効なときは専門役割の案内と `Always delegate review` を追加します。

```
<delegation>
Deciding to delegate:
- Read 1 file or make 1 lookup yourself: starting a child session costs more than the call.
- Read 3 or more files, or search widely, through explore: the child's reading stays out of your context.
- Delegate when the work needs more than 4 tool calls. Below that, do it yourself.
- Split implementation into parallel children only when the units touch disjoint files. Dependent work costs more in handoffs.
- Always delegate review. Do not grade work you wrote yourself.

Choosing an agent:
- Use the most specific available subagent, not general by default: explore for read-only code search, librarian for external docs and upstream code, reviewer for review, security for dependency, permission, or secret audits, designer for UI work, observer for images and screenshots, and translator for translation.
- Reserve general for multi-step implementation that edits files and runs tests; split independent units across parallel general children.
- Choose the agent first, then its model. Use the agent's default model unless the task clearly needs a stronger listed candidate; when you pass a candidate model, explain why in modelReason.

Delegating well:
- The child starts with no history. Give it paths, existing patterns, and the exact verification command.
- Have it answer with DONE:, NEED MORE:, or ESCALATE:.
- Send independent requests together in one message; decide the next step only after they arrive.
- Do not build on a result that has not arrived.
- Treat a child's report as a claim. Check the diff, or run the test yourself. If it fails, re-delegate to a different agent; if it still fails, fix it yourself.
</delegation>
```

注入は `mode !== "subagent"` のエージェントだけです。子エージェント（`explore` など）には入りません。`agent_roster` が無効なときは `explore` / `librarian` と自己レビューの短い基本方針を注入します。

候補 `models` を設定したエージェントがあると、`<model-candidates>` ブロックも同じプライマリ文脈に注入されます（フラグに関係なく `delegation` プラグインが注入します）。最大10エージェント・各行最大8候補で、残りは `+N` / `… N more agents` と省略されます。ブロックは「まずタスクでエージェントを選び、候補はそのエージェントの任意のモデル上書き」と案内します。候補を持たないサブエージェントも既定モデルで有効であり、候補内の `model` と任意の `modelReason` を指定できます。候補が無ければ何も注入されません。

**エージェント一覧はここに書きません。** `subagent` ツールの説明文に、呼び出し可能なエージェントが利用可能なものだけ毎回列挙されます。ロスターを増やせば自動で追従するため、二重に管理する必要はありません。

同様に、バックグラウンド実行の規律（ポーリングしない、到着を待つ）は `subagent` ツールの説明に含まれているので、ここでは繰り返しません。

## ロスターの確認と検証

### `/orchestration`（別名 `/roster` / `/router` / `/model-router`）

TUI の `/orchestration`（別名 `/roster` / `/router` / `/model-router`）はオーケストレーションのハブです。Overview に3ティアの設定と解決済みモデル、アクティブなプリセット、関連フラグ、設定パス、`/check` で点検できる旨の案内、モデル設定ウィザードが出ます。Agents では解決済みモデルと解決理由を確認し、`tier` / `model` ハードピン / 候補 `models` / `selection` を編集できます（解除は `null` のマージパッチ）。Presets、Tasks、Council & Fallback の各セクションもあり、すべての編集はマージパッチ API 経由で設定ファイルに反映されます。エージェント一覧には `mode`、設定または解決済みのモデルが表示されます。

`/setup` は `orchestration.tiers` の最小マッピングと必要なフラグだけを書き込みます。詳細は [orchestration.md](orchestration.md) を参照してください。

### `/check`

`/check` は設定上のモデル参照に加えて、ティア解決、不正な候補参照、`model` + `models` の競合、プリセット／タスクのエージェント参照、前提フラグ、隔離設定と `agent_workspaces` の不一致を点検します。結果は `where = value: status` と `N references, M problems, K hints` で、問題には `Fix:` の修正案が付きます。詳細は [orchestration.md](orchestration.md#ヘルスチェックcheck) を参照してください。

### `/verify`

`/verify`（`verify_command` フラグで gate）は、プロジェクトディレクトリで次の2つを実行します。

1. 影響テスト（`bun test --changed`、`runaffectedtests` と同じ実装）
2. 最も近い `package.json` の `typecheck` スクリプト

結果は `## Verify` ヘッダ、`tests:` / `typecheck:` の1行ずつ、必要なら出力の末尾（最大4000文字）としてセッションに返ります。チェックが失敗してもコマンド自体は失敗せず、結果を報告します。チェックポイントは作成しません。typecheck が120秒を超えると打ち切り、タイムアウトとして報告します。

## 実装状況

| 段階 | 内容 | 状態 |
|---|---|---|
| 1 | ロスターに `librarian` を常設し、`reviewer` を `agent_roster` で追加 | 実装済み（`librarian` は常時、`reviewer` は `agent_roster`） |
| 2 | 委譲の方針を注入するプラグイン（基本方針は常時、`agent_roster` で専門役割を追加） | 実装済み |
| 3 | テストとビルドを確認する `/verify` | 実装済み（`verify_command`） |
| 4 | 未知キーの検出（JSON / Markdown で同じ警告と旧キー移行） | 実装済み（警告して無視。拒否はしない） |
| 5 | 未知キーを拒否する設定スキーマの厳格化 | 未着手 |
| 6 | 候補モデル選択（`agents.<id>.models` と `selection: ordered|primary`） | 実装済み（`/roster` 表示、taskwrite / `subagent` 検証、スケジューラ連携を含む） |
| 7 | ネストしたサブエージェントの rank 制約（`agents.<id>.rank` / `orchestration.tasks.<profile>.rank`） | 実装済み（subagent / Code Mode / スケジューラ / automation / cross-session create に適用） |

フラグは `packages/schema/src/config/flag.ts` にあります。local / dev では既定で有効、リリースでは既定で無効です。該当フラグは `agent_roster`、`verify_command`、`council`、`presets`、`setup_command`、`health_check`、`model_fallback`、`orchestration_keyword`、`task_scheduler`、`task-graph` で、`agent_workspaces` は opt-in only（明示指定が必要）です。`OPENCODE_FLAGS=agent_roster,verify_command` や `experimental.agent_roster: true` などで明示でき、コマンド・フックは実行時にフラグを評価するため再起動は不要です。ただし `agent_roster` の組み込みロスター登録と `task_scheduler` のスケジューラ登録はプラグイン構築時に固定されるため、これらを新たに有効にした場合は再起動が必要になることがあります（`/setup apply` はその旨を表示します）。`/setup` は生成設定に必要なフラグも一緒に書き込みます。

## モデルの自動配分について

以前は外部プラグインがタスク種別ごとにモデルを自動配分していましたが、このリポジトリでは使用しません（[model-router.md](../archive/model-router.md)）。

理由は、自動配分と `agents.<id>.model` が二重化して「どのモデルで何が起きたか」を追えなくなることです。モデルの選択は、役割ごとに設定へ明示する方向に統一します。

実行時の上書き、複数モデルの比較、失敗時の昇格、起動キーワードは [orchestration.md](orchestration.md) にまとめています。
