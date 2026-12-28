#!/usr/bin/env python3
"""GitHub ActionsのYAMLと基本構造を検査する。"""
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]

def check(path, yaml):
    errors = []
    data = yaml.load(path.read_text(encoding="utf-8"), Loader=yaml.BaseLoader)
    if not isinstance(data, dict):
        return ["ワークフローがマッピングではありません。"]
    if not data.get("on"):
        errors.append("on がありません。")
    jobs = data.get("jobs")
    if not isinstance(jobs, dict) or not jobs:
        return errors + ["jobs がありません。"]
    if "pull_request_target" in str(data.get("on")):
        errors.append("pull_request_target は使用できません。")
    for name, job in jobs.items():
        if not isinstance(job, dict) or not job.get("runs-on") or not isinstance(job.get("steps"), list):
            errors.append(f"{name}: runs-on または steps がありません。")
            continue
        needs = job.get("needs", [])
        if isinstance(needs, str):
            needs = [needs]
        for need in needs:
            if need not in jobs:
                errors.append(f"{name}: 存在しない依存ジョブです。")
        for step in job["steps"]:
            if not isinstance(step, dict) or (("run" in step) == ("uses" in step)):
                errors.append(f"{name}: step には run または uses の一方が必要です。")
    return errors

def main():
    try:
        import yaml
    except ImportError:
        print("PyYAMLが必要です。python3 -m pip install PyYAML==6.0.2")
        return 1
    paths = sorted((ROOT / ".github/workflows").glob("*.y*ml"))
    count = 0
    for path in paths:
        try:
            errors = check(path, yaml)
        except yaml.YAMLError:
            errors = ["YAMLの構文エラーです。"]
        for error in errors:
            count += 1
            print(f"{path.relative_to(ROOT)}: {error}")
    print(f"ワークフロー数: {len(paths)} / エラー数: {count}")
    return 1 if count or not paths else 0

if __name__ == "__main__":
    sys.exit(main())
