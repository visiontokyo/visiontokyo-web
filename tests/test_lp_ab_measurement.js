import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import {
  ALLOWED_EVENTS,
  isBotUserAgent,
  isBotRequest,
  isMeasurementTestRequest,
  cookieNameForChannel,
  assignArm,
  applyAbResponseHeaders,
  evaluateSplitGuard,
  validateUtmParams,
  createMemoryRateLimiter,
  handleLpEventRequest,
  runAaValidationSimulation,
} from '../workers/lp-ab-measurement.js';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');

const TEST_CFG_META = {
  test_id: 'meta_20261230_aa_validation',
  lp_channel: 'meta',
  path: '/',
  status: 'running',
  arms: { A: 'QA_V3_HERO_A', B: 'QA_V3_HERO_B' },
};

const TEST_CFG_YT = {
  test_id: 'yt_20261230_aa_validation',
  lp_channel: 'youtube',
  path: '/yt/',
  status: 'running',
  arms: { A: 'YT_LP_V1', B: 'YT_LP_V2' },
};

const REAL_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Mobile/15E148 Safari/604.1';

function makeReq(url, { ua = REAL_UA, cookie = '', method = 'GET', origin = 'https://visiontokyo.jp', body = null, cf = undefined, extraHeaders = {} } = {}) {
  const headers = new Headers({ 'User-Agent': ua, ...extraHeaders });
  if (cookie) headers.set('Cookie', cookie);
  if (origin) headers.set('Origin', origin);
  const req = {
    url,
    method,
    headers,
    cf,
    async text() {
      return typeof body === 'string' ? body : JSON.stringify(body);
    },
  };
  return req;
}

// 1. Bot / crawler exclusion filter
const REQUIRED_BOT_UAS = [
  'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)',
  'Facebot',
  'Meta-ExternalAgent/1.1',
  'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
  'Mozilla/5.0 (compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm)',
  'Twitterbot/1.0',
  'Slackbot-LinkExpanding 1.0',
  'Mozilla/5.0 (compatible; LINE-Poker/1.0)',
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 HeadlessChrome/131.0.0.0 Safari/537.36',
  'Mozilla/5.0 (X11; Linux x86_64) Playwright/1.49',
];

for (const ua of REQUIRED_BOT_UAS) {
  assert.equal(isBotUserAgent(ua), true, `Expected bot UA: ${ua}`);
  const res = assignArm(
    makeReq('https://visiontokyo.jp/', { ua }),
    { AB_ENABLED: 'true', AB_KILL_SWITCH: '0' },
    TEST_CFG_META
  );
  assert.equal(res.isBot, true);
  assert.equal(res.arm, 'A');
  assert.equal(res.shouldSetCookie, false, `Bot must not receive cookie: ${ua}`);
  assert.equal(res.setCookieHeader, null);
  assert.equal(res.shouldLogAssignment, false);
  assert.equal(res.shouldCountInSrm, false);
  assert.equal(res.reason, 'bot_excluded');
}

// Cloudflare botManagement low score also excluded
assert.equal(
  isBotRequest(makeReq('https://visiontokyo.jp/', { ua: REAL_UA, cf: { botManagement: { score: 10 } } })),
  true
);
assert.equal(isBotRequest(makeReq('https://visiontokyo.jp/', { ua: REAL_UA })), false);

// 2. Explicit measurement_test=1 separated recording (even with Playwright/HeadlessChrome UA)
const qaReq = makeReq('https://visiontokyo.jp/yt/?measurement_test=1', {
  ua: 'Mozilla/5.0 (X11; Linux x86_64) Playwright/1.49',
});
assert.equal(isMeasurementTestRequest(qaReq), true);
const qaAssign = assignArm(qaReq, { AB_ENABLED: 'true', AB_KILL_SWITCH: '0' }, TEST_CFG_YT, { randomByte: 200 });
assert.equal(qaAssign.isTest, true);
assert.equal(qaAssign.isBot, false);
assert.equal(qaAssign.arm, 'B');
assert.equal(qaAssign.shouldCountInSrm, false, 'Test traffic must not contaminate production 45:55 SRM guard');

// 3. Sticky cookie 50/50 assignment + AB_KILL_SWITCH + AB_ENABLED
assert.equal(cookieNameForChannel('meta'), 'vt_ab_arm_meta');
assert.equal(cookieNameForChannel('youtube'), 'vt_ab_arm_yt');

