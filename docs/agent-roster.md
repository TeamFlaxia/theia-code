# エージェントのロスターと委譲

サブエージェントを「仕事の種類」ごとに分け、必要な場合だけ役割ごとにモデルとバリアントを固定するための仕組みです。oh-my-opencode の多エージェント編成から、このリポジトリの機構に自然に収まる部分だけを採っています。

## 目的と非目的

採るもの:

- **役割の分離**。探索・設計・レビューを別の子セッションに分ける。子が大量のファイルを読んでも、その全文が親の履歴に入らない。
- **権限の絞り込み**。設計相談とレビューは読み取り専用にし、レビュー中に勝手に書き換えられないようにする。
- **役割ごとのモデル指定**。必要な場合だけ `model` を書き、書かなければ親のモデルを継承する。

採らないもの:

- 起動時に大きなプロンプトを注入すること。ロスターは短く保つ。
- タスク種別を推定してモデルを自動で差し替える決定論的ルーター。`agents.<id>.model` と二重化して挙動が読めなくなる。
- 委譲の同期化。子は常に独立したセッションとしてバックグラウンドで走る（[task-graph.md](task-graph.md) の並列実行と同じ前提）。
- エージェントを十数個に増やすこと。`subagent` の説明文には呼び出し可能なエージェントが毎回列挙されるため、多すぎると選ぶ側の精度が落ちる。

## 定義は JSON を使う

エージェントは `opencode.json` / `opencode.jsonc` の `agents` に書きます。Markdown の frontmatter も読めますが、**新しく定義するときは JSON を使ってください。**

```jsonc
{
  "agents": {
    "architect": {
      "description": "設計相談と難所の分析。読み取り専用。",
      "mode": "all",
      "steps": 20,
      "permissions": [
        { "action": "*", "resource": "*", "effect": "deny" },
        { "action": "read", "resource": "*", "effect": "allow" },
        { "action": "grep", "resource": "*", "effect": "allow" },
        { "action": "glob", "resource": "*", "effect": "allow" }
      ]
    },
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

Markdown の frontmatter は互換のために残りますが、定義の解決経路が2つあり、同じキーが別の意味を持つ余地があります。JSON は経路が1つなので、書いたとおりに解釈されます。

| 観点 | JSON | Markdown |
|---|---|---|
| スキーマ | `Config.Agent.Info` のみ | キー構成により `Config.Agent.Info` と V1 スキーマを切り替え |
| `permissions` | そのまま解釈 | 旧 `permission`（単数）を使うと V1 経路 |
| `steps` | そのまま解釈 | 旧 `maxSteps` / `options` を使うと V1 経路 |
| システムプロンプト | `system` に明示 | 本文が暗黙に `system` になる |
| `mode` | 明示した値 | `mode/` / `modes/` 配下のファイルは強制的に `primary` |
| バリアント | `model` の `#variant` のみ | `variant` キーも受け、`model` に畳み込まれる |
| エージェント名 | キー名 | ファイル名から導出（`name` 上書き可） |
| 差分レビュー | 変更が1行で読める | 本文とフロントマターが混在する |

未知キーの扱いも注意が必要です。Markdown では、既知のネイティブキー（`permissions` / `request` / `system` / `disabled`）のどれか1つでも含まれていれば未知キーは警告して捨てられますが、1つも含まれていない場合は**ファイル全体が V1 として解釈されます**。JSON にはこの分岐がありません。

> 現状の制約: どちらの経路も、スキーマに無い未知キーはデコード時に**黙って捨てられます**（`packages/core/src/config/normalize.ts` のデコードオプションが `onExcessProperty: "ignore"`）。つまり JSON は「経路が1つで予測可能」であって、「未知キーを拒否する」わけではありません。未知キーをエラーにしたい場合は別途スキーマの厳格化が必要です。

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
| `model` | `provider/model` または `provider/model#variant` |
| `tier` | `small` / `medium` / `strong`。セッションのプロバイダで該当クラスを選ぶ（`model` を書けばそちらが優先） |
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

Markdown の frontmatter だけが追加で `variant` と `name` を受けます。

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

JSON では `variant` という独立したキーは**存在しません**。バリアントは常に `#` 記法で表現します。Markdown のみ `variant:` を独立して書けますが、内部的には `model` の `#variant` に畳み込まれるため、表現は1つに正規化されます。

### 既定は継承

`model` も `tier` も書かなければ、子は親セッションのモデルで動きます（`packages/core/src/tool/plugin/subagent.ts` の解決順は `override ?? agent.model ?? parent.model`）。

ただし `agent_roster` が有効なときは、`explore` / `librarian` / `observer` だけ**セッションのプロバイダの small モデル**が既定になります（`packages/core/src/plugin/roles.ts` の `tier: "small"`）。small モデルが無いプロバイダでは選択中のモデルのままです。

解決の順位は `roles.ts` の `choose()` に集約されています。

1. 呼び出し時の上書き
2. 有効なプリセット
3. エージェントの `model` / `tier`
4. 役割の既定
5. セッションのモデル

`tier` を解決できないときは次の順位へ進むため、設定が原因でリクエストが失敗することはありません。

## 既定のロスター

> 実装状況: `build` / `plan` / `general` / `explore` / `title` / `summary` / `compaction` は常に登録されます。`librarian` / `architect` / `reviewer` / `designer` / `observer` は `agent_roster` フラグが有効なときに追加されます。

