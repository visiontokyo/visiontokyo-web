#!/usr/bin/env python3
"""分離したCloudflare Pagesプロジェクト専用のデプロイ。既存Workerは操作しない。"""
import argparse
import json
import os
import re
import subprocess
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
WRANGLER = "wrangler@4.77.0"
PROTECTED = {
    "visiontokyo-lp-v2",
    "vision-tokyo-line-harness",
    "visiontokyo-line-capi",
    "visiontokyo-line-capi-test",
    "vision-line-webhook-proxy",
    "filmpalette-portal",
    "filmpalette-tiktok-lp",
}
PROTECTED_DOMAINS = {"visiontokyo.jp", "www.visiontokyo.jp"}

def stop(message):
    raise SystemExit("停止: " + message)

def env(name):
    value = os.environ.get(name, "").strip()
    if not value:
        stop(f"{name} が未設定です。")
    return value

def request(url, token, method="GET", body=None):
    data = None if body is None else json.dumps(body).encode()
    req = urllib.request.Request(url, data=data, method=method, headers={
        "Authorization": "Bearer " + token,
        "Accept": "application/json",
        "Content-Type": "application/json",
        "User-Agent": "visiontokyo-deploy",
    })
    try:
        with urllib.request.urlopen(req, timeout=30) as res:
            return json.load(res)
    except urllib.error.HTTPError as e:
        stop(f"API確認に失敗しました（HTTP {e.code}）。設定または権限を確認してください。")
    except (urllib.error.URLError, TimeoutError):
        stop("APIへ接続できませんでした。")

def gh(path, method="GET", body=None):
    repo = env("GITHUB_REPOSITORY")
    if repo != "visiontokyo/visiontokyo-web":
        stop("対象リポジトリが一致しません。")
    return request(f"https://api.github.com/repos/{repo}{path}", env("GITHUB_TOKEN"), method, body)

def gh_all(path):
    result = []
    for page in range(1, 101):
        sep = "&" if "?" in path else "?"
        rows = gh(f"{path}{sep}per_page=100&page={page}")
        if not isinstance(rows, list):
            stop("GitHub APIの応答形式が想定と異なります。")
        result.extend(rows)
        if len(rows) < 100:
            return result
    stop("GitHub APIのページ数が上限を超えました。")

def cf(path):
    account = env("CLOUDFLARE_ACCOUNT_ID")
    data = request(
        f"https://api.cloudflare.com/client/v4/accounts/{urllib.parse.quote(account, safe='')}{path}",
        env("CLOUDFLARE_API_TOKEN"),
    )
    if not data.get("success"):
        stop("Cloudflareの確認に失敗しました。")
    return data["result"]

def event():
    return json.loads(Path(env("GITHUB_EVENT_PATH")).read_text(encoding="utf-8"))

def output(name, value):
    if "\n" in value or "\r" in value:
        stop("出力値が不正です。")
    with open(env("GITHUB_OUTPUT"), "a", encoding="utf-8") as f:
        f.write(f"{name}={value}\n")

def summary(text):
    path = os.environ.get("GITHUB_STEP_SUMMARY")
    if path:
        with open(path, "a", encoding="utf-8") as f:
            f.write(text + "\n")

