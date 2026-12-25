# エージェントのロスターと委譲

サブエージェントを役割ごとに分け、必要な場合だけ役割ごとのモデル・バリアント・権限を固定するための仕組みです。

## 目的と非目的

採用するもの:

- 役割の分離（探索・設計・レビューを別 child session にし、大量のファイル内容を親履歴へ入れない）
- 権限の絞り込み（レビューや探索は読み取り専用）
- 役割ごとのモデル指定（省略時は親モデルを継承）

採用しないもの:

- 起動時に大きなプロンプトを注入するロスター
- タスク種別を推定してモデルを自動差し替えする決定論的ルーター
- 委譲の同期化（子は常に独立 session としてバックグラウンド実行）
- エージェントを十数個に増やすこと（`subagent` の説明文へ呼び出し可能な全エージェントが列挙されるため）

## 組み込みエージェントとフラグ

| エージェント | 既定 | 役割 |
| --- | --- | --- |
| `build` | 常設 | 既定の primary。`orchestration_agents` ON で **Conductor** プロファイル（表示名 Conductor、直接編集禁止、task graph と委譲）になる |
| `plan` | 常設 | read-only の primary。`orchestration_agents` ON で **Planner**（実行可能な task graph ハンドオフ）になる |
| `explore` | 常設 | コードベース調査・複数ファイル追跡の読み取り専用 subagent。広い調査の第一候補で、同じ調査の追い質問は同じ sessionID を再利用する |
| `librarian` | 常設 | 外部ドキュメント・上流ソース・仕様・issue 調査の読み取り専用 subagent。同じ調査は sessionID を再利用する |
| `general` / `designer` / `observer` / `translator` など | 設定・フラグ依存 | 実装、UI デザイン、画像・画面観察、翻訳などの汎用・専門役 |
| `reviewer` / `security` | `agent_roster` | 読み取り専用の設計・差分レビュー、セキュリティ監査。完了監査の `--reviewer` / `--security` にも使う |

- `agent_roster` は `reviewer`, `security`, `designer`, `observer`, `translator` を追加し、`explore` / `librarian` / `observer` に `small` tier の既定を与えて、委譲方針を primary prompt に追加します。候補 `models` + `selection` も primary prompt へ注入されます。新規有効化は再起動が必要なことがあります。
- `orchestration_agents` は opt-in only です。OFF のとき `conductor` は登録されず、旧セッションの `conductor` ID は Build にフォールバックします。ON のとき `build` が Conductor、`plan` が Planner になり、`/ulw` / `/divide` は必要なら default Conductor を確保して元 agent を保存・復元します（`/goal` は切り替えません）。
- `todo` / `todowrite` は削除済みです。タスク管理は `taskwrite` と task graph を使います（旧セッションの todowrite 履歴表示は TUI に残る）。

## 定義は JSON を推奨

エージェントは `opencode.json` / `opencode.jsonc` の `agents` に書きます。`.opencode/agent/*.md` / `.opencode/mode/*.md` の Markdown frontmatter も読めますが、新規定義は JSON を推奨します。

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

JSON と Markdown は同じフィールド判定・正規化を使います。旧フィールド（`permission` → `permissions`, `maxSteps` → `steps`, `prompt` → `system`, `variant` → `model#variant`）は移行され、ネイティブキーが優先されます。未知キーは警告付きで無視され、スキーマ型エラーは拒否または該当エントリのスキップになります。

## フィールド

`Config.Agent.Info`（`packages/schema/src/config/agent.ts`）:

| キー | 内容 |
| --- | --- |
| `model` | `provider/model` または `provider/model#variant`。`models` より優先（active preset があれば preset が優先） |
| `models` | 最大16件の候補モデル参照（各256文字まで）。重複は順序を保って除去 |
| `selection` | `ordered`（省略時、先頭の利用可能候補）または `primary`（primary agent が taskwrite / subagent で候補から選択） |
| `tier` | `small` / `medium` / `strong`。`orchestration.tiers` → provider 相対ヒューリスティック → 現在モデルの順で解決 |
| `rank` | 任意の非負整数。大きいほど強いモデル。nest した subagent の強さ上限に使う（省略時は tier から導出） |
| `system` | システムプロンプト |
| `description` | 一覧・委譲先選択の説明 |
| `mode` | `primary` / `subagent` / `all` |
| `hidden` | 一覧・ピッカーから隠す |
| `steps` | ステップ上限 |
| `permissions` | 権限ルールセット |
| `skills` | このエージェントが見えるスキル ID（省略で全て、空配列でなし） |
| `mcps` | このエージェントが使える MCP（省略で全て、空配列でなし、`!name` は除外） |
| `request` | プロバイダーへのリクエストオプション |
| `color` | 表示色 |
| `disabled` | 定義を無効化 |

