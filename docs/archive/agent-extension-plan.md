# エージェント基盤 拡張計画

> **ステータス: 履歴（実装済みの計画）** — W1–W8 はすべて実装済みです。現在のリファレンスは [roster.md](../agent/roster.md)、[orchestration.md](../agent/orchestration.md)、[docs/README.md](../README.md) を参照してください。

長期間かけて進める大規模変更の要件をまとめたものです。個々の設計判断は [roster.md](../agent/roster.md)、[orchestration.md](../agent/orchestration.md)、[implementation-plan.md](implementation-plan.md) を参照してください。

## 目的

oh-my-opencode 系の体験に対して残っている差分を、**測定しながら**埋めます。対象は次の4系統です。

1. 編集の信頼性（アンカー、編集後診断）
2. コード理解（LSP の定義・参照・シンボル）
3. 要求の明確化（`/spec` の検証と実行への導線）
4. 設定と運用（疎通確認の情報量、階層の扱い、計測）

## 方針

- **索引を持たない**。シンボル索引・依存グラフは作らない（`docs/archive/implementation-plan.md:142` の恒久決定を維持）
- **測ってから広げる**。各段階に指標と撤退条件を置く
- **置き換え先行**。新しい挙動を入れてから古い経路を消す
- **既定は experimental**。危険な挙動はフラグで gate し、local/dev で on・リリースで off
- **失敗はツール失敗にしない**。LSP や外部コマンドの不調は「説明」として返し、モデルが代替手段を選べるようにする

## 全体像

| WS | 内容 | 規模 | 依存 | 主なフラグ |
|---|---|---|---|---|
| W1 | LSP サーバープールとモード追加 | XL | — | `lsp_tool` |
| W2 | アンカー v2（複数行・既定・write/patch） | M | — | `hash_anchors` |
| W3 | 編集 → 診断の自動連携 | M | W1, W2 | `lsp_after_edit` |
| W4 | `/spec` v2（検証と `/divide` 導線） | M | — | `spec_command` |
| W5 | `/check --live` v2（時間・コスト・ツール・キャッシュ） | M | — | `health_check` |
| W6 | AST v2（symbols 連携・rewrite 差分・ルール・任意同梱） | L | W1 | `ast_tool` |
| W7 | 役割とモデルの仕上げ（tier 連動プロンプト・監査役・roster 操作） | M | — | `agent_roster`, `presets` |
| W8 | 計測と運用（メトリクス、ドキュメント、リリース） | M | 全て | — |

```
W1 ─┬─> W3
    └─> W6
W2 ──> W3
W4, W5, W7 は独立
W8 は各段階の後に随時
```

---

## W1: LSP サーバープールとモード追加

**目的**: 呼び出しごとの起動をやめ、定義・参照・シンボルを返せるようにする。codemap の実利を索引なしで得る。

**変更**:
- `packages/core/src/tool/lsp/client.ts` — 起動、`Content-Length` フレーミング、`request`/`notify`、`initialize` の capabilities 保存、タイムアウト、破棄
- `packages/core/src/tool/lsp/pool.ts` — ルート＋コマンドをキーにした再利用、アイドル停止、失敗のブラックリスト
- `packages/core/src/tool/lsp/convert.ts` — 1始まり/0始まり、`SymbolKind`、URI↔パス、`LocationLink` の正規化
- `packages/core/src/tool/plugin/lsp.ts` — `mode` 分岐と整形

**モードと上限**:

| mode | 入力 | 上限 |
|---|---|---|
| `diagnostics`（既定） | `path` | — |
| `definition` | `path, line, character` | 20 |
| `references` | `path, line, character` | 50 |
| `hover` | `path, line, character` | 先頭10行 |
| `symbols` | `path` | 200 |
| `workspace-symbols` | `query` | 50 |

**受け入れ条件**:
- 同じルート・コマンドで2回呼んでも起動が1回
- capabilities に無いモードは「対応していません」を返す（失敗にしない）
- タイムアウト・起動失敗・クラッシュで空の結果＋説明
- 60秒無操作で停止し、プロセス終了時に残らない
- `line`/`character` は1始まりで受け取り、内部で変換する

**テスト**: 擬似 LSP サーバー（initialize で能力を返し、各リクエストに応答）を一時ディレクトリに置く。起動回数をファイルに書かせて再利用を検証。応答しないサーバーでタイムアウトと破棄を検証。非対応能力で説明を検証。

