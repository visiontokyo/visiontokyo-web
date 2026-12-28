#!/usr/bin/env python3
"""秘密情報・個人情報の検査。検出した値そのものは表示しない。"""
import argparse
import fnmatch
import functools
import hashlib
import unicodedata
import os
import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]

PATTERNS = {
    "private_key": re.compile(r"-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----"),
    "github_token": re.compile(r"\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})\b"),
    "meta_token": re.compile(r"\bEAA[A-Za-z0-9]{30,}\b"),
    "aws_key": re.compile(r"\bAKIA[0-9A-Z]{16}\b"),
    "google_key": re.compile(r"\bAIza[0-9A-Za-z_-]{35}\b"),
    "slack_token": re.compile(r"\bxox[baprs]-[A-Za-z0-9-]{10,}\b"),
    "assigned_secret": re.compile(
        r"""(?i)(?:api[_-]?key|secret|token|password|passwd|client_secret)["']?\s*[:=]\s*["']([A-Za-z0-9_+/=.-]{16,})["']"""
    ),
    "bearer": re.compile(r"(?i)\bBearer\s+[A-Za-z0-9_.-]{24,}"),
    "email": re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}"),
    "phone": re.compile(
        r"(?<![A-Za-z0-9])(?:\+?81[-\s]?|0)(?:[789]0[-\s]?\d{4}[-\s]?\d{4}|[1-9]\d{0,3}-\d{1,4}-\d{3,4})(?![A-Za-z0-9])"
    ),
    "named_customer_field": re.compile(
        r"""(?i)["'](?:customer_?name|customerName|name_kana|line_display_name|phoneNumber)["']\s*:\s*["'][^"']+["']"""
    ),
}


PATTERNS.update({
    "anthropic_openai_key": re.compile(r"\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}"),
    "google_oauth": re.compile(r"\b(?:ya29\.[A-Za-z0-9_-]{20,}|1//[A-Za-z0-9_-]{30,}|GOCSPX-[A-Za-z0-9_-]{15,})"),
    "jwt": re.compile(r"\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}"),
    "webhook_url": re.compile(r"(?i)https?://(?:(?:canary\.|ptb\.)?discord(?:app)?\.com/api/webhooks/|hooks\.slack\.com/|hooks\.zapier\.com/|script\.google\.com/macros/)[^\s\"'<>]+"),
    "url_credentials": re.compile(r"https?://[^\s/:@]+:[^\s/@]+@"),
    "url_secret_query": re.compile(r"(?i)[?&](?:access_token|api_key|apikey|token|secret|password)=[A-Za-z0-9_.%-]{8,}"),
    "meta_internal_id": re.compile(r"\bact_[0-9]{5,}\b"),
    "long_numeric_id": re.compile(r"(?<![A-Za-z0-9])[0-9]{11,}(?![A-Za-z0-9])"),
    "uuid": re.compile(r"(?i)\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b"),
    "google_resource_url": re.compile(r"(?i)(?:docs|drive)\.google\.com/(?:[^\s\"'<>]*(?:/d/|/folders/|[?&]id=))[A-Za-z0-9_-]{10,}"),
    "discord_resource_url": re.compile(r"(?i)discord(?:app)?\.com/(?:channels|api/channels)/[0-9]+"),
    "line_id": re.compile(r"(?<![A-Za-z0-9])U[0-9a-f]{32}(?![A-Za-z0-9])|(?i:line\.me/(?:R/ti/p/|ti/p/)|lin\.ee/)[^\s\"'<>]+"),
    "local_private_path": re.compile("/" + r"(?:workspace/|Users/[A-Za-z0-9_.-]+|home/[A-Za-z0-9_.-]+|Volumes/)"),
    "assigned_internal_id": re.compile(
        r"""(?i)\b(?:[a-z0-9_]*(?:pixel|ad_account|adset|ad_set|campaign|spreadsheet|sheet|folder|drive|cloudflare_account|account|channel|guild|server|bot|discord|database|d1|kv|zone|project|session|canvas)[a-z0-9_]*_id|[a-z0-9_]*(?:PixelId|pixelId|accountId|sheetId|folderId|channelId))\b["']?\s*[:=]\s*["']?([A-Za-z0-9_-]{6,})"""
    ),
    "unquoted_secret": re.compile(
        r"""^\s*(?:export\s+)?[A-Z0-9_]*(?:API_KEY|SECRET|TOKEN|PASSWORD|PASSWD|WEBHOOK_URL)[A-Z0-9_]*\s*[:=]\s*([^\s"'#]+)"""
    ),
    "personal_field": re.compile(
        r"""(?i)["'](?:customer_?name|customerName|name_kana|line_display_name|line_user_id|lineUserId|phoneNumber|phone|tel|email|staff_name|full_name)["']\s*:\s*["'][^"']+["']"""
    ),
    "financial_raw_data": re.compile(
        r"""(?i)["'](?:sales_jpy|revenue|revenue_jpy|profit|profit_jpy|spend_jpy|spend|sales|売上|売上高|収支|利益)["']\s*:\s*-?[0-9][0-9_.]*"""
    ),
})

