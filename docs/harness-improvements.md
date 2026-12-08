# ハーネス改良計画 — Command Code との比較から

Command Code（`command-code` npm パッケージ v0.33.0、公開デコンパイル版 `anxkhn/command-code-decompiled`）の実装を読み、theiacode に取り込む価値のある差分だけを選んだ計画である。比較の生データは 2026-12 時点のデコンパイル版 `index.mjs`（72,413 行）と、その解析文書（TOOL-REPAIR / DESIGN-SKILLS）、および本リポジトリの実装調査に基づく。

前提として、Command Code はサーバ側でシステムプロンプトを組み立てるため、プロンプト本文そのものは比較対象にできない。比較できるのはクライアント側にある機構（ツール入力修復、権限、圧縮、出力上限、セッション保存）である。

## 1. 結論

取り入れるのは 4 つ。どれも「モデルの失敗を減らす」または「確認プロンプトを減らす」効果が明確で、既存の拡張点に収まる。

1. **引数エイリアス修復**（H1、完了）— 別ハーネスの語彙で呼ばれたツール引数を正規名へ改名し、モデルに正規形を学習させる。
2. **読み取り専用シェルの高速路**（H2、完了）— 読み取り専用と判定できるシェルコマンドは、明示ルールがない限り許可し、確認しない。
3. **diagnostics ツール**（H4、完了）— 編集したファイルの型診断を agent 自身が取得し、ユーザーの貼り付けを待たずに自己修正できる。
4. **圧縮の安いトリム段**（H3、完了）— 窓の 50% / 80% で、要約を呼ばずに古いツール結果をリクエスト上だけ通知へ置き換える。

取り入れない: 背景ジョブ・cron・worktree・タスクグラフ・プロンプトキャッシュ。いずれも theiacode が既に上位互換を持つ（Command Code のデコンパイル版には cron と worktree の実装自体が無い）。役割別モデル指定（compaction / title / subagent ごとに別モデル）は、比較時点で候補に挙げたが**恒久的に実装しない**ことにした（2026-12-08）。理由は `docs/README.md` の非目標に記す。同様に、`explore` の `external_directory` 権限を `ask`/`deny` へ厳格化することも**恒久的に実装しない**（2026-12-08）。モノレポやドットファイルリポジトリでのワークスペース外読み取りが正当なため、プロンプトでの指示を採る。

## 2. H1 — 引数エイリアス修復（完了）

### 出所

Command Code の修復層は 2 段で、うち 2 段目が Zod 検証前の固定順 5 規則。固有の価値は次の 2 点。

- **60 個の引数エイリアス**: `path` → `file_path`、`oldValue` → `old_string`、`cmd` → `command` などを、正規名が schema に存在し別名が存在しないときに限り改名する。改名後も検証は通常どおり行う（不正入力は素通ししない）。
- **修復ノート**: 修復が発火した呼び出しの結果先頭に `<repair_note>` を付け、「次からはこの名前で呼べ」とモデルに伝える。これを読んだ後の呼び出しは正規形になる。

### theiacode の現状と差分

`packages/core/src/plugin/tool-input-repair.ts` は既に 2 段目相当（文字列化された JSON の復元、数値・真偽文字列の強制、閉じたオブジェクトの余剰キー除去、null/空オブジェクトのプレースホルダ除去）を持つ。欠けているのは上記 2 点だけで、ツール名の別名（`bash` → `shell`）と `<tool-repair>` ノートの機構は既にある。

### 設計

- 別名表は `[別名, 正規名]` の対。適用条件は「呼び出し先ツールの入力 schema に正規名があり、別名が無く、入力に別名キーがある」。正規名が既にある場合は触らない。
- 表の内容（27 対）: `old_string` / `old_text` / `oldValue` / `old_content` → `oldString`、`new_*` 系 → `newString`、`file_path` / `filePath` / `absolute_path` / `absolutePath` / `dir_path` / `directory_path` → `path`、`cmd` / `command_line` → `command`、`query` / `regex` → `pattern`、`includes` → `include`、`num_lines` / `line_count` → `limit`、`line_offset` / `start_line` → `offset`、`file_text` → `content`、`timeout_ms` / `timeoutMs` → `timeout`、`replace_all` → `replaceAll`。
- 改名は構造修復の**前**に行う。別名キーの値が文字列化 JSON や数値文字列でも、改名後の通常修復で直る。
- ノートは既存の `<tool-repair>` に一文を足す形にする。構造修復だけが発火した呼び出し（Code Mode 外）では従来どおりノートを出さない。別名改名は語彙の誤りなので、Code Mode 外でも出す。
- 別名表はツール schema を参照して解決するため、ツールごとに表を持たない。新しいツールを足しても表の更新は不要。

