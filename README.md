# visiontokyo-web

LP、公式サイト、オウンドメディアを管理する公開リポジトリ（visiontokyo/visiontokyo-web）のひな形です。

- apps/lp/：LP
- apps/official-site/：公式サイト
- apps/owned-media/：オウンドメディア
- workers/：Web用Worker（現在は自動デプロイ対象外）
- shared/：共通部品
- scripts/：検査・ビルド・デプロイ

初期状態ではプレビューと本番のデプロイは無効です。PRでは検査とビルドだけが動きます。既存サイトの内容はまだ取り込んでいません。apps/lp/meta/ と apps/lp/youtube/ に計測確認用の雛形があります。

このリポジトリは公開を前提にしています。秘密情報、個人情報、非公開の実績データ、内部IDをコミットしないでください。

- [計測とABテスト](docs/tracking.md)
- [LP・ページ変更時の品質ゲート](docs/quality-gate.md)

```bash
python3 scripts/check_sensitive.py
python3 scripts/build.py --mode preview --allow-empty
python3 -m unittest discover -s tests -v
```

運用と有効化の手順は [docs/branch-and-deploy.md](docs/branch-and-deploy.md) を参照してください。
