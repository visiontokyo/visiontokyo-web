import json
import shutil
import sqlite3
import subprocess
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DDL_PATH = ROOT / "db/migrations/0001_lp_ab_events.ddl"
TESTS_JSON_PATH = ROOT / "ab/tests.json"
SCHEDULE_DOC_PATH = ROOT / "docs/ab-test-week1-schedule.md"


class LpAbWeek1Tests(unittest.TestCase):
    def test_d1_schema_executes_and_enforces_separation(self):
        ddl = DDL_PATH.read_text(encoding="utf-8")
        conn = sqlite3.connect(":memory:")
        conn.executescript(ddl)

        tables = {
            row[0]
            for row in conn.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()
        }
        expected = {
            "lp_ab_experiments",
            "lp_ab_assignments",
            "lp_ab_events",
            "lp_ab_daily_summary",
            "lp_ab_decisions",
            "lp_change_log",
            "salonboard_actual_bookings",
            "salonboard_reconcile",
        }
        self.assertTrue(expected.issubset(tables), f"Missing tables: {expected - tables}")

        # Insert HPB click into lp_ab_events
        conn.execute(
            """
            INSERT INTO lp_ab_events (
              event_id, ts_ms, jst_date, session_id, visitor_id,
              test_id, variant_id, arm, lp_channel, path, event_name,
              utm_source, utm_medium, utm_campaign, utm_content
            ) VALUES (
              'ev_001', 1798500 * 1000000, '2026-12-29', 'sid_001', 'vid_001',
              'yt_20261230_aa_validation', 'YT_LP_V1', 'A', 'youtube', '/yt/', 'hpb_click',
              'youtube', 'profile', 'seiso_tsuyakami_202701', 'yt_profile_main'
            )
            """
        )

        # Unique index uq_ev_once blocks duplicate non-lp_view event per session x test x event_name
        with self.assertRaises(sqlite3.IntegrityError):
            conn.execute(
                """
                INSERT INTO lp_ab_events (
                  event_id, ts_ms, jst_date, session_id, visitor_id,
                  test_id, variant_id, arm, lp_channel, path, event_name
                ) VALUES (
                  'ev_002', 1798500 * 1000000 + 1000, '2026-12-29', 'sid_001', 'vid_001',
                  'yt_20261230_aa_validation', 'YT_LP_V1', 'A', 'youtube', '/yt/', 'hpb_click'
                )
                """
            )

        # Invalid event_name rejected by CHECK constraint
        with self.assertRaises(sqlite3.IntegrityError):
            conn.execute(
                """
                INSERT INTO lp_ab_events (
                  event_id, ts_ms, jst_date, session_id, visitor_id,
                  lp_channel, path, event_name
                ) VALUES (
                  'ev_bad', 1798500 * 1000000 + 2000, '2026-12-29', 'sid_002', 'vid_002',
                  'meta', '/', 'actual_booking'
                )
                """
            )

        # Actual SALON BOARD booking stored strictly in salonboard_actual_bookings (separate table)
        conn.execute(
            """
            INSERT INTO salonboard_actual_bookings (
              reservation_key, booked_at, booked_jst_date, route,
              customer_type, status, amount_yen, source_file_sha256
            ) VALUES (
              'sha256_salted_example_key', '2026-12-29T12:00:00+09:00', '2026-12-29', 'HPB',
              'new', 'confirmed', 25000, 'sha256_source_placeholder'
            )
            """
        )
        sb_count = conn.execute("SELECT COUNT(*) FROM salonboard_actual_bookings").fetchone()[0]
        ev_count = conn.execute("SELECT COUNT(*) FROM lp_ab_events").fetchone()[0]
        self.assertEqual(sb_count, 1)
        self.assertEqual(ev_count, 1)
        conn.close()

    def test_ab_tests_config_and_schedule_doc(self):
        cfg = json.loads(TESTS_JSON_PATH.read_text(encoding="utf-8"))
        self.assertFalse(cfg["ab_enabled_default"])
        self.assertEqual(cfg["kill_switch_default"], "0")
        self.assertEqual(cfg["rules"]["min_days"], 7)
        self.assertEqual(cfg["rules"]["min_views_per_arm"], 400)
        self.assertEqual(cfg["rules"]["srm_min_arm_share"], 0.45)
        self.assertEqual(cfg["rules"]["srm_max_arm_share"], 0.55)
        statuses = {exp["test_id"]: exp["status"] for exp in cfg["experiments"]}
        self.assertEqual(statuses["meta_20261230_aa_validation"], "draft")
        self.assertEqual(statuses["yt_20261230_aa_validation"], "draft")
        self.assertEqual(statuses["meta_20270109_simple_yt_base"], "scheduled")

        doc = SCHEDULE_DOC_PATH.read_text(encoding="utf-8")
        self.assertIn("23:59", doc)
        self.assertIn("2027-01-08", doc)
        self.assertIn("2027-01-09", doc)

    def test_worker_ab_measurement_and_aa_harness_js(self):
        node = shutil.which("node")
        self.assertIsNotNone(node, "Node.jsが必要です")
        result = subprocess.run(
            [node, str(ROOT / "tests/test_lp_ab_measurement.js")],
            capture_output=True,
            text=True,
        )
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        payload = json.loads(result.stdout.strip().splitlines()[-1])
        self.assertEqual(payload["status"], "PASS")
        self.assertEqual(payload["aa_simulation"]["botCookiesSet"], 0)
        self.assertEqual(payload["aa_simulation"]["botCountedInSrm"], 0)
        self.assertEqual(payload["aa_simulation"]["splitGuardStatus"], "OK")

    def test_meta_root_ab_routing_js(self):
        node = shutil.which("node")
        self.assertIsNotNone(node, "Node.jsが必要です")
        result = subprocess.run(
            [node, str(ROOT / "tests/test_lp_root_ab.js")],
            capture_output=True,
            text=True,
        )
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        payload = json.loads(result.stdout.strip().splitlines()[-1])
        self.assertEqual(payload["status"], "PASS")
        self.assertEqual(payload["split"]["countA"] + payload["split"]["countB"], 1000)


if __name__ == "__main__":
    unittest.main()
