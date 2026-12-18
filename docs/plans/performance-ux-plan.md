# 性能・UI/UX 最適化計画

> **ステータス: 実装完了（2026-12-18、タスク T1〜T27）** — 実装内容と補足は末尾の「実装状況」を参照してください。調査は `packages/core`・`packages/ai`・`packages/cli`・`packages/plugin`・`packages/tui` の読み取りで行い、`packages/core/src/metrics/scheduler.ts` とテストの既存の未コミット変更には触れていません。

メモリ消費・実行速度・プロンプト効率・プロバイダキャッシュヒット率・軽量性（起動とバイナリ）を極限まで高め、同時に TUI の使いやすさとバグ修正をまとめて扱う。新しい振る舞いは [docs/README.md](../README.md) の方針どおり experimental から始め、バグ修正・計測・既存挙動と同じ結果になる最適化はフラグ不要とする。

## 1. 結論

すでに良い設計があるため、それを壊さず伸ばす。

- **既に優れている点**: 指示文はセッション開始時に凍結し差分をメッセージ化（`session/instruction-state.ts`）、コンパクションは 60k 手前で背景要約を先回りしキャッシュ済みプレフィックスを再利用（`session/compaction.ts:347-426`）、画像バウンディングはキャッシュ境界を段階的に保つ（`session/model-request.ts:296-324`）、effort / ツール更新はネイティブマーカー（`ai/src/tool-updates.ts`, `effort-updates.ts`）、モデルスナップショットは `WeakMap` メモ化（`core/src/model.ts:180-267`）、プロバイダは約 100 個を遅延 import（`core/src/provider.ts:31-194`）。
- **最大の改善余地**: キャッシュ可能プレフィックスの不安定さ（ツール条件付きシステム文・ツール順序・遅延ツール）、履歴読込の N+1 と毎ステップ全再構築、ステップごとのフル git スナップショット 2 回、起動時の同期スキャン、購読者ごとの無制限キュー、TUI の全行描画。
- **UI/UX 最大の改善余地**: ヘルプがほぼ空、未割り当ての主要キー、握りつぶされるエラー、権限の `esc` が即 reject、未翻訳文字列、上流を指すクラッシュ報告先。

## 2. 調査で判明した問題とバグ

### 2.1 キャッシュヒット率

| 問題 | 場所 |
| --- | --- |
| ツール有無でシステムプロンプト本文が変わる（`shell`/`write`/`edit` のガイダンス）。ツール追加・削除でプレフィックスが無効化 | `core/src/session/system-prompt.ts:11-27` |
| ツール定義の順序が登録順・`Map` 順に依存。非同期の MCP/プラグイン登録で既存順が変わり得る | `core/src/session/model-request.ts:344-424`, `core/src/provider.ts` |
| ネイティブ更新非対応ルートでは遅延ツールが上位のツール定義を書き換える | `ai/src/tool-updates.ts:57-108` |
| `prompt_trim` が 50% / 80% で古いツール結果を段階的に書き換え、キャッシュを前方まで破壊 | `session/model-request.ts:68-75,150-176` |
| 既定 AUTO ポリシーが 4 ブレークポイントを全部使う（最終ツール・system 先頭・system 末尾・末尾メッセージ）。手動ヒントと競合 | `ai/src/cache-policy.ts:28-42,217-229` |
| エージェント切替で `agent.system` がある場合に system パート1が変わる | `session/model-request.ts:178-208` |

### 2.2 プロンプト効率

| 問題 | 場所 |
| --- | --- |
| トークン推定が固定 4 文字/トークン。コード・JSON・CJK を過小評価し、`ESTIMATE_ERROR`（15%）が `due()` とトリム判定に未適用 | `core/src/util/token.ts:3-5`, `session/compaction.ts:466-475,1181-1205` |
| 毎ステップ・リトライごとに `estimatePrompt` が全履歴のトランスクリプト再構築と画像再バウンドを実行 | `session/compaction.ts:1181-1205`, `runner/llm.ts:260` |
| 毎リクエストで全ツール入力スキーマを `JSON.parse(JSON.stringify(...))` でディープコピー（フックなしでも） | `session/model-request.ts:358-362` |
| 要約テンプレートが約 1.1〜1.5k トークン、既定 `keep=15k`。`SUMMARY_OUTPUT_FLOOR=32k` | `session/compaction.ts:131-248,273-275` |
| ツール出力の切り詰めがモデル窓に連動した予算ではなく、同一ファイル再読込の重複もそのまま履歴に残る | `runner/step.ts:155`, `tool/` |

