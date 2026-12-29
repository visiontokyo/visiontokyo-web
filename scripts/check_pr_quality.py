
#!/usr/bin/env python3
"""LP・ページ変更時のClaude Opus制作証跡と品質チェックを検査する。"""
import argparse
import fnmatch
import hashlib
import json
import os
import re
import subprocess
import sys
from pathlib import Path, PurePosixPath

ROOT = Path(__file__).resolve().parents[1]
PAGE_ROOTS = ("apps/", "lp/", "pages/", "yt/", "shared/", "workers/")
CHECKBOXES = (
    "Claude Opusの実制作証跡を添付し、対象ファイルとの一致を確認した",
    "STANDARD_QC_FLOW_v2で80点以上、必須NGゼロを確認した",
    "Diff Checkを完了し、意図しない差分がゼロであることを確認した",
)


def is_evidence(name):
    base = PurePosixPath(name).name
    return base == "provenance.json" or fnmatch.fnmatchcase(base, "opus-*-audit.json")


def is_qc(name):
    base = PurePosixPath(name).name
    return base in {"qc.json", "qc-report.json"} or fnmatch.fnmatchcase(base, "qc-*.json")


def is_page(name):
    p = PurePosixPath(name)
    if is_evidence(name) or is_qc(name):
        return False
    if name.startswith("reviews/"):
        return False
    if p.name == "README.md" or p.name == ".gitkeep":
        return False
    # Worker JS is routing/measurement code, not a visual LP page.
    if name.startswith("workers/") and p.suffix.lower() in {".js", ".mjs"}:
        return False
    if name.startswith(PAGE_ROOTS):
        return True
    return p.suffix.lower() in {".html", ".htm"}


def git(root, *args):
    return subprocess.check_output(["git", "-C", str(root), *args], stderr=subprocess.DEVNULL)


def changed_files(root, base, head):
    # 名前変更は削除と追加の両方として扱い、移動元も検査対象にする。
    raw = git(root, "diff", "--name-only", "--no-renames", "-z", base, head, "--")
    return sorted(set(filter(None, raw.decode("utf-8").split("\0"))))


def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def resolve(root, evidence, value):
    if not isinstance(value, str) or not value:
        return None
    value = value.replace("\\", "/")
    if value.startswith("/") or ".." in PurePosixPath(value).parts:
        return None
    candidates = [root / value, (root / evidence).parent / value]
    for c in candidates:
        try:
            rel = c.resolve().relative_to(root.resolve()).as_posix()
        except ValueError:
            continue
        if c.is_file() and not c.is_symlink():
            return rel
    # 削除されたファイルも、正規化したパスとして扱う。
    return PurePosixPath(value).as_posix()


def models(node):
    result = []
    for key in ("model", "model_name", "generator", "generated_by"):
        value = node.get(key)
        if isinstance(value, str):
            result.append(value)
    value = node.get("models")
    if isinstance(value, list):
        result.extend(v for v in value if isinstance(v, str))
    usage = node.get("modelUsage")
    if isinstance(usage, dict):
        result.extend(str(k) for k in usage)
    return result


def opus(values):
    return any(re.search(r"(?:^|[^a-z])(?:claude[-_ ]?)?opus(?:$|[^a-z])", v.lower()) for v in values)


