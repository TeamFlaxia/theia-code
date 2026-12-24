# 使い方ガイド: エージェントとモデル制御

Theia Code で「仕事の種類ごとにエージェントを分ける」「モデルを使い分ける」ための実践的な手順です。設計や内部の仕組みは [roster.md](roster.md) と [orchestration.md](orchestration.md) にあります。

## まず有効にする

> **最短で始める**: `/setup` を実行すると、この環境で実際に使えるモデルからスターター設定をプレビューできます。`/setup apply` でグローバル設定、`/setup apply project` でプロジェクト設定にマージします（`--candidates` で候補モデル一覧も書き込めます。`--pinned` は互換用です）。`/setup` が書き込むのは最小の `orchestration.tiers` と必要なフラグだけで、`agents` / `presets` / `council` / `tasks` の展開ブロックは書きません。TUI の `/orchestration`（別名 `/roster`）にも、利用可能なモデルから small / medium / strong を選んでプレビュー内容を確認して適用できる Configure models ウィザードがあります。以下は手動で設定する場合の説明です。

機能は experimental フラグで個別に切り替えます。local / dev ビルドでは既定で有効、リリースビルドでは既定で無効です。`agent_workspaces` は opt-in only で、どのビルドでも明示しない限り有効になりません（`OPENCODE_FLAGS=all` や `experimental.all_flags` でも有効になりません）。コマンドとフックは実行時にフラグを評価するため、設定や `/setup apply` で有効にすれば再起動は不要です。ただし `agent_roster` の組み込みロスター登録と `task_scheduler` のスケジューラ登録はプラグイン構築時に決まるため、これらを新たに有効にした場合は再起動が必要になることがあります（`/setup apply` はその旨を表示します）。`/setup` と `/check` はフラグが無効でも呼べ、有効化方法の案内を返します。

TUI で `/flags` を開き、次のフラグを確認してください。

| フラグ | 有効にすると |
|---|---|
| `agent_roster` | `reviewer` / `security` / `designer` / `observer` / `translator` が増え、委譲の方針に専門役割が加わる。探索系の安い既定（`small` ティア）が入る（`explore` と `librarian` は常に利用可能） |
| `verify_command` | `/verify` が使える |
| `council` | `council` ツールと `/council` が使える |
| `presets` | `presets` 設定、トップレベル `preset`、`/preset` が使える |
| `setup_command` | `/setup` でティアマッピングの雛形を生成・書き込みできる |
| `health_check` | `/check` で設定とモデル参照を一括点検できる（`--live` で疎通も） |
| `spec_command` | `/spec` で仕様のインタビューを始められる |
| `lsp_tool` | `lsp` ツールで型診断を取れる |
| `ast_tool` | `ast` ツールで構造検索ができる（要 ast-grep） |
| `model_fallback` | `fallback` 設定に従ってモデルを切り替える |
| `orchestration_keyword` | プロンプト先頭の `ultrawork` / `ulw` キーワードで TaskRun を作る（スケジューラ実行。Goal・reviewer judge・完了監査なし） |
| `task-graph` | Task graph と `/divide`（Goal + TaskRun）、`/ulw`（TaskRun のみ）を使う |
| `task_scheduler` | アクティブな TaskRun（`/ulw`）またはレガシーのオーケストレーション付き Goal（`/divide`）のタスクグラフを Core が並列実行・検証し、失敗を再試行または blocked にする（`task-graph` 必要。通常の `/goal` では起動しない） |
| `completion_review` | Goal（`/goal`・`/divide`）の完了前に reviewer / security 監査を行う（`/ulw` には適用しない） |
| `agent_workspaces` | subagent の独立ワークスペース実行と、`task_scheduler` でのタスク単位の git worktree / jj workspace 隔離を許可する（opt-in only。明示的に有効化が必要） |

環境変数でまとめて有効にする場合:

```sh
OPENCODE_FLAGS=agent_roster,verify_command,council,presets,setup_command,health_check,spec_command,lsp_tool,ast_tool,model_fallback,orchestration_keyword,task-graph,task_scheduler,agent_workspaces theiacode
```

`/flags` はリリースビルドでも使えます。設定ファイルに書くなら `experimental.<key>: true` です。`OPENCODE_FLAGS=all` と `all,-<key>` も使えますが、`agent_workspaces` は opt-in only なので、local / dev ビルドでも `OPENCODE_FLAGS=all` や `experimental.all_flags` では有効にならず、明示したときだけ有効です。タスク隔離だけを使いたい場合もこのフラグが必要です。

## 何ができるようになるか

| やりたいこと | 使うもの |
|---|---|
| まず設定の雛形を作りたい | `/setup`（`/setup apply` で書き込み、最小の `orchestration.tiers` + 必要フラグ） |
| 探索・レビューを別のエージェントに任せたい | `/orchestration`（`/roster`）で一覧・編集し、`subagent` で委譲 |
| ティアごとのモデルを設定したい | `orchestration.tiers`（`small` / `medium` / `strong`） |
| 役割ごとにモデルを固定したい | `agents.<id>.model` |
| 役割ごとに複数モデルを候補として持ち、利用可能なものやプライマリの選択に任せたい | `agents.<id>.models` + `selection`（`ordered` / `primary`） |
| この1回だけ別のモデルで走らせたい | `subagent` の `model` 引数 |
| 複数のモデルの意見を並べたい | `council` ツール / `/council` |
| モデル一式を切り替えたい | `presets` + `/preset <name>`（`preset` に永続化） |
| 障害時に別のモデルへ逃がしたい | `fallback` |
| 大きな作業を計画的に進めたい | `/ulw` コマンドまたは先頭の `ulw` / `ultrawork` キーワード（TaskRun のみ）。Goal 付きは `/divide`、Goal のみは `/goal` |
| 独立したタスクを Core に並列実行させたい | `task_scheduler`（+ `task-graph`） |
| タスクごとに作業ツリーを分けて安全に並列化したい | `task_scheduler` + `agent_workspaces`（opt-in）+ `isolation` / `merge` 設定 |
| 終わる前にテストと型を確認したい | `/verify` |
| 設定の不整合を見つけたい | `/check` |

