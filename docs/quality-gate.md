# LP・ページ変更時の品質ゲート

## 対象
- apps/、lp/、pages/、yt/、shared/、workers/ 配下の追加・変更・削除・移動を検査します。それ以外の場所にあるHTMLも対象です。
- README.md、.gitkeep、reviews/ 配下の審査記録だけの変更は対象外です。
- workers/ 配下の .js / .mjs は振り分け・計測コードであり、見た目のLPページではないため、このゲートの対象外です。LPのHTMLは引き続き対象です。
- 構造だけの初回PRや、LP・ページを変更しないPRは、このゲートを通過します。秘密情報の検査とビルドは引き続き実行します。
- 削除・移動も変更として検出します。

## 提出するもの
今回のPRで、次のファイルを reviews/<変更名>/ などに追加または更新します。過去のPRから残っているだけの証跡は使いません。

1. **Claude Opusの制作証跡**：provenance.json または opus-*-audit.json のどちらか1種類で構いません。両方ある場合は両方を読みます。
2. **品質チェック記録**：qc.json または qc-*.json。制作証跡の中に qc として記録しても構いません。

元の実行記録には、メールアドレス、セッションID、ローカルパスなどが含まれることがあります。そのままコピーせず、公開してよい項目だけを書き出してください。画像は非公開の場所に保存し、PRにも公開しないでください。

### 制作証跡の形式
以下は説明用です。実際の値に置き換えて作成してください。

    {
      "model": "claude-opus",
      "files": {
        "apps/lp/meta/index.html": "<ファイルのSHA-256>"
      }
    }

既存形式の runs 配列（各要素の model、output_file または output_html、output_sha256）と、最上位の model、output_html、output_sha256 も認識します。files はパスとSHA-256の対応表、または path と sha256 を持つ配列です。失敗した実行や、Claude Opus以外の実行は証跡として扱いません。

### 品質チェック記録の形式
STANDARD_QC_FLOW_v2 に従います。

    {
      "standard": "STANDARD_QC_FLOW_v2",
      "score": 80,
      "mandatory_ng": 0,
      "verdict": "pass",
      "diff_check": {
        "completed": true,
        "unintended_differences": 0
      },
      "viewports": ["390x844", "375x667"],
      "files": {
        "apps/lp/meta/index.html": "<ファイルのSHA-256>"
      },
      "deleted_files": []
    }

- 80点以上、必須NGゼロ、Diff Check完了、意図しない差分ゼロが必要です。
- 不合格の場合は最大3回まで差し戻し、それでも不合格なら担当責任者へ報告します。
- 確認後にファイルが変わった場合は、SHA-256が一致しなくなるため再確認が必要です。
- 削除したファイルは deleted_files にリポジトリルートからの相対パスで記載します。
- PR本文の必須確認欄3つにチェックを入れます。PR本文を編集するとCIが再実行されます。

## ローカル実行

    python3 scripts/check_pr_quality.py --base origin/main --head HEAD

プレビューは品質チェックに使うため、秘密情報の検査とビルドが通れば、有効化済みの環境で作成できます。必須チェック validate と本番デプロイでは品質ゲートが必要です。このゲートはファイルの整合性を検査するもので、制作元を暗号学的に証明するものではありません。