# 既知の個人名・内部識別子はハッシュで照合する。
KNOWN_HASHES = set([
    "11a0b6f8e5f938ba50619c86ef014065d6c4d6bfabbdfc51a972c60d536c3b67",
    "32a5076f81cd8608fb1460b95eaeb32ff3245f8a6abbf9de2e0367e965a8cc02",
    "340f5817d52f050b5bb8d23881900fdc3fb50d8d7a8201757c6ac456d525c582",
    "43bb13882a6c957fc3ba8f5471fadce1d68a4bd6292ed5fdf0f6c69cb0587f9a",
    "529381555a5cf4a9c74ae6695fbd365b072d3e0c3e08a193f4aeb84bd2c36728",
    "545fe30a44329e76d98977c7dda2dca439bedb4a7efd67923d3c0a21d40b2382",
    "948bd349974ea2e902c1fcc7febc15d0c2de13d907e93e67deff95d30a49bd55",
    "95f8233afb9c9976bc287f3419f47c7d5e2623604b741818fba9c41143370615",
    "9d043ff7735ac2b443b84b366eb45112dce65441c51a8a9e9ea3401ed9bd207e",
    "9efc2f7a62f4dd0127745aa86d81f2b8fa4424403cd90dc0001cda5b05f50fb1",
    "a47bb33602b2ddc21f03cd5a46483ca8ef24b91b5dfa783d1850d0294db3fae5",
    "adb830d78db869d1e31b4102704c661b74b5ab7ce73df4c814d86920a4c946ee",
    "b2198fc80763ccc5bc5c7eb23df6f632e4047dc1200480be4b1e5d1e73e6ca75",
    "b67221051aeda66cf419de89731c4e8ecff914a73adbb8afa2678ef0ec235f27",
    "b9cf0f4778222170bfc06c799056ca7f9f80acce4eabfd63bc59b69ce1c43dae",
    "d004669c4398fc6238aeaf2025c850153530817d5862f746006c7b6787811b34",
    "d0d4e8e621d7976d9eaa325329a31c7d4225b208539d71c8da3d5b6e1b12535a",
    "e0f2e895f1ad56827c28a37cafa83eeb6877e4d711961c72f37d28cb9d9656f0",
    "f267d617b686b8849fb2458b8badc39f5cf06eed22ee6710753b836aefa6c424",
    "fc5ffc5a6703bae74664a1603a7d20aef29aa7449750777a6f16f53b6c4ab42d",
])
KNOWN_PREFIXES = set([
    "0026f00eafdfe2710f0f65a5e42e3e4fa408ada895a3aa09ea2e08f4a7f680ce",
    "13c12b064b635e069c22d29d1decf8e952332e9492e17515705d7904c003a147",
    "148de9c5a7a44d19e56cd9ae1a554bf67847afb0c58f6e12fa29ac7ddfca9940",
    "1ede47e1681e96caa60566ce82503053676226cefbc6427dd216b44e963ecafb",
    "30decdf4274513937a5295af56ea082925e2c003e616f76156e9dec43f9164c6",
    "4b227777d4dd1fc61c6f884f48641d02b4d121d3fd328cb08b5531fcacdabf8a",
    "4c6ff2461396974940d832f3f0ce2a7624668028f9bff88ca807b1e9da44a407",
    "62c66a7a5dd70c3146618063c344e531e6d4b59e379808443ce962b3abd63c5a",
    "6b86b273ff34fce19d6b804eff5a3f5747ada4eaa22f1d49c01e52ddb7875b4b",
    "a1fce4363854ff888cff4b8e7875d600c2682390412a8cf79b37d0b11148b0fa",
    "ac2c2fe2a77e427f9cbb751835b1a88af595cc60744b46a951a9b69e0d6807a1",
    "b9524297b55f3fce2c3c89ba69d898828c86ef19ff1e4e1f1859d5287acd9795",
    "ca978112ca1bbdcafac231b39a23dc4da786eff8147c4e72b9807785afee48bb",
    "cd0aa9856147b6c5b4ff2b7dfee5da20aa38253099ef1b4a64aced233c9afe29",
    "d4735e3a265e16eee03f59718b9b5d03019c07d8b6c51f90da3a666eec13ab35",
    "de7d1b721a1e0632b7cf04edf5032c8ecffa9f9a08492152b926f1a5a7e765d7",
    "e6e6263f1e43bb0c464cc7d193835a22a0ff4968a895eaffa69c25473ace3b45",
    "ee222b9d0f8aaab823743d9f1dff8373f3f8482047f0c8413292e7d58152454c",
    "ef2d127de37b942baad06145e54b0c619a1f22327b2ebbcfbec78f5564afe39d",
    "f044d12b2a9f611b8c505b5ce1b6f52d755b8aead0a508cff89bebaef2048fe2",
])
KNOWN_LENGTHS = [2, 3, 4, 5, 6, 7, 8, 14, 16]