### 実装

- `packages/core/src/plugin/tool-input-repair.ts`: `argumentAliases`、`renameArguments`。`execute.before` で改名 → 修復 → コピーの順に通し、WeakMap に改名対を保持。`execute.after` が `<tool-repair>` を組み立てる。
- テスト: `packages/core/test/plugin/tool-input-repair.test.ts`（改名・ノート・正規名優先・入力非破壊）と `tool-input-repair-integration.test.ts`。正規名と別名が同時にある場合は正規名の値を保つ。

### 受け入れ

- `old_string`/`new_string`/`file_path`/`cmd` などで呼んだ `edit`/`read`/`shell` が実行され、結果先頭に改名を伝えるノートが付く。
- 正しい入力の同一性が保たれる（既存テストが担保）。
- 別名改名が起きない通常呼び出しでは結果にノートが付かない。

## 3. H2 — 読み取り専用シェルの高速路（完了）

### 出所

Command Code はシェル権限の判定順の先頭に **読み取り専用コマンドの許可リスト** を置き、`ls`/`pwd`/`grep`/`find`/`stat`/`git status|log|diff|branch` などはどのモードでも確認しない。`find` は危険な呼び出しだけ個別に拒否し、ユーザの `cmd:*` グロブも許可として扱う。

### theiacode の現状と差分

`packages/core/src/permission/policy.ts` は deny > ask > allow の束、last-match-wins、保存済み承認の合成まで持ち、表現力は Command Code より上。差分は「既定が `ask` のため、読み取り専用コマンドでも毎回確認が出る」点だけである。

### 設計

- 判定は `packages/core/src/shell/parse.ts` で行う。`scan.ts` が返すコマンド語（`words`）とリダイレクト情報を使い、結果に `readOnly` を足す。判定は保守的に倒す（疑わしければ読み取り専用としない）。
  - 許可: `ls` `pwd` `cat` `head` `tail` `wc` `stat` `file` `tree` `basename` `dirname` `realpath` `echo` `printf` `whoami` `uname` `which` `type` `grep` `rg` `basename`
  - 条件付き: `find`（`-delete` `-exec` `-execdir` `-ok` `-okdir` `-fprint` `-fprintf` `-fls` を含むものは不可）、`git`（`status` `log` `diff` `show` `branch` `rev-parse` `ls-files` `blame` `shortlog` `describe` `show-ref` `ls-tree` `cat-file` `merge-base` `rev-list` `for-each-ref` のみ。`config` は `--get`/`--list` 付きのみ）
  - 不可: 出力リダイレクト（`>` `>>` `&>`）を含む文、`bash -c`/`sh -c`/`env`/`sudo`/`watch`/`xargs`/`sed`/`awk`/`perl`/`tee`/`curl`/`wget`、パイプ先が不可コマンドのもの
  - パイプは各コマンドが個別に条件を満たすときだけ読み取り専用とみなす
- `packages/core/src/shell/permissions.ts` は、判定が真ならシェル要求に core 専用の `readOnly: true` を付ける。これは `AssertInput` にだけあり、ワイヤ上の `Request` schema には載らないため、呼び出し側が `metadata` で偽装できない。
- `packages/core/src/permission.ts` の判定で、`action === "shell"` かつ `input.readOnly === true` かつ**明示ルールが 1 つも一致していない**とき、既定の `ask` を `allow` に読み替える。`deny` ルールと明示 `ask` ルールは従来どおり優先する。permission の evaluate フックは読み替え後の効果を受け取るので、プラグインは従来どおり上書きできる。
- フラグ `shell_readonly` で守る（local/dev で既定 on、release で off）。読み替え箇所は 1 分岐に閉じる。

### 実装