### 2.3 実行速度・メモリ

| 問題 | 場所 |
| --- | --- |
| ステップ前後でフル git ツリーキャプチャ 2 回＋差分。大規模リポジトリで高コスト | `core/src/snapshot.ts:145-160`, `runner/step.ts:82,297-306` |
| 履歴の `withParts` は `DatabaseBatch.batches(ids, 1)` で 100 件バッチ済み（第1バッチ調査で判明。引数はアイテムあたりのパラメータ数でバッチサイズではない）。ただしフォークの部品取得は 1×1 だった（第1バッチで修正済み） | `session/history.ts:103`, `session/projector.ts:278` |
| 履歴全体を毎回 SQLite から読み、`Schema.decodeUnknownEffect` を `concurrency: 1` で逐次デコード。プロジェクションキャッシュなし（並列デコードは第1バッチで実装済み） | `session/history.ts:193-239`, `store.ts:206` |
| 毎ステップ全履歴の再読込・再デコード。`nextRequest` は全メッセージ配列を毎ステップコピー、`collect` は全ステップ保持 | `session/runner/step.ts`, `ai/src/loop.ts:71-84,135-215` |
| 購読者ごとに `PubSub.unbounded` を作成し背圧なし。遅い SSE/TUI 購読者がイベントを無制限に蓄積 | `core/src/bus.ts:219,760-766` |
| durable イベントが 1 件 1 トランザクション（シーケンス SELECT＋プロジェクタ＋upsert＋INSERT） | `core/src/bus.ts:304-462` |
| テキスト/推論デルタを 100ms ごとに durable イベント化。断片配列と結合文字列を二重保持 | `runner/publish-llm-event.ts:107,198-220` |
| プロジェクションごとに Config 参照、`getAgent`/`getModel`/`getLocation` の個別 SELECT、使用量更新後の再 SELECT | `session/projector.ts:91-120,328-332,353-400` |
| プロバイダパッケージキャッシュに eviction なし | `core/src/provider.ts:30` |

### 2.4 起動・軽量性

| 問題 | 場所 |
| --- | --- |
| `ensurePluginRuntime()` が毎 CLI 起動で `Bun.Glob("**/*").scanSync` と全ファイルの `Bun.resolveSync` を実行 | `cli/src/index.ts:35`, `plugin/src/runtime-modules.ts:41,61` |
| 全コマンドで `node:inspector` を読む CPU プロファイル、`Heap.listen`、`ShutdownDeadline`、`Updater.layer`、`Observability.layer`、`Config.layer` を eager 構築 | `cli/src/index.ts:114-172`, `cli/src/cpu-profile.ts:5` |
| ネイティブランチャが毎回 AVX2 / musl 判定（`/proc/cpuinfo`・`ldd`・`sysctl`）を実行 | `cli/bin/opencode.cjs:44-109` |
| バイナリのサイズ・起動時間・RSS の予算計測なし | `cli/script/build.ts` |

### 2.5 UI/UX とバグ