## 設定の雛形を作る

```
/setup
```

この環境で**実際に使えるモデル**を調べ、次のような出発点を提示します。

- `orchestration.tiers` に `small` / `medium` / `strong` の3ティアを設定する最小マッピング
- モデルはチャット可能で tool 対応・テキスト入出力の active なものを優先し、embedding / image / deprecated などは除外
- 新しい設定ドキュメントには `"$schema": "https://opencode.ai/config.json"` も書き込む
- 生成設定に必要な experimental フラグをまとめて有効化する。対象は `agent_roster`、`presets`、`council`、`model_fallback`、`orchestration_keyword`、`verify_command`、`health_check`、`task_scheduler`、`task-graph`。`agent_workspaces` は自動では有効にしない（opt-in only のため明示が必要）
- `agents` / `presets` / `council` / `orchestration.scheduler` / `orchestration.tasks` の展開ブロックは書き込まない（タスクプロファイルは組み込み既定がある）

プレビューの JSON はそのままコピーして設定ファイルへ貼り付けられる形で表示されます。`orchestration.tiers` は常に具体的な `provider/model` 参照で書き込まれるため、`--pinned` は互換用に受け付けます（出力は変わりません）。`--candidates` は各エージェントへ候補モデル一覧も書き込む上級オプションです。

```
/setup apply             # グローバル設定にマージ
/setup apply project     # プロジェクトの設定にマージ
/setup apply --pinned    # 互換用（tiers は常に具体的な参照で書き込まれる）
/setup --candidates      # 候補モデル一覧も書き込む
```

`/setup` は `setup_command` フラグが無効でも呼べ、有効化方法の案内を返します。適用は**マージパッチ**で、既存の `presets` / `orchestration` / `council` ブロックを丸ごと置き換えません。`agents.<id>: null` のような削除指定と違い、`/setup apply` は既存の人工設定を破壊しません。書き込み後は `/check` で内容を確認できます。

TUI では `/orchestration`（別名 `/roster`）の Overview にある **Configure models** ウィザードからも、利用可能なモデルを選んで small / medium / strong を設定できます。プレビュー内容を確認してからマージパッチで適用します。

利用できるモデルが無い場合は、`theiacode auth login` でプロバイダに接続するよう案内します。

## 設定を点検する

```
/check
```

設定に書いた**すべてのモデル参照と周辺設定**を、この環境で使えるモデルと突き合わせます。`health_check` フラグが無効でもコマンドは呼べ、有効化方法を返します。

- `orchestration.tiers.small` / `.medium` / `.strong` の設定参照と解決結果（`@small → provider/model`、または `unresolved tier`）
- `agents` の `model`、`models[index]`、`tier`（優先順位は `model` > 非空の `models` > `tier`）
- `presets` の各エージェント
- `council.models` と `council.synthesizer`
- `fallback` の各モデル
- `orchestration.tasks.<name>.model` と `.tier`

さらに次も点検します。

- 不足している前提フラグ（有効化ヒント付き）
- 不正な形式の候補参照（スキップせず問題として報告）
- `model` と `models` の併記競合（警告）
- 存在しないエージェントを参照するプリセット／タスクプロファイル
- 隔離設定（`orchestration.scheduler.isolation` / タスクの `isolation`）と opt-in `agent_workspaces` の不一致

結果は `where = value: status` の形式で並び、最後に `N references, M problems, K hints` と出ます。ステータスは `ok` / `missing` / `provider disabled` / `selector` です（`selector` はティアなどセッション依存の参照）。問題には必ず `Fix:` の修正案が付きます。`--live` では同じモデル参照を10分キャッシュで重複排除します。

### 実際に呼べるか確かめる

```
/check --live
```

使える参照それぞれに**最小のリクエストを1回ずつ**送り、`ok (1234ms)` か `failed: <理由>` を返します。認証切れやレート制限はここで分かります。

- モデルの数だけリクエストが飛ぶので、常用せず必要なときだけ
- `tier` と、すでに `missing` / `provider disabled` の参照は対象外
- 1つ失敗しても他は続行します
- 1回の呼び出しは15秒タイムアウトで、同じモデルの結果は**10分キャッシュ**され、再実行時は `(cached)` と表示してリクエストを送りません

```
/check --live --probe tools
```

`--probe tools` を付けると、ツール呼び出しに対応しているかも確認します（モデルごとに1回）。実際の構造化ツール呼び出し（`health_probe`）が返ることを要求し、テキストだけの応答は失敗として扱います。

## 編集のずれを防ぐ（アンカー）

ファイルを読んでから編集するまでに中身が変わると、意図しない場所を書き換えることがあります。アンカーを使うと**古い編集を適用せずに止められます**。

```
read: { "path": "src/auth.ts", "anchors": true }
```

各行の先頭に短いハッシュが付きます。

```
3f9a1c2b| export function login(input: string) {
```

