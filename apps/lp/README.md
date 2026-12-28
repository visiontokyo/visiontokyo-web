# apps/lp

LPの配置先です。既存LPは https://visiontokyo.jp/ 、既存Workerは visiontokyo-lp-v2 です。現行本番と一致するソースの特定と移行は、初回投入前に確認・設定する項目です。静的プレビューを作る場合は、確認済みの公開用ファイルをこの階層に置き、入口を index.html にします。既存Workerの振り分けや計測を静的ページだけで再現できるとは限りません。

meta/ は広告LP、youtube/ はYouTube下LPの計測確認用雛形です。計測仕様は docs/tracking.md を参照してください。
