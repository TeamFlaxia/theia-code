# 上流 opencode の同期

Theia Code は上流 `anomalyco/opencode` の `dev` を継続的に取り込みます。`main` が開発ブランチ、`upstream` が上流のクリーンミラー、`origin/upstream` が fetch 用の上流 `dev` です。フォーク作業は `main` にだけ置き、`upstream` を書き換えたりフォーク作業をコミットしたりしません。

## 同期手順

クリーンな `main` からヘルパーを実行します。

```sh
bun run sync:upstream --tag v2.6.3   # 安定リリースまで同期
bun run sync:upstream                # upstream/dev の先頭まで同期
```

ヘルパーは次を行います。

1. 上流を fetch し、ローカル `upstream` ミラーを fast-forward
2. 一時的な `upstream-sync` ブランチ経由で `main` へマージ
3. コンフリクトは推測せず停止し、解決手順を表示

コンフリクトを解決して続行する場合は次を実行します。

```sh
bun run sync:upstream --continue
```

ミラーをこのフォークの `upstream` ブランチへも公開する場合は `--push-mirror` を付けます。

## コンフリクト解決の原則

- フォーク機能と Theia Code の文書・アイデンティティを維持する
- 上流の構造・リファクタリング・依存方向を優先して取り込み、フォーク側の差分を新構造へ移す
- `packages/ai` と `packages/ai-rs` は必ず同期する（各 `AGENTS.md` 参照）
- 公開 Protocol / Server `HttpApi` や設定スキーマが変わったら `packages/client` で `bun run generate` を実行する。Rust 生成には `rustfmt` が必要
- 生成ファイルを手で編集しない
- 同期後は影響パッケージのテストと typecheck を実行する

## 関連ファイル

- `scripts/sync-upstream.ts`
- `.agents/skills/upstream-sync/SKILL.md`（存在する場合）
- `docs/development/development.md`