**規模**: XL（LSP のプロトコル差分とプロセス管理が本体）

**リスクと対策**:
- サーバーが残る → キーはルート＋コマンドで1つ、アイドル停止、終了時掃除
- 応答の形が実装ごとに違う → `convert.ts` に閉じ込める
- `workspace-symbols` が遅い → 5秒打ち切り、`query` 必須

---

## W2: アンカー v2

**目的**: 誤編集を確実に防ぐ。現状は開始行のみ・既定オフ。

**変更**:
- マッチした**全行**のハッシュを連結して比較（複数行の `oldString`）
- `read` の `anchors` を `hash_anchors` フラグで既定オン
- `write` / `patch` にも `anchor` を追加
- 不一致時に「現在の行ハッシュ」を返し、再読なしで直せるようにする

**受け入れ条件**:
- 途中の行だけ変わった場合も編集が拒否される
- `write` / `patch` で古いアンカーを拒否
- 既定オフのときの出力・挙動が完全に従来どおり

**テスト**: 既存の `tool-edit-anchor.test.ts` を拡張。複数行の途中変更、write/patch、ヒントの文言。

**規模**: M

---

## W3: 編集 → 診断の自動連携

**目的**: 編集した瞬間に壊れていると気づけるようにする。

**変更**:
- `edit` / `write` / `patch` の結果に、対象ファイルの診断を添付
- 起動済みサーバーがあるときだけ添付（待ち最大2秒）。`lsp_after_edit` が有効なら未起動でも起動
- `packages/core/src/tool/plugin/edit.ts:252` の TODO を解消

**受け入れ条件**:
- サーバーが温まっていれば診断が付く
- 冷たい状態では編集が遅くならない
- 診断が空なら何も足さない
- 診断の取得失敗で編集結果が失われない

**テスト**: 擬似サーバーを起動済みにした状態で編集し、診断が付くこと。未起動では付かないこと。`lsp_after_edit` の両方。

**規模**: M

**リスク**: 編集のレイテンシ。待ちを2秒に固定し、間に合わなければ省略する。

---

## W4: `/spec` v2

**目的**: 仕様の質を担保し、実行へつなぐ。

**変更**:
- `/spec done` を追加。`SPEC.md` の存在と5つの見出し（Goal / Non-goals / Requirements / Acceptance / Open questions）を検査し、欠けを指摘
- 合格時に「`/divide` でこの仕様を実行しますか？」を案内
- `/spec from <path>` で既存文書の取り込み
- `SPEC.md` の本文を `/divide` の objective に添える

**受け入れ条件**:
- 見出しの欠けを検出して列挙する
- `SPEC.md` が無い場合に明確に案内する
- 合格時に `/divide` の導線が出る

**テスト**: 見出し検査の純粋関数、`/spec done` の登録と出力。

**規模**: M

---

## W5: `/check --live` v2

**目的**: 疎通確認を判断材料にする。

**変更**:
- 各モデルの応答時間を表示（`ok (1.2s)`）
- コストが分かる場合は1回あたりの概算を表示
- `--probe tools` で実際のツール呼び出し対応を確認（テキストのみの応答は失敗）
- 同一モデルの結果を10分キャッシュ（無駄な課金を防ぐ）
- `/setup apply` の後に1回だけ点検を案内

**受け入れ条件**:
- 応答時間が常に出る
- キャッシュ中はリクエストを送らない
- `--probe tools` の失敗が他に影響しない

**テスト**: `liveReport` の時間・コスト表示、キャッシュのヒット、probe の分岐。

**規模**: M

---

## W6: AST v2

**目的**: 構造検索を「見る」から「地図」と「安全な書き換え」へ。

**変更**:
- `ast --rule` で ast-grep の YAML ルールを受け取る
- `ast --rewrite` は**差分を提示**し、`apply` で確定（直接書かない）
- シンボル一覧は LSP の `symbols` に任せる（`ast` では重複実装しない）
- 任意: `@ast-grep/napi` を依存に追加してバイナリ不要にする（供給網の判断が要る）

**受け入れ条件**:
- rewrite はプレビューなしで適用できない
- ルール検索がパターン検索と同じ形で返る
- ast-grep 未導入でも他機能に影響しない