| 種別 | 問題 | 場所 |
| --- | --- | --- |
| バグ | クラッシュ画面の報告先が上流 `anomalyco/opencode` のまま | `tui/src/component/error-component.tsx:227` |
| バグ | mini 権限フッターが送信失敗を握りつぶしリセットのみ | `tui/src/mini/footer.permission.tsx:209-223` |
| バグ | task graph のプラグイン未導入/失敗・同期失敗を無言の空表示にする | `tui/src/context/task-graph.tsx:96,108,144,261-282` |
| バグ | 使用量同期・セッション検索失敗を握りつぶし劣化表示 | `tui/src/component/usage.tsx:47-48`, `dialog-session-list.tsx:80-85` |
| バグ | ダッシュボードのエラー欄が `String(error())` の生文字列 | `tui/src/component/dashboard.tsx:534-538` |
| バグ | i18n 欠落時に英語へ黙ってフォールバックし、直書き英語も残る | `tui/src/i18n/index.tsx:1513-1515`, `find-view.tsx:91`, `usage.tsx:105`, `dialog-help.tsx`, `permission.tsx:286-309` |
| UX | ヘルプが「ctrl+p を押せ」の一文のみ | `tui/src/ui/dialog-help.tsx:35-37` |
| UX | `help.show` / `theme.switch` / メッセージ移動 / `session.copy` / `thinking` 切替などが未バインド | `tui/src/config/keybind.ts` |
| UX | 権限で `esc` が即 reject に割り当てられ、拒否とキャンセル/戻るの区別がない。保留件数も見えない | `session/permission.tsx:243`, `session/index.tsx:210-224` |
| UX | シェルモードの `esc` が中断とモード終了を兼ねる TODO。添付 3 枚超の `+N` 表示なし | `component/prompt/index.tsx:541,432` |
| UX | コンポーザーの実行中タブ件数がコンポーザーを開くまで見えない | `session/composer/tabs.ts`, `composer/index.tsx:118-137` |
| UX | フォーカストラップ/復元が `app.tsx`・`session/index.tsx`・`find-view.tsx` 等に分散 | `tui/src/app.tsx:285,1543` ほか |
| UX | 埋め込みターミナルのマウス/フォーカス合成に TODO | `component/terminal-pane.tsx:275` |

### 2.6 TUI 描画性能

| 問題 | 場所 |
| --- | --- |
| 長いトランスクリプトで全 `Map` を再構築 | `routes/session/rows.ts:450`, `message-navigation.ts:27` |
| グループ更新のたびに全パーツを再帰走査（O(全件)） | `routes/session/grouping/session.ts:163-183` |
| 単一 `<scrollbox>` に全行を描画（仮想化なし） | `routes/session/index.tsx:1676-1726` |

## 3. フェーズ 0 — 計測基盤

「完璧」にするには回帰検出が必須。最初に以下を用意する。

- **ベンチマーク**: (1) `--version` / `serve` 起動時間、(2) 1000 メッセージ相当セッションの RSS と CPU、(3) ステップあたりのプロンプトトークン・cache read/write・DB ステートメント数・スナップショット時間、(4) TUI 更新フレーム時間と入力→表示遅延。
- **メトリクス**: 既存の `packages/core/src/metrics/` パターンに合わせ、ステップ単位で `cache.read / cache.write / uncached input / estimate 誤差 / DB クエリ数 / step latency` を構造化記録する（`scheduler.ts` の既存変更と重複しないこと）。
- **UX チェックリスト**: 長セッション操作、エラー表示、権限、ヘルプ、狭幅ターミナルを TUI storybook のストーリーで再現可能にする。

## 4. フェーズ 1 — クイックウィン（性能・UX・バグ修正）

低リスクで体感に直結する項目。

### 4.1 起動・軽量性

1. プラグインランタイムの specifier 探索をビルド時生成マニフェストの読込に置換し、毎 CLI 起動の `scanSync` を削除（`plugin/src/runtime-modules.ts`）。
2. `CpuProfile`・`Heap`・`ShutdownDeadline`・`Updater`・`Observability` を実行コマンド/環境変数に応じて遅延初期化。`--help`/`--version` を軽量化。
3. ネイティブランチャの CPU/libc 判定結果をキャッシュ（`cli/bin/opencode.cjs`）。

### 4.2 永続化・実行

