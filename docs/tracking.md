# LP・YouTube下LPの計測とABテスト

## 配置
| ソース | ビルド後のパス | 用途 |
|---|---|---|
| apps/lp/meta/ | /lp/meta/ | Meta広告LP |
| apps/lp/youtube/ | /lp/youtube/、/yt/ | YouTube下LP。/yt/ は提案パス |
| shared/tracking.js | /shared/tracking.js | 共通計測 |

現在のHTMLは計測確認用の雛形です。公開用ページはClaude Opusで制作し、品質ゲートを通してください。雛形が残っている間は本番ビルドを停止します。

## 入口
- YouTubeでリンクを置く場所は、チャンネルプロフィール（最優先）と、関連動画に紐づける通常動画の概要欄です。Shortsの概要欄と固定コメントは計測対象にしません。
- YouTube：/yt/?utm_source=youtube&utm_medium=shorts&utm_campaign=<theme>&utm_content=<slug>
- theme は英小文字の悩み別テーマです。
- slug はチャンネルプロフィールなら channel_profile、動画別なら <キュー番号>_<公開用の担当コード> です。担当コードには実名を使わず、公開用コードを割り当てます。動画との対応表は制限された環境に保存します。
- Meta：/lp/meta/?utm_source=meta&utm_medium=paid_social&utm_campaign=<campaign>&utm_content=<creative>
- リンクの掲載・変更はオーナー承認後に行います。

## 引き継ぎ
- utm_source、utm_medium、utm_campaign、utm_content の4つを、LPごとにセッション内で保持します。新しい流入パラメータがある場合は前の流入情報を置き換えます。
- YouTubeでは yt_content と yt_medium を補助情報として作ります。正本は utm_content です。任意の yt_placement も保持できます。
- utm_source=youtube、またはYouTube下LPでは、公式LINEの遷移先を /r/youtube?via=lp&... にします。それ以外の広告LPは /r/meta-ad?via=lp&... です。
- HPBへのクリック時は、4つのUTMとクーポンIDを自社の hpb_click イベントに記録し、HPBリンクにもUTMを付けます。HPB側でUTMが予約まで保持されるとは扱わず、予約はSALON BOARDと照合します。
- プロフィールから直接 /r/youtube へ入った登録は「直接LINE」、LPから入った登録は「LP経由LINE」として分けます。再登録も別に数えます。
- 許可していないパラメータや、形式が不正な値は引き継ぎません。氏名、電話番号、メール、LINE IDをURLへ入れないでください。
- LP表示は同じ訪問・同じ流入情報につき60秒間で1回記録します。vt_test=1 のアクセスはテストとして扱います。

## 接続と初期状態
- 初期状態とプレビューでは外部送信しません。イベントはページ内の VT_EVENTS に保持するだけです。
- 本番の接続先はGitHub Secretsの PUBLIC_LINE_HARNESS_URL、PUBLIC_HPB_URL、PUBLIC_LP_EVENTS_URL、PUBLIC_HPB_COUPON_ID からビルド時に設定します。ブラウザへ配信する遷移先URLは利用者から見えるため、公開してよいURLだけを設定してください。
- ENABLE_LP_TRACKING=true はオーナー承認後に設定します。
- Harnessが /r/youtube の引き継ぎパラメータを保存できるかは、有効化前に確認が必要です。

## ABテスト
- 広告LPとYouTube下LPは別の実験IDを使い、それぞれ50:50でA/Bに振り分けます。
- 広告LPはMeta広告経由、YouTube下LPは utm_source=youtube だけで集計します。
- 広告LPでは同時に1テストだけ行います。テスト中は共通部品を変更しません。
- 判定条件は visiontokyo-ops の docs/pdca.md と同じです。
