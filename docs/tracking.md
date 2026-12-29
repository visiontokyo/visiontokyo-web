# 計測ルール

## 引き継ぐUTMパラメータ
- utm_source
- utm_medium
- utm_campaign
- utm_content

## YouTube下LP（/yt/）確定UTM命名規則（YouTube担当確定版）
YouTube動画IDは大文字やハイフンが混ざるため、すべて小文字の正規表現準拠コードを使用します。

| パラメータ | 値・例 | 正規表現 |
|---|---|---|
| `utm_source` | `youtube` | `^youtube$` |
| `utm_medium` | `profile`（チャンネルプロフィール）／`video`（通常動画の概要欄） | `^[a-z][a-z0-9_]{2,31}$` |
| `utm_campaign` | 月次 `seiso_tsuyakami_<yyyymm>`（例：`seiso_tsuyakami_202612`、`seiso_tsuyakami_202701`） | `^seiso_tsuyakami_20[0-9]{2}(0[1-9]|1[0-2])$` |
| `utm_content` | プロフィール導線 `yt_profile_main` ／ 動画別 `<キュー番号>_<担当>`（例：`y035_stylista`、`y148_stylistb`） | `^[a-z][a-z0-9_]{2,63}$` |

- Shortsは概要欄・コメント欄のURLがクリック不可のため、実クリックの主導線はチャンネルプロフィール欄（`utm_content=yt_profile_main`）となります。
- 月替わりで `utm_campaign` が切り替わっても、集計時は `campaign_family=seiso_tsuyakami` で横断合算し、`campaign_month` で月次分解します。

## 計測の原則
- 公式LINEへのクリック時は、許可した4つのUTMを /r/youtube のクエリとして引き継ぎます。
- HPBへのクリック時は、4つのUTMとクーポンIDを自社の `hpb_click` イベントに記録し、HPBリンクにもUTMを付けます。**HPBクリックとSALON BOARDの実予約は別テーブル（`lp_ab_events` と `salonboard_actual_bookings`）で厳格に分離し、決して混同しません。**
- プロフィールから直接 `/r/youtube` へ入った登録は「直接LINE」、LPから入った登録は「LP経由LINE」として分けます。再登録も別に数えます。
- 許可していないパラメータや、形式が不正な値は引き継ぎません。氏名、電話番号、メール、LINE IDをURLへ入れないでください。
- LP表示は同じ訪問・同じ流入情報につき60秒間で1回記録します。`vt_test=1` または `measurement_test=1` のアクセスはテストとして分離記録（`is_test=1`）し、本番集計およびAB比率判定に含めません。
- クローラー／ボット（`facebookexternalhit`、`Facebot`、`Meta-ExternalAgent`、`Googlebot`、`bingbot`、`Twitterbot`、`Slackbot`、`LINE-Poker`、`HeadlessChrome`、`Playwright` 等）には `vt_ab_arm` Cookieを付与せず、PVカウントおよび45:55不均衡検知の対象外とします。

## 接続と初期状態
- プレビューや未承認環境では外部送信を行わず、ページ内の `window.vtEvents` / `dataLayer` に保持します。
- `/yt/` の外部送信フックは `/api/lp-event` へ `navigator.sendBeacon`（フォールバック `fetch(..., { keepalive: true })`）で非同期送信し、送信失敗時もリンク遷移を一切ブロックしません。
- `AB_ENABLED=true` および本番Worker昇格はオーナー承認後にのみ有効化します。

## ABテスト
- 広告LP（`/`）とYouTube下LP（`/yt/`）は別の実験ID・Cookie（`vt_ab_arm_meta` / `vt_ab_arm_yt`）を使い、それぞれ50:50でA/Bに振り分けます。
- 割当比率が45:55を超えた場合は自動停止ガード（`HALT_SRM`）が働き、`AB_KILL_SWITCH=1` で即時全員A版へ戻せます。
- 1回のテストで変えるのは1テーマのみ。7日以上かつ各側LP表示400以上、主指標+20%以上で勝敗判定します。LP・広告・予算の変更は必ず別日に行います。