4. `SessionHistory.withParts` とプロジェクションのフォーク部品取得を 100〜500 件バッチへ。`Effect.forEach` の逐次デコードを並列化。
5. スナップショット前後 2 回のキャプチャを再利用（前ステップ終了時のキャプチャが次ステップ開始と同一なら省略）。保持期間/GC 方針も定める。
6. `estimatePrompt` の結果を最終メッセージ seq＋測定アンカーでキャッシュし、ステップ/リトライごとの再走査を廃止。
7. ツールスキーマのディープコピーを、フック未登録時は共有・変更時のみコピーオンライトに。
8. プロジェクションの Config 参照をバッチ先頭で解決し、`getAgent`/`getModel`/`getLocation` を束ねる。使用量更新は `RETURNING` で再 SELECT を削除。

### 4.3 TUI 性能・UX

9. `rows` / `message-navigation` の `Map` をメッセージ配列の同一性キーでメモ化し、グループ走査を差分更新に。
10. クラッシュ報告先をフォークの案内先へ修正（`error-component.tsx:227`）。
11. mini 権限フッターの送信失敗をトースト表示。
12. task graph・使用量・セッション検索の握りつぶしエラーを「機能無効/更新失敗＋再試行」のバナーに。ダッシュボードの生エラー表示を整形。
13. i18n の直書き英語を `t()` に包み、欠落キーを検出する開発チェックを追加（黙って英語へ落とさない）。

## 5. フェーズ 2 — キャッシュ・プロンプト効率と操作 UX

### 5.1 キャッシュヒット率

1. ツール条件付きガイダンスをキャッシュ可能プレフィックスから分離（固定文またはツール説明側へ）。エージェント切替時の `agent.system` 変動も差分メッセージ寄りに検討。
2. ツール定義を名前順に決定的にソートし、MCP/プラグインの遅延登録で既存順を変えない。ネイティブ更新非対応ルートでも上位定義を書き換えず `Message.tools` マーカー優先。
3. 4 ブレークポイント予算の配分を実測で決定（手動ヒントとの優先、system 2 分割の要否）。
4. `prompt_trim` を単調・単一パス化し、キャッシュ前方を破壊しない削減に変更。実測 cache read/write 比率で効果を検証。
5. キャッシュヒット率のステップ別メトリクスを表示・分析可能にする。

### 5.2 プロンプト効率

6. トークン推定をコード・JSON・CJK 対応に補正し、`ESTIMATE_ERROR` マージンを `due()` とトリム判定へ適用。
7. ツール出力の切り詰めをモデル窓連動の予算にし、同一ファイル再読込の「前回から不変」要約や長い出力の要約保持を検討（experimental フラグ）。
8. 要約テンプレートと `keep` を設定可能にし、小窓モデル向けの既定を用意。

### 5.3 操作 UX

9. `dialog-help` を `Keymap.useShortcuts()` ベースの検索可能なキー一覧にし、`?` を割り当てる。
10. 未割り当ての主要操作（メッセージ移動、コピー、thinking 切替、設定、テーマ、diff）に既定キーを設定し、コマンドパレットに現在のバインドを表示。
11. 権限プロンプトに保留件数バッジを追加し、`esc` の reject とキャンセル/戻るを分離。mini 表示でも選択ヒントを出す。
12. プロンプトに通常/シェルモードとキュー/ステア状態を表示し、添付の `+N more` を出す。シェルモード `esc` の TODO を解消。
13. モデルピッカーにコスト/コンテキスト/能力情報を整理。コンポーザーの実行中タブ件数をフッターへ表示。
14. task graph / dashboard / VCS dock の読込・空・機能無効・失敗の状態パターンを統一。

## 6. フェーズ 3 — メモリ・長時間セッション・アクセシビリティ

1. `bus.ts` の購読を境界付きキュー＋デルタ合流/間引きへ（遅い購読者の無制限蓄積防止）。
2. セッション履歴に seq キーの増分プロジェクションキャッシュを導入（破棄可能・上限付き）。blob は必要時のみ水和し保持しない。
3. LLM ループのメッセージ配列コピーを構造共有に、不要ステップを解放。プロバイダパッケージキャッシュに eviction。
4. 配信中デルタは揮発チャネル、最終テキストは `Text.Ended` で永続化する案を検討（クラッシュ復元粒度と引き換えに durable トランザクションを削減。要合意）。
5. TUI の長文描画を可視行ウィンドウ化し、トークンデルタ更新をフレーム単位で合流。
6. ダイアログ/パレットのフォーカストラップとクローズ後復元を統一（背景処理がフォーカスを奪わない既存パターンを規範化）。狭幅ターミナル・RTL・埋め込みターミナルの TODO を解消。
7. オンボーディングと設定発見性（実験フラグ画面への導線）を確認・補強。

