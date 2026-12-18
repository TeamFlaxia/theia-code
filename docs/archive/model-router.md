# モデルルーティング（opencode-model-router）— 廃止

> **廃止**: このリポジトリは `opencode-model-router` を使用しません。以下の記述は既存環境の後方参照用の**アーカイブ**です。現行のモデル選択は [orchestration.md](../agent/orchestration.md) と [roster.md](../agent/roster.md) を参照してください。

`opencode-model-router` はタスクを fast / medium / heavy の階層に振り分け、安いモデルで足りる作業に高いモデルを使わないようにする外部プラグインです。このリポジトリでは採用しない判断をしたため、新規環境で有効化する必要はありません。なお現行のティアは `small` / `medium` / `strong` で、fast / medium / heavy は廃止プラグインの旧称です。

## 既存環境からの移行

以前の既定は、パッケージをインストールしたうえで `enabled: false` を付ける形でした。つまり**読み込まれるが有効化はされない**状態です。自分で `plugins` に追加して有効化していた場合は、手元の設定から外してください。

```jsonc
{
  "plugins": ["-opencode-model-router"],
}
```

`~/.config/opencode/opencode-model-router.overrides.jsonc` と `opencode-model-router.state.json` はプラグイン専用の設定ファイルです。プラグインを外したあとは参照されないため、必要なら削除してください。

## 採用しない理由

1. **役割ごとの設定と二重化する。** `agents.<id>.model` で役割ごとにモデルを明示できるため、タスク種別による自動配分を重ねると「どのモデルで何が起きたか」を追えなくなる。
2. **ライセンス。** プラグインは GPL-3.0-only、Theia Code は MIT。既定で読み込む必然性が薄い外部依存を抱える理由がない。
3. **供給網。** 自動更新は第三者が公開する npm パッケージを定期的に取得して実行する。既定で有効にするにはリスクに見合わない。

## 代替

モデルの選択は [roster.md](../agent/roster.md) を参照してください。`model` を書かなければ親セッションのモデルを継承するため、何も設定しなければ従来どおり単一モデルで動きます。

