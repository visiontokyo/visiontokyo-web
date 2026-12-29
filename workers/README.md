# workers

Web用Workerのコードを今後管理する場所です。現在のワークフローはこのフォルダをデプロイしません。既存の visiontokyo-lp-v2 を移行するには、バインディング、計測、戻し手順を確認した専用処理を別PRで追加し、オーナーの承認を得てください。

- `lp-ab-measurement.js`: Week 1 の割当・ボット除外・SRM・`/api/lp-event`
- `lp-root-ab.js`: `/` の HTML 振り分け。`meta_20270109_simple_yt_base` は 2027-01-09 00:00 JST から 2027-01-15 23:59:59 JST までだけ B（`apps/lp/b/index.html`）を返す
- `worker.js`: このリポジトリの `/` 振り分け入口。本番 `visiontokyo-lp-v2` の全ルート置換には使わない
