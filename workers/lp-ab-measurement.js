/**
 * VISION TOKYO LP Auto AB Test & Measurement (Week 1)
 *
 * Dependency-free ES module. Runs identically in Cloudflare Workers and Node.js 22+ (ESM).
 *
 *   1. Bot / crawler exclusion and explicit QA test flag
 *   2. Sticky-cookie 50/50 AB assignment with kill switch
 *   3. 45:55 split imbalance (SRM) auto-halt guard
 *   4. /api/lp-event validation, PII stripping, enrichment, rate limit, D1 batch write
 *   5. A/A validation simulation harness
 *
 * Zero PII policy: IP addresses are never read or stored. Client-sent arm values are ignored;
 * the arm is derived only from the server-issued vt_ab_arm_* cookie.
 */

/* ------------------------------------------------------------------ *
 * Shared helpers
 * ------------------------------------------------------------------ */

function getHeader(req, name) {
  const h = req && req.headers;
  if (!h) return '';
  if (typeof h.get === 'function') return h.get(name) || '';
  const lower = name.toLowerCase();
  for (const k of Object.keys(h)) {
    if (k.toLowerCase() === lower) return String(h[k] ?? '');
  }
  return '';
}

function getSearchParams(req) {
  try {
    return new URL(req && req.url ? req.url : '', 'https://localhost').searchParams;
  } catch (e) {
    return new URLSearchParams();
  }
}

function randomByte() {
  return crypto.getRandomValues(new Uint8Array(1))[0];
}

const JST_OFFSET_MS = 9 * 60 * 60 * 1000;

export function toJstDate(ms) {
  return new Date(ms + JST_OFFSET_MS).toISOString().slice(0, 10);
}

/* ------------------------------------------------------------------ *
 * 1. Bot / crawler exclusion and QA test flag
 * ------------------------------------------------------------------ */

const BOT_UA_PATTERNS = [
  /facebookexternalhit/i,
  /facebot/i,
  /meta-externalagent/i,
  /meta-externalfetcher/i,
  /googlebot/i,
  /google-inspectiontool/i,
  /adsbot-google/i,
  /mediapartners-google/i,
  /bingbot/i,
  /twitterbot/i,
  /slackbot/i,
  /line-poker/i,
  /headlesschrome/i,
  /playwright/i,
  /puppeteer/i,
  /chrome-lighthouse/i,
  /applebot/i,
  /bytespider/i,
  /crawler/i,
  /spider/i,
  /bot\//i,
  /\bcurl\//i,
  /\bwget\//i,
  /python-requests/i,
  /go-http-client/i,
];

/** True when the User-Agent looks like a bot / crawler / headless client (empty UA counts as bot). */
export function isBotUserAgent(ua) {
  const s = String(ua || '').trim();
  if (!s) return true;
  return BOT_UA_PATTERNS.some((re) => re.test(s));
}

/** True for explicit QA traffic: ?measurement_test=1, ?vt_test=1, or X-VT-Measurement-Test: 1. */
export function isMeasurementTestRequest(req) {
  const sp = getSearchParams(req);
  if (sp.get('measurement_test') === '1' || sp.get('vt_test') === '1') return true;
  return String(getHeader(req, 'X-VT-Measurement-Test')).trim() === '1';
}

/** True when UA matches a bot pattern or Cloudflare Bot Management flags the request. */
export function isBotRequest(req) {
  if (isBotUserAgent(getHeader(req, 'User-Agent'))) return true;
  const bm = req && req.cf && req.cf.botManagement;
  if (bm) {
    if (typeof bm.score === 'number' && bm.score < 30) return true;
    if (bm.verifiedBot === true) return true;
  }
  return false;
}

/** Explicit test flag wins over bot detection: test traffic is recorded separately, never as bot. */
function classifyRequest(req) {
  const isTest = isMeasurementTestRequest(req);
  const isBot = !isTest && isBotRequest(req);
  return { isTest, isBot };
}

/* ------------------------------------------------------------------ *
 * 2. Sticky cookie 50/50 assignment + kill switch
 * ------------------------------------------------------------------ */

const COOKIE_MAX_AGE_SEC = 2592000; // 30 days
const TEST_ID_RE = /^[a-z0-9][a-z0-9_-]{2,63}$/;

export function cookieNameForChannel(channel) {
  if (channel === 'meta') return 'vt_ab_arm_meta';
  if (channel === 'youtube') return 'vt_ab_arm_yt';
  return null;
}