**テスト**: ルール検索の引数組み立て、rewrite の差分生成、適用の拒否条件。

**規模**: L

**非目標**: 独自のシンボル索引。地図は LSP のシンボルで代替する。

---

## W7: 役割とモデルの仕上げ

**変更**:
- `tier` に応じたプロンプト選択（安いモデルには短い指示、強いモデルには詳細）
- `security`（読み取り専用の監査）を既定ロスターに追加
- `/roster` から `tier` を変更できるようにする（読み取り専用をやめる。config 更新経由）
- `presets` の推奨テンプレートを `/setup` の出力に含める

**受け入れ条件**:
- `tier` の変更が config に書かれ、`/check` で検証できる
- 監査役が `edit` と `shell` を拒否する
- プロンプト選択がモデル系統と `tier` の両方で説明できる

**規模**: M

**リスク**: `/roster` の書き込みは、壊れた config を生みやすい。`/check` を必須の確認とする。

---

## W8: 計測と運用

**目的**: 効果を数字で確認し、撤退できるようにする。

**変更**:
- `bun run metrics` に LSP 関連の指標を追加（呼び出し成功率、冷起動の中央値、編集後診断の付与率）
- 各 WS のフラグを `docs/features/feature-flags.md` に記載
- リリースノート用の要約を `docs/` に追加

**受け入れ条件**:
- 指標が1コマンドで出る
- 撤退条件が doc に書かれている

**規模**: M

---

## 実装順とマイルストーン

| マイルストーン | 含む WS | 完了の目安 |
|---|---|---|
| M1 編集の安心 | W2 → W3（W1 の診断のみ先行） | アンカーと編集後診断が動く |
| M2 コード理解 | W1 の symbols → definition/references → workspace-symbols | 索引なしで移動できる |
| M3 要求と運用 | W4 → W5 → W7 | 仕様から実行、設定の点検 |
| M4 拡張 | W6 → W8 | 書き換えと計測 |

**PR の切り方**: 各 WS を1本。W1 は「client + pool」と「モード追加」で2本に分ける。W3 は W1 の診断に依存するため単独で出す。

## 測定ゲートと撤退条件

| 指標 | 取り方 | 撤退 |
|---|---|---|
| LSP 呼び出し成功率 | ツール metadata | 70% 未満 |
| 冷起動の待ち時間 | 初回所要の中央値 | 3秒超 |
| 編集後診断の付与率 | `edit` の結果 | 50% 未満 |
| grep 空振り率 | `bun run metrics` | 拡張しても変化なし |

いずれかに該当したら、その WS は広げずに止め、理由を doc に残す。

## 非目標（明示）

- **シンボル索引・依存グラフ・影響範囲**（`implementation-plan.md:142` の恒久決定）
- **codemap の独自実装**（LSP のシンボルで代替）
- **tmux/zellij 連携**（TUI 方針）
- **タスク種別によるモデル自動配分**（`agents`/`tier` と二重化。`models` からの `primary` 選択は明示候補内の選択で、自動学習や自動配分はしない）
- **AST の既定置換**（差分確認を必須にする）

## Definition of Done

各 WS について:

1. フラグで gate され、オフで既存挙動が変わらない
2. 単体テストと擬似サーバー/擬似実行ファイルの統合テストがある
3. `bun run check` とパッケージの `typecheck` が通る
4. `docs/` の関連ページが更新されている
5. 測定指標が取れる（W8 以降）
6. 撤退条件を満たした場合の手順が書かれている

## 実装状況

| WS | 内容 | 状態 |
|---|---|---|
| W1 | LSP サーバープールとモード追加 | 実装済み（`diagnostics` / `definition` / `references` / `hover` / `symbols` / `workspace-symbols`） |
| W2 | アンカー v2 | 実装済み（複数行、`write`/`patch`、`hash_anchors`） |
| W3 | 編集 → 診断の自動連携 | 実装済み（`lsp_after_edit`） |
| W4 | `/spec` v2 | 実装済み（`/spec done`、`/spec from`、`/divide` 導線） |
| W5 | `/check --live` v2 | 実装済み（応答時間、キャッシュ、`--probe tools`） |
| W6 | AST v2 | 実装済み（`rule`、`rewrite` プレビュー、`apply`） |
| W7 | 役割とモデルの仕上げ | 実装済み（`security`、tier 連動プロンプト、`/roster` の tier 変更） |
| W7 追加 | 候補モデル選択（`agents.<id>.models` / `selection`） | 実装済み（`primary` は taskwrite 時に候補選択、`ordered` は先頭の利用可能候補、`model` ハードピン優先、taskwrite / `subagent` 検証、スケジューラの preflight と一時失敗フォールバック回転、実行メタデータと計測、プライマリ候補注入、`/setup --candidates`、`/check` の `models[index]` 検証、TUI の roster / task graph 表示） |
| W8 | 計測とドキュメント | 実装済み（LSP の冷起動・呼び出し成否・編集後診断の付与率を `metrics/lsp.jsonl` に記録し、`bun run metrics` が §4 として表示する） |