## 7. フェーズ 4 — 予算と回帰防止

- バイナリサイズ・起動時間・ベースライン RSS・ステップあたりトークン/クエリ数の CI 予算を設定し、閾値超過で失敗。
- i18n 欠落、キーバインド衝突、TUI 操作の回帰をチェック。TUI storybook に主要ストーリーを追加。
- 新挙動は `packages/schema/src/config/flag.ts`（core）または `packages/tui/src/config/index.tsx`（TUI ローカル）の experimental フラグで gate し、安定後にフラグと参照を削除して卒業する。

## 8. 実装順序と制約

- 進める順: **フェーズ 0 → 1 → 2 → 3 → 4**。各フェーズの性能項目と UX/バグ修正は並行してよいが、計測基盤（フェーズ 0）を先に置く。
- 既存方針を守る: コードインテリジェンス層の追加、独自クラウド依存、上流との差分を広げる大規模改名はしない（[docs/README.md](../README.md) の非目標）。スコープはメモリ・速度・プロンプト・キャッシュ・軽量性・TUI の使いやすさに限定する。
- 公開 Protocol / Server `HttpApi` を変える場合は `packages/client` から `bun run generate` を実行する。
- 変更後は該当パッケージで `bun typecheck`、全体は `bun run check` で検証する。

## 9. 受け入れ条件（概略）

- 計測: フェーズ 0 のベンチとメトリクスが CI で再現可能に動く。
- 起動: `--version` / `--help` がプラグイン探索・inspector 初期化を行わない。計測値がベースラインより改善。
- 永続化: 長いセッションの履歴読込で `IN` クエリがバッチ化され、クエリ数がメッセージ数に比例しない。
- キャッシュ: 同一セッション中に無関係なツール追加やステップ進行でキャッシュ可能プレフィックスが不変であることをテストで担保。cache read 比率の改善を記録。
- プロンプト: 推定誤差メトリクスが `due()`/トリム判断に反映されている。
- メモリ: 遅い購読者を模擬してもメモリが増え続けない。長時間セッションで TUI フレーム時間が予算内。
- バグ: 2.5 の各バグに対する回帰テスト（URL・エラー表示・i18n・権限キー）。
- UX: ヘルプから全主要コマンドを検索・確認でき、未翻訳の直書き文字列がチェックで検出される。

## 11. 実装状況（2026-12-18、タスク T1〜T20）