編集するときにそのハッシュを渡します。

```
edit: { "path": "src/auth.ts", "anchor": "3f9a1c2b", "oldString": "...", "newString": "..." }
```

- 行の中身が変わっていればハッシュが変わるので、**編集は適用されず**「読み直してください」と返ります。ずれていた場合は現在のハッシュも返すので、読み直さずに直せます
- 複数行の `oldString` は**すべての行**を検証します（途中の行だけ変わっても拒否）
- `write` と `patch` にも `anchor` を付けられます
- インデントや行末の空白は無視されるので、整形だけの変更では誤検知しません
- `hash_anchors` が有効なら、`read` は `anchors` を省略しても既定でハッシュを付けます（local/dev で既定 on）
- `anchor` を付けなければ、これまでどおりの編集です

## 型の診断を取る（lsp）

`lsp` ツールは、そのファイルの拡張子に合う言語サーバーを**再利用しながら**起動し、診断と移動を返します。編集はしません。

```jsonc
{
  "lsp": {
    "typescript": {
      "command": ["typescript-language-server", "--stdio"],
      "extensions": [".ts", ".tsx"],
      "idleTimeoutMs": 60000,
      "requestTimeoutMs": 5000
    }
  }
}
```

```
lsp: { "path": "src/auth.ts", "mode": "symbols" }
```

| mode | 入力 | 返すもの | 上限 |
|---|---|---|---|
| `diagnostics`（既定） | `path` | エラー・警告 | — |
| `definition` | `path, line, character` | 定義位置 | 20 |
| `references` | `path, line, character` | 参照一覧 | 50 |
| `hover` | `path, line, character` | 型・シグネチャ | 10行 |
| `symbols` | `path` | 関数・クラス・メソッド | 200 |
| `workspace-symbols` | `query` | リポジトリ全体のシンボル | 50 |

- `line` / `character` は**1始まり**
- サーバーは「ルート＋コマンド」ごとに1つを再利用し、60秒無操作で停止します
- サーバーが対応していない mode は「対応していません」と返すだけで、失敗しません
- 設定された言語サーバーが無い場合は「未設定」と返します

### 編集したら自動で診断

`lsp_after_edit` が有効なら、`edit` / `write` / `patch` の結果に**そのファイルの診断**が付きます。

- サーバーが起動済みなら、待ちは最大2秒で添付
- 未起動なら、フラグが有効なときだけ起動（無効なら編集は速いまま）
- 診断が空なら何も足しません

## 構造検索（ast）

`ast` ツールは、**構文を理解した検索**を行います。文字列一致ではないので、変数名が違っても同じ形を探せます。

```
ast: { "pattern": "console.log($ARG)", "path": "src", "glob": "**/*.ts" }
ast: { "rule": "rules/no-console.yml", "path": "src" }
ast: { "pattern": "console.log($ARG)", "rewrite": "logger.info($ARG)", "path": "src" }
```

`$ARG` のようなメタ変数が使えます。結果は `ファイル:行:桁` で返ります。

- **`ast-grep` が必要**です（`npm i -g @ast-grep/cli`）
- `rule` は ast-grep の YAML ルールを渡せます
- `rewrite` は**既定でプレビュー**です。ファイルを書き換えるには `apply: true` を明示します
- `rule` と `rewrite` の同時指定はプレビューできません（`preview-unavailable` と返し、書き換えません）

## 仕様を作る（/spec）

```
/spec 認証をトークン方式に移行したい
```

仕様が曖昧なまま実装に入るのを避けるための流れです。

1. 実装が変わる質問だけを、**1問ずつ最大5問**します
2. 残りの質問が設計を変えないなら、そこで質問を止めます
3. 合意内容を `SPEC.md` に書き出します

`SPEC.md` の構成は固定です。

```
# Goal
## Non-goals
## Requirements
## Acceptance
## Open questions
```

80行以内で、他のファイルは変更しません。完了するとパスと1行の要約が返ります。

### 仕上げと確認

```
/spec done
```

`SPEC.md` の存在と**5つの見出し**を検査します。欠けていれば列挙し、揃っていれば「`/divide` でこの仕様を実行しますか？」と案内します。`# Goal` の内容がそのまま分割の目的になります。

```
/spec from docs/notes.md
```

既存の文書を読み込み、その内容をインタビューの前提にします（4000文字まで）。

## エージェントを一覧・編集する

```
/orchestration
```

`/roster`・`/router`・`/model-router` でも開けるオーケストレーションハブです。Overview に3ティアの設定と解決済みモデル、アクティブなプリセット、関連フラグ、設定パス、`/check` で点検できる旨の案内、モデル設定ウィザードが出ます。Agents セクションには各エージェントの解決済みモデルと解決理由、`mode` などが並びます。**設定したモデルが利用できない場合は理由付きで表示**され、`/check` で詳細を確認できます。候補 `models` がある場合は候補一覧と `selection`（`ordered` / `primary`）も確認できます。

Agents では `tier`、`model` ハードピン、候補 `models`、`selection` を編集できます。Presets ではプリセットの作成・編集・削除・有効化、Tasks では組み込み・カスタムのタスクプロファイルとスケジューラ、Council & Fallback では `council.*` と `fallback` を編集できます。すべての編集はマージパッチ API を通り設定ファイルへ書き込まれ、解除は `null` のマージパッチで行います。完了後 `/check` で点検できます。

## 役割ごとにモデルを決める