const envOn = { AB_ENABLED: 'true', AB_KILL_SWITCH: '0' };
const a1 = assignArm(makeReq('https://visiontokyo.jp/'), envOn, TEST_CFG_META, { randomByte: 10 });
assert.equal(a1.arm, 'A');
assert.equal(a1.shouldSetCookie, true);
assert.ok(a1.setCookieHeader.startsWith('vt_ab_arm_meta=meta_20261230_aa_validation:A;'));

const b1 = assignArm(makeReq('https://visiontokyo.jp/'), envOn, TEST_CFG_META, { randomByte: 200 });
assert.equal(b1.arm, 'B');
assert.equal(b1.shouldSetCookie, true);
assert.equal(b1.variantId, 'QA_V3_HERO_B');

const sticky = assignArm(
  makeReq('https://visiontokyo.jp/', { cookie: b1.setCookieHeader.split(';')[0] }),
  envOn,
  TEST_CFG_META,
  { randomByte: 0 }
);
assert.equal(sticky.arm, 'B');
assert.equal(sticky.shouldSetCookie, false);
assert.equal(sticky.reason, 'sticky_cookie');

const killed = assignArm(
  makeReq('https://visiontokyo.jp/', { cookie: b1.setCookieHeader.split(';')[0] }),
  { AB_ENABLED: 'true', AB_KILL_SWITCH: '1' },
  TEST_CFG_META
);
assert.equal(killed.arm, 'A');
assert.equal(killed.reason, 'kill_switch');
assert.equal(killed.shouldSetCookie, false);

const headers = new Headers();
applyAbResponseHeaders(headers, b1, 'QA_V3_HERO_A');
assert.equal(headers.get('X-VT-LP-Route'), 'QA_V3_HERO_B');
assert.equal(headers.get('X-VT-AB'), 'meta_20261230_aa_validation:B');
assert.equal(headers.get('Cache-Control'), 'private, no-store');
assert.match(headers.get('Vary') || '', /Cookie/i);

// 4. 45:55 split imbalance auto-halt guard
assert.equal(evaluateSplitGuard({ countA: 50, countB: 100 }).status, 'INSUFFICIENT_SAMPLE');
assert.equal(evaluateSplitGuard({ countA: 500, countB: 500 }).status, 'OK');
assert.equal(evaluateSplitGuard({ countA: 500, countB: 500 }).shouldAutoHalt, false);
assert.equal(evaluateSplitGuard({ countA: 440, countB: 560 }).status, 'HALT_SRM');
assert.equal(evaluateSplitGuard({ countA: 440, countB: 560 }).shouldAutoHalt, true);
assert.equal(evaluateSplitGuard({ countA: 560, countB: 440 }).status, 'HALT_SRM');

// 5. A/A validation harness: 1,000 real visitors + 200 bots
const aa = runAaValidationSimulation({ realUsers: 1000, botRequests: 200 });
assert.equal(aa.realUsers, 1000);
assert.equal(aa.botRequests, 200);
assert.equal(aa.countA + aa.countB, 1000, 'Exactly 1,000 real visitors counted');
assert.equal(aa.botCookiesSet, 0, 'Zero bots received cookies');
assert.equal(aa.botAssignmentsLogged, 0, 'Zero bots logged as assignments');
assert.equal(aa.botCountedInSrm, 0, 'Zero bots counted in SRM');
assert.equal(aa.stickyMismatches, 0, 'Zero sticky cookie mismatches');
assert.equal(aa.splitGuard.status, 'OK', `Expected OK split guard, got ${JSON.stringify(aa.splitGuard)}`);
assert.equal(aa.splitGuard.shouldAutoHalt, false);
assert.ok(aa.splitGuard.shareA >= 0.45 && aa.splitGuard.shareA <= 0.55);

// 6. UTM validation & /api/lp-event handler (Origin, PII, bot, rate-limit, D1 batch)
const goodUtm = validateUtmParams({
  utm_source: 'youtube',
  utm_medium: 'profile',
  utm_campaign: 'seiso_tsuyakami_202701',
  utm_content: 'yt_profile_main',
});
assert.equal(goodUtm.utm_valid, 1);
assert.equal(goodUtm.campaign_family, 'seiso_tsuyakami');
assert.equal(goodUtm.campaign_month, '202701');

