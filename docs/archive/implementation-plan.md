# 実装計画 — 「今後の候補」の実装戦略

> **ステータス: 履歴（完了済みの計画）** — この文書は 2026-12 時点の実装計画と判断の記録です。実装すべき機能段階は完了しており、現在の機能一覧と最新のドキュメント索引は [docs/README.md](../README.md) を参照してください。

この文書は [README.md](../README.md) の「今後の候補」(#1〜#6) を、どの順序・どのフェーズで実装するかを定めた計画書である。README と同じ規則で、各フェーズの完了に合わせて「現在の機能」へ移し、この文書を縮約する。

計画は 2026-12 時点の実態調査(`snapshot.ts` / `session/revert.ts` / `permission/` / `usage-limits.ts` / task-graph / worktree API / `file-mutation.ts` の TODO 群)に基づく。調査の出所がサブエージェント報告である項目(usage-limits の読み取り専用性、revert の単一境界、worktree API の現況)は、着手時に再確認すること。

> ## 2026-12-03 実行状況
>
> - **完了**: P0(計測ハーネス。stats は上流実装済み)、P1–P2(チェックポイント create/list/diff/restore)、P3(予算ガード)、P4(test loop v0)、P5(FileMutation advisory イベント)、#6a(TUI 履歴検索)、#6b(prompt spotlight)、P8 前提の session→worktree pin、P8 C2-min(jj worktree 戦略 + workspace subagent + TUI worktree 列)。
> - **取消**: P6/P7(#1 コードインテリジェンス層と #3 v1)。計測(grep/glob 空振り率 **10.1%**、閾値 15% 未満)により価値が実証されず、加えて **opencode の軽量性を維持する方針**により実装しないことを恒久決定した(再検討の条件は設けない)。
> - **残作業**: 各 experimental フラグの卒業(1 release 観察など)と live 検証のみ。実装すべき機能段階は 2026-12-04 時点で全て完了(C2-auto・C3・統合レビュー・workspace janitor/rotation を含む)。

## 1. 総合判断

順序は「**計測 → 復元 → 強制 → 選択 → 索引 → 編成**」。最初に作る共有基盤は 2 つだけ: `session.stats` の read-model(既存の durable event を畳むだけ、projector 非接触)と、`snapshot.ts` を薄く包む checkpoint registry(tree 参照を保持する index)。

理由:

- この 2 つは upstream ホットスポット(session projector / `session/revert.ts` / tool 登録 / system prompt)に一切触れない。
- 以降の全項目(#2 の予算強制、#3 の失敗時スナップショット、#4 の復元、#5 の試行錯誤、#1 の増分無効化フック)の土台になる。
- 最高の価値/工数比は #4 チェックポイント Phase 1–2(`snapshot.ts` が capture/diff/restore まで完成済みのため、薄いラッパーで着地する)。
- #1 は L かつ価値不確実(LLM は grep で十分辿れる)、#5 は L かつ前提欠落(session→worktree pin が存在しない)のため後ろに置く。

## 2. 推奨順序

| 順 | 項目 | 規模 | 前提 | 状態 | 判断理由 |
|---|---|---|---|---|---|
| P0 | `session.stats`(実装済み)+ 計測ハーネス | S | なし | ✅ 完了 | 上流実装済み。計測ハーネスも `bun run metrics` として実装済み |
| P1 | #4 Phase 1: checkpoint create/list/diff(restore なし) | S–M | なし | ✅ 完了 | `snapshot.ts` 再利用。projector 接触ゼロ |
| P2 | #4 Phase 2: user-only restore(明示パス + 復元前 auto-capture) | S–M | P1 | ✅ 完了 | 復元の危険域を user 限定 + パス限定で閉じた |
| P3 | #2 予算強制(step 境界 check + ask/deny) | M | P0 のみ | ✅ 完了 | 並行レーンとして実装 |
| P4 | #3 test loop v0(影響テスト実行、失敗時 checkpoint 自動作成) | M | P1/P2 | ✅ 完了 | #1 不要で着地 |
| P5 | FileMutation イベント層の最小版(advisory `file.mutated` + 冪等キー) | M | P0 計測後 | ✅ 完了 | `file-mutation.ts` の TODO の file-edit 分を消化 |
| P6 | #1 TS import-graph slice(affected tests のみ) | L | P5 + 計測ゲート | ❌ 取消 | 計測(空振り率 10.1% < 15%)でゲート不通。意思決定により見送り |
| P7 | #3 v1(graph で file→test 写像を細粒度化) | S–M | P6 | ❌ 取消 | P6 に依存していたため取り消し。#3 は v0 で完成形 |
| P8 | #5 マルチエージェント編成 | L+ | pin、P2 | ✅ 完了 | pin → C2-min → C2-auto → C3 → 統合レビュー、および janitor/rotation 後追いまで全段階実装済み |
| 随時 | #6a TUI 履歴検索 / #6b prompt spotlight | S / M | なし | ✅ 完了 | 両方とも実装済み |

依存グラフ:

```
P0 stats+計測 ──┬─> P3 #2 予算強制
               └─> (P6 の go/no-go ゲート)
P1 checkpoint ──> P2 restore ──> P4 #3 v0 ──> P7 #3 v1
      │                │                      ↑
      └─> P5 FileMutation events ─> P6 #1 graph ─┘
P8 #5 <─ session→worktree pin(新規) + P2 + worktree API
独立レーン: #6a、#6b
```

並行可能: P1 ∥ P3、P4 ∥ P5。強い順序依存: P2→P4、P5→P6→P7、pin→P8。

## 3. フェーズ分解

### P0 — `session.stats` + 計測(全レーンの前提)

> **2026-12-03 修正**: `experimental.session.stats` は上流に実装済みであることを確認した(スキーマ `@opencode/schema/session-stats`、read-model `@opencode/core/session/stats`、ハンドラ `server/src/handlers/session.ts`)。トークン・コスト・ツール別内訳を含む。したがって残るのは計測ハーネス(dev 専用)のみで、必須ではなく #1/#3 の着手判断時に前倒しで行う。

- 置き場所: `packages/protocol/src/session-stats.ts`(スキーマ)、`packages/server/src/handler/session-stats.ts`、read-model は `packages/core/src/session/stats.ts`。既存の message/tool 由来 durable event を畳むだけ。**新規 durable event を作らない**。
- 公開: `GET /api/experimental/session/stats`(identifier `experimental.session.stats`)、flag `session_stats`。`bun run generate` を実行する。
- 計測ハーネス(出荷しない dev 専用スクリプト)。記録する 4 指標:
  1. grep/glob が 0 件 → 直後 3 step 以内に read でファイル発見した比率(grep 空振り率、#1 の go/no-go)
  2. 編集ファイル集合 vs `bun test --changed` が選んだテスト集合(#3 の偽陰性率)
  3. タスクあたりのテスト実行 token(#3 の効果測定ベースライン)
  4. step あたりの予算チェック所要時間(#2 のオーバーヘッド)
- 受け入れ: input/output token・costMicrocents・tool 別内訳を返す。projector の diff ゼロを確認する。

### P1–P2 — #4 チェックポイント(最高 ROI)

- 新規 dir のみ: `packages/core/src/checkpoint/`(`service.ts` / `index.ts` / `store.ts`)。`snapshot.ts` は**変更しない**(`CompareInput` / `DiffInput` / `RestoreInput` をそのまま呼ぶ)。
- P1: `POST /api/experimental/checkpoint/create|list|diff`。保存は snapshot repo の tree 参照 + メタ(名前・時刻・session・label)を SQLite index(再構築可能 projection)に置く。durable event は「checkpoint 作成」の 1 種のみ(payload は id と name、tree 内容は保存しない)。**restore は実装しない。**
- P2: `POST /api/experimental/checkpoint/restore` を user 専用(model tool なし)。復元は `Map<path, blob>` の明示列挙のみ(whole-tree 同期禁止 = ignored / ビルド成果物の保護)。復元前に自動で `pre-restore` checkpoint を作成する。TUI に `/checkpoint` ダイアログ。
- 受け入れ(fixture 必須ゲート): (a) `node_modules` / `dist` / ignored が消えない、(b) restore 後の `git status` が意図した差分だけ、(c) snapshot repo サイズ増分が tree 共有で最小。

### P3 — #2 予算強制(独立レーン)

- config: `packages/schema/src/config/budget.ts`(`budget.session.tokens|costMicrocents`、`on_exceed: "ask"|"deny"`)。flag `budget_guard`。
- 強制点: `llm.stream` 直前に 1 関数 `budgetGuard(sessionID)`。permission モデルを再利用(rule resource = `budget:session`、effect = ask/deny)。既存 `managed-policy.ts` の org policy を最優先で読む。
- やらない: Console の 403 を置き換えない。core は「手前で止める」だけ。`usage-limits.ts` は read-only のまま。
- 受け入れ: 予算超過で step が deny され session が idle に落ちる。オーバーヘッド < 2ms/step。

### P4 / P7 — #3 テスト連動ループ

- P4 (v0): 新 tool `test.run_affected`(flag `test_loop`、**optInOnly**)。既存 `bun test --changed` / turbo `--affected` を呼ぶだけ。失敗時に `checkpoint/create` を自動発行し、TUI に「失敗時点へ戻す」導線(user 操作)。偽陰性率を replay 50 commit で測る。
- P7 (v1): **取消**(P6 依存)。file→test 写像の細粒度化は依存グラフ導入とセットでのみ意味があり、P6 取消に伴い取り消した。#3 は v0(`runaffectedtests` ツール)で完成形。

### P5 — FileMutation イベント層の最小版

- `file-mutation.ts` の TODO を 1 つ消化: `FileMutation` service 境界で **advisory(非 durable)** `file.mutated` を publish。冪等キー = `Tool.Called` id + path。
- LSP/診断、複数ファイル transaction、crash recovery(残りの TODO)はこのフェーズではやらない。

### P6 — #1 TS import-graph slice — **取消**

> **取消(恒久)**: 計測ハーネスの実測(grep 空振り率 10.1%、閾値 15% 未満)で着手条件を満たさず、opencode の軽量性を維持する方針により実装しないことを恒久決定した。以下は取り消し時の設計メモとして残す。

- `packages/core/src/codeintel/`(新規)。TS のみ、型検査なしの軽量 import 解決 → `codeintel_edge(source, target, kind)` を SQLite projection に。lazy build + mtime 無効化。
- 公開: `GET /api/experimental/codeintel/affected` + model tool `codeintel.affected_tests`(flag `codeintel_graph`、**optInOnly**)。
- **symbol index / impact analysis は P6 の計測結果が出るまで着手しない。**

### P8 — #5 マルチエージェント編成 — **完了**

- session→worktree pin: ✅ 新規 `session_workspace` テーブル + `SessionWorkspace` サービス。`Worktree.adopt` の projectID 再割当には**触れていない**。
- C2-min: ✅ jj worktree 戦略 + `subagent` の `workspace` 入力(create → pin → 移動の原子化、失敗時完全ロールバック、遅延 serviceOption 解決)+ TUI execution 行の worktree 列。flag `agent_workspaces`(**optInOnly**)。
- C2-auto: ✅ `workspace` 入力が `taskID`/`bookmark` を受け付け、worktree 名をタスクの bookmark(またはタイトルのスラッグ)から導出。`/divide` 指導文に workspace 委托の一行を追加。
- C3: ✅ `experimental.budget.fanout.{max_children(既定3), max_tree_tokens}` を `budget_guard` フラグで spawn 時に強制(pin 済み子のみを集計、超過は SpawnError で拒否)。
- 統合レビュー: ✅ `reviewworkspaces` ツール(flag `integration_review`、**optInOnly**)。子 worktree 群の変更要約(jj/git 対応、50ファイル上限)+ 複数 worktree で触られたファイルを競合候補として提示。**マージは user 専用**。
- 見送り: レビューアの専用セッション化(ツール版で当面十分。指摘が人手マージで覆る率 > 50% なら逆に diff 要約へ縮小する条件は計測後に判断)。

### #6a / #6b — 小改善

- 6a: `sqlite_fts` の既存 index を TUI から叩く experimental route + dialog。6b: `packages/core/src/prompt/spotlight.ts` に隔離し、message build 時にのみ合成(system prompt 本体は編集しない)。flag `prompt_spotlight`、offline 評価(既知の injection コーパスで誤検知率)後に dev で有効化。

## 4. フラグ一覧

`packages/schema/src/config/flag.ts` の registry に追加。model-facing のみ `optInOnly`。

| key | 種別 | 卒業条件 |
|---|---|---|
| `budget_guard` | 通常 | 誤発火 0 件/2 週 |
| `test_loop` | optInOnly | 偽陰性 0 を replay で確認 |
| `prompt_spotlight` | 通常 | offline 評価 + 1 release |
| `agent_workspaces` | optInOnly | C2-min の live 検証 + C3 着手判断 |
| `integration_review` | optInOnly | live 検証。指摘が人手マージで覆る率 > 50% → diff 要約へ縮小 |

(`codeintel_graph` は P6 取消に伴い未登録のまま廃案。)

卒業 = フラグと分岐の削除。PR 本文に削除予定を明記する。

卒業済み: `checkpoint` と `tui_history_search` はフラグと分岐を削除した。`/history` は常に登録し、`sqlite_fts` 索引が未構築の場合はダイアログ内で有効化方法を案内する。

live 検証(2026-12-04、HEAD を `serve` で起動): フラグ API は `full_codemode` と `sqlite_fts` を返し、checkpoint の create / list / diff / restore がフラグなしで成功。TUI は `packages/tui/test/session-history-search.test.tsx` が `/history` の常時登録を確認。

### フラグ管理 UI

- `GET /api/experimental/flag/list` が registry 全体の `{ enabled, source }` とビルド channel を返す。既存の `GET /api/experimental/flag`(`ui` キーだけの boolean)はクライアント互換のため残す。
- `PATCH /api/experimental/config` の `experimental` で global config を更新する。`true` / `false` は明示設定、`null` はキー削除。registry にないキーは無視する。
- TUI は `/flags`(標準で常に利用可能)で一覧を表示する。`Enter` で on/off、`→` で on、`←` で off、`r` でリセット。`env` が優先している行は警告を出し、`localOnly` は local/dev 以外で無効表示。`optInOnly` の有効化は同じダイアログ内で Enter をもう一度押して確認する。Settings → Features の「Experimental flags」からも同じダイアログを開ける。
- 設定変更は `Config Event.Updated` → `Flag` 再解決でライブ反映される(検索索引など一方通行の機能は有効化時に開始)。

## 5. やらないこと

1. **#1 コードインテリジェンス層(シンボル索引・依存グラフ・影響範囲)全体** — 計測(grep/glob 空振り率 10.1% < 閾値 15%)により価値が実証されず、**opencode の軽量性を優先する方針として実装しないことを恒久決定**(2026-12-04)。LLM は grep で十分に探索できていることが実測で裏付けられている。再検討の条件は設けない。
2. LSP 級・型正確な symbol index — #1 見送りに伴い当然対象外。
3. model-facing restore — 副作用の巻き戻しを約束できない。restore は user 専用。
4. whole-tree restore — ignored・ビルド成果物を消す。明示 path Map のみ。
5. `session/revert.ts` の多段化 — upstream ホットスポット。checkpoint は別ストアで持ち、Phase 3 で tree 参照のみ共有する。
6. ファイル編集の durable event 化 — 履歴から導出可能な状態を保存しない規約に反する。advisory + index のみ。
7. core でのクラウド予算強制(Console 置換) — local-first の非目標。
8. TUI の tree-sitter 資産を Core から再利用 — 依存方向違反(client は Core に依存できない)。
9. `Worktree.adopt` の改修 — #5 は additive な pin テーブルで解決する。
10. jj リポジトリへの git worktree 適用 / デフォルトでの子 worktree 分離 / サーバ側 durable scheduler / レビューなし自動マージ — #5 の設計判断として確定済み。
11. binary rename / telemetry 置換 — 非目標。

## 6. リスク管理

### upstream マージコスト

- 新規は新規 dir / 新規ファイルに寄せる: `core/src/checkpoint/`、`core/src/codeintel/`、`core/src/prompt/spotlight.ts`、`schema/src/config/budget.ts`。既存ファイルへの差分は「1 箇所の呼び出し追加」に限定する(`llm.stream` 前の budgetGuard、`FileMutation` の publish 1 行、TUI dialog 登録)。
- 触らないリストを `docs/fork-surface.md` に明文化する: session projector、`session/revert.ts`、tool 登録テーブル、system prompt 文字列、`Worktree.adopt`。上流同期時(`origin/upstream` → `main`)にこれらの diff が空か確認する。

### 撤退条件(数値で固定)

- #1 (P6): replay 50 commit で graph ベース affected-tests が turbo closure より偽陰性率を 5pp 以上改善しない → 撤退し #3 v0 のみ残す。cold build > 3s または warm > 300ms → 撤退。grep 空振り率 < 15% → 着手しない。**→ この条件は発動済み(実測 10.1%)。#1 は軽量性維持の方針により恒久見送り(実装しない)。**
- #3 (P4/P7): テスト実行 token 削減 < 20% かつ replay で偽陰性 > 0 → optInOnly のまま凍結。
- #5 (P8): pin が `Worktree.adopt` か projectID 再割当の変更を要求した時点で停止し、C2 の read-only 報告までに留める。
- #2 (P3): 誤発火(正常セッションの deny)が 2 週で 1 件でも出たら `on_exceed` 既定を `ask` に固定し、自動 deny を撤回する。

### 観測

- P0 の 4 指標を `docs/metrics/` に時系列で残し、各フェーズの受け入れ判定に使う。フェーズ0の計測ハーネス（`packages/core/script/metrics.ts` の `--json` 出力）は dev 専用で、`docs/metrics/` は `.gitignore` の対象。ランタイムの LSP 計測（`packages/core/src/metrics/lsp.ts`）は出荷済みで、[agent-extension-plan.md](agent-extension-plan.md) の W8 で追加された。
- #4 は fixture ベースの復元テスト(ignored 保護・pre-restore capture・差分限定)を必須ゲートにする。`workspace.ts` の janitor / snapshot rotation は独立 PR として P2 直後に後追いする。
- **2026-12-03 計測結果と決定**(`packages/core` で `bun run metrics`、164 セッション時点): grep 151 コール中 15 空振り(9.9%)、glob 28 中 3(10.7%)、**合計空振り率 10.1%**。撤退条件「grep 空振り率 < 15% → 着手しない」に該当したため、**#1(P6/P7)は 2026-12-04 に軽量性維持の方針として恒久見送りが確定した(実装しない)**。テスト実行は 15 セッションで 93 回(#3 のベースライン)。復旧率は上限値(パス一致未検証)。再測定はいつでも `bun run metrics` で行ける(grep 空振り率は #1 の gate 指標としては役割を終えた)。