def target(mode):
    preview = env("CF_PREVIEW_PAGES_PROJECT")
    production = env("CF_PRODUCTION_PAGES_PROJECT")
    if preview == production:
        stop("プレビューと本番は別のPagesプロジェクトにしてください。")
    for name in (preview, production):
        if not re.fullmatch(r"[a-z0-9][a-z0-9-]{0,57}", name):
            stop("Pagesプロジェクト名の形式が不正です。")
        if name in PROTECTED:
            stop("既存の保護対象へのデプロイは禁止されています。")
    name = preview if mode == "preview" else production
    approved = env("CF_PREVIEW_APPROVED_PROJECT" if mode == "preview" else "CF_PRODUCTION_APPROVED_PROJECT")
    if name != approved:
        stop("デプロイ先が環境側で承認された対象と一致しません。")
    project = cf("/pages/projects/" + urllib.parse.quote(name, safe=""))
    if project.get("name") != name:
        stop("Cloudflare上のプロジェクトが一致しません。")
    if project.get("source"):
        stop("CloudflareのGit連携が有効です。二重デプロイを防ぐため停止します。")
    subdomain = project.get("subdomain", "")
    if not re.fullmatch(r"[a-z0-9-]+\.pages\.dev", subdomain):
        stop("Pagesのドメインを確認できません。")
    domains = set(project.get("domains") or [])
    if domains - {subdomain, name + ".pages.dev"} or domains & PROTECTED_DOMAINS:
        stop("独自ドメインが接続されています。既存サイトへの切替は別途承認が必要です。")
    if mode == "production" and project.get("production_branch") != "main":
        stop("本番Pagesプロジェクトの本番ブランチがmainではありません。")
    if mode == "preview" and project.get("production_branch") != "preview-base":
        stop("プレビュー用Pagesプロジェクトの本番ブランチを preview-base に設定してください。")
    configs = project.get("deployment_configs") or {}
    for config in configs.values():
        if not isinstance(config, dict):
            continue
        for key in ("d1_databases", "kv_namespaces", "r2_buckets", "services", "durable_object_namespaces", "env_vars", "queues", "hyperdrive"):
            if config.get(key):
                stop("対象Pagesプロジェクトにバインディングまたは環境変数があります。分離状態を確認してください。")
    return name, project

def production_guard():
    if env("GITHUB_EVENT_NAME") != "push" or env("GITHUB_REF") != "refs/heads/main":
        stop("mainへのマージ以外では本番デプロイできません。")
    sha = env("GITHUB_SHA")
    head = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=ROOT, text=True).strip()
    if head != sha:
        stop("チェックアウトしたコミットが一致しません。")
    branch = gh("/branches/main")
    if not branch.get("protected"):
        stop("mainのブランチ保護が有効ではありません。")
    if branch.get("commit", {}).get("sha") != sha:
        stop("mainに新しいコミットがあります。古いコミットはデプロイしません。")

    environment = gh("/environments/production")
    rules = environment.get("protection_rules") or []
    reviewers = [
        r.get("reviewer", {}).get("login", "").lower()
        for rule in rules if rule.get("type") == "required_reviewers"
        for r in rule.get("reviewers", [])
    ]
    if "visiontokyo" not in reviewers:
        stop("production環境に @visiontokyo の承認設定がありません。")
    policy = environment.get("deployment_branch_policy") or {}
    if not policy.get("custom_branch_policies"):
        stop("production環境をmain限定にしてください。")
    policies = gh("/environments/production/deployment-branch-policies").get("branch_policies") or []
    if len(policies) != 1 or policies[0].get("name") != "main" or policies[0].get("type", "branch") != "branch":
        stop("production環境の許可ブランチはmainだけにしてください。")

    pulls = gh_all(f"/commits/{sha}/pulls")
    merged = [
        p for p in pulls
        if p.get("merged_at")
        and p.get("merge_commit_sha") == sha
        and p.get("base", {}).get("ref") == "main"
        and (p.get("head", {}).get("repo") or {}).get("full_name") == "visiontokyo/visiontokyo-web"
    ]
    if len(merged) != 1:
        stop("このコミットに対応するマージ済みPRを確認できません。直接pushはデプロイしません。")
    pr = merged[0]
    expected = "本番反映OK: " + pr["head"]["sha"]
    comments = gh_all(f"/issues/{pr['number']}/comments")
    approvals = [
        c for c in comments
        if c.get("user", {}).get("login", "").lower() == "visiontokyo"
        and c.get("body", "").strip() == expected
    ]
    if not approvals:
        stop("オーナー本人による、対象コミットへの承認コメントがありません。")
    return pr