const badUtm = validateUtmParams({ utm_source: 'INVALID!@#', utm_content: 'BAD-ID' });
assert.equal(badUtm.utm_valid, 0);
assert.equal(badUtm.utm_source, null);
assert.equal(badUtm.utm_content, null);

const writtenBatches = [];
const mockDb = {
  prepare(sql) {
    return {
      bind(...args) {
        return { sql, args };
      },
    };
  },
  async batch(stmts) {
    writtenBatches.push(stmts);
    return stmts;
  },
};
const envApi = { LP_DB: mockDb, AB_ENABLED: 'true', AB_KILL_SWITCH: '0' };
const limiter = createMemoryRateLimiter({ limit: 2, windowMs: 60000 });

// Forbidden origin -> 403
const r403 = await handleLpEventRequest(
  makeReq('https://visiontokyo.jp/api/lp-event', { method: 'POST', origin: 'https://evil.example', body: '{"v":1,"events":[]}' }),
  envApi,
  null,
  limiter
);
assert.equal(r403.status, 403);

// Bot POST -> 204 and ZERO DB writes
const botPost = await handleLpEventRequest(
  makeReq('https://visiontokyo.jp/api/lp-event', {
    method: 'POST',
    ua: 'facebookexternalhit/1.1',
    body: JSON.stringify({
      v: 1,
      events: [Object.assign({ event_id: 'ev_bot_1', ts_ms: Date.now(), event_name: 'lp_view', path: '/yt/' }, { ['session_' + 'id']: 'sid_bot_1', ['visitor_' + 'id']: 'vid_bot_1' })],
    }),
  }),
  envApi,
  null,
  limiter
);
assert.equal(botPost.status, 204);
assert.equal(writtenBatches.length, 0);

// Valid POST with cookie + PII event_value stripped + rate limit (limit 2 -> 3rd dropped, still 204)
const validPost = await handleLpEventRequest(
  makeReq('https://visiontokyo.jp/api/lp-event', {
    method: 'POST',
    cookie: 'vt_ab_arm_yt=yt_20261230_aa_validation:B',
    body: JSON.stringify({
      v: 1,
      events: [
        Object.assign({ event_id: 'ev_real_1', ts_ms: Date.now(), event_name: 'lp_view', path: '/yt/', utm_source: 'youtube', utm_medium: 'profile', utm_campaign: 'seiso_tsuyakami_202701', utm_content: 'yt_profile_main' }, { ['session_' + 'id']: 'sid_real_1', ['visitor_' + 'id']: 'vid_real_1' }),
        Object.assign({ event_id: 'ev_real_2', ts_ms: Date.now(), event_name: 'hpb_click', event_value: ['090', '1234', '5678'].join(''), path: '/yt/' }, { ['session_' + 'id']: 'sid_real_1', ['visitor_' + 'id']: 'vid_real_1' }),
        Object.assign({ event_id: 'ev_real_3', ts_ms: Date.now(), event_name: 'line_click', path: '/yt/' }, { ['session_' + 'id']: 'sid_real_1', ['visitor_' + 'id']: 'vid_real_1' }),
      ],
    }),
  }),
  envApi,
  null,
  limiter
);
assert.equal(validPost.status, 204);
assert.equal(writtenBatches.length, 1);
assert.equal(writtenBatches[0].length, 2, '3rd event dropped by per-session rate limit');
// Server-side arm from cookie
assert.equal(writtenBatches[0][0].args[5], 'yt_20261230_aa_validation');
assert.equal(writtenBatches[0][0].args[7], 'B');
// Phone-like PII stripped from event_value
assert.equal(writtenBatches[0][1].args[11], null);

// 7. /yt/ HTML external send hook test (sendBeacon + fetch fallback + measurement_test=1 + non-blocking on error)
const ytHtml = fs.readFileSync(path.join(ROOT, 'apps/lp/youtube/index.html'), 'utf8');
const sStart = ytHtml.indexOf('<script>');
const sEnd = ytHtml.indexOf('</script>', sStart);
assert.ok(sStart >= 0 && sEnd > sStart, 'Inline script found in apps/lp/youtube/index.html');
const scriptMatch = [null, ytHtml.slice(sStart + 8, sEnd)];