- `packages/core/src/shell/parse.ts`: `isReadOnly` と `READ_ONLY` / `NEVER_READ_ONLY` / `FIND_WRITES` / `GIT_READS` / `GIT_WRITES` / `GIT_CONFIG_READS` / `GIT_CONFIG_WRITES` の各表。`Result.commands[].readOnly` を追加。
- `packages/core/src/shell/permissions.ts`: 全コマンドが read-only のときだけ core 専用の `readOnly: true` を付ける。
- `packages/core/src/permission.ts`: `evaluateInput` に緩和分岐。`PermissionPolicy.relevant(base, action)` と `Wildcard.match` で「この resource に一致する明示ルールが無い」ことを確認してから `allow` に読み替える。`Flag.Service` を捕捉し、`Permission.node` の依存に `Flag.node` を追加。
- `packages/schema/src/config/flag.ts`: `shell_readonly` を通常フラグとして追加。
- テスト: `shell-parse*.test.ts` の読み取り専用/非読み取り専用 32 ケース、`permission.test.ts` の高速路/明示 ask/deny/フラグ off、`shell-scan/redirect.test.ts` の exact shape 追随。

### 判定の境界（実装済み）

読み取り専用でも**不可**とするもの: `git branch`（作成・削除・改名がある）、`git diff`/`log`/`show` 系の `--output`/`--ext-diff`/`--textconv`/`--filters`/`--open-files-in-pager`（`=` 付きの値と git が許す長いオプションの省略形 `--ext-dif` / `--outp=x` も含む）、`git config` の書き込み系、`rg --pre`/`-pre`、`tree -o`（`-aof` のような連結短オプションを含む）、`file -C/--compile`、`find -fprint0`、出力リダイレクトを含む文、コマンド語がパスのもの、実行時に語を作りうる展開（`$`、バッククォート、`<(...)`、`>(...)`）を含む文、絶対・ホーム相対・親相対・ドライブ修飾のパス operand を持つ文（`cat /etc/passwd`、`ls ~`、`grep x ../other/f`）。`date` は `-s`/`--set` と BSD の位置引数でシステム時計を設定できるため許可リストから外し、常に確認する。パス operand の判定は字句的で保守的に倒す。

### やらないこと

- 読み取り専用コマンドの結果に対する追加の安全性検査（Command Code も持たない）。
- シェル以外（`edit`/`write`）の高速路。書き込みは確認を残す。
- 許可リストのユーザ設定化。既存の permission ルールで表現できる。

## 4. H3 — 圧縮の安いトリム段（完了）

### 出所

Command Code の自動圧縮はモデル窓に対する 3 段（50% / 80% / 90%）で、50% と 80% では**要約モデルを呼ばずに**ツール呼び出しと結果の対を捨てる（直近 20 個 / 10 個だけ保持）。90% で初めて要約する。

### 設計

theiacode では履歴を捨てず、**リクエストだけ**を縮める。`packages/core/src/session/model-request.ts` の `trimToolResults` が、`boundImages` / `unsupportedParts` と同じ「履歴に触れずにリクエストを整形する」層で動く。

- モデル窓は `Math.min(limit.input, limit.context)`（圧縮の `inputWindow` と同じ規則）。プロンプトの埋まり具合は、トリム前のリクエストのメッセージから推定する（`compaction.ts` と同じ `Token.estimate` ベースの推定器。system とツール定義を含めないため、トリムは少し遅めに発火する）。provider の usage は読まないので、判定はトリム結果に依存せず、コンパクション間は履歴が増えるだけなので単調に決まる。
- 窓の 50% 以上で直近 `TRIM_KEEP_1 = 20` 個、80% 以上で `TRIM_KEEP_2 = 10` 個のツール結果だけを残す。50% 未満は何もしない。ここで数えるのはツール結果メッセージであり、複数 part を持つ 1 メッセージも 1 個と数える。
- 古いツール結果は削除せず、content を「以前のツール結果は削除された。必要なら再実行せよ」という通知に置き換える。メッセージ自体と `ToolResultPart.id` は残るので、tool call と結果の対応、およびメッセージ添字は不変で、プロバイダはすべての呼び出しに対する結果を受け取る。`tool-call` part には触れない。直近のアシスタントメッセージが持つ tool call 以降の結果（進行中のステップ）は、保持数を超えても置き換えない。モデルはその結果をこれから推論するため。
- non-durable。durable event も保存済み履歴も増やさず、要約モデルも呼ばない。置き換えはリクエストを組み立てる瞬間だけに起きる。
- 接頭辞が変わるのは、履歴の増加でしきい値を跨いだときだけ。判定はトリム後のサイズを読まないので、行き戻り（しきい値を跨いで戻る振動）は起きず、キャッシュは境界を越えた後は安定する。
- 制約: provider 側で実行されるホスト型ツールの結果（`providerExecuted` / `executed: true`）はアシスタントメッセージ内にインラインで入るため、トリム対象外で常に残る。
- フラグ `prompt_trim`（通常フラグ、local/dev で既定 on、release で off）で守る。フラグの読み取りは runner が行い、`Input.trim` として `prepare` に渡す。
- 実装: `trimToolResults` / `trimKeep` と定数、runner の `Input.trim`、`packages/schema/src/config/flag.ts` の登録、`packages/core/test/session-prompt-trim.test.ts`。

