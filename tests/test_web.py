
import hashlib
import importlib.util
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))
import check_pr_quality as gate
import check_sensitive as scanner
import deploy
import build


class QualityTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.page = "apps/lp/meta/index.html"
        p = self.root / self.page
        p.parent.mkdir(parents=True)
        p.write_text("<html>synthetic</html>", encoding="utf-8")
        self.digest = hashlib.sha256(p.read_bytes()).hexdigest()
        self.qc = {
            "standard": "STANDARD_QC_FLOW_v2",
            "score": 80,
            "mandatory_ng": 0,
            "verdict": "pass",
            "diff_check": {"completed": True, "unintended_differences": 0},
            "viewports": ["390x844", "375x667"],
            "files": {self.page: self.digest},
        }

    def tearDown(self):
        self.tmp.cleanup()

    def write(self, name, data):
        p = self.root / name
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(json.dumps(data), encoding="utf-8")
        return name

    def evidence(self, name="reviews/change/provenance.json"):
        return self.write(name, {"model": "claude-opus", "files": {self.page: self.digest}})

    def evaluate(self, changes, body=None):
        return gate.evaluate(self.root, changes, body)[0]

    def test_bootstrap_and_docs_only(self):
        self.assertEqual(self.evaluate(["README.md", "scripts/build.py", "apps/lp/README.md"], body=""), [])

    def test_page_change_requires_evidence(self):
        self.assertTrue(self.evaluate([self.page]))

    def test_worker_js_is_not_a_visual_page(self):
        self.assertEqual(self.evaluate(["workers/lp-root-ab.js", "workers/worker.js"]), [])

    def test_provenance_json(self):
        e = self.evidence()
        q = self.write("reviews/change/qc.json", self.qc)
        self.assertEqual(self.evaluate([self.page, e, q]), [])

    def test_opus_audit_runs(self):
        e = self.write("opus-change-audit.json", {"runs": [{
            "model": "claude-opus-5-5", "exit_code": 0, "is_error": False,
            "output_file": self.page, "output_sha256": self.digest,
        }]})
        q = self.write("qc-change.json", self.qc)
        self.assertEqual(self.evaluate([self.page, e, q]), [])

    def test_legacy_output_html_and_embedded_qc(self):
        e = self.write("provenance.json", {
            "model": "claude-opus", "output_html": self.page,
            "output_sha256": self.digest, "qc": self.qc,
        })
        self.assertEqual(self.evaluate([self.page, e]), [])

    def test_public_provenance_flat_qc(self):
        e = self.write("reviews/change/provenance.json", {
            "run_tag": "lp-meta-hero-20261228",
            "generator": "claude-opus",
            "generated_at_jst": "2026-12-28 20:00 JST",
            "branch": "ads/lp-hero-copy-20261228",
            "hypothesis": "hero-copy",
            "files": {self.page: self.digest},
            "qc_score": 80,
            "diff_check_passed": True,
            "playwright_viewports": ["390x844", "375x667"],
        })
        self.assertEqual(self.evaluate([self.page, e]), [])
        raw = (self.root / e).read_bytes()
        self.assertFalse(scanner.inspect(e, raw))

    def test_wrong_model_and_failed_run(self):
        q = self.write("qc.json", self.qc)
        for data in [
            {"model": "other-model", "files": {self.page: self.digest}},
            {"runs": [{"model": "claude-opus", "exit_code": 1, "output_file": self.page, "output_sha256": self.digest}]},
        ]:
            e = self.write("provenance.json", data)
            self.assertTrue(self.evaluate([self.page, e, q]))

    def test_qc_failures(self):
        e = self.evidence()
        variants = [
            dict(self.qc, score=79),
            dict(self.qc, mandatory_ng=1),
            dict(self.qc, diff_check={"completed": False, "unintended_differences": 0}),
            dict(self.qc, diff_check={"completed": True, "unintended_differences": 1}),
            dict(self.qc, viewports=["390x844"]),
            dict(self.qc, standard="other"),
        ]
        for qc in variants:
            q = self.write("qc.json", qc)
            self.assertTrue(gate.qc_errors(qc))
            self.assertTrue(self.evaluate([self.page, e, q]))

    def test_changed_after_review(self):
        e = self.evidence()
        q = self.write("qc.json", self.qc)
        (self.root / self.page).write_text("changed", encoding="utf-8")
        self.assertTrue(self.evaluate([self.page, e, q]))

    def test_stale_evidence_not_in_diff(self):
        self.evidence()
        self.write("qc.json", self.qc)
        self.assertTrue(self.evaluate([self.page]))

    def test_pr_checkboxes(self):
        e = self.evidence()
        q = self.write("qc.json", self.qc)
        self.assertTrue(self.evaluate([self.page, e, q], body=""))
        body = "\n".join("- [x] " + label for label in gate.CHECKBOXES)
        self.assertEqual(self.evaluate([self.page, e, q], body=body), [])
        template = (ROOT / ".github/PULL_REQUEST_TEMPLATE.md").read_text(encoding="utf-8")
        for label in gate.CHECKBOXES:
            self.assertIn("- [ ] " + label, template)

    def test_deletion(self):
        (self.root / self.page).unlink()
        e = self.write("provenance.json", {"model": "claude-opus", "files": {}})
        q = self.write("qc.json", dict(self.qc, files={}, deleted_files=[self.page]))
        self.assertEqual(self.evaluate([self.page, e, q]), [])
        self.assertTrue(self.evaluate([self.page]))

    def test_git_diff_cli(self):
        def git(*args):
            return subprocess.check_output(["git", "-C", str(self.root), *args], stderr=subprocess.DEVNULL).decode().strip()
        git("init", "-b", "main")
        git("config", "user.name", "test")
        git("config", "user.email", "test" + "@" + "example.invalid")
        git("add", ".")
        git("commit", "-m", "base")
        base = git("rev-parse", "HEAD")
        (self.root / self.page).write_text("second", encoding="utf-8")
        git("add", ".")
        git("commit", "-m", "change")
        self.assertEqual(gate.changed_files(self.root, base, "HEAD"), [self.page])