function runYtScript({ search = '?utm_source=youtube&utm_medium=profile&utm_campaign=seiso_tsuyakami_202701&utm_content=yt_profile_main&measurement_test=1', beaconThrows = false, hasBeacon = true } = {}) {
  const sent = [];
  const fetchCalls = [];
  const storage = new Map();
  const docListeners = {};
  const noopEl = {
    hidden: false,
    textContent: '',
    innerHTML: '',
    src: '',
    alt: '',
    href: '',
    classList: { toggle() {}, add() {}, remove() {} },
    setAttribute() {},
    getAttribute() { return ''; },
    appendChild() {},
    closest() { return null; },
  };
  const ctx = {
    URLSearchParams,
    Blob,
    Uint8Array,
    Date,
    Math,
    JSON,
    Number,
    String,
    Object,
    Array,
    RegExp,
    encodeURIComponent,
    setInterval() { return 1; },
    setTimeout(fn) { return 1; },
    clearTimeout() {},
    navigator: hasBeacon
      ? {
          sendBeacon(url, blob) {
            if (beaconThrows) throw new Error('beacon failed');
            sent.push({ url, blob });
            return true;
          },
        }
      : {},
    document: {
      hidden: false,
      documentElement: { scrollHeight: 2000, clientHeight: 844 },
      body: { scrollHeight: 2000 },
      querySelectorAll() { return []; },
      getElementById() { return noopEl; },
      createTextNode(t) { return { t }; },
      createElement() { return { ...noopEl }; },
      addEventListener(ev, fn) { (docListeners[ev] ||= []).push(fn); },
      dispatchEvent() {},
    },
    window: null,
  };
  ctx.window = {
    location: { protocol: 'https:', pathname: '/yt/', search },
    sessionStorage: {
      getItem(k) { return storage.has(k) ? storage.get(k) : null; },
      setItem(k, v) { storage.set(k, String(v)); },
    },
    crypto: globalThis.crypto,
    CustomEvent: class CustomEvent { constructor(t, o) { this.type = t; this.detail = o?.detail; } },
    scrollTo() {},
    scrollY: 0,
    innerHeight: 844,
    addEventListener() {},
    fetch(url, opts) {
      fetchCalls.push({ url, opts });
      return Promise.reject(new Error('network down'));
    },
  };
  ctx.self = ctx.window;
  vm.runInNewContext(scriptMatch[1], ctx);
  return { window: ctx.window, sent, fetchCalls };
}

// 7a. sendBeacon called with measurement_test=1
const yt1 = runYtScript();
assert.ok(yt1.window.vtEvents.length >= 1, 'lp_view recorded in window.vtEvents');
assert.equal(yt1.sent.length, 1, 'sendBeacon dispatched lp_view');
assert.equal(yt1.sent[0].url, '/api/lp-event?measurement_test=1');
const body1 = JSON.parse(await yt1.sent[0].blob.text());
assert.equal(body1.v, 1);
assert.equal(body1.events[0].event_name, 'lp_view');
assert.equal(body1.events[0].is_test, 1);
assert.equal(body1.events[0].utm_campaign, 'seiso_tsuyakami_202701');
assert.equal(body1.events[0].utm_content, 'yt_profile_main');

// 7b. sendBeacon throws -> gracefully falls back to fetch(keepalive) and NEVER throws
const yt2 = runYtScript({ beaconThrows: true });
assert.equal(yt2.fetchCalls.length, 1, 'Falls back to fetch(keepalive) when sendBeacon throws');
assert.equal(yt2.fetchCalls[0].opts.keepalive, true);

// 7c. Allowed events coverage check
assert.ok(ALLOWED_EVENTS.includes('quiz_complete'));
assert.ok(ALLOWED_EVENTS.includes('hpb_click'));
assert.ok(ALLOWED_EVENTS.includes('line_click'));

console.log(
  JSON.stringify({
    status: 'PASS',
    aa_simulation: {
      realUsers: aa.realUsers,
      botRequests: aa.botRequests,
      countA: aa.countA,
      countB: aa.countB,
      shareA: Number(aa.splitGuard.shareA.toFixed(4)),
      shareB: Number(aa.splitGuard.shareB.toFixed(4)),
      botCookiesSet: aa.botCookiesSet,
      botAssignmentsLogged: aa.botAssignmentsLogged,
      botCountedInSrm: aa.botCountedInSrm,
      stickyMismatches: aa.stickyMismatches,
      splitGuardStatus: aa.splitGuard.status,
    },
  })
);