`variant` は JSON / Markdown のどちらでも受け付け、`model#variant` に正規化されます。Markdown frontmatter だけは `name` も受け付けます。

## モデル選択・解決順

`model` の `#variant` と `variant` が両方ある場合は `#variant` / 構造化 model の variant が優先されます。候補モデル `models` + `selection` は、利用可能状況に応じて候補を選ばせます。

- `ordered`: 設定順で最初の利用可能（テキスト対応）候補
- `primary`: `build`（plan モードでは `plan`）が `taskwrite` で委譲先に応じて候補を選ぶ。`model` と任意の `modelReason`（最大500文字）を書くだけ
- `model` がハードピンなら `models` は競合警告付きで無視。重複除去・警告あり
- 候補設定のあるエージェントへ明示 `model` を渡す場合、候補内である必要がある。候補外は許可候補一覧付きエラー
- 不正な候補形式はスキップせず `/check` が `Fix:` 付きで報告

解決順序（`roles.ts`）:

1. 呼び出し時の上書き（`subagent` の `model` / セッションの model 上書き）
2. active preset の `model` / `tier`（エージェントの `model` より優先）
3. エージェントの `model`（ハードピン）
4. エージェントの候補 `models`（`selection` に従う）
5. エージェントの `tier`
6. 役割既定（`agent_roster` 有効時の `explore` / `librarian` / `observer` は `small`）
7. tier 解決（`orchestration.tiers[tier]` → provider 相対ヒューリスティック → 現在モデル維持）
8. セッションのモデル

`agents.<id>.model` / `models` / `tier` と `orchestration.tiers` は `agent_roster` / `presets` 無効でも適用されます。preset は `presets` 有効時のみ、cheap-role 既定は `agent_roster` 有効時のみです。

## ネストした subagent の rank 制約

`rank` は nest した子が親より強いモデルへ切り替えるのを防ぎます。値は `agents.<id>.rank` または `orchestration.tasks.<profile>.rank` で設定し、省略時は tier（`small`=0 / `medium`=1 / `strong`=2）から導出します。

- ルートセッションには上限なし
- 子セッションは自分と同等以下の実効 rank の子だけを起動・切替可能（親から子へ非増加）
- 実効 rank: task profile の `rank` > 実効 tier > agent の `rank` > 親と同モデルなら親 rank 継承 > unknown
- rank も model も判定不能な unknown の子は拒否。rank を設定するか親と同モデルを継承させる
- subagent の明示 model 上書きは設定済み `model` / 候補 `models` / 親モデルの範囲に限られる
- `subagent` ツール、Code Mode の `agent()`、scheduler 起動、automation、cross-session create に適用
- `experimental.subagent_depth` とは独立。depth 0 で subagent 全面禁止、1 は直接の子まで、2 は孫まで
- 外部の model-router plugin は関与しない

## スキルと MCP の許可リスト

`skills` はシステムプロンプトのスキル案内、`mcps` は MCP ツール（`<server>_<tool>`）をそのエージェントのセッションだけに絞ります。どちらも省略で制限なし、空配列で何も使えません。`mcps` の `!name` はそのサーバーだけを除外します。

## 委譲の作法と調査の再利用

- 広いコードベース検索・複数ファイル追跡は `explore`、外部ドキュメント・上流ソース・issue は `librarian` に委譲する。
- 同じ調査の追い質問は新しい subagent を作らず、同じ child sessionID を再利用する。独立した調査は並列化する。
- 子への依頼は範囲を絞り、簡潔な構造化レポート（変更ファイル、根拠、残課題、NEED MORE / ESCALATE）を求める。
- `orchestration_agents` ON の Conductor (`build`) はファイルを直接編集できない。実装は subagent または `/ulw` の Scheduler に委譲する。
- scheduler 有効時の `/ulw` タスクグラフでは、実装タスクを親が手動 dispatch せず Scheduler に任せる。`explore` / `librarian` の読み取り専用調査は親から直接委譲してよい。

## フラグと設定の要約

- モデル設定: `orchestration.tiers`, `agents.<id>.model` / `models` / `selection` / `tier` / `rank`
- フラグ: `agent_roster`, `presets`, `council`, `model_fallback`, `task-graph`, `orchestration_agents`, `completion_review`, `verify_command`, `health_check`, `setup_command`, `spec_command`, `lsp_tool`, `lsp_after_edit`, `ast_tool`, `agent_workspaces`（opt-in）
- 詳細なフラグ一覧は [../features/feature-flags.md](../features/feature-flags.md)、task graph は [../features/task-graph.md](../features/task-graph.md) を参照。