def evidence_outputs(root, name, data):
    """成功したClaude Opusの出力として記録された (パス, SHA-256) を返す。"""
    outputs = set()

    def walk(node, inherited):
        if isinstance(node, list):
            for item in node:
                walk(item, inherited)
            return
        if not isinstance(node, dict):
            return
        if node.get("is_error") is True or node.get("exit_code", 0) not in (0, None):
            return
        own = models(node)
        current = own if own else inherited
        if opus(current):
            digest = next((node[k] for k in ("output_sha256", "sha256", "after_sha256") if isinstance(node.get(k), str)), None)
            for key in ("output_html", "output_file", "output", "path", "file"):
                if digest and isinstance(node.get(key), str):
                    resolved = resolve(root, name, node[key])
                    if resolved:
                        outputs.add((resolved, digest.lower()))
        for key in ("runs", "outputs", "files", "artifacts", "results", "output_files"):
            child = node.get(key)
            if isinstance(child, dict):
                for path, value in child.items():
                    if isinstance(value, str):
                        if opus(current):
                            resolved = resolve(root, name, path)
                            if resolved:
                                outputs.add((resolved, value.lower()))
                    elif isinstance(value, dict):
                        merged = dict(value)
                        merged.setdefault("path", path)
                        walk(merged, current)
            elif isinstance(child, list):
                walk(child, current)

    walk(data, [])
    return outputs


def qc_files(root, name, qc):
    result = {}
    files = qc.get("files", {})
    if isinstance(files, dict):
        for path, digest in files.items():
            resolved = resolve(root, name, path)
            if resolved and isinstance(digest, str):
                result[resolved] = digest.lower()
    elif isinstance(files, list):
        for item in files:
            if isinstance(item, dict):
                resolved = resolve(root, name, item.get("path"))
                digest = item.get("sha256")
                if resolved and isinstance(digest, str):
                    result[resolved] = digest.lower()
    return result


def flat_qc_from_evidence(data):
    """provenance の公開用フラット項目を品質チェック記録へ写す。"""
    if not any(key in data for key in ("qc_score", "diff_check_passed", "playwright_viewports")):
        return None
    diff_passed = data.get("diff_check_passed") is True
    return {
        "standard": data.get("standard", "STANDARD_QC_FLOW_v2"),
        "score": data.get("qc_score"),
        "mandatory_ng": data.get("mandatory_ng", 0),
        "verdict": data.get("verdict", "pass"),
        "diff_check": {
            "completed": diff_passed,
            "unintended_differences": 0 if diff_passed else 1,
        },
        "viewports": data.get("playwright_viewports"),
        "files": data.get("files", {}),
        "deleted_files": data.get("deleted_files", []),
    }


def qc_errors(qc):
    errors = []
    standard = str(qc.get("standard", "")).removesuffix(".md")
    if standard != "STANDARD_QC_FLOW_v2":
        errors.append("品質チェックの基準がSTANDARD_QC_FLOW_v2ではありません。")
    score = qc.get("score")
    if not isinstance(score, (int, float)) or isinstance(score, bool) or not 80 <= score <= 100:
        errors.append("品質チェックの点数が80点以上100点以下ではありません。")
    ng = qc.get("mandatory_ng")
    if not ((isinstance(ng, int) and not isinstance(ng, bool) and ng == 0) or ng == []):
        errors.append("必須NGがゼロであることを確認できません。")
    if str(qc.get("verdict", "")).lower() not in {"pass", "go", "passed"}:
        errors.append("品質チェックが合格ではありません。")
    diff = qc.get("diff_check")
    if not isinstance(diff, dict) or diff.get("completed") is not True:
        errors.append("Diff Checkが完了していません。")
    else:
        differences = diff.get("unintended_differences")
        if not ((isinstance(differences, int) and not isinstance(differences, bool) and differences == 0) or differences == []):
            errors.append("Diff Checkに意図しない差分が残っています。")
    viewports = qc.get("viewports")
    normalized = {str(v).replace("×", "x").replace(" ", "") for v in viewports} if isinstance(viewports, list) else set()
    if not {"390x844", "375x667"}.issubset(normalized):
        errors.append("390×844と375×667の両方の表示確認が必要です。")
    return errors