| エージェント | mode | モデル | 権限 | 用途 |
|---|---|---|---|---|
| `build` | primary | ユーザー選択 | 既定 | オーケストレーター |
| `plan` | primary | ユーザー選択 | 編集なし | 計画 |
| `general` | subagent | 継承 | 既定 | 複数単位の作業を並列に実行 |
| `explore` | subagent | 継承（安いモデルが既定） | 読み取り + シェル | コードベースの探索 |
| `librarian` | subagent | 継承（安いモデルが既定） | 読み取り + websearch/webfetch | 外部ドキュメントの調査 |
| `architect` | all | 継承 | 読み取り専用 | 設計相談と難所の分析 |
| `reviewer` | all | 継承 | 読み取り専用（shell は都度承認） | 差分と設計のレビュー |
| `designer` | all | 継承 | 編集可（shell は都度承認、子は不可） | UI の実装と画面検証 |
| `observer` | subagent | 継承（安いモデルが既定） | 読み取り専用 | 画像・スクリーンショットの観察と要約 |

`explore` / `librarian` / `observer` は、エージェントに `model` を書かなければ**セッションのプロバイダの small モデル**で動きます（`agent_roster` 有効時）。明示的に `model` を書いた場合はそちらが優先されます。

`mode` の意味:

- `primary` … エージェントピッカーに出る。サブエージェントとしては呼べない
- `subagent` … `subagent` ツールから呼べる。ピッカーには出ない
- `all` … 両方

`explore` はステップ上限を短めにしておくと、答えが出た後も読み続けるのを抑えられます。

## 委譲の方針

ロスターだけ増やしても、選ぶ側が「いつ・どう」任せるかを知らなければ機能しません。そこで次の方針を、プライマリエージェントの system prompt の末尾に注入します（`opencode.delegation`、`agent_roster` フラグで gate）。

```
<delegation>
Deciding to delegate:
- Do not delegate a lookup that one tool call can finish: starting a child session costs more than the call.
- Delegate read-heavy work whose result is small. The child's reading stays out of your context.
- Parallelize implementation only across independent units. Splitting dependent work costs more in handoffs.
- Always delegate review. Do not grade work you wrote yourself.

Delegating well:
- The child starts with no history. Give it paths, existing patterns, and the exact verification command.
- Have it answer with DONE:, NEED MORE:, or ESCALATE:.
- Send independent requests together in one message; decide the next step only after they arrive.
- Do not build on a result that has not arrived.
- Treat a child's report as a claim. Check the diff, or run the test yourself. If it fails, re-delegate to a different agent; if it still fails, fix it yourself.
</delegation>
```

注入は `mode !== "subagent"` のエージェントだけです。子エージェント（`explore` など）には入りません。

**エージェント一覧はここに書きません。** `subagent` ツールの説明文に、呼び出し可能なエージェントが利用可能なものだけ毎回列挙されます。ロスターを増やせば自動で追従するため、二重に管理する必要はありません。

同様に、バックグラウンド実行の規律（ポーリングしない、到着を待つ）は `subagent` ツールの説明に含まれているので、ここでは繰り返しません。

## ロスターの確認と検証

### `/roster`

`/roster`（別名 `/model-router`、`/router`）で、全エージェントを読み取り専用で一覧できます。各行に `mode`、設定されたモデル（`provider/model#variant`）または「セッションのモデルを継承」、`steps` が表示されます。フッターには Council の有効状態と、設定されている昇格チェーン（`fallback`）も表示されます。

読み取り専用です。エージェントのモデルを変えるには `opencode.json` の `agents` を編集してください。TUI から設定を書き換える API は、現時点ではエージェント設定に対応していません。

### `/verify`

`/verify`（`verify_command` フラグで gate）は、プロジェクトディレクトリで次の2つを実行します。

1. 影響テスト（`bun test --changed`、`runaffectedtests` と同じ実装）
2. 最も近い `package.json` の `typecheck` スクリプト

結果は `## Verify` ヘッダ、`tests:` / `typecheck:` の1行ずつ、必要なら出力の末尾（最大4000文字）としてセッションに返ります。チェックが失敗してもコマンド自体は失敗せず、結果を報告します。チェックポイントは作成しません。typecheck が120秒を超えると打ち切り、タイムアウトとして報告します。

## 実装状況

| 段階 | 内容 | 状態 |
|---|---|---|
| 1 | ロスターに `librarian` / `architect` / `reviewer` を追加 | 実装済み（`agent_roster`） |
| 2 | 委譲の方針を注入するプラグイン | 実装済み（`agent_roster`） |
| 3 | テストとビルドを確認する `/verify` | 実装済み（`verify_command`） |
| 4 | 未知キーを拒否する設定スキーマの厳格化 | 未着手 |

フラグは `packages/schema/src/config/flag.ts` にあります。local / dev では既定で有効、リリースでは既定で無効です。`OPENCODE_FLAGS=agent_roster,verify_command` または `experimental.agent_roster: true` で明示できます。

## モデルの自動配分について

以前は外部プラグインがタスク種別ごとにモデルを自動配分していましたが、このリポジトリでは使用しません（[model-router.md](model-router.md)）。

理由は、自動配分と `agents.<id>.model` が二重化して「どのモデルで何が起きたか」を追えなくなることです。モデルの選択は、役割ごとに設定へ明示する方向に統一します。

実行時の上書き、複数モデルの比較、失敗時の昇格、起動キーワードは [agent-orchestration.md](agent-orchestration.md) にまとめています。