FORBIDDEN = [
    ".env", ".env.*", "*.pem", "*.key", ".dev.vars", ".dev.vars.*",
    "*.db", "*.sqlite", "*.sqlite3", "*.db-journal", "*.db-wal", "*.db-shm",
    "*.csv", "*.tsv", "*.xlsx", "*.xls", "*.xlsm", "*.ods", "*.log",
    "*.p12", "*.pfx", "*.jks", "*.keystore", "*.zip", "*.tar", "*.gz", "*.7z",
    "id_rsa*", "id_ed25519*", "*.sql", "*.bak", "*.ndjson", "*.jsonl", "*.mov", "*.m4a", "*.wav",
    "*secret*", "*token*", "*credential*",
]
ALLOWED_DOCS = {"docs/secrets-and-guardrails.md"}
FORBIDDEN_DIRS = {"exports", "data", "runtime", ".wrangler", "node_modules", ".venv", "private", "customers", "secrets", "raw", "raw-data"}
# 公開LPの画像・動画・Webフォント。バイナリでも内容検査を省略して通す。SVGはテキストとして検査する。
PUBLIC_WEB_ASSETS = {".jpg", ".jpeg", ".png", ".webp", ".svg", ".avif", ".ico", ".woff2", ".mp4", ".webm"}


def git(*args):
    return subprocess.check_output(["git", "-C", str(ROOT), *args], stderr=subprocess.DEVNULL)


def is_git_root():
    try:
        top = git("rev-parse", "--show-toplevel").decode().strip()
        return Path(top).resolve() == ROOT
    except (subprocess.CalledProcessError, FileNotFoundError):
        return False



@functools.lru_cache(maxsize=200000)
def digest(value):
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


@functools.lru_cache(maxsize=50000)
def known_matches(text):
    normalized = unicodedata.normalize("NFKC", text).lower()
    n = len(normalized)
    for i in range(n):
        if digest(normalized[i]) not in KNOWN_PREFIXES:
            continue
        for length in KNOWN_LENGTHS:
            if i + length > n:
                break
            part = normalized[i:i + length]
            if part.isascii():
                before = normalized[i - 1] if i else ""
                after = normalized[i + length] if i + length < n else ""
                if (before and before.isascii() and before.isalpha()) or (after and after.isascii() and after.isalpha()):
                    continue
            if digest(part) in KNOWN_HASHES:
                return True
    return False


def safe_reference(value):
    v = value.strip().strip("\"'")
    if not v or v in {"None", "null", "false", "true", "False", "True", "REPLACE_ME"}:
        return True
    if re.fullmatch(r"REPLACE_[A-Z0-9_]+", v):
        return True
    return v.startswith(("$", "$", "os.environ", "os.getenv", "env(", "<"))