| タスク | 内容 | 検証 |
| --- | --- | --- |
| T1 | CLI ショート起動の遅延初期化とランチャーの CPU/libc 判定キャッシュ | `cli` テスト 12 件、typecheck 通過 |
| T2 | プラグインランタイム探索のディスクキャッシュ（ディレクトリ stat 検証付き） | `plugin` テスト 18 件、typecheck 通過 |
| T3 | セッション履歴デコードの並列化と 100 件バッチ境界テスト | `core` 関連テスト 54 件、typecheck 通過 |
| T4 | プロジェクションの Config/メタデータ 1 回解決、使用量更新 `RETURNING` 化、フォーク部品一括取得 | `core` 関連テスト 78 件、`typecheck:tsc` 通過 |
| T5 | TUI セッション表示のメッセージインデックスメモ化とグループ参照の増分化 | `tui` 関連テスト 63 件＋52 件、typecheck 通過 |
| T6 | TUI のエラー可視化・復旧導線・i18n 修正、クラッシュ報告先フォーク化、握りつぶし解消 | `tui` テスト一式、typecheck 通過 |
| T7 | 性能計測ハーネス（履歴読込のレイテンシ/クエリ数、起動時間/RSS） | 両スクリプト実行確認（履歴 200 件で 4 クエリ） |
| T8 | ステップのスナップショット再利用（キャプチャ前の有効性フィンガープリント検証） | `snapshot` 14 パス＋1 スキップ、step/runner 298 パス |
| T9 | トークン推定のコード/JSON/CJK 対応、マージン適用、`estimatePrompt` の LRU キャッシュ | `token`/`compaction` 60 パス、runner 362 パス |
| T10 | ツール有無で不変なシステムプロンプト、ツール名順ソート、スキーマのコピーオンライト化 | `model-request` 系 30 パス、typecheck 通過 |
| T11 | セッション履歴の増分プロジェクションキャッシュ（検証付き LRU） | 履歴キャッシュ/ストア 82 パス、typecheck 通過 |
| T12 | 購読者ごとの `PubSub.sliding` 境界化とデルタ溢れ時の最終値保証 | bus 関連 66 パス、server event-feed 8 パス |
| T13 | LLM ループの割り当て削減とプロバイダパッケージ LRU(32) 境界化 | `ai` loop 27 パス、`core` provider 6 パス |
| T14 | TUI ヘルプの検索可能キーバインド一覧、既定キー追加、パレットのバインド表示、プロンプトのモード/キュー状態表示 | `tui` 関連 64 パス、typecheck 通過 |
| T15 | ツール結果トリムの単調チャンク前進化、キャッシュブレークポイントを system 末尾1点へ最適化 | `core` trim/model-request 29 パス、`ai` cache/provider 154 パス |
| T16 | ツール出力切り詰めのモデル窓連動予算（8k〜1M で線形・明示設定優先・既定フォールバック） | `tool-output`/`session-step` 33 パス、typecheck 通過 |
| T17 | 権限プロンプトの拒否/キャンセル分離・保留件数・compact ヒント、モデルピッカーのコスト/窓/能力表示、i18n 追加 | `tui` 関連 64 パス、typecheck 通過 |
| T18 | トランスクリプトのオンデマンド重み計算窓化、デルタイベントの 16ms 合流、ダイアログのフォーカストラップ/復元 | `tui` 関連 54 パス、`client` 49 パス、typecheck 通過 |
| T19 | 配信デルタのバッチ文字列化・バスルーティングの遅延割り当て（deltas は既に ephemeral と確認） | bus/tool-events 94 パス、replay/projector 313 パス、server 8 パス |
| T20 | 性能回帰予算チェッカー（ベースライン比較・許容差・SQL 文数上限）と単体テスト | `script` 9 パス、`bun script/perf-budget.ts` PASS |
| T21 | 実行時プロンプトキャッシュメトリクス（ステップ別 cache read/write・ヒット率・推定誤差・レイテンシ、リングバッファ/LRU 上限、JSONL 出力） | `metrics-prompt-cache`/usage/step 22 パス、runner 292 パス |
| T22 | 同一ファイル再読込の要約（`read_dedup` experimental フラグ、同一ステップ・同一内容ハッシュ限定、編集/別ステップ/メディアは全文） | `core` tool-read/flag 114 パス、`schema` 18 パス |
| T23 | 遅延ツール更新のネイティブ `Message.tools` マーカー（`native_tool_updates` experimental フラグ、初回宣言を固定、非対応ルートは従来フォールバック） | `core` 40 パス（router PASS）、`ai` 72 パス |
| T24 | 埋め込みターミナルの枠クリックでフォーカス統一（TODO 解消）、狭幅ターミナルのタブツールチップ/ダイアログ選択/詳細幅のクランプ、RTL 監査（TUI に RTL 基盤なしを確認） | `tui` 関連 103 パス、typecheck 通過 |
| T25 | ホームの Quick setup ヒント、設定/パレットへの Connect provider・Keybindings 導線、実験フラグ説明の i18n | `tui` 関連 16 パス、typecheck 通過 |
| T26 | TUI storybook 3 ストーリー（`help-browser` / `prompt-status` / `permission-queue`、StoryFooter キー操作・リセット付き、index 登録） | storybook 登録テスト 1 パス、typecheck 通過 |
| T27 | i18n 完全性チェック（静的 `t()` キー全走査・新規欠落検出）とキーバインド衝突回帰テスト | 新規回帰テスト 3 ファイル 8 パス（i18n 774 キー、意図的重複 9 件を allowlist） |