def smoke(url, mode):
    paths = ["/"]
    for app in ("lp", "official-site", "owned-media"):
        if (ROOT / "dist" / app / "index.html").is_file():
            paths.append(f"/{app}/")
    for extra in ("/lp/meta/", "/lp/youtube/", "/yt/"):
        if (ROOT / "dist" / extra.strip("/") / "index.html").is_file():
            paths.append(extra)
    for path in paths:
        last = ""
        for attempt in range(6):
            try:
                req = urllib.request.Request(url.rstrip("/") + path, headers={"User-Agent": "visiontokyo-smoke"})
                with urllib.request.urlopen(req, timeout=20) as res:
                    body = res.read()
                    local = ROOT / "dist" / path.strip("/") / "index.html"
                    if res.status == 200 and body == local.read_bytes():
                        if mode == "preview" and "noindex" not in (res.headers.get("X-Robots-Tag") or ""):
                            last = "noindexなし"
                        else:
                            break
                    else:
                        last = f"HTTP {res.status} または内容不一致"
            except urllib.error.HTTPError as e:
                last = f"HTTP {e.code}"
            except (urllib.error.URLError, TimeoutError):
                last = "接続エラー"
            if attempt < 5:
                time.sleep(5)
        else:
            stop(f"表示確認に失敗しました: {path} ({last})。Access保護下では確認方法の設定が必要です。")
    print(f"表示確認: {len(paths)} ページ正常")

def run_deploy(mode):
    if os.environ.get("DEPLOY_ENABLED") != "true":
        stop("デプロイは無効です。")
    if mode == "production":
        production_guard()
    else:
        if env("GITHUB_EVENT_NAME") != "pull_request":
            stop("プレビューはPRからのみ実行します。")
        pr = event()["pull_request"]
        if (pr.get("head", {}).get("repo") or {}).get("full_name") != "visiontokyo/visiontokyo-web":
            stop("フォークからのPRには秘密情報を渡しません。")
    name, project = target(mode)
    canonical = project.get("canonical_deployment") or {}
    previous = canonical.get("id") or "なし"
    summary(f"- デプロイ前のCloudflareデプロイID（{mode}）: {previous}")

    if mode == "preview":
        number = int(event()["pull_request"]["number"])
        branch = f"pr-{number}"
        sha = event()["pull_request"]["head"]["sha"]
    else:
        branch = "main"
        sha = env("GITHUB_SHA")

    cmd = [
        "npx", "--yes", WRANGLER, "pages", "deploy", "dist",
        "--project-name", name, "--branch", branch, "--commit-hash", sha,
        "--commit-dirty=true",
    ]
    run_env = dict(os.environ, WRANGLER_SEND_METRICS="false", CI="true")
    result = subprocess.run(cmd, cwd=ROOT, env=run_env, text=True, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    if result.returncode != 0:
        stop(f"Cloudflareへのデプロイに失敗しました（終了コード {result.returncode}）。Cloudflare側の状態を確認してください。")
    subdomain = project["subdomain"]
    urls = re.findall(r"https://[a-z0-9-]+\." + re.escape(subdomain) + r"(?![a-zA-Z0-9.-])", result.stdout)
    if not urls:
        stop("デプロイ結果のURLを確認できません。Cloudflare側を確認してください。")
    url = urls[-1]
    output("url", url)
    summary(f"- {mode}: {url}\n- 対象コミット: {sha}")
    smoke(url, mode)
    if mode == "production":
        smoke("https://" + subdomain, mode)

def comment():
    pr = event()["pull_request"]
    url = env("PREVIEW_URL")
    if not re.fullmatch(r"https://[a-z0-9.-]+\.pages\.dev", url):
        stop("プレビューURLが不正です。")
    sha = pr["head"]["sha"]
    marker = "<!-- visiontokyo-preview -->"
    lines = [marker, "## プレビュー", "", f"- 対象コミット：{sha}", f"- 全体：{url}"]
    for app, label in (("lp", "LP"), ("official-site", "公式サイト"), ("owned-media", "オウンドメディア")):
        if (ROOT / "apps" / app / "index.html").is_file():
            lines.append(f"- {label}：{url}/{app}/")
    lines += ["", "このURLとコミット番号をPR本文にも転記してください。本番には反映していません。"]
    body = "\n".join(lines)
    comments = gh_all(f"/issues/{pr['number']}/comments")
    own = [c for c in comments if c.get("user", {}).get("login") == "github-actions[bot]" and marker in c.get("body", "")]
    if own:
        gh(f"/issues/comments/{own[0]['id']}", "PATCH", {"body": body})
    else:
        gh(f"/issues/{pr['number']}/comments", "POST", {"body": body})

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("action", choices=["preview", "production", "comment"])
    args = ap.parse_args()
    if args.action == "comment":
        comment()
    else:
        run_deploy(args.action)

if __name__ == "__main__":
    main()