`opencode.json`（または `opencode.jsonc`）の `orchestration.tiers` に3ティアのモデルを設定し、`agents` で役割ごとに `tier` や `model` を指定します。

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "orchestration": {
    "tiers": {
      "small": "anthropic/claude-haiku#low",
      "medium": "anthropic/claude-sonnet#medium",
      "strong": "anthropic/claude-opus#high"
    }
  },
  "agents": {
    "explore":  { "mode": "subagent", "tier": "small",  "steps": 12 },
    "general":  { "mode": "subagent", "tier": "medium" },
    "reviewer": { "mode": "all",      "tier": "strong" }
  }
}
```

候補として複数モデルを持たせる場合は `models` と `selection` を書きます。

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "agents": {
    "explore": {
      "mode": "subagent",
      "models": ["anthropic/claude-haiku#low", "openai/gpt-6.2-mini", "google/gemini-3-flash"],
      "selection": "ordered"
    },
    "reviewer": {
      "mode": "all",
      "models": ["anthropic/claude-opus#high", "openai/gpt-6.2", "google/gemini-3-pro"],
      "selection": "primary"
    }
  }
}
```

### JSON 設定の書きやすさ

- 先頭に `"$schema": "https://opencode.ai/config.json"` を置くと、エディタが補完と検証を行います（`/setup` は新規ドキュメントに書き込みます）。同じスキーマはリポジトリの `packages/schema/schema/config.json` にも生成物としてコミットされています（編集環境によってはローカルファイルを指しても構いません）
- スキーマはリポジトリルートで `bun run config:schema` で再生成し、`bun run config:schema:check` で差分の有無を確認できます
- `opencode.jsonc` では `//`・`/* */` コメントと末尾カンマを使えます
- `orchestration` 配下の未知のキーは無視され、`maxConcurrent` や `max-concurrent` のような camelCase / kebab-case の綴り間違いには、正規の snake_case 名（`max_concurrent`）を提案する診断が出ます
- スキーマ自体の説明は [packages/schema/schema/README.md](../../packages/schema/schema/README.md) を参照してください

| 書き方 | 意味 |
|---|---|
| `orchestration.tiers.small` / `.medium` / `.strong` | ティアごとの具体的なモデル。`ConfigModel.Selection`（`provider/model[#variant]` または `{ providerID, model, variant? }`）で、`@small` / `@medium` / `@strong` はこの値を優先する |
| `tier: "small"` | プロバイダ相対の small。`orchestration.tiers.small` が無い／利用不可ならプロバイダの family（flash / mini / haiku など）を優先し、無ければ一番安いモデル。解決できなければ現在のモデルを維持 |
| `tier: "medium"` | 中くらい。未設定ならプロバイダ相対ヒューリスティック |
| `tier: "strong"` | strong 向け family（pro / opus / max など）を優先し、無ければ一番高いモデル。未設定ならプロバイダ相対ヒューリスティック |
| `model: "provider/model#variant"` | そのモデルに固定するハードピン（`models` より優先。ただしアクティブなプリセットはさらに優先） |
| `models: [...]` | 候補モデル参照を最大16件（各256文字まで）並べる |
| `selection: "ordered" \| "primary"` | 候補の選び方。省略時は `ordered`（先頭の利用可能候補）。`primary` はプライマリが taskwrite で候補から選ぶ |

`orchestration.tiers` はプロバイダを変えても自動で追随し、未設定・利用不可のティアは既存のプロバイダ相対ヒューリスティック（`Model.tier` / `TIER_FAMILIES`、コスト順。DeepSeek・GLM・Kimi・Qwen・Mistral・xAI・Muse・Beam などにも対応）へフォールバックします。

### どのモデルが選ばれるか

エージェントのリクエストでは、上から順に決まります。

1. 呼び出し時の指定（`subagent` の `model` / セッションの上書き = `pinned`）
2. アクティブなプリセットの `preset.<agent>` の `model` / `tier`（**エージェントのハードピンより優先**。両方あれば `model` が優先）
3. エージェントの `model`（ハードピン）
4. エージェントの候補 `models`（明示候補は候補内検証、省略時は `selection` に従う。`primary` でも省略時は `ordered` と同じ既定）
5. エージェントの `tier`
6. 役割の既定（`agent_roster` 有効時、`explore` / `librarian` / `observer` は `small`）
7. ティア解決（`orchestration.tiers[tier]` → プロバイダ相対ヒューリスティック → 解決できなければ現在のモデルを維持）
8. セッションのモデル

`tier` を解決できないときや候補が利用できないとき（プロバイダに該当モデルが無い・テキスト非対応など）は**次の順位へ進む**ので、失敗はしません。ただし候補設定のあるエージェントへ候補外の `model` を明示すると、許可候補を列挙したエラーになります。`model` と `models` を両方書いた場合は `model` が勝ち、`models` は競合警告付きで無視されます。不正な形式の候補参照は `/check` が問題として報告します。

どのモデルが実際に使われるかは `/orchestration`（`/roster`）の Agents で確認できます。解決済みモデルと解決理由（`pinned` / プリセット / ハードピン / 候補 / `tier` など）が表示されます。

### 見分け方の目安