### 補足・残課題

- RTL は OpenTUI/TUI 基盤に direction/unicode-bidi 相当の機能が存在しないため、フレームワーク導入は行わず実態を記録。狭幅対応とターミナルフォーカス TODO は T24 で修正済み。
- T11（履歴増分キャッシュ）のルーター独立検証 FAIL は、同一作業ツリーに他タスク（T10 の `model-request.ts` 等）の変更が同居していたためのスコープ判定であり、`packages/core` の履歴キャッシュ・ストア関連テスト 82 件は通過している。
- T21 の常時メトリクスは内部 core API + JSONL 出力（プロトコル端点は追加せず）。`read_dedup` と `native_tool_updates` は experimental フラグで gate している。

## 12. 未確認事項（実装時に確認）

- ツールレジストリ / `context.select` のツール順序がステップ間で安定か（フェーズ 2 の前提）。
- `tool/plugin/read.ts` 周辺の AGENTS.md 注入実装の詳細（プロンプトコスト評価のため）。
- TUI の未読箇所: `component/prompt/index.tsx` の 700 行以降（キュー/ステア表示・補完ポップアップ）、`dialog-model.tsx`、`vcs-view.tsx`、`dialog-error-details.tsx`、`theme-error-toast.tsx`、`ui/dialog-select.tsx`、`routes/session/index.tsx` の 846〜1810 行（メッセージ操作・エラー/リトライ・フォーカス）。

## 13. upstream opencode v2.6.1 統合とマージ後最適化（2026-12-18）

### マージ・統合（T28〜T32）

- upstream `v2.6.1`（`a16cfc2336b4`）を experimental の `0db8ca5f0ead` にマージ。フォークが意図的に削除した 33 パス（desktop/web/nix/旧 CI など）は削除を維持。
- 残る 128 ファイルの衝突を core/ai/server、schema/protocol/client/cli/cli-rs/root、TUI/plugin/docs の 3 グループに分けて解消。ルート設定（`package.json` は version 2.6.1・テーマ名維持、`.oxlintrc.json`、`script/lint-changed.ts`、`turbo.json`、`.github/*`、`bun.lock`）も統合。
- 生成物は `bun install` → `packages/protocol bun run generate` → `packages/client bun run generate` で再生成。
- マージで失われたフォーク機能・最適化を復旧: `provider.ts` の LRU キャッシュ、`generate.ts` の `toolCall` API、`history.ts` の記録処理、`metadata.tsx` の speed 表示、TUI storybook 登録、`read_dedup` / `native_tool_updates` フラグ。`publish-llm-event.ts` は upstream の `publish-stream-event.ts` に移植。
- 検証: `bun run check` 35/35 パッケージ成功、衝突マーカー残存なし。

### マージ後最適化（T33〜T34）

- core/ai/server（T33）:
  - `session/model-request.ts`: 登録フックがない場合の fast path（コピーオンライト Proxy・ツールマップ・フック呼び出しを省略）、`trim: true` 時のみ `estimateMessages`、メタデータ除去の配列同一性保持、`execute` ツール無し時の `full_codemode` 参照回避。
  - `session/tool-declarations.ts`: ツールエントリの浅い参照比較 fast path と Map/Set による O(n²) 走査解消（未変更ツール計画の Proxy trap 0 回をテスト）。
  - `bus.ts`: 通常イベントのルーティング lookup 省略 fast path。
  - `provider.ts`: 正規化済み specifier の直接参照で重複正規化を回避。
- CLI/TUI/plugin（T34）:
  - `packages/cli/src/services/updater-methods.ts` を分離し、ショート起動時に updater/config/NPM のモジュールグラフを読み込まない。`framework/runtime.ts` の型専用 import 化。
  - TUI storybook を `OPENCODE_STORY` 設定時のみ動的 import に変更し通常起動グラフから除外。マージで欠落した 4 ストーリー登録を復旧。
  - `packages/plugin/src/host.ts`: 名前付きパッケージ解決時の不要な `package.json` 読込を回避。
  - 計測: `bench-startup.ts` の warm median 603ms / cold 812ms / peak RSS 101.5MB（初期計測 warm 1657ms / cold 1582ms / RSS 106.7MB、同一マシン・ノイズ含む）。