/**
 * Parse `<test_id>:<A|B>` from the Cookie header.
 * @returns {{ testId: string, arm: 'A'|'B' } | null}
 */
export function parseArmCookie(cookieHeader, cookieName) {
  if (!cookieHeader || !cookieName) return null;
  for (const part of String(cookieHeader).split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() !== cookieName) continue;
    let value = part.slice(eq + 1).trim();
    try { value = decodeURIComponent(value); } catch (e) { return null; }
    const m = /^([a-z0-9][a-z0-9_-]{2,63}):([AB])$/.exec(value);
    return m ? { testId: m[1], arm: m[2] } : null;
  }
  return null;
}

function isTestActive(testConfig, options) {
  if (!testConfig || !TEST_ID_RE.test(String(testConfig.test_id || ''))) return false;
  if (testConfig.status === 'running') return true;
  return options?.allowDraftForAa === true && (testConfig.status === 'draft' || testConfig.status === 'approved');
}

function variantFor(testConfig, arm) {
  const arms = testConfig && testConfig.arms;
  return arms && typeof arms[arm] === 'string' ? arms[arm] : null;
}

/**
 * Decide the arm for an LP request.
 * @returns {{ arm, variantId, testId, cookieName, shouldSetCookie, setCookieHeader,
 *             shouldLogAssignment, shouldCountInSrm, isBot, isTest, reason }}
 */
export function assignArm(req, env, testConfig, options) {
  const { isTest, isBot } = classifyRequest(req);
  const cookieName = cookieNameForChannel(testConfig?.lp_channel);
  const base = {
    arm: 'A',
    variantId: variantFor(testConfig, 'A'),
    testId: null,
    cookieName,
    shouldSetCookie: false,
    setCookieHeader: null,
    shouldLogAssignment: false,
    shouldCountInSrm: false,
    isBot,
    isTest,
    reason: '',
  };

  if (!isTestActive(testConfig, options) || !cookieName) {
    return { ...base, reason: 'no_active_test' };
  }
  if (String(env?.AB_KILL_SWITCH || '0') === '1') {
    return { ...base, reason: 'kill_switch' };
  }
  if (String(env?.AB_ENABLED || 'false') !== 'true') {
    return { ...base, reason: 'ab_disabled' };
  }

  const testId = testConfig.test_id;

  if (isBot) {
    // testId is kept so response headers still mark the page private / no-store.
    return { ...base, testId, isBot: true, isTest: false, reason: 'bot_excluded' };
  }

  const existing = parseArmCookie(getHeader(req, 'Cookie'), cookieName);
  if (existing && existing.testId === testId) {
    return {
      ...base,
      arm: existing.arm,
      variantId: variantFor(testConfig, existing.arm),
      testId,
      reason: 'sticky_cookie',
    };
  }

  const byte = Number.isInteger(options?.randomByte) ? options.randomByte & 0xff : randomByte();
  const arm = byte < 128 ? 'A' : 'B';
  return {
    ...base,
    arm,
    variantId: variantFor(testConfig, arm),
    testId,
    shouldSetCookie: true,
    setCookieHeader: `${cookieName}=${testId}:${arm}; Max-Age=${COOKIE_MAX_AGE_SEC}; Path=/; SameSite=Lax; Secure; HttpOnly`,
    shouldLogAssignment: true,
    shouldCountInSrm: !isTest,
    reason: 'new_assignment',
  };
}

/** Apply routing / caching headers for an AB-aware LP response. */
export function applyAbResponseHeaders(headers, assignment, fallbackRoute) {
  headers.set('X-VT-LP-Route', String(assignment?.variantId || fallbackRoute || ''));
  if (assignment?.testId) {
    headers.set('X-VT-AB', `${assignment.testId}:${assignment.arm}`);
    headers.set('Cache-Control', 'private, no-store');
    const vary = headers.get('Vary');
    if (!vary || !/(^|,)\s*cookie\s*(,|$)/i.test(vary)) headers.append('Vary', 'Cookie');
  }
  // Set-Cookie is intentionally left to the caller (assignment.setCookieHeader).
  return headers;
}

/* ------------------------------------------------------------------ *
 * 3. 45:55 split imbalance auto-halt guard
 * ------------------------------------------------------------------ */

