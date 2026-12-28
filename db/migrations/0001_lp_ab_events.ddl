-- 0001_lp_ab_events.sql
-- VISION TOKYO LP Auto AB Test & Measurement D1 Schema (Week 1)
-- Target D1 database: visiontokyo-lp-measurement (binding: LP_DB)
-- Policy:
--   1. Existing hpb_lp_events table is NOT modified.
--   2. HPB clicks (lp_ab_events) and SALON BOARD actual bookings (salonboard_actual_bookings)
--      are strictly separated tables and must NEVER be mixed.
--   3. Zero PII: no customer names, phone numbers, email addresses, IP addresses, or raw LINE IDs.

PRAGMA foreign_keys = ON;

-- 1. Experiment registry (source of truth: ab/tests.json, synced via PR)
CREATE TABLE IF NOT EXISTS lp_ab_experiments (
  test_id          TEXT PRIMARY KEY,
  lp_channel       TEXT NOT NULL CHECK (lp_channel IN ('meta', 'youtube')),
  path             TEXT NOT NULL CHECK (path IN ('/', '/yt/')),
  theme            TEXT NOT NULL,
  arm_a_route      TEXT NOT NULL,
  arm_b_route      TEXT NOT NULL,
  primary_metric   TEXT NOT NULL DEFAULT 'hpb_click_rate',
  status           TEXT NOT NULL CHECK (status IN ('draft', 'approved', 'running', 'deferred', 'concluded', 'killed')),
  start_at         TEXT,
  end_at           TEXT,
  pr_number        INTEGER,
  commit_sha       TEXT,
  created_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_exp_channel_status
  ON lp_ab_experiments (lp_channel, status);

-- 2. Sticky 50/50 arm assignment log (used for SRM / 45:55 imbalance guard; bots excluded)
CREATE TABLE IF NOT EXISTS lp_ab_assignments (
  visitor_id   TEXT NOT NULL,
  test_id      TEXT NOT NULL,
  arm          TEXT NOT NULL CHECK (arm IN ('A', 'B')),
  assigned_at  TEXT NOT NULL,
  jst_date     TEXT NOT NULL,
  is_test      INTEGER NOT NULL DEFAULT 0 CHECK (is_test IN (0, 1)),
  is_bot       INTEGER NOT NULL DEFAULT 0 CHECK (is_bot IN (0, 1)),
  PRIMARY KEY (visitor_id, test_id)
);

CREATE INDEX IF NOT EXISTS idx_assign_test_date
  ON lp_ab_assignments (test_id, jst_date, arm, is_bot, is_test);

-- 3. Visitor-level LP funnel events (scroll, quiz, LINE click, HPB click)
CREATE TABLE IF NOT EXISTS lp_ab_events (
  event_id        TEXT PRIMARY KEY,
  ts_ms           INTEGER NOT NULL,
  jst_date        TEXT NOT NULL,
  session_id      TEXT NOT NULL,
  visitor_id      TEXT NOT NULL,
  test_id         TEXT,
  variant_id      TEXT,
  arm             TEXT CHECK (arm IN ('A', 'B') OR arm IS NULL),
  lp_channel      TEXT NOT NULL CHECK (lp_channel IN ('meta', 'youtube', 'other')),
  path            TEXT NOT NULL,
  event_name      TEXT NOT NULL CHECK (event_name IN (
                    'lp_view',
                    'scroll_25', 'scroll_50', 'scroll_75', 'scroll_100',
                    'quiz_start',
                    'quiz_q1_done', 'quiz_q2_done', 'quiz_q3_done', 'quiz_q4_done',
                    'quiz_complete',
                    'reco_view', 'offer_view',
                    'line_click', 'hpb_click'
                  )),
  event_value     TEXT,
  utm_source      TEXT,
  utm_medium      TEXT,
  utm_campaign    TEXT,
  utm_content     TEXT,
  utm_valid       INTEGER NOT NULL DEFAULT 1 CHECK (utm_valid IN (0, 1)),
  campaign_family TEXT,
  campaign_month  TEXT,
  referrer_host   TEXT,
  device_class    TEXT CHECK (device_class IN ('mobile', 'desktop', 'tablet', 'unknown') OR device_class IS NULL),
  is_test         INTEGER NOT NULL DEFAULT 0 CHECK (is_test IN (0, 1)),
  is_bot          INTEGER NOT NULL DEFAULT 0 CHECK (is_bot IN (0, 1)),
  received_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_ev_test_date
  ON lp_ab_events (test_id, jst_date, arm, event_name);
CREATE INDEX IF NOT EXISTS idx_ev_session
  ON lp_ab_events (session_id, event_name);
CREATE INDEX IF NOT EXISTS idx_ev_channel
  ON lp_ab_events (lp_channel, jst_date, event_name);
CREATE INDEX IF NOT EXISTS idx_ev_campaign
  ON lp_ab_events (campaign_family, campaign_month, utm_content);

-- Deduplicate non-lp_view events per session x experiment x event_name
CREATE UNIQUE INDEX IF NOT EXISTS uq_ev_once
  ON lp_ab_events (session_id, IFNULL(test_id, ''), event_name)
  WHERE event_name <> 'lp_view';

-- 4. Daily idempotent summary (recomputed daily at 16:00 JST; excludes bots and test traffic)
CREATE TABLE IF NOT EXISTS lp_ab_daily_summary (
  jst_date        TEXT NOT NULL,
  test_id         TEXT NOT NULL,
  lp_channel      TEXT NOT NULL CHECK (lp_channel IN ('meta', 'youtube', 'other')),
  arm             TEXT NOT NULL CHECK (arm IN ('A', 'B')),
  variant_id      TEXT NOT NULL,
  lp_views        INTEGER NOT NULL DEFAULT 0,
  scroll_25       INTEGER NOT NULL DEFAULT 0,
  scroll_50       INTEGER NOT NULL DEFAULT 0,
  scroll_75       INTEGER NOT NULL DEFAULT 0,
  scroll_100      INTEGER NOT NULL DEFAULT 0,
  quiz_start      INTEGER NOT NULL DEFAULT 0,
  quiz_q1_done    INTEGER NOT NULL DEFAULT 0,
  quiz_q2_done    INTEGER NOT NULL DEFAULT 0,
  quiz_q3_done    INTEGER NOT NULL DEFAULT 0,
  quiz_q4_done    INTEGER NOT NULL DEFAULT 0,
  quiz_complete   INTEGER NOT NULL DEFAULT 0,
  reco_view       INTEGER NOT NULL DEFAULT 0,
  offer_view      INTEGER NOT NULL DEFAULT 0,
  line_click      INTEGER NOT NULL DEFAULT 0,
  hpb_click       INTEGER NOT NULL DEFAULT 0,
  updated_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (jst_date, test_id, arm)
);

-- 5. Weekly decision audit log (7+ days, >=400 views per arm, >=20% lift)
CREATE TABLE IF NOT EXISTS lp_ab_decisions (
  decision_id      TEXT PRIMARY KEY,
  test_id          TEXT NOT NULL,
  decided_at       TEXT NOT NULL,
  window_start     TEXT,
  window_end       TEXT,
  views_a          INTEGER NOT NULL DEFAULT 0,
  views_b          INTEGER NOT NULL DEFAULT 0,
  conv_a           INTEGER NOT NULL DEFAULT 0,
  conv_b           INTEGER NOT NULL DEFAULT 0,
  rate_a           REAL,
  rate_b           REAL,
  lift             REAL,
  verdict          TEXT NOT NULL CHECK (verdict IN (
                     'B_WIN', 'A_WIN', 'DRAW_CONTINUE', 'DRAW_END',
                     'DEFERRED_AD_CHANGE', 'DEFERRED_SAMPLE',
                     'HALT_SRM', 'HALT_ANOMALY'
                   )),
  flags_json       TEXT,
  next_proposal_pr INTEGER
);

-- 6. Change log (enforces separate-day rule for LP, ad, and budget changes)
CREATE TABLE IF NOT EXISTS lp_change_log (
  change_id   TEXT PRIMARY KEY,
  jst_date    TEXT NOT NULL,
  change_type TEXT NOT NULL CHECK (change_type IN ('lp', 'ad', 'budget')),
  lp_channel  TEXT CHECK (lp_channel IN ('meta', 'youtube', 'all') OR lp_channel IS NULL),
  summary     TEXT NOT NULL,
  ref         TEXT,
  approved_by TEXT,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_change_date_type
  ON lp_change_log (jst_date, change_type);

-- 7. SALON BOARD actual bookings (STRICTLY SEPARATED from HPB clicks; zero PII)
-- reservation_key MUST be a salted SHA-256 hash of the SALON BOARD reservation number.
CREATE TABLE IF NOT EXISTS salonboard_actual_bookings (
  reservation_key    TEXT PRIMARY KEY,
  booked_at          TEXT NOT NULL,
  booked_jst_date    TEXT NOT NULL,
  visit_at           TEXT,
  stylist_code       TEXT,
  menu_code          TEXT,
  coupon_id          TEXT,
  route              TEXT NOT NULL CHECK (route IN ('HPB', 'LINE', 'PHONE', 'WALK_IN', 'OTHER')),
  customer_type      TEXT NOT NULL CHECK (customer_type IN ('new', 'repeat', 'unknown')),
  status             TEXT NOT NULL CHECK (status IN ('confirmed', 'cancelled', 'visited', 'no_show')),
  amount_yen         INTEGER CHECK (amount_yen IS NULL OR amount_yen >= 0),
  imported_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  source_file_sha256 TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sb_booked_date
  ON salonboard_actual_bookings (booked_jst_date, route, status);

-- 8. Reconciliation table linking actual SALON BOARD bookings to LP channels/tests with confidence
CREATE TABLE IF NOT EXISTS salonboard_reconcile (
  reservation_key    TEXT PRIMARY KEY,
  lp_channel         TEXT CHECK (lp_channel IN ('meta', 'youtube', 'other') OR lp_channel IS NULL),
  test_id            TEXT,
  arm                TEXT CHECK (arm IN ('A', 'B') OR arm IS NULL),
  match_method       TEXT NOT NULL CHECK (match_method IN ('line_id', 'coupon_time_window', 'channel_daily_share', 'unmatched')),
  confidence         TEXT NOT NULL CHECK (confidence IN ('high', 'medium', 'low', 'none')),
  matched_session_id TEXT,
  reconciled_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  FOREIGN KEY (reservation_key) REFERENCES salonboard_actual_bookings (reservation_key)
);

-- Compatibility note for existing hpb_lp_events:
-- Inspect PRAGMA table_info(hpb_lp_events) on Day 1 before creating v_hpb_click_unified
-- so Week 1-2 parallel validation can confirm <=5% delta without altering hpb_lp_events.