def inspect(name, content):
    findings = []
    p = Path(name)
    base = p.name.lower()
    if name not in ALLOWED_DOCS and name != ".env.example" and any(fnmatch.fnmatch(base, pat) for pat in FORBIDDEN):
        findings.append((0, "forbidden_file"))
    if any(part in FORBIDDEN_DIRS or part.startswith("backup") for part in p.parts[:-1]):
        findings.append((0, "forbidden_directory"))
    if known_matches(name):
        findings.append((0, "sensitive_filename"))
    if content.startswith(b"SQLite format 3\x00"):
        findings.append((0, "database"))
    suffix = p.suffix.lower()
    public_asset = suffix in PUBLIC_WEB_ASSETS
    try:
        text = content.decode("utf-8")
    except UnicodeDecodeError:
        if public_asset and suffix != ".svg":
            return findings
        findings.append((0, "unreviewed_binary"))
        return findings
    if b"\x00" in content:
        if public_asset and suffix != ".svg":
            return findings
        findings.append((0, "unreviewed_binary"))
    denylist = [x.strip() for x in os.environ.get("PUBLIC_SCAN_DENYLIST", "").splitlines() if x.strip()]
    for lineno, line in enumerate(text.splitlines(), 1):
        normalized = unicodedata.normalize("NFKC", line)
        for kind, pattern in PATTERNS.items():
            for match in pattern.finditer(normalized):
                if kind in {"assigned_internal_id", "unquoted_secret", "assigned_secret"}:
                    value = match.group(1)
                    if safe_reference(value):
                        continue
                    if kind == "unquoted_secret":
                        if not re.fullmatch(r"[A-Za-z0-9_+/=.:-]{12,}", value):
                            continue
                        if re.fullmatch(r"[A-Z][A-Z0-9_]*", value):
                            continue
                    if kind == "assigned_internal_id" and not any(c.isdigit() for c in value):
                        continue
                findings.append((lineno, kind))
                break
        if known_matches(line):
            findings.append((lineno, "known_personal_or_internal_identifier"))
        if any(item in line for item in denylist):
            findings.append((lineno, "configured_denylist"))
        if name == ".env.example" and line.strip() and not line.lstrip().startswith("#"):
            if "=" not in line:
                findings.append((lineno, "invalid_env_example"))
            else:
                _, value = line.split("=", 1)
                if value.strip() not in {"", "false", "dry-run", "REPLACE_ME"} and not re.fullmatch(r"REPLACE_[A-Z0-9_]+", value.strip()):
                    findings.append((lineno, "unsafe_env_example"))
    return findings


def collect(staged=False):
    if is_git_root():
        if staged:
            names = git("diff", "--cached", "--name-only", "--diff-filter=ACMR", "-z").decode().split("\0")
        else:
            names = git("ls-files", "--cached", "--others", "--exclude-standard", "-z").decode().split("\0")
        for name in sorted(set(filter(None, names))):
            if staged:
                mode = git("ls-files", "-s", "--", name).decode().split(" ", 1)[0]
                if mode == "120000":
                    yield name, None
                else:
                    yield name, git("show", ":" + name)
            else:
                path = ROOT / name
                if path.is_symlink():
                    yield name, None
                elif path.is_file():
                    yield name, path.read_bytes()
        return
    if staged:
        raise SystemExit("Gitリポジトリの初期化後に --staged を使ってください。")
    for directory, dirs, files in os.walk(ROOT):
        dirs[:] = [d for d in dirs if d not in {".git", "__pycache__", "node_modules", ".venv", "dist"}]
        for f in files:
            path = Path(directory) / f
            name = path.relative_to(ROOT).as_posix()
            yield name, None if path.is_symlink() else path.read_bytes()


def history():
    if not is_git_root():
        raise SystemExit("Gitリポジトリの初期化後に --history を使ってください。")
    seen = set()
    for commit in git("rev-list", "--all").decode().split():
        for entry in filter(None, git("ls-tree", "-r", "-z", commit).decode().split(chr(0))):
            meta, name = entry.split("\t", 1)
            mode, kind, oid = meta.split()
            if (name, oid) in seen:
                continue
            seen.add((name, oid))
            if kind != "blob" or mode == "120000":
                yield name, None
            else:
                yield name, git("cat-file", "blob", oid)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--staged", action="store_true")
    parser.add_argument("--history", action="store_true")
    args = parser.parse_args()
    count = 0
    total = 0
    items = list(collect(args.staged))
    if args.history:
        items.extend(history())
    for name, content in items:
        total += 1
        findings = [(0, "symlink")] if content is None else inspect(name, content)
        for line, kind in findings:
            count += 1
            print(f"{name}:{line}: {kind}")
    print(f"検査ファイル数: {total} / 検出数: {count}")
    return 1 if count else 0


if __name__ == "__main__":
    sys.exit(main())