W8 の計測は、`packages/core/src/metrics/lsp.ts` が JSONL に追記する形です。サーバー起動（成功・失敗と所要ms）、モード呼び出し（成否と所要ms）、編集後診断（付与の有無と件数）を記録し、`cd packages/core && bun run metrics` の §4 に

```
starts: 4 (1 failed); cold start median 200ms, p90 300ms
calls: 2 (1 failed)
edit diagnostics: 1/4 attached (25%)
```

として出ます。書き込み先は `$OPENCODE_METRICS_DIR/lsp.jsonl`、既定は `<data>/opencode/metrics/lsp.jsonl` です。テストは `OPENCODE_TEST_HOME` が設定されていると書き込まないため、実データを汚しません。計測はツールの成否に影響しません（失敗は握りつぶします）。

## 決定事項

1. **`workspace-symbols` は M2 に含める**（`symbols` と同じ段階で入れる）
2. **`lsp_after_edit` は local/dev で既定 on**。ただし診断の添付は「サーバーが起動済み」のときだけで、フラグは未起動時の起動を許可する
3. **`@ast-grep/napi` は依存に追加しない**。`ast` は ast-grep バイナリがある場合のみ動く（供給網を増やさない）
4. **`/roster` からの `tier` 変更を許す**。`config.update` の `agents` パッチ経由で書き込み、`/check` での確認を案内する
5. **LSP サーバーはルートごとに分ける**。worktree 間で共有しない
6. **`ultrawork` / `ulw` は Core の Goal ループを起動する**。先頭キーワードで `orchestration: true` の永続 Goal を作り、objective はキーワードを除いた指示にする。継続は GoalPlugin がアイドル時に reviewer / judge で判定し、`MAX_ROUNDS` / `MAX_STALLS` / 待機上限と `/goal` の停止・再開セマンティクスを共有する。`task-graph` 有効時は、タスクグラフが宣言済みで pending / active が無い場合を除き `done` を `continue` に変換する（blocked / cancelled は妨げない）。`task_scheduler` 有効時はスケジューラのタスク状態を完了判定に使い、スケジューラ状態だけで待機・完了を決められる場合は LLM judge を呼ばずに判定し（judge イベントを `skipped` として記録）、曖昧な場合や空のグラフだけ reviewer にフォールバックする。`task-graph` 無効時は Goal の reviewer ループにフォールバックし、通常プロンプトと明示的な `/goal`・`/divide` は変えない
7. **`task_scheduler` は Core の軽量スケジューラとして実装する**。`task-graph` を持つアクティブな `orchestration: true` Goal だけで動き、セッションごとの永続状態（KV）と最新グラフを統合して依存順に子エージェントを起動する。Core は完了の権威であり、モデル宣言の `done` は Core の検証が `passed` / `skipped` でない限り信頼しない。`orchestration.scheduler`（`max_concurrent` 3、`max_per_provider` 2、`task_timeout_minutes` 10、`max_attempts` 3、`verification` `"task"`、`max_parallel_verifications` 1、`allow_parallel_without_paths` true、`isolation` `"none"`、任意の `workspace_root` / `workspace_ttl_minutes` 60 / `workspace_setup` / `keep_failed_workspaces` true、任意の `max_cost_per_task` / `max_tokens_per_task`）と `orchestration.tasks`（`agent` / `tier` / `model` / `verify`）で設定でき、タスクの `agent` / `profile` / `tier` / `model` / `paths` / `acceptance` / `verify` / `priority` / `isolation` / `merge` フィールドが解決順の先頭になる。優先度順・パス競合の直列化・プロバイダ別同時実行を守り、失敗・中断・タイムアウト・検証失敗・コスト/トークン上限超過・spawn 失敗は分類（`transient` / `verification` / `timeout` / `execution` / `spawn` / `unknown`）して `max_attempts` まで再試行し、その後は理由付きで blocked にする。検証は `off` / `typecheck` / `task` / `integration` を選べ、`integration` は全タスク確定後の Goal 単位の統合検証として記録・失敗時は Goal を起こす。子は標準 subagent 経路を使い、共有タスクは親セッションの場所で動く。タスクに `isolation`（`share` / `worktree` / `jj` / `auto`）を指定するか `orchestration.scheduler.isolation` を `none` 以外にすると、`agent_workspaces`（opt-in）を条件にタスクごとの git worktree / jj workspace で隔離し、`merge`（既定 `manual`、`auto` あり）で統合する
8. **JSON 設定の支援とスキーマを生成物として持つ**。`https://opencode.ai/config.json` の `$schema` とローカル生成物 `packages/schema/schema/config.json` を用意し、`bun run config:schema` / `config:schema:check` で再生成・検証する。JSONC のコメントと末尾カンマを許容し、`orchestration` の未知キーは無視しつつ camelCase / kebab-case の誤りに正規の snake_case 名を提案する。`/setup` のプレビュー JSON はコピー可能で、`orchestration` ブロックと既定プロファイル（`research` / `implement` / `review` / `docs`）を含め、`/check` は `orchestration.tasks.<name>.model` / `.tier` も点検する
9. **スケジューラの計測を JSONL に追加する**。タスクのライフサイクル（開始・完了・失敗・再試行・blocked・cancelled）、検証（モード別の成否）、judge の呼び出し/スキップ、spawn の成否、所要時間・トークン・コストを記録し、`cd packages/core && bun run metrics` の `=== 5. Scheduler ===` と `--scheduler <path>` で表示する。`OPENCODE_TEST_HOME` では書き込まず、`OPENCODE_METRICS_DIR` で保存先を上書きできる
10. **タスクワークスペース隔離を実装する**。`TaskWorkspace`（`packages/core/src/session/task-workspace.ts`）が git worktree / jj workspace の検出・作成・準備・確定・統合・削除を担い、`packages/core/src/plugin/scheduler.ts` がタスクの `isolation` / `merge` とスケジューラ既定値（`isolation` `"none"` / `"auto"` / `"worktree"` / `"jj"`、`workspace_root`、`workspace_ttl_minutes`、`workspace_setup`、`keep_failed_workspaces`）を解決して統合する。共有以外の隔離は `agent_workspaces` フラグが opt-in で必要で、無効なまま隔離が要求されたタスクは共有ツリーへフォールバックせず理由付きで blocked になる。`auto` は jj（colocated を含む）を `jj-workspace`、Git を `git-worktree` として検出し、対応しない VCS や非リポジトリは事前検査エラーにする。`merge` の既定は `manual` で、検証後は `verified` のまま親へ一度だけ通知し、次の tick で Git の ancestor / jj の `::@` による `isIntegrated` 判定を経て `done` にする。`merge: "auto"` はローカルでマージ / リベースし、対象が dirty なら `target-dirty` で待機、競合は対象を戻して `conflict` / `conflictFiles` を記録して blocked にしワークスペースを保持する。ワークスペースは TTL と所有権のある孤児だけの掃除で管理し、TUI は `opencode.scheduler` RPC（`get` / `changed`）から状態を取得して Task graph 詳細ペインに表示する。計測には `workspace` イベントを追加する。これにより旧計画の C1–C3（ワークスペース実行、子セッション連携、並列ワークスペース）は実装済みとなる
11. **候補モデル選択（`agents.<id>.models` / `selection`）を追加する**。モデルの候補は最大16件・各参照256文字までで、`selection` は `"ordered"` / `"primary"`（省略時は `ordered`）。`primary` ではプライマリセッションエージェント（通常は `build`、Plan モードでは `plan`）が taskwrite 時に候補から選び、追加の LLM 呼び出しは行わない。`model` を省略した場合は `ordered` と同じく先頭の利用可能候補へフォールバックする。`ordered` では Core が設定順の先頭利用可能候補を選ぶ。エージェントの `model` はハードピンとして `models` より優先し、正規化時に競合診断を出して `models` を無視する。`taskwrite` / `subagent` は候補外の明示 `model` を許可候補一覧付きで拒否する。スケジューラはモデル解決の preflight 失敗を決定的に blocked にし（`maxAttempts: 0`）、一時的失敗は候補を回転してからグローバル `fallback` へフォールバックし、検証失敗は同じモデル・ワークスペースで再試行する。実行選択のメタデータ（`selection` / `modelReason` / `fallbackFrom` / `profile`）を保存して計測に出す。プライマリへの候補注入は最大10エージェント・各行8参照に制限し、`/setup --candidates` は候補リストを生成、`/check` は `agents.<id>.models[index]` を点検し、TUI の roster / task graph は候補と選択メタデータを表示する