- **`explore`** — コードベースを探す。常に利用可能で、`agent_roster` 有効時は `small` が既定
- **`general`** — 独立した実装作業を並列で。既定モデルで
- **`librarian`** — リポジトリの外（公式ドキュメント、上流ソース）を調べる。常に利用可能で、`agent_roster` 有効時は `small` が既定
- **`reviewer`** — 差分や設計のレビュー。読み取り専用。shell は**実行のたびに承認**が必要
- **`security`** — 依存関係・権限・秘密情報の漏えいを監査する。読み取り専用で、ファイルは変更しない
- **`designer`** — UI の実装と画面検証。編集はできるが、shell は承認制で子エージェントは使えない
- **`observer`** — 画像やスクリーンショットを読んで要約する。編集も shell も不可
- **`translator`** — テキストやファイルを指定された言語へ翻訳し、翻訳結果だけを返す。読み取り専用で編集・shell・web・子エージェントは不可。モデルは親から継承

## 一度だけ別のモデルで走らせる

エージェントの説明がモデルを名指ししている場合や、ユーザーが特定のモデルを指定した場合は、`subagent` の `model` 引数で上書きできます。

```
providerID/modelID
providerID/modelID#variant
```

指定しない場合は解決順（呼び出し時の上書き → アクティブなプリセット → エージェントの `model` → 候補 `models` → `tier` → 既定 → セッション）に従います。なお、アクティブなプリセットはエージェントの `model` ハードピンより優先される点に注意してください。

## 複数モデルに同じ質問をする（Council）

### コマンドで使う

```
/council この設計の弱点は？
```

設定の `council.models` をモデル集合として使います（未設定のときだけ `fallback` チェーンにフォールバック）。2件未満だと設定例を表示して終わり、6件以上は先頭5件だけを使います。`council.synthesizer` を設定すると、回答を一致点・相違点・推奨する1つの回答にまとめます。

```jsonc
{
  "council": {
    "models": ["anthropic/claude-opus#high", "openai/gpt-6.2"],
    "synthesizer": "anthropic/claude-opus#high"
  }
}
```

### ツールとして使う

モデルが自分で呼ぶ場合は `council` ツールを使います。

```jsonc
{
  "prompt": "この設計の弱点は？",
  "models": ["anthropic/claude-opus#high", "openai/gpt-6.2", "google/gemini-3-pro"],
  "context": "src/auth.ts の差分:\n@@ -10,6 +10,8 @@ ..."
}
```

- モデルは2〜5個。重複は1回にまとめられます
- 1つのモデルが失敗しても、他の回答は返ります（`ok: false` で表示）
- 合議や投票の判定はしません。材料を並べるだけです
- `synthesize: true` を渡すと、回答をまとめる呼び出しを1回だけ追加します。まとめ役は `council.synthesizer`、未設定なら `models` の先頭です
- セッション履歴は自動で読み込みません。質問は自己完結させてください
- `context`（任意）にファイル、差分、履歴の抜粋などを渡せます。最大20,000文字（`MAX_CONTEXT`）に収まり、すべてのモデルのプロンプトとまとめ（synthesis）プロンプトに追記されます。空文字や空白だけの `context` は無視されます

## モデル一式を切り替える（presets）

長いセッションの途中で「ここから安く」と切り替えたいときは、プリセットを定義して `/preset` で切り替えます。アクティブなプリセット名はトップレベルの `preset` に永続化され、再起動しても維持されます。

```jsonc
{
  "preset": "cheap",
  "presets": {
    "cheap": {
      "explore": { "tier": "small" },
      "librarian": { "tier": "small" },
      "reviewer": { "model": "anthropic/claude-sonnet#medium" }
    },
    "deep": {
      "build": { "model": "anthropic/claude-opus#high" },
      "reviewer": { "model": "anthropic/claude-opus#high" }
    }
  }
}
```

```
/preset            # 一覧と現在のアクティブプリセット
/preset cheap      # cheap を有効化し、設定の preset に永続化
/preset off        # preset を設定から削除
```

- `/preset <name>` は設定ファイルのトップレベル `preset` を更新します。プロセス内だけの一時状態ではありません
- 存在しないプリセット名は拒否されます
- プリセットの作成・編集・削除・有効化は `/orchestration` ハブの Presets セクションからも行えます（マージパッチ経由）
- 各エージェントの指定は `{ model?, tier? }` で、両方あれば具体的な `model` が優先されます
- アクティブなプリセットの指定は、エージェントの `model` ハードピンより優先されます。プリセットに無いエージェントは通常の解決順に従います
- `presets` フラグで gate されます

## 効果を測る

ダッシュボードの AGENTS に、**エージェント別の steps・トークン・コスト**が出ます。

- モデルを使い分けた結果、探索やレビューにいくら使ったかを確認できます
- 同じ作業を「全部 build」と「explore/reviewer に委譲」で比べると、階層化が効いているか判断できます
- 数値はダッシュボードの集計範囲（既定は直近の期間）に従います

### スケジューラの計測

スケジューラの計測はコマンドラインから確認できます。

```sh
cd packages/core && bun run metrics
cd packages/core && bun run script/metrics.ts --scheduler /path/to/scheduler.jsonl
```

`=== 5. Scheduler ===` の節に、タスクイベント（started / completed / failed / retried / blocked / cancelled）、完了率・失敗率・再試行率、所要時間の中央値と p90、合計トークン・コスト、選択元の件数（`selection: primary=… ordered=… explicit=… fallback=… tier=… unknown=…`）、エージェント×モデル別の内訳（`agent/models:`、先頭10件と started / completed / failed / retried / blocked / cancelled・トークン・コスト・中央値・p90）、検証の成否（モード別）、judge の呼び出し・スキップ、子プロセスの spawn 成否と所要時間が出ます。タスクイベントには任意で `profile` / `selection` / `fallbackFrom` / `modelReason` が記録されます。タスクワークスペースの `workspace` イベント（created / finalized / integrated / conflict / target-dirty / removed / cleanup-failed / orphan-removed / setup-failed）も記録し、アクション別件数、workspace results の成功 / 失敗数と成功率、所要時間の中央値・p90 が `workspaces:` / `workspace results:` 行に表示されます。記録は `$OPENCODE_METRICS_DIR/scheduler.jsonl`（既定は `<data>/opencode/metrics/scheduler.jsonl`）に JSONL で追記され、`OPENCODE_TEST_HOME` が設定されているテスト実行では書き込みません。計測の失敗はスケジューラの動作に影響しません。

