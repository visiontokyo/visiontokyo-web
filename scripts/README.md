# scripts

build.py は公開用ファイルの作成、deploy.py は保護確認・デプロイ・表示確認、check_sensitive.py は秘密情報と個人情報の検査を行います。リポジトリ直下の `public/` がある場合、許可した静的ファイルを `dist/` 直下へ同じ相対パスでコピーします。

check_pr_quality.py はLP・ページ変更時の制作証跡と品質チェック、check_workflows.py はワークフローの構文を検査します。