## 残る未決事項

- なし（上記で確定）

## 既知の制約

- `task_scheduler` の共有タスクは従来どおり親セッションと同じ場所で動き、タスクごとの git worktree / jj workspace 隔離は `task_scheduler` + `agent_workspaces`（opt-in only、明示有効化が必要）で利用できる。隔離はローカル VCS のみで fetch / push / リモート同期は行わず、Git LFS やサブモジュールの特別扱い、Mercurial はタスクワークスペースでは非対応（今後も対応しない恒久的な非目標）で、既存の VCS ドック / Core の VCS プロバイダの Mercurial 対応は変更しない（基盤 VCS の挙動に従う）。jj colocated リポジトリでは対象 `@` に差分があれば target-dirty 扱い、未対応 VCS や非リポジトリは事前検査エラーで blocked になる。`merge` の既定は `manual` で、`isIntegrated` による検出まで Goal の完了判定は待つ。`workspace_setup` は最大8コマンド・各500文字・1コマンド120秒。同時実行数・プロバイダ別上限・タイムアウト・最大試行・検証モード・検証並列度・パス未宣言時の並列可否・隔離設定・任意のコスト/トークン上限は `orchestration.scheduler`、実行プロファイルは `orchestration.tasks` で設定できる。`tick` の依存はテストから注入する
- 統合検証は Goal 単位で全タスク確定後に実行され、失敗しても個別タスクの再試行には還元されず Goal を起こすだけ（失敗後は passed / skipped になるまで次の tick で再実行され得る）。失敗したタスクを再実行すると統合検証の記録をクリアする
- タスクの一時的失敗（transient）のフォールバックは、候補設定のあるエージェントでは候補を順に回転し、尽きた場合や候補のないエージェントでは `fallback` チェーンを使う。いずれも `model_fallback` フラグでは gate されない（セッションの昇格チェーンとの差分）
- `max_parallel_verifications` はプロセス内セマフォで、複数プロセス間の調整はしない
- スケジューラの起動時復旧は KV の保存状態を1回のスキャンで読むためページング上限がある。結合はユニット・tick / プラグイン・TUI テストで検証しており、`TaskWorkspace` のテストは実際の一時 Git / jj リポジトリを使い、TUI テストは fixture の状態で表示を検証するが、実際の subagent を動かすライブ外部サンドボックス E2E はまだない
- ultrawork の検証・証拠は reviewer のプロンプトと継続の契約で確認を促しており、`/verify` メッセージを必須にするハードゲートではない。`task_scheduler` が有効なときだけ、Core が設定検証モードに従って検証を自動実行してタスクへ記録する（`verify_command` 無効時は `skipped`）
- 複数タスクをまたぐ本格的な分散スケジューラやリモート VCS 同期はまだ持たず、タスク別ワークスペースはローカル VCS に限定される。通常の並列委譲はモデルの判断と subagent / task graph に任せる
- 候補モデル選択の `primary` は taskwrite 時の選択で、ディスパッチ時の追加 LLM 選択やモデル品質の自動学習はしない。`selection` を省略した場合は `ordered` として扱い、プライマリが `model` を書かなければ先頭の利用可能候補になる。候補は最大16件・各256文字、`modelReason` は最大500文字、プライマリへの候補注入は最大10エージェント・各行8参照に制限する。Task graph は最新実行の選択メタデータのみを表示し選択履歴は保持しない。`/roster` の候補表示は設定ドキュメントの `agents` を読み、設定エントリを持たないプログラム的エージェントはサーバーが実行時フィールドを投影するまで候補を表示しないことがある