## 失敗したら別のモデルへ逃がす

トップレベルの `fallback` に、順番に試すモデルを並べます。

```jsonc
{
  "fallback": [
    "anthropic/claude-opus#high",
    "openai/gpt-6.2",
    "google/gemini-3-pro"
  ]
}
```

- `fallback` は**現在のセッションのモデルを含まない候補リスト**です
- 同じリクエストで失敗が2回続くと、チェーンの先頭の候補で再試行します
- 失敗が続くたびに候補を1つずつ進み、末尾で止まります
- 現在のモデルと同じ候補や重複した候補はスキップします
- **セッションのモデルは変わりません。** 失敗したリクエストだけが切り替わります
- タイトル生成や compaction などの補助処理は対象外です
- ターンが終わると位置がリセットされ、次は選択中のモデルで始まります
- 別プロバイダのモデルも指定できます

## 大きな作業を計画的に進める

`/ulw <指示>` コマンドか、プロンプトの先頭に `ultrawork` または `ulw` を付けます。

```
ultrawork 認証のリファクタをして
```

どちらも **TaskRun のみ**を作成します。キーワードは取り除かれ、タスクグラフ / オーケストレーション契約（「タスクグラフに分ける → 独立単位を並列で委譲する → 自分で検証する → 終わるまで止めない」）が **一度だけ**、永続履歴への synthetic な step メッセージとして注入されます（system prompt は変更しません）。Goal は作られず、reviewer / judge の継続判定も、完了監査もありません。文中の `ultrawork` には反応しません。キーワードだけのプロンプトも何もしません。

完了は Core が決めます。タスクグラフが宣言され、pending / active のタスクが無く（`blocked` / `cancelled` は終端として扱います）、スケジューラの検証が済んだときに TaskRun が完了します。dispatch の停止・再開・破棄は `/ulw pause`・`/ulw resume`・`/ulw clear` です。サーバー再起動後はアクティブだった TaskRun が paused で戻るため、`/ulw resume` で再開します。

`/ulw` コマンドは `task-graph` フラグが必要です。キーワードパスで `task-graph` が無効なときは TaskRun を作らず、そのターンだけの通常のオーケストレーション指示にフォールバックします。キーワードパスは `orchestration_keyword` フラグで gate されます。`verify_command` が有効で `task_scheduler` が動いているときは、子タスク成功後に Core が影響テストと最寄りの `typecheck` を実行して結果をタスクに記録し、その検証結果が完了条件になります。`/verify` メッセージ自体を必須にするハードゲートではありません。

入口の使い分け: `/goal <objective>` は Goal のみ（reviewer 継続ループと任意の完了監査。タスクグラフがあっても TaskRun / スケジューラは起動しません）。`/divide [--reviewer] [--security] [--] <指示>` は Goal + TaskRun（reviewer ループ、完了監査、スケジューラがすべて働き、制御は `/goal pause`・`/goal resume`・`/goal clear`）です。

### Core のタスクスケジューラ（`task_scheduler`）

`task_scheduler`（local/dev 既定 on、リリース既定 off）が有効なとき、**アクティブな TaskRun（`/ulw`）**またはレガシーの `orchestration: true` の Goal（例: `/divide`）に対して Core がタスクを実行します。通常の `/goal` はスケジューラを起動しません（タスクグラフがあっても同様です）。通常のプロンプト、フラグ無効時は挙動が変わりません。

