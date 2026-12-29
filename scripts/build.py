#!/usr/bin/env python3
"""公開してよい静的ファイルだけを dist/ に集める。"""
import argparse
import json
import os
import shutil
import subprocess
import sys
import urllib.parse
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
APPS = {"lp": "LP", "official-site": "公式サイト", "owned-media": "オウンドメディア"}
ALLOWED = {".html", ".css", ".js", ".mjs", ".png", ".jpg", ".jpeg", ".webp", ".gif", ".svg", ".ico", ".woff", ".woff2", ".avif", ".mp4", ".webm"}
RESERVED_ROOT_FILES = {"index.html", "_headers", "robots.txt"}
RESERVED_ROOT_DIRS = {"shared", "lp", "official-site", "owned-media", "yt"}
SKIP_DIRS = {"reviews", "evidence", "qc"}

def is_reserved_public_path(rel):
    posix = rel.as_posix()
    if posix in RESERVED_ROOT_FILES:
        return True
    return bool(rel.parts) and rel.parts[0] in RESERVED_ROOT_DIRS


def copy_public(out):
    src = ROOT / "public"
    if src.is_symlink():
        raise SystemExit("シンボリックリンクは公開できません。")
    if not src.is_dir():
        return
    for p in sorted(src.rglob("*")):
        if p.is_symlink():
            raise SystemExit("シンボリックリンクは公開できません。")
        if not p.is_file():
            continue
        rel = p.relative_to(src)
        if any(part.startswith(".") for part in rel.parts):
            continue
        if any(part in SKIP_DIRS for part in rel.parts[:-1]):
            continue
        if is_reserved_public_path(rel):
            raise SystemExit("予約済みの公開パスは上書きできません。")
        if p.suffix.lower() not in ALLOWED:
            continue
        dest = out / rel
        if dest.exists():
            raise SystemExit("予約済みの公開パスは上書きできません。")
        dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(p, dest)


def public_config(mode):
    config = {"trackingEnabled": False, "lineBaseUrl": "", "hpbUrl": "", "eventsUrl": "", "couponId": ""}
    # プレビューでは本番の接続先を埋め込まず、計測も送信しない。
    if mode != "production":
        return config
    fields = {
        "lineBaseUrl": "PUBLIC_LINE_HARNESS_URL",
        "hpbUrl": "PUBLIC_HPB_URL",
        "eventsUrl": "PUBLIC_LP_EVENTS_URL",
    }
    for key, name in fields.items():
        value = os.environ.get(name, "").strip()
        if value:
            parsed = urllib.parse.urlsplit(value)
            if parsed.scheme != "https" or not parsed.netloc or parsed.username or parsed.password:
                raise SystemExit(f"{name} はHTTPSのURLにしてください。")
        config[key] = value
    config["couponId"] = os.environ.get("PUBLIC_HPB_COUPON_ID", "").strip()
    config["trackingEnabled"] = os.environ.get("ENABLE_LP_TRACKING") == "true"
    return config


def journal_config(mode):
    """JOURNAL記事計測の設定（LP用の VT_CONFIG とは別ファイル）。

    本番モードかつ ENABLE_JOURNAL_TRACKING=true のときだけ有効にする（送信先は計測側の既定値）。
    プレビュー・未有効時は無効（＝送信しない）。
    """
    enabled = mode == "production" and os.environ.get("ENABLE_JOURNAL_TRACKING") == "true"
    return (
        "/* JOURNAL記事計測の設定（ビルド時に生成）。 */\n"
        "window.VISION_JOURNAL_ENABLED = " + ("true" if enabled else "false") + ";\n"
    )


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--mode", choices=["preview", "production"], required=True)
    ap.add_argument("--allow-empty", action="store_true")
    args = ap.parse_args()
    subprocess.run([sys.executable, str(ROOT / "scripts/check_sensitive.py")], check=True)
    out = ROOT / "dist"
    if out.exists():
        shutil.rmtree(out)
    out.mkdir()
    present = []
    for app, label in APPS.items():
        src = ROOT / "apps" / app
        if not (src / "index.html").is_file():
            continue
        present.append((app, label))
        for p in sorted(src.rglob("*")):
            if p.is_symlink():
                raise SystemExit("シンボリックリンクは公開できません。")
            if not p.is_file():
                continue
            rel = p.relative_to(src)
            if any(part.startswith(".") for part in rel.parts):
                continue
            if any(part in SKIP_DIRS for part in rel.parts[:-1]):
                continue
            if p.suffix.lower() not in ALLOWED:
                continue
            dest = out / app / rel
            dest.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(p, dest)
    if args.mode == "production":
        for page in sorted(out.rglob("*.html")):
            if "計測確認用の雛形です" in page.read_text(encoding="utf-8"):
                raise SystemExit("計測確認用の雛形が残っているため、本番ビルドを停止します。")
    if not present and not args.allow_empty:
        raise SystemExit("公開対象がありません。apps/<対象>/index.html への既存サイト移行は初回投入前に確認・設定する項目です。")
    # 証跡や審査記録は公開物に含めない。
    shared_out = out / "shared"
    shared_out.mkdir(parents=True, exist_ok=True)
    tracking = ROOT / "shared" / "tracking.js"
    if tracking.is_symlink():
        raise SystemExit("シンボリックリンクは公開できません。")
    shutil.copyfile(tracking, shared_out / "tracking.js")
    # JOURNAL記事のビュー単位計測（LP計測とは別ファイル）。存在する場合だけ公開する。
    journal = ROOT / "shared" / "journal-measurement.js"
    if journal.is_symlink():
        raise SystemExit("シンボリックリンクは公開できません。")
    if journal.is_file():
        shutil.copyfile(journal, shared_out / "journal-measurement.js")
    # オウンドメディアのサイトマップ（.xml は通常の公開対象外のため個別に扱う）。
    sitemap = ROOT / "apps" / "owned-media" / "sitemap.xml"
    if sitemap.is_symlink():
        raise SystemExit("シンボリックリンクは公開できません。")
    if sitemap.is_file():
        (out / "owned-media").mkdir(parents=True, exist_ok=True)
        shutil.copyfile(sitemap, out / "owned-media" / "sitemap.xml")
    config = json.dumps(public_config(args.mode), ensure_ascii=True).replace("<", "\\u003c")
    (shared_out / "config.js").write_text("window.VT_CONFIG = " + config + ";\n", encoding="utf-8")
    (shared_out / "journal-config.js").write_text(journal_config(args.mode), encoding="utf-8")

    youtube = out / "lp" / "youtube"
    if youtube.is_dir():
        shutil.copytree(youtube, out / "yt")

    links = "".join(f'<li><a href="/{a}/">{label}</a></li>' for a, label in present)
    (out / "index.html").write_text(
        '<!doctype html><html lang="ja"><meta charset="utf-8"><title>VISION TOKYO</title><ul>' + links + "</ul></html>",
        encoding="utf-8",
    )
    if args.mode == "preview":
        (out / "_headers").write_text(
            "/*\n"
            "  X-Robots-Tag: noindex, nofollow\n"
            "  Referrer-Policy: no-referrer\n"
            "  Content-Security-Policy: default-src 'self'; img-src 'self' data:; media-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self'; form-action 'none'; frame-ancestors 'none'; base-uri 'self'\n",
            encoding="utf-8",
        )
        (out / "robots.txt").write_text("User-agent: *\nDisallow: /\n", encoding="utf-8")
    copy_public(out)
    print(f"ビルド対象: {len(present)} 件")

if __name__ == "__main__":
    main()