### 最終検証（T35）

- `bun run check`: lint + typecheck 全 35 パッケージ成功。
- マージ後に更新したテスト: AI `cache-policy` の system ブレークポイント期待を単一マーカー（1）へ、server flag の override 期待値、コア compaction の推定値（+23）、optimize の Kimi `moonshot` 判定、TUI の新規 5 i18n キーを修正。
- 回帰テスト: core 主要 19 ファイル 81 パス、ai loop/cache/tool-update 系 51 パス、server config/flag/generate 5 パス、TUI i18n/keybind/storybook/dialog 系 8 パス（各グループの対象テストは個別に実行、全件パス）。

## 14. upstream opencode v2.6.3 統合と最適化（2026-12-18）

### マージ・統合（T36〜T40）

- upstream `v2.6.3`（`af61279cc079`）を、解決済み v2.6.1 マージ（`965fa79e`）上にマージ。衝突は 41 ファイルで、大半は `package.json` の version 2.6.1→2.6.3 更新。
- コード衝突は `core/src/plugin/goal.ts`、`core/src/session/model-request.ts`、`tui/src/config/keybind.ts`、および対応テストのみ。フォークのキーバインド・最適化・ゴール強制を保ちつつ v2.6.3 の同時実行/リビジョン修正・システムプロンプト履歴抽出を統合。
- `CHANGELOG.md` はフォークの削除を維持。`bun.lock` は v2.6.3 を基準にして `bun install` で最終化。`bun run generate` を protocol / client で再実行。
- マージ起因の修正:
  - キーワード起動（`ulw`/`ultrawork`）ゴールは v2.6.3 の round マーカー要件を満たすよう、プロンプトメッセージに `goalID` メタデータを付与し、初回 round の進捗扱いを調整。
  - goal / orchestration / scheduler テストに `SessionContext.Service`・`Database.Service` のスタブを追加。
  - v2.6.3 で追加されたフラグ説明 15 件の日本語訳を TUI i18n に追加。

### マージ後最適化（T41〜T42）

- core/ai/server（T41）:
  - `session/model-request.ts`: `SessionModelRequest.replay` を `toLLMMessage` を使う単一ループに書き換え、メッセージごとの配列生成・`flatMap`・一時配列を削除。
  - `session/context.ts` + `plugin/goal.ts`: `SessionContext.userTextAfter` を追加し、ゴールの `experimental.step` リマインダー判定が全メッセージの replay（ツール呼び出し/ネイティブウィンドウ変換含む）を避け、ユーザーテキストだけを走査するように変更。
  - `session/history.ts`: `entriesForRunner` の instructions 未指定（メッセージのみの replay）経路でトランザクションラッパーと `InstructionState.initial` を省略。
- CLI/TUI/plugin（T42）:
  - bare `--version` 専用の fast path を追加。`version.ts` から effect/Schema 依存をなくし、CLI エントリの重い import をバージョン出力後に動的化。実測 warm 464→147ms、cold 673→239ms、RSS 101.4→59.6MB。
  - TUI の単発ダイアログ（セッション一覧/フラグ/設定/ヘルプ/モデル等）と `TaskGraphView` / `VcsView` / `DashboardView` を動的 import 化。`dialog-open-state.ts`・`dialog-config-settings.tsx` を抽出し、静的 import グラフから外れていることを検証する `startup-graph.test.ts` を追加。
- 検証:
  - `bun run check`: 全 36 パッケージ lint + typecheck 成功。
  - core `goal.test.ts` 41 パス、TUI 対象（dialog-feature-flags / command-palette / home-onboarding / budget-guard / task-graph-open / vcs-open / i18n / config-v2 / keybind / storybook / startup-graph）64 パス。
  - CLI startup/launcher・server flag・plugin host 等の対象テストもパス。