- 最新のタスクグラフは増分キャッシュされます（`taskwrite`、compaction、revert、キャンセルされた inbox で無効化。tick ごとにトランスクリプト全文を再生しません）。キャッシュとセッション単位の永続状態（KV、`scheduler:<sessionID>`）を統合し、`attempts`、検証記録、`result`、`lastFailure`、実行中メタデータを保ったまま状態を保存します。壊れた状態はグラフから再構築します
- 依存先がすべて `done` の `pending` タスクだけを起動します。`priority` が高いタスクを先に並べ、同時実行は既定3、プロバイダごとに既定2、タイムアウトは10分、最大試行は3回です。`paths` が競合するタスクは並列に起動しません
- 子は通常の subagent 経路（タスクの `agent`、なければプロファイルの `agent`、既定は `general`）で作成し、重複起動を防ぎます。モデルはタスク／プロファイルの `model`、エージェント設定、親の順に解決します。候補 `models` があるエージェントは `ordered`（先頭の利用可能候補）または `primary`（明示候補がなければ ordered 既定）で選び、候補外の明示 `model` や利用可能候補なしは候補一覧と理由付きで即 blocked（`spawn` 失敗、`maxAttempts: 0`）になります。候補の無いエージェントは従来どおり明示 `model` / `tier` / 継承で解決します。実行メタデータには `agent` / `model` / `provider` / `profile` / `selection` / `modelReason` / `fallbackFrom` が残ります。一時的失敗の再試行は候補内の次の利用可能候補へ回転し、尽きた場合はグローバル `fallback` チェーンへ最終フォールバックします。検証失敗は同じモデル・ワークスペースで再試行します。既定の共有タスクは親セッションと同じ場所で動きます。タスクに `isolation` を指定するか `orchestration.scheduler.isolation` を `auto` / `worktree` / `jj` にすると、タスクごとの git worktree / jj workspace で隔離します（`agent_workspaces` が opt-in で必要。`"none"` 既定は共有ツリーのまま）。隔離タスクはワークスペースへ子セッションを移動してプロンプトで場所を伝え、準備コマンド `workspace_setup` を新規作成時に実行します
- 隔離タスクは完了後にワークスペースを確定し、その中で検証します。`merge` は既定 `manual` で、検証後は `verified` のまま親へ一度だけ統合を依頼し、親ツリーを統合すると次の tick で `done` になります。`merge: "auto"` は Git ならマージ、jj ならリベースして自動統合します。対象ツリーが dirty なら `target-dirty` として待機し、競合は対象を戻して `conflict` / `conflictFiles` を記録しタスクを blocked にしてワークスペースを保持します。統合後や失敗時の後始末、TTL、所有権のある孤児だけの掃除も行います
- 子の完了はセッションイベントと期限タイマー、SubagentJob の復旧で観察します。タイムアウト時は子を中断し、失敗・中断・タイムアウト・検証失敗・コスト/トークン上限超過は上限まで再試行、その後は理由付きで `blocked` になります。実行・検証の再試行は同じワークスペースを再利用します
- 検証モードはタスクの `verify` → プロファイルの `verify` → スケジューラの `verification`（既定 `"task"`）の順で決まります。`off` / `typecheck` / `task` / `integration` があり、`task` は影響テストと最寄りの `typecheck` です。`verify_command` が無効なら検証は `skipped` として成功扱いです。`integration` は全タスクが確定した後に実行単位（TaskRun / Goal）で実行され、失敗は詳細付きで親を起こします（`passed` / `skipped` になるまで再実行され得ます）。失敗したタスクの再実行時は統合検証の記録を消します
- 状態が変わると親（`/divide` の Goal、または `/ulw` のセッション）を再開します。`/divide` とレガシーのオーケストレーション付き Goal では reviewer / judge がスケジューラのタスク状態を読み、スケジューラの状態だけで完了・待機を決められる場合は LLM judge を呼ばずに判定し、曖昧な場合や空のグラフだけ reviewer にフォールバックします。`/ulw` TaskRun には judge が無く、グラフがすべて終端で検証済みになったときに Core が完了させます。アクティブなタスクや実行可能な `pending` タスクが残る間、またワークスペースが `integrated` / `removed` になっていない間は完了を待ちます。新しい `/divide` Goal の作成や `/goal clear`（`/ulw clear`）は古いスケジューラ状態を消します
- TUI の Task graph 詳細ペインには、実行が無い場合は宣言済みの `Agent` / `Model` / `Profile` / `Tier`、実行時は Execution 節（`Agent` / `Model` / `Provider` / `Profile` / `Selection` / `Model reason` / `Fallback from`）と、宣言済みの `Isolation` / `Merge` / `Bookmark` / `Change`、Workspace 節（状態・種別・ブランチ / ブックマーク / チェンジ・パス・理由・競合ファイル・統合状態）が表示されます。示されるのは最新の実行メタデータのみです。スケジューラ RPC `opencode.scheduler`（`get` / `changed`）は `task_scheduler` 有効時だけ登録され、取得できない場合は表示を隠します

