# ブランチとデプロイ

## ブランチ運用

- main は本番用です。直接push、強制push、削除を禁止し、PR経由でのみ変更します。
- 最新のmainから、1依頼につき1本の仮ブランチを作ります。
- 名前は <担当>/<対象>-<内容>-<YYYYMMDD>。担当は hub、ads、edit、soumu、qa、hisho、claude、codex、owner です。
- ABテストは feat/lp-ab-<仮説>-<YYYYMMDD>、YouTube下LPは feat/lp-ab-yt-<内容>-<YYYYMMDD> も使えます。
- 例：ads/lp-hero-copy-20261229。同じ日の2本目は末尾に -2 を付けます。
- マージ方式はSquashまたは通常のMergeに統一します。Rebase mergeは使わないでください。本番処理は、PRのマージ結果と一致するコミットだけを受け付けます。
- 必須チェックは validate です。管理者にも保護を適用します。

## プレビュー

1. PRの作成・更新時に秘密情報と個人情報を検査します。
2. ENABLE_PREVIEW_DEPLOY=true の場合、プレビュー専用のCloudflare Pagesへ pr-<PR番号> としてデプロイします。
3. デプロイ固有のURLとコミット番号をPRコメントへ投稿します。同じPRではコメントを更新します。
4. 担当者はURLをPR本文とチャット報告にも転記します。
5. フォークからのPRには秘密情報を渡しません。

プレビューでは検索避けのヘッダーを付け、外部スクリプトと外部通信、フォーム送信を制限します。このため、外部素材や計測を含む既存LPは表示が変わる場合があります。必要なら、承認後にプレビュー専用の表示方法を調整してください。プレビューはCloudflare Accessで閲覧制限することを推奨します。Accessで制限すると、現在の自動表示確認は失敗します。その場合は、認証付きの表示確認を追加してから有効化してください。

## 本番

- mainへのpushで起動しますが、マージ済みPRに対応しない直接pushは停止します。
- GitHub Environment production に @visiontokyo の必須承認と、main限定のデプロイ制限が必要です。
- オーナー本人がPRへ 本番反映OK: <PRの最新コミット40桁> とコメントします。PR本文のチェック欄だけでは承認になりません。
- この確認は、@visiontokyo のアカウントを自動処理が共用しないことが前提です。Botには別の認証を使うか、本人名義で承認コメントを自動投稿しない運用にしてください。
- デプロイ後、各ページのHTTP応答と内容を確認します。担当者はスマホ幅・パソコン幅でも表示を確認します。
- 失敗時は実行サマリーに残した直前のCloudflareデプロイIDを確認します。コードを戻す場合はrevertのPRを作ります。緊急時にCloudflare上で戻す操作も、オーナーの承認後に行います。

## 既存環境の保護

既存LP visiontokyo-lp-v2 はCloudflare Workerです。このひな形は、分離した静的Pagesプロジェクトにだけデプロイします。Workerを更新するコマンドはありません。

次の既存名はデプロイ先として拒否します。

- visiontokyo-lp-v2
- vision-tokyo-line-harness
- visiontokyo-line-capi
- visiontokyo-line-capi-test
- vision-line-webhook-proxy
- filmpalette-portal
- filmpalette-tiktok-lp

独自ドメインやデータ接続が付いたPagesプロジェクトも拒否します。したがって、現時点では https://visiontokyo.jp/ の切り替えはできません。既存LPをこの仕組みへ移すには、現行本番のソース、Workerの振り分け、計測、バインディングを確認し、専用の移行PRを作る必要があります。

## 初回投入前に確認・設定する項目

以下はオーナーの承認後に設定します。新しいCloudflareプロジェクト名はまだ決めていません。

| 種類 | 保存場所 | 名前 | 内容 |
|---|---|---|---|
| Secret | preview / production 環境それぞれ | CLOUDFLARE_API_TOKEN | 対象Pagesだけに限定した別々のトークン |
| Secret | preview / production 環境それぞれ | CLOUDFLARE_ACCOUNT_ID | CloudflareアカウントID |
| Variable | リポジトリ | CF_PREVIEW_PAGES_PROJECT | プレビュー専用Pages名 |
| Variable | リポジトリ | CF_PRODUCTION_PAGES_PROJECT | 本番用の分離Pages名 |
| Variable | preview 環境 | CF_PREVIEW_APPROVED_PROJECT | 承認済みプレビュー先。上と同じ値 |
| Variable | production 環境 | CF_PRODUCTION_APPROVED_PROJECT | 承認済み本番先。上と同じ値 |
| Variable | リポジトリ | ENABLE_PREVIEW_DEPLOY | 初期値は未設定またはfalse |
| Variable | リポジトリ | ENABLE_PRODUCTION_DEPLOY | 初期値は未設定またはfalse |

1. 両方のPagesをDirect Uploadで事前作成します。Cloudflare側のGit自動デプロイは接続しません。
2. プレビュー用の本番ブランチ名は preview-base、本番用は main にします。
3. 現行本番と一致するLPを移行します。戻し先の版は GitHub Secrets の CF_ROLLBACK_VERSION_ID に記録します。移行直前に現行版と再確認し、取り消された未デプロイ版を土台にしないでください。
4. 各アプリの入口を apps/<対象>/index.html にそろえ、絶対パスの画像やリンクが /lp/ などの配下でも動くか確認します。
5. GitHubのプランで、リポジトリのブランチ保護とEnvironmentの必須承認が使えるか確認します。使えない場合、本番を有効にしません。
6. GITHUB_TOKEN でブランチ保護、Environment、PRコメントを読み取れるか確認します。読み取れない場合も処理は停止します。
7. GitHub Actionsは現在メジャーバージョン指定です。有効化前に、確認済みコミットSHAへの固定を検討してください。
8. まずプレビューだけを有効にし、確認後に本番を有効にします。

## 追加の計測設定
| 種類 | 名前 | 内容 |
|---|---|---|
| Secret | CF_ROLLBACK_VERSION_ID | 移行前の戻し先 |
| Secret | PUBLIC_LINE_HARNESS_URL | 公式LINE計測の接続先 |
| Secret | PUBLIC_HPB_URL | 予約サイトの接続先 |
| Secret | PUBLIC_LP_EVENTS_URL | LP計測イベントの送信先 |
| Secret | PUBLIC_HPB_COUPON_ID | 予約クーポンの識別子 |
| Variable | ENABLE_LP_TRACKING | 初期値は未設定またはfalse |

ブラウザへ配信される遷移先は公開情報になります。秘密の認証情報をこれらの遷移先に含めないでください。