class SafetyTests(unittest.TestCase):
    def test_scanner_detects_sensitive_values(self):
        samples = [
            "act_" + "123456" + "789012",
            "-----BEGIN " + "PRIVATE KEY-----",
            "person" + "@" + "example.invalid",
            "https://discord.com/api/" + "webhooks/" + "123/abc",
            "https://docs.google.com/spreadsheets/" + "d/" + "abcdefghijklmnop",
            "U" + "a" * 32,
            '"sales_jpy": ' + "1234",
            "090" + "1234" + "5678",
        ]
        for sample in samples:
            with self.subTest(sample_type=samples.index(sample)):
                self.assertTrue(scanner.inspect("sample.txt", sample.encode()))

    def test_scanner_files_and_examples(self):
        self.assertTrue(scanner.inspect(".env", b""))
        self.assertFalse(scanner.inspect("apps/lp/hero.png", b"\x89PNG\r\n\x1a\n\xff\xfe"))
        self.assertFalse(scanner.inspect("apps/lp/hero.jpg", b"\xff\xd8\xff\xe0\x00\x10JFIF"))
        self.assertFalse(scanner.inspect("apps/lp/hero.jpeg", b"\xff\xd8\xff\xe0\x00\x10JFIF"))
        self.assertFalse(scanner.inspect("apps/lp/hero.webp", b"RIFF\x00\x00\x00\x00WEBP"))
        self.assertFalse(scanner.inspect("apps/lp/hero.avif", b"\x00\x00\x00\x1cftypavif"))
        self.assertFalse(scanner.inspect("apps/lp/favicon.ico", b"\x00\x00\x01\x00"))
        self.assertFalse(scanner.inspect("apps/lp/font.woff2", b"wOF2\x00\x01"))
        self.assertFalse(scanner.inspect("apps/lp/hero.svg", b'<svg xmlns="http://www.w3.org/2000/svg"></svg>'))
        self.assertFalse(scanner.inspect("public/qa/assets/clip.mp4", b"\x00\x00\x00\x18ftypmp42\x00\x00"))
        self.assertFalse(scanner.inspect("public/qa/assets/clip.webm", b"\x1aE\xdf\xa3\x01\x00\x00\x00"))
        self.assertTrue(scanner.inspect("payload.bin", b"\xff\xfe"))
        self.assertTrue(scanner.inspect("secret.db", b"SQLite format 3\x00"))
        self.assertTrue(scanner.inspect("clip.mov", b"\x00\x00\x00\x14ftypqt"))
        self.assertTrue(scanner.inspect("notes.csv", b"name,phone\n"))
        self.assertTrue(scanner.inspect("archive.zip", b"PK\x03\x04"))
        self.assertTrue(scanner.inspect("app.log", b"ok\n"))
        self.assertFalse(scanner.inspect(".env.example", b"META_ADS_TOKEN=REPLACE_ME\n"))
        self.assertTrue(scanner.inspect(".env.example", b"SOME_VALUE=actual\n"))

    def test_public_lp_values_are_allowed(self):
        allowed = [
            "CP" + "1234567890" + "12",
            "増田",
            "増田翔太",
            "ひゅう",
            "ゆいと",
            "担当スタイリスト: 増田翔太 / ひゅう / ゆいと",
        ]
        for sample in allowed:
            with self.subTest(sample=sample):
                self.assertFalse(scanner.inspect("apps/lp/meta/index.html", sample.encode()))
        self.assertNotIn("coupon_internal_id", scanner.PATTERNS)

    def test_private_identifiers_remain_blocked(self):
        blocked = [
            ("uuid.txt", "123e4567" + "-e89b-12d3-a456-" + "426614" + "174000"),
            ("session.txt", '"session_id": "' + "abc12345" + '"'),
            ("path.txt", "/" + "workspace/tmp/file.txt"),
            ("home.txt", "/" + "Users/example/file.txt"),
            ("home2.txt", "/" + "home/example/file.txt"),
            ("vol.txt", "/" + "Volumes/disk/file.txt"),
            ("sales.txt", '"sales_jpy": ' + "1234"),
        ]
        for name, sample in blocked:
            with self.subTest(name=name):
                self.assertTrue(scanner.inspect(name, sample.encode()))

    def test_deploy_disabled(self):
        with mock.patch.dict(os.environ, {}, clear=True), mock.patch.object(deploy, "request") as request:
            for mode in ("preview", "production"):
                with self.assertRaises(SystemExit):
                    deploy.run_deploy(mode)
            request.assert_not_called()

    def test_protected_workers(self):
        for protected in deploy.PROTECTED:
            for mode in ("preview", "production"):
                env = {
                    "CF_PREVIEW_PAGES_PROJECT": protected if mode == "preview" else "sample-preview",
                    "CF_PRODUCTION_PAGES_PROJECT": protected if mode == "production" else "sample-production",
                    "CF_PREVIEW_APPROVED_PROJECT": protected,
                    "CF_PRODUCTION_APPROVED_PROJECT": protected,
                }
                with mock.patch.dict(os.environ, env, clear=True), mock.patch.object(deploy, "cf") as cf:
                    with self.assertRaises(SystemExit):
                        deploy.target(mode)
                    cf.assert_not_called()

    def test_existing_domain_or_binding_rejected(self):
        env = {
            "CF_PREVIEW_PAGES_PROJECT": "sample-preview",
            "CF_PRODUCTION_PAGES_PROJECT": "sample-production",
            "CF_PRODUCTION_APPROVED_PROJECT": "sample-production",
        }
        base = {"name": "sample-production", "subdomain": "sample-production.pages.dev",
                "production_branch": "main", "domains": [], "deployment_configs": {}}
        with mock.patch.dict(os.environ, env, clear=True):
            with mock.patch.object(deploy, "cf", return_value=dict(base)):
                self.assertEqual(deploy.target("production")[0], "sample-production")
            for changed in [
                dict(base, domains=["visiontokyo.jp"]),
                dict(base, deployment_configs={"production": {"services": ["existing"]}}),
                dict(base, source={"type": "github"}),
            ]:
                with mock.patch.object(deploy, "cf", return_value=changed):
                    with self.assertRaises(SystemExit):
                        deploy.target("production")

    def test_preview_config_has_no_connections(self):
        with mock.patch.dict(os.environ, {"ENABLE_LP_TRACKING": "true", "PUBLIC_HPB_URL": "https://example.invalid/"}):
            config = build.public_config("preview")
            self.assertFalse(config["trackingEnabled"])
            self.assertEqual(config["hpbUrl"], "")

    def test_production_build_rejects_placeholders(self):
        with tempfile.TemporaryDirectory() as tmp:
            target = Path(tmp) / "web"
            shutil.copytree(ROOT, target, ignore=shutil.ignore_patterns(".git", "dist", "__pycache__", ".pytest_cache"))
            # 公開LPが雛形でなくなった後も、残存プレースホルダで本番ビルドが止まることを検査する。
            page = target / "apps" / "lp" / "index.html"
            page.write_text(page.read_text(encoding="utf-8") + "\n<!-- 計測確認用の雛形です -->\n", encoding="utf-8")
            result = subprocess.run([sys.executable, "scripts/build.py", "--mode", "production"],
                                    cwd=target, capture_output=True, text=True,
                                    env=dict(os.environ, PYTHONDONTWRITEBYTECODE="1"))
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("雛形", result.stderr + result.stdout)

    def test_tracking_javascript(self):
        node = shutil.which("node")
        self.assertIsNotNone(node, "Node.jsが必要です")
        result = subprocess.run([node, str(ROOT / "tests/test_tracking.js")], capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)