スケジューラの上限、プロファイル、ワークスペース設定は `orchestration.scheduler` と `orchestration.tasks` で設定できます（既定値と書式は [orchestration.md](orchestration.md#タスクスケジューラtask_scheduler)）。`orchestration.tasks` を省略しても組み込みの `research`（explore / small）、`implement`（general / medium / verify task）、`review`（reviewer / strong / verify typecheck）、`docs`（general / small / verify off）が使われます。`orchestration.tasks.<name>` は組み込みプロファイルをフィールド単位で上書きし、新しい名前は追加プロファイルになります。フィールドやプロファイルの削除は `null` で指定します。`verify` を省略したタスクはスケジューラの `verification`（既定 `task`）に従います。`/setup` はタスクプロファイルを書きません。

現時点の制限: タスクワークスペースはローカル VCS のみで fetch / push はしません。Git LFS やサブモジュールの特別扱い、Mercurial はタスクワークスペースでは非対応（今後も対応しない恒久的な非目標）です（既存の VCS ドック / Core の VCS プロバイダの Mercurial 対応は変更しません）。jj colocated リポジトリでは対象 `@` の差分を target-dirty 扱いします。`workspace_setup` は最大8コマンド・各500文字（1コマンド120秒）です。起動時の復旧は KV の保存状態を1回のスキャンで読むためページング上限があります。スケジューラが使う `fallback` は `model_fallback` フラグでは gate されません。候補モデル選択の `primary` は taskwrite 時の選択で、追加の LLM 呼び出しや品質の自動学習はありません。候補は最大16件・各256文字、`modelReason` は最大500文字、プライマリへの候補注入は最大10エージェント・各行8参照です。Task graph は最新実行のみで選択履歴は保持しません。結合はユニット・tick / プラグイン・TUI テストで検証しており、実際の子エージェントとワークスペースを使ったライブ E2E はまだありません。

キーワード無しの通常のプロンプト、明示的な `/goal`・`/divide` はそれぞれの入口の意味（`/goal` は Goal のみ、`/divide` は Goal + TaskRun）のまま動きます。

`/divide [--reviewer] [--security] [--] <指示>` は Goal と TaskRun を組み合わせた入口です。`--reviewer` / `--security` の挙動は従来どおりで、先頭オプションの補完メタデータ（usage `[--reviewer] [--security] [--] <instruction>`）により、TUI とデスクトップの composer は指示文と `--` の前でだけ、説明付きで先頭オプションを補完します（使用済みオプションは除外）。制御は `/goal pause`・`/goal resume`・`/goal clear` で、Goal と dispatch の両方に効きます。契約はキックオフに一度だけ入り、継続ラウンドごとに全文が再注入されることはありません。

```
/divide ulw 認証のリファクタをして
```

`/divide` の指示の先頭に `ulw` / `ultrawork` を付けても構いませんが、キーワードが取り除かれるだけで指示は同じです。

## 終わる前に確認する

```
/verify
```

プロジェクトディレクトリで次を実行し、結果をセッションに返します。

1. 影響テスト（`bun test --changed`）
2. 最も近い `package.json` の `typecheck` スクリプト

チェックが失敗してもコマンド自体は失敗しません。typecheck が120秒を超えると打ち切ります。チェックポイントは作成しません。

`verify_command` が有効で `task_scheduler` が動いているときは、設定された検証モード（`off` / `typecheck` / `task` / `integration`）に従って Core が子タスク成功後に検証し、結果をタスクへ構造化して記録します（`verify_command` が無効ならスキップ）。検証モードはタスク・プロファイル・`orchestration.scheduler.verification` で設定でき、同時に走る検証の数は `max_parallel_verifications` で制限されます。隔離ワークスペースのタスクは、そのワークスペース内で検証してから統合します。

## モデル系統ごとのプロンプト

設定は不要です。モデルIDから系統を判定し、その系統向けの system prompt を自動で使います（GPT / Claude / GLM / Kimi / DeepSeek / Trinity / Muse など）。エージェントに `system` を設定している場合は上書きしません。

## 移行: 以前のモデル自動配分から

以前の既定だった `opencode-model-router` は廃止しました。手元で有効化していた場合は外してください。

```jsonc
{
  "plugins": ["-opencode-model-router"]
}
```

`~/.config/opencode/opencode-model-router.overrides.jsonc` と `.state.json` はもう読まれないので、不要なら削除できます。詳しくは [model-router.md](../archive/model-router.md) を参照してください。

## よくあるつまずき

まず `/check` を実行してください。設定の問題には `Fix:` の修正案が付き、`N references, M problems, K hints` で要約されます。

**`/roster` に専門役割（`reviewer` / `security` / `designer` / `observer` / `translator`）が出ない**
`agent_roster` が無効です。`/flags` で有効にしてください。コマンドとフックは実行時にフラグを評価しますが、組み込みロスターの登録はプラグイン構築時に決まるため、新たに有効にした場合は再起動が必要になることがあります（`/setup apply` はその旨を表示します）。`explore` と `librarian` は常に登録されています。

**`/setup` や `/check` が案内だけを返す**
それぞれ `setup_command` / `health_check` が無効です。案内に従って `/flags` または `experimental.<key>: true` で有効にしてください。`/setup` は生成設定に必要なフラグも一緒に有効化します。

**`/check` が `@small` を `unresolved tier` と報告する**
`orchestration.tiers.small` が未設定か、そのプロバイダで解決できません。`/orchestration` の Configure models ウィザードか設定ファイルで `orchestration.tiers` を設定してください。解決できない場合、その参照は現在のモデルを維持します。

**`/council` が「2件必要」と言う**
`council.models`（未設定なら `fallback`）が2件未満です。`council.models` に2件以上を設定してください。

**`/verify` が `typecheck: skipped` になる**
プロジェクトの `package.json` に `typecheck` スクリプトがありません。無い場合はテストだけを報告します。

**モデルを変えたのに反映されない**
`/orchestration` の Agents で解決済みモデルと解決理由を確認してください。アクティブなプリセットがエージェントの `model` ハードピンより優先されます。`/preset` で一覧を確認し、不要なら `/preset off` にしてください。`model` を書いていない役割は `tier` や親セッションのモデルに従います。

**`/preset <name>` が拒否される**
指定した名前が `presets` にありません。`/preset` で一覧を確認するか、`/orchestration` の Presets セクションで作成してください。

**隔離タスク・エージェントが blocked になる**
`agent_workspaces` は opt-in only です。`OPENCODE_FLAGS=agent_workspaces` か `experimental.agent_workspaces: true` を明示し、`orchestration.scheduler.isolation` またはタスクの `isolation` を設定してください。`/check` が不一致を報告します。

**`reviewer` が shell で止まる**
仕様です。`reviewer` の shell は実行のたびに承認を求めます。読み取り専用のコマンドだけを通してください。

**`fallback` が動かない**
`model_fallback` が無効か、チェーンが空です。`/flags` と `/orchestration` の Overview / Council & Fallback で確認できます。`fallback: null` はチェーンを削除します。

## 関連ドキュメント

- [roster.md](roster.md) — ロスター、定義方法、委譲の作法
- [orchestration.md](orchestration.md) — モデル制御の全体像と設定例
- [task-graph.md](../features/task-graph.md) — タスクグラフ、スケジューラ、検証
- [feature-flags.md](../features/feature-flags.md) — フラグの解決順と一覧
- [model-router.md](../archive/model-router.md) — 廃止したプラグインと移行手順