export function evaluateSplitGuard({ countA, countB, minTotal = 200, minShare = 0.45, maxShare = 0.55 } = {}) {
  const a = Math.max(0, Number(countA) || 0);
  const b = Math.max(0, Number(countB) || 0);
  const total = a + b;
  const shareA = total > 0 ? a / total : 0;
  const shareB = total > 0 ? b / total : 0;
  if (total < minTotal) return { status: 'INSUFFICIENT_SAMPLE', shouldAutoHalt: false, total, shareA, shareB };
  if (shareA < minShare || shareA > maxShare) return { status: 'HALT_SRM', shouldAutoHalt: true, total, shareA, shareB };
  return { status: 'OK', shouldAutoHalt: false, total, shareA, shareB };
}

/* ------------------------------------------------------------------ *
 * 4. Event validation and /api/lp-event handler
 * ------------------------------------------------------------------ */

export const ALLOWED_EVENTS = Object.freeze([
  'lp_view',
  'scroll_25', 'scroll_50', 'scroll_75', 'scroll_100',
  'quiz_start',
  'quiz_q1_done', 'quiz_q2_done', 'quiz_q3_done', 'quiz_q4_done',
  'quiz_complete',
  'reco_view', 'offer_view',
  'line_click', 'hpb_click',
]);
const ALLOWED_EVENT_SET = new Set(ALLOWED_EVENTS);

const DEFAULT_ALLOWED_ORIGINS = ['https://visiontokyo.jp', 'https://www.visiontokyo.jp'];
const MAX_BODY_BYTES = 8192;
const MAX_EVENTS_PER_BATCH = 20;
const MAX_EVENT_VALUE_LEN = 200;
const MAX_CLOCK_SKEW_MS = 24 * 60 * 60 * 1000;

const UTM_RULES = {
  utm_source: /^[a-z][a-z0-9_-]{1,31}$/,
  utm_medium: /^[a-z][a-z0-9_]{2,31}$/,
  utm_campaign: /^[a-z][a-z0-9_-]{2,63}$/,
  utm_content: /^[a-z][a-z0-9_]{2,63}$/,
};
const YT_CAMPAIGN_RE = /^seiso_tsuyakami_(20[0-9]{2}(?:0[1-9]|1[0-2]))$/;

const ANON_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const PATH_RE = /^\/[A-Za-z0-9/_.~-]{0,127}$/;

const EMAIL_RE = /[^\s@<>()]+@[^\s@<>()]+\.[^\s@<>()]{2,}/;
const LINE_ID_RE = /U[0-9a-f]{32}/i;
// Phone-like: 10+ digits in a run allowing spaces / hyphens / dots / parentheses, not glued to a leading letter
// (so coupon-style identifiers such as "CP" + digits are not treated as phone numbers).
const PHONE_CANDIDATE_RE = /(?:^|[^A-Za-z0-9])(\+?[0-9][0-9\s().-]{8,}[0-9])/g;

function containsPii(value) {
  const s = String(value);
  if (EMAIL_RE.test(s) || LINE_ID_RE.test(s)) return true;
  for (const m of s.matchAll(PHONE_CANDIDATE_RE)) {
    if (m[1].replace(/[^0-9]/g, '').length >= 10) return true;
  }
  return false;
}

/**
 * Validate the four UTM fields. Invalid values become null and utm_valid = 0.
 * Missing / empty values become null without invalidating the record.
 */
export function validateUtmParams(raw) {
  const out = {
    utm_source: null, utm_medium: null, utm_campaign: null, utm_content: null,
    utm_valid: 1, campaign_family: null, campaign_month: null,
  };
  for (const key of Object.keys(UTM_RULES)) {
    const v = raw && raw[key];
    if (v === undefined || v === null || v === '') continue;
    if (typeof v === 'string' && UTM_RULES[key].test(v) && !containsPii(v)) out[key] = v;
    else out.utm_valid = 0;
  }
  const m = out.utm_campaign ? YT_CAMPAIGN_RE.exec(out.utm_campaign) : null;
  if (m) {
    out.campaign_family = 'seiso_tsuyakami';
    out.campaign_month = m[1];
  }
  return out;
}

export function lpChannelForPath(path) {
  const p = String(path || '');
  if (p === '/yt' || p.startsWith('/yt/')) return 'youtube';
  if (p === '/') return 'meta';
  return 'other';
}

export function deviceClassFromUa(ua) {
  const s = String(ua || '');
  if (!s) return 'unknown';
  if (/iPad|Tablet|PlayBook|Silk|Kindle/i.test(s) || (/Android/i.test(s) && !/Mobile/i.test(s))) return 'tablet';
  if (/Mobi|iPhone|iPod|Android|Windows Phone/i.test(s)) return 'mobile';
  return 'desktop';
}