def evaluate(root, changes, body=None):
    root = Path(root)
    pages = [c for c in changes if is_page(c)]
    if not pages:
        return [], "LP・ページの変更がないため、制作証跡と品質チェックは不要です。"
    errors = []
    produced = set()
    reports = []
    found_evidence = False

    for name in changes:
        path = root / name
        if not path.is_file() or not (is_evidence(name) or is_qc(name)):
            continue
        if path.is_symlink():
            errors.append(f"{name}: シンボリックリンクは証跡に使えません。")
            continue
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except (ValueError, UnicodeDecodeError):
            errors.append(f"{name}: JSONを読み取れません。")
            continue
        if not isinstance(data, dict):
            errors.append(f"{name}: JSONオブジェクトが必要です。")
            continue
        if is_evidence(name):
            found_evidence = True
            produced.update(evidence_outputs(root, name, data))
            for key in ("qc", "quality_check"):
                if isinstance(data.get(key), dict):
                    reports.append((name, data[key]))
            flat = flat_qc_from_evidence(data)
            if flat:
                reports.append((name, flat))
        else:
            reports.append((name, data))

    if not found_evidence:
        errors.append("今回の変更に provenance.json または opus-*-audit.json を追加・更新してください。")

    valid_qc = set()
    deleted_qc = set()
    report_errors = []
    for name, qc in reports:
        errs = qc_errors(qc)
        if errs:
            report_errors.extend(f"{name}: {e}" for e in errs)
            continue
        valid_qc.update({(p, d) for p, d in qc_files(root, name, qc).items()})
        deleted = qc.get("deleted_files", [])
        if isinstance(deleted, list):
            deleted_qc.update(x for x in deleted if isinstance(x, str))

    for name in pages:
        path = root / name
        if path.is_symlink():
            errors.append(f"{name}: シンボリックリンクは公開できません。")
        elif path.is_file():
            digest = sha(path)
            if (name, digest) not in produced:
                errors.append(f"{name}: 現在の内容と一致するClaude Opusの制作証跡がありません。")
            if (name, digest) not in valid_qc:
                errors.append(f"{name}: 現在の内容に対する合格済みの品質チェックがありません。")
        elif name not in deleted_qc:
            errors.append(f"{name}: 削除・移動に対する品質チェックがありません。")

    if report_errors and any("品質チェック" in e for e in errors):
        errors.extend(report_errors)

    if body is not None:
        for label in CHECKBOXES:
            pattern = r"(?m)^\s*[-*]\s+\[[xX]\]\s+" + re.escape(label) + r"\s*$"
            if not re.search(pattern, body):
                errors.append(f"PR本文の必須確認欄が未チェックです：{label}")
    return errors, f"LP・ページの変更 {len(pages)} 件を検査しました。"


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--base")
    ap.add_argument("--head", default="HEAD")
    ap.add_argument("--event", default=os.environ.get("GITHUB_EVENT_PATH"))
    ap.add_argument("--production", action="store_true")
    args = ap.parse_args()
    body = None
    base, head = args.base, args.head
    try:
        if not base and args.event:
            event = json.loads(Path(args.event).read_text(encoding="utf-8"))
            if "pull_request" in event:
                pr = event["pull_request"]
                base = pr["base"]["sha"]
                head = pr["head"]["sha"]
                body = pr.get("body") or ""
            elif args.production:
                base = event.get("before")
                head = event.get("after") or "HEAD"
        if not base:
            raise ValueError("比較元のコミットがありません。")
        if set(base) == {"0"}:
            # 空リポジトリへの初回投入。公開内容の安全検査は別途実行する。
            print("初回投入のため、比較元はありません。")
            return 0
        if not args.production:
            base = git(ROOT, "merge-base", base, head).decode().strip()
        changes = changed_files(ROOT, base, head)
        errors, message = evaluate(ROOT, changes, body)
    except (OSError, ValueError, KeyError, subprocess.CalledProcessError) as e:
        print(f"品質ゲートを実行できません：{type(e).__name__}")
        return 1
    print(message)
    for error in errors:
        print("不合格: " + error)
    return 1 if errors else 0


if __name__ == "__main__":
    sys.exit(main())