## 5. H4 — diagnostics ツール（完了）

### 出所

Command Code は `diagnostics` ツールで、開いているファイルの型診断を LSP サーバから直接取得する。モデルは編集直後に自分でエラーを確認でき、ユーザーがターミナルの出力を貼り付けるまで待たなくてよい。theiacode にはこの経路がなく、型エラーの発見がユーザーの貼り付けか、モデル自身が typecheck を shell で走らせるかに依存していた。後者は出力が大きく、無関係なパッケージのエラーまで混ざる。

### 設計

LSP クライアントは持たない。代わりに、`workdir` から最も近い `package.json` を最大 12 親まで遡り、`scripts.typecheck` を持つパッケージを見つけて、そのパッケージ自身の typecheck を `bun run typecheck` で実行する。パッケージごとの設定（tsc、eslint、biome など）をそのまま使うので、リポジトリごとの判定を再実装しない。

出力は 5 種類の診断行（`path(line,col): error TSxxxx: message`、`path:line:col - error TSxxxx: message`、`path:line:col: error message`、`path(line,col): error message`、`script/lint-changed.ts` の `path:line:col  CODE  message`）を解析し、ANSI を除いたうえで `paths` に一致するファイルだけへ絞る。一致は `/` 区切りへ正規化したパス末尾で行い、`./` 接頭辞と末尾の `/` を落とし、絶対パスは末尾一致で照合する。診断は 50 件（`total` は上限前の全件数）を返し、モデル向けの要約は 20 行、生出力は末尾 4,000 文字で切り、`truncated` で示す。タイムアウトは既定 180 秒（5〜600 秒に丸め）、超えたら子プロセスを kill して `errors` とタイムアウト文言を返す。`clean`（exit 0）、`errors`（非ゼロで診断あり）、`unavailable`（typecheck スクリプトを持つパッケージがない）の 3 状態を返す。

### 制約

- LSP ではないため、保存前の編集中バッファや未保存の変更は見えない。ディスク上の状態を typecheck する。
- パッケージ単位の実行なので、1 ファイルの確認でもパッケージ全体の型チェック時間がかかる。読むより遅い。
- `diagnostics` フラグ（通常フラグ、リリースでは既定オフ）で登録を制御する。実験的なので互換保証はない。
- 出力の解析は行ベースのヒューリスティックで、未知の書式の診断は取りこぼす。その場合は `output` の末尾に生出力が残る。

### 実装ファイル

- `packages/core/src/tool/plugin/diagnostics.ts` — ツール本体（`parse`、`run`、`Plugin`）
- `packages/schema/src/config/flag.ts` — `diagnostics` フラグ
- `packages/tui/src/i18n/index.tsx` — フラグ説明の日本語訳
- `packages/core/src/plugin/internal.ts` — 組み込み登録
- `packages/core/test/tool-diagnostics.test.ts` — 解析・実行・タイムアウトのテスト

## 6. フラグ

| key | 種別 | 卒業条件 |
|---|---|---|
| `shell_readonly` | 通常 | 誤許可（本来 ask すべきコマンドの通過）0 件 / 2 週 |
| `diagnostics` | 通常 | 診断の取りこぼし・誤検出が実利用で問題にならないこと |
| `prompt_trim` | 通常 | 必要とされる古いツール結果の取りこぼしが実利用で問題にならないこと |

`docs/feature-flags.md` の表に追記する。卒業 = フラグと分岐の削除。

## 7. リスク管理

- H1 はツール登録と system prompt に触れない。変更は `core/src/plugin/tool-input-repair.ts` とそのテストのみ。
- H2 は `permission.ts` の 1 分岐と `shell/parse.ts` の判定追加。`policy.ts`（upstream 由来の束演算）は変更しない。
- いずれも新しい durable event を作らない。projector と session 履歴の形は不変。
- 誤許可の観測: 読み替えが発火した回数を permission の evaluate フックのメタデータで数えられるようにする（フックは既存）。