function sanitizeEventValue(v) {
  if (v === undefined || v === null || v === '') return null;
  if (typeof v !== 'string' && typeof v !== 'number' && typeof v !== 'boolean') return null;
  // eslint-disable-next-line no-control-regex
  const s = String(v).replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, MAX_EVENT_VALUE_LEN);
  if (!s || containsPii(s)) return null;
  return s;
}

function sanitizePath(raw) {
  if (typeof raw !== 'string') return null;
  const p = raw.split(/[?#]/)[0];
  return PATH_RE.test(p) ? p : null;
}

function parseExperiments(env) {
  const src = env?.AB_TESTS;
  if (!src) return [];
  try {
    const obj = typeof src === 'string' ? JSON.parse(src) : src;
    const list = Array.isArray(obj) ? obj : obj && obj.experiments;
    return Array.isArray(list) ? list : [];
  } catch (e) {
    return [];
  }
}

/**
 * Build the server-side context for one request: channel cookie attribution, bot/test flags, device class.
 * test_id / arm / variant_id come ONLY from the server-issued cookie, and are dropped while the
 * kill switch is on or AB is disabled (everyone is served A in that state).
 */
export function buildRequestContext(req, env, path) {
  const { isTest, isBot } = classifyRequest(req);
  const lpChannel = lpChannelForPath(path);
  const ctx = {
    lp_channel: lpChannel,
    test_id: null,
    arm: null,
    variant_id: null,
    device_class: deviceClassFromUa(getHeader(req, 'User-Agent')),
    is_bot: isBot ? 1 : 0,
    is_test: isTest ? 1 : 0,
  };
  const abLive = String(env?.AB_KILL_SWITCH || '0') !== '1' && String(env?.AB_ENABLED || 'false') === 'true';
  const cookieName = cookieNameForChannel(lpChannel);
  if (abLive && cookieName) {
    const c = parseArmCookie(getHeader(req, 'Cookie'), cookieName);
    if (c) {
      ctx.test_id = c.testId;
      ctx.arm = c.arm;
      const exp = parseExperiments(env).find((e) => e && e.test_id === c.testId);
      ctx.variant_id = variantFor(exp, c.arm);
    }
  }
  return ctx;
}

/**
 * Sanitize one client event into a D1 row, or return null to drop it.
 * Client-sent arm / test_id / variant_id are ignored; server context is authoritative.
 */
export function sanitizeEventRecord(raw, serverCtx, nowMs = Date.now()) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const eventName = raw.event_name;
  if (typeof eventName !== 'string' || !ALLOWED_EVENT_SET.has(eventName)) return null;
  if (typeof raw.event_id !== 'string' || !ANON_ID_RE.test(raw.event_id)) return null;
  if (typeof raw.session_id !== 'string' || !ANON_ID_RE.test(raw.session_id)) return null;
  if (typeof raw.visitor_id !== 'string' || !ANON_ID_RE.test(raw.visitor_id)) return null;
  const path = sanitizePath(raw.path);
  if (!path) return null;

  let ts = Number(raw.ts_ms);
  if (!Number.isFinite(ts) || Math.abs(ts - nowMs) > MAX_CLOCK_SKEW_MS) ts = nowMs;
  ts = Math.floor(ts);

  const ctx = serverCtx || {};
  const utm = validateUtmParams(raw);
  const clientTest = raw.is_test === 1 || raw.is_test === true || raw.is_test === '1';
  const lpChannel = lpChannelForPath(path);
  // Only attribute an arm when the cookie channel matches the event path's channel.
  const sameChannel = ctx.lp_channel === lpChannel;

  return {
    event_id: raw.event_id,
    ts_ms: ts,
    jst_date: toJstDate(ts),
    session_id: raw.session_id,
    visitor_id: raw.visitor_id,
    test_id: sameChannel ? ctx.test_id ?? null : null,
    variant_id: sameChannel ? ctx.variant_id ?? null : null,
    arm: sameChannel ? ctx.arm ?? null : null,
    lp_channel: lpChannel,
    path,
    event_name: eventName,
    event_value: sanitizeEventValue(raw.event_value),
    utm_source: utm.utm_source,
    utm_medium: utm.utm_medium,
    utm_campaign: utm.utm_campaign,
    utm_content: utm.utm_content,
    utm_valid: utm.utm_valid,
    campaign_family: utm.campaign_family,
    campaign_month: utm.campaign_month,
    referrer_host: null,
    device_class: ctx.device_class || 'unknown',
    is_test: ctx.is_test === 1 || clientTest ? 1 : 0,
    is_bot: ctx.is_test === 1 || clientTest ? 0 : ctx.is_bot === 1 ? 1 : 0,
  };
}

/** In-memory per-key fixed-window limiter (per isolate). Default: 60 events / minute. */
export function createMemoryRateLimiter({ limit = 60, windowMs = 60000, maxKeys = 10000 } = {}) {
  const buckets = new Map();
  function prune(now) {
    for (const [k, b] of buckets) if (now - b.start >= windowMs) buckets.delete(k);
    while (buckets.size > maxKeys) buckets.delete(buckets.keys().next().value);
  }
  return {
    allow(key, now = Date.now()) {
      const k = String(key || '');
      let b = buckets.get(k);
      if (!b || now - b.start >= windowMs) {
        if (buckets.size >= maxKeys) prune(now);
        b = { start: now, count: 0 };
        buckets.delete(k);
        buckets.set(k, b);
      }
      if (b.count >= limit) return false;
      b.count += 1;
      return true;
    },
    size() { return buckets.size; },
    reset() { buckets.clear(); },
  };
}

/**
 * Parse and structurally validate a raw request body.
 * @returns {{ ok: true, events: object[] } | { ok: false, status: number, error: string }}
 */
export function validateEventBatch(bodyText) {
  const text = typeof bodyText === 'string' ? bodyText : '';
  if (new TextEncoder().encode(text).length > MAX_BODY_BYTES) return { ok: false, status: 413, error: 'payload_too_large' };
  let body;
  try { body = JSON.parse(text); } catch (e) { return { ok: false, status: 400, error: 'invalid_json' }; }
  if (!body || typeof body !== 'object' || body.v !== 1 || !Array.isArray(body.events)) {
    return { ok: false, status: 400, error: 'invalid_shape' };
  }
  if (body.events.length === 0) return { ok: true, events: [] };
  if (body.events.length > MAX_EVENTS_PER_BATCH) return { ok: false, status: 413, error: 'too_many_events' };
  return { ok: true, events: body.events };
}

function allowedOrigins(env) {
  const extra = String(env?.ALLOWED_ORIGINS || '')
    .split(',')
    .map((s) => s.trim().replace(/\/+$/, ''))
    .filter(Boolean);
  return new Set([...DEFAULT_ALLOWED_ORIGINS, ...extra]);
}

function requestOrigin(req) {
  const origin = getHeader(req, 'Origin');
  if (origin && origin !== 'null') return origin.replace(/\/+$/, '');
  // Some browsers omit Origin on same-origin beacons; fall back to the Referer's origin.
  const ref = getHeader(req, 'Referer');
  if (ref) {
    try { return new URL(ref).origin; } catch (e) { return ''; }
  }
  return '';
}

const INSERT_COLUMNS = [
  'event_id', 'ts_ms', 'jst_date', 'session_id', 'visitor_id', 'test_id', 'variant_id', 'arm',
  'lp_channel', 'path', 'event_name', 'event_value',
  'utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_valid',
  'campaign_family', 'campaign_month', 'referrer_host', 'device_class', 'is_test', 'is_bot',
];
export const INSERT_EVENT_SQL =
  `INSERT OR IGNORE INTO lp_ab_events (${INSERT_COLUMNS.join(', ')}) VALUES (${INSERT_COLUMNS.map(() => '?').join(', ')})`;

const defaultRateLimiter = createMemoryRateLimiter();

function noContent() {
  return new Response(null, { status: 204 });
}

/**
 * POST /api/lp-event
 * 204 on success / rate-limit / bot drop, 403 on forbidden Origin, 405 on non-POST,
 * 413 on oversized payload, 400 on malformed JSON.
 */
export async function handleLpEventRequest(req, env, ctx, rateLimiter) {
  if (req.method !== 'POST') {
    return new Response(null, { status: 405, headers: { Allow: 'POST' } });
  }
  if (!allowedOrigins(env).has(requestOrigin(req))) {
    return new Response(null, { status: 403 });
  }
  const declared = Number(getHeader(req, 'Content-Length'));
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
    return new Response(null, { status: 413 });
  }

  let text;
  try { text = await req.text(); } catch (e) { return new Response(null, { status: 400 }); }
  const batch = validateEventBatch(text);
  if (!batch.ok) return new Response(null, { status: batch.status });

  const { isTest, isBot } = classifyRequest(req);
  if (isBot && !isTest) return noContent(); // bots never reach production tables

  const limiter = rateLimiter || defaultRateLimiter;
  const now = Date.now();
  const rows = [];
  const seen = new Set();
  for (const raw of batch.events) {
    const path = sanitizePath(raw && raw.path);
    if (!path) continue;
    const serverCtx = buildRequestContext(req, env, path);
    const row = sanitizeEventRecord(raw, serverCtx, now);
    if (!row || seen.has(row.event_id)) continue;
    if (row.is_bot === 1) continue;
    if (!limiter.allow(row.session_id, now)) continue; // excess silently dropped
    seen.add(row.event_id);
    rows.push(row);
  }

  if (rows.length && env?.LP_DB && typeof env.LP_DB.prepare === 'function') {
    const stmts = rows.map((r) => env.LP_DB.prepare(INSERT_EVENT_SQL).bind(...INSERT_COLUMNS.map((c) => r[c])));
    const write = Promise.resolve()
      .then(() => env.LP_DB.batch(stmts))
      .catch(() => {});
    if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(write);
    else await write;
  }
  return noContent();
}