class PublicAssetBuildTests(unittest.TestCase):
    def copy_repo(self, tmp):
        target = Path(tmp) / "web"
        shutil.copytree(ROOT, target, ignore=shutil.ignore_patterns(".git", "dist", "__pycache__", ".pytest_cache"))
        return target

    def build(self, target):
        return subprocess.run(
            [sys.executable, "scripts/build.py", "--mode", "preview", "--allow-empty"],
            cwd=target, capture_output=True, text=True,
            env=dict(os.environ, PYTHONDONTWRITEBYTECODE="1"),
        )

    def test_public_files_copy_to_dist_root(self):
        with tempfile.TemporaryDirectory() as tmp:
            target = self.copy_repo(tmp)
            assets = target / "public" / "qa" / "assets"
            assets.mkdir(parents=True)
            (assets / "foo.mp4").write_bytes(b"\x00\x00\x00\x18ftypmp42")
            (assets / "foo.webm").write_bytes(b"\x1aE\xdf\xa3webm")
            (assets / "poster.jpg").write_bytes(b"\xff\xd8\xff\xe0JFIF")
            (target / "public" / "vt-quiz-measure.js").write_text("window.VT_QUIZ_MEASURE = true;\n", encoding="utf-8")
            hidden = target / "public" / ".hidden"
            hidden.mkdir()
            (hidden / "skip.js").write_text("hidden", encoding="utf-8")
            (target / "public" / "reviews").mkdir()
            (target / "public" / "reviews" / "note.js").write_text("review", encoding="utf-8")
            (target / "public" / "notes.txt").write_text("skip me", encoding="utf-8")
            result = self.build(target)
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
            dist = target / "dist"
            self.assertEqual((dist / "qa" / "assets" / "foo.mp4").read_bytes(), b"\x00\x00\x00\x18ftypmp42")
            self.assertEqual((dist / "qa" / "assets" / "foo.webm").read_bytes(), b"\x1aE\xdf\xa3webm")
            self.assertTrue((dist / "qa" / "assets" / "poster.jpg").is_file())
            self.assertEqual((dist / "vt-quiz-measure.js").read_text(encoding="utf-8"), "window.VT_QUIZ_MEASURE = true;\n")
            self.assertFalse((dist / ".hidden" / "skip.js").exists())
            self.assertFalse((dist / "reviews" / "note.js").exists())
            self.assertFalse((dist / "notes.txt").exists())
            headers = (dist / "_headers").read_text(encoding="utf-8")
            self.assertIn("media-src 'self'", headers)
            self.assertTrue((dist / "index.html").is_file())
            self.assertTrue((dist / "shared" / "tracking.js").is_file())

    def test_preview_headers_allow_self_media(self):
        with tempfile.TemporaryDirectory() as tmp:
            target = self.copy_repo(tmp)
            result = self.build(target)
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
            headers = (target / "dist" / "_headers").read_text(encoding="utf-8")
            self.assertIn("Content-Security-Policy:", headers)
            self.assertIn("media-src 'self'", headers)

    def test_public_reserved_symlink_and_forbidden_are_rejected(self):
        cases = [
            ("index.html", "reserved file"),
            ("_headers", "reserved headers"),
            ("robots.txt", "reserved robots"),
            ("shared/extra.js", "reserved shared"),
            ("lp/extra.js", "reserved lp"),
            ("official-site/extra.js", "reserved official"),
            ("owned-media/extra.js", "reserved owned"),
            ("yt/extra.js", "reserved yt"),
        ]
        for rel, label in cases:
            with self.subTest(label=label), tempfile.TemporaryDirectory() as tmp:
                target = self.copy_repo(tmp)
                path = target / "public" / rel
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text("clobber", encoding="utf-8")
                result = self.build(target)
                self.assertNotEqual(result.returncode, 0, label)
                self.assertIn("予約済み", result.stderr + result.stdout)

        with tempfile.TemporaryDirectory() as tmp:
            target = self.copy_repo(tmp)
            assets = target / "public" / "qa" / "assets"
            assets.mkdir(parents=True)
            real = assets / "real.mp4"
            real.write_bytes(b"\x00\x00\x00\x18ftypmp42")
            (assets / "link.mp4").symlink_to(real)
            result = self.build(target)
            self.assertNotEqual(result.returncode, 0)
            combined = result.stderr + result.stdout
            self.assertTrue("シンボリックリンク" in combined or "symlink" in combined)

        with tempfile.TemporaryDirectory() as tmp:
            target = self.copy_repo(tmp)
            public = target / "public"
            public.mkdir()
            (public / "leak.csv").write_text("a,b\n", encoding="utf-8")
            result = self.build(target)
            self.assertNotEqual(result.returncode, 0)

        with tempfile.TemporaryDirectory() as tmp:
            target = self.copy_repo(tmp)
            public = target / "public"
            public.mkdir()
            (public / ".env").write_text("TOKEN=abc\n", encoding="utf-8")
            result = self.build(target)
            self.assertNotEqual(result.returncode, 0)

    def test_scanner_allows_public_media_and_blocks_secrets(self):
        self.assertFalse(scanner.inspect("public/qa/assets/after_loop_7s.mp4", b"\x00\x00\x00\x18ftypmp42"))
        self.assertFalse(scanner.inspect("public/qa/assets/after_loop_7s.webm", b"\x1aE\xdf\xa3\x01"))
        self.assertTrue(scanner.inspect("public/vt-quiz-measure.js", ("person" + "@" + "example.invalid").encode()))
        self.assertTrue(scanner.inspect("public/qa/assets/clip.mp4", b"SQLite format 3\x00hidden"))
        self.assertTrue(scanner.inspect(".env", b"SECRET=1\n"))
        self.assertTrue(scanner.inspect("export.csv", b"sales\n"))
        self.assertTrue(scanner.inspect("bundle.zip", b"PK"))
        self.assertIn(".mp4", build.ALLOWED)
        self.assertIn(".webm", build.ALLOWED)
        self.assertNotIn("*.mp4", scanner.FORBIDDEN)
        self.assertIn(".mp4", scanner.PUBLIC_WEB_ASSETS)
        self.assertIn(".webm", scanner.PUBLIC_WEB_ASSETS)


if __name__ == "__main__":
    unittest.main()