/* ------------------------------------------------------------------ *
 * 5. A/A validation harness
 * ------------------------------------------------------------------ */

const SIM_REAL_UAS = [
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Mobile/15E148 Safari/604.1',
  'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/22B83 Instagram 360.0.0',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Mozilla/5.0 (iPad; CPU OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Mobile/15E148 Safari/604.1',
];
const SIM_BOT_UAS = [
  'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)',
  'Facebot',
  'meta-externalagent/1.1',
  'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
  'Mozilla/5.0 (compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm)',
  'Twitterbot/1.0',
  'Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)',
  'Mozilla/5.0 (compatible; LINE-Poker/1.0)',
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/131.0.0.0 Safari/537.36',
  'Mozilla/5.0 (X11; Linux x86_64) Playwright/1.49',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15 (Applebot/0.1)',
  'Mozilla/5.0 (Linux; Android 5.0) AppleWebKit/537.36 (KHTML, like Gecko) Mobile Safari/537.36 (compatible; Bytespider)',
];

function simRequest(url, ua, cookie) {
  const headers = { 'User-Agent': ua };
  if (cookie) headers.Cookie = cookie;
  return { url, method: 'GET', headers };
}

/**
 * Push simulated real visitors and bots through assignArm + evaluateSplitGuard.
 * Each real visitor makes a second request carrying its cookie to verify stickiness.
 */
export function runAaValidationSimulation({
  realUsers = 1000,
  botRequests = 200,
  testConfig = {
    test_id: 'yt_aa_simulation',
    lp_channel: 'youtube',
    status: 'draft',
    arms: { A: 'YT_LP_V1', B: 'YT_LP_V1' },
  },
  env = { AB_ENABLED: 'true', AB_KILL_SWITCH: '0' },
  url = 'https://visiontokyo.jp/yt/',
} = {}) {
  const opts = { allowDraftForAa: true };
  let countA = 0;
  let countB = 0;
  let stickyMismatches = 0;
  let botCookiesSet = 0;
  let botAssignmentsLogged = 0;
  let botCountedInSrm = 0;

  for (let i = 0; i < realUsers; i++) {
    const ua = SIM_REAL_UAS[i % SIM_REAL_UAS.length];
    const first = assignArm(simRequest(url, ua), env, testConfig, opts);
    if (first.shouldCountInSrm) {
      if (first.arm === 'A') countA++;
      else countB++;
    }
    if (first.shouldSetCookie) {
      const cookie = first.setCookieHeader.split(';')[0];
      const again = assignArm(simRequest(url, ua, cookie), env, testConfig, opts);
      if (again.arm !== first.arm || again.shouldSetCookie || again.shouldCountInSrm) stickyMismatches++;
    }
  }

  for (let i = 0; i < botRequests; i++) {
    const ua = SIM_BOT_UAS[i % SIM_BOT_UAS.length];
    const a = assignArm(simRequest(url, ua), env, testConfig, opts);
    if (a.shouldSetCookie) botCookiesSet++;
    if (a.shouldLogAssignment) botAssignmentsLogged++;
    if (a.shouldCountInSrm) {
      botCountedInSrm++;
      if (a.arm === 'A') countA++;
      else countB++;
    }
  }

  return {
    realUsers,
    botRequests,
    countA,
    countB,
    botCookiesSet,
    botAssignmentsLogged,
    botCountedInSrm,
    stickyMismatches,
    splitGuard: evaluateSplitGuard({ countA, countB }),
  };
}
