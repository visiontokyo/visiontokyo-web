import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  META_AA_TEST_ID,
  META_SIMPLE_YT_TEST_ID,
  VARIANT_A,
  VARIANT_B,
  META_SIMPLE_YT_EXPERIMENT,
  parseAbTestsConfig,
  selectActiveExperiment,
  serveMetaRoot,
  resetSrmCache,
} from '../workers/lp-root-ab.js';
import worker from '../workers/worker.js';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const HTML_A = fs.readFileSync(path.join(ROOT, 'apps/lp/meta/index.html'), 'utf8');
const HTML_B = fs.readFileSync(path.join(ROOT, 'apps/lp/b/index.html'), 'utf8');
const TESTS_JSON = JSON.parse(fs.readFileSync(path.join(ROOT, 'ab/tests.json'), 'utf8'));

const REAL_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Mobile/15E148 Safari/604.1';
const BOT_UA = 'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)';

const AA_RUNNING = {
  test_id: META_AA_TEST_ID,
  lp_channel: 'meta',
  path: '/',
  theme: 'aa_validation',
  primary_metric: 'hpb_click_rate',
  status: 'running',
  arms: { A: VARIANT_A, B: VARIANT_A },
};

const EXPERIMENTS = [AA_RUNNING, { ...META_SIMPLE_YT_EXPERIMENT }];

const BEFORE_WINDOW = Date.parse('2027-01-08T23:59:59+09:00');
const WINDOW_START = Date.parse('2027-01-09T00:00:00+09:00');
const WINDOW_MID = Date.parse('2027-01-12T12:00:00+09:00');
const WINDOW_END = Date.parse('2027-01-15T23:59:59+09:00');
const AFTER_WINDOW = Date.parse('2027-01-16T00:00:00+09:00');
const DURING_AA = Date.parse('2027-01-02T12:00:00+09:00');

function makeReq(url, { ua = REAL_UA, cookie = '', method = 'GET' } = {}) {
  const headers = new Headers({ 'User-Agent': ua });
  if (cookie) headers.set('Cookie', cookie);
  return { url, method, headers };
}

function envOn(extra = {}) {
  return {
    AB_ENABLED: 'true',
    AB_KILL_SWITCH: '0',
    AB_TESTS: { experiments: EXPERIMENTS },
    META_LP_A_HTML: HTML_A,
    META_LP_B_HTML: HTML_B,
    ...extra,
  };
}

async function bodyOf(res) {
  return await res.text();
}

async function serve(req, env, options) {
  return serveMetaRoot(req, env, null, { htmlA: HTML_A, htmlB: HTML_B, experiments: EXPERIMENTS, ...options });
}

// Config registration
assert.equal(
  TESTS_JSON.experiments.some((e) => e.test_id === META_AA_TEST_ID && e.status === 'draft'),
  true,
  'A/A experiment remains registered'
);
const scheduled = TESTS_JSON.experiments.find((e) => e.test_id === META_SIMPLE_YT_TEST_ID);
assert.ok(scheduled, 'new experiment is in ab/tests.json');
assert.equal(scheduled.status, 'scheduled');
assert.equal(scheduled.arms.A, VARIANT_A);
assert.equal(scheduled.arms.B, VARIANT_B);
assert.equal(scheduled.start, '2027-01-09T00:00:00+09:00');
assert.equal(scheduled.end, '2027-01-15T23:59:59+09:00');
assert.deepEqual(parseAbTestsConfig({ AB_TESTS: TESTS_JSON }).map((e) => e.test_id).includes(META_SIMPLE_YT_TEST_ID), true);

// (a) before 2027-01-09 JST everyone gets A and bytes equal the current page
assert.equal(selectActiveExperiment(EXPERIMENTS, 'meta', DURING_AA).test_id, META_AA_TEST_ID);
assert.equal(selectActiveExperiment(EXPERIMENTS, 'meta', BEFORE_WINDOW).test_id, META_AA_TEST_ID);

for (const nowMs of [DURING_AA, BEFORE_WINDOW, Date.parse('2026-12-29T14:26:00+09:00')]) {
  for (const randomByte of [0, 127, 128, 255]) {
    const res = await serve(makeReq('https://visiontokyo.jp/'), envOn(), { nowMs, randomByte });
    const body = await bodyOf(res);
    assert.equal(body, HTML_A, `before window randomByte=${randomByte} must serve A`);
    assert.notEqual(body, HTML_B);
    assert.equal(res.headers.get('X-VT-LP-Route'), VARIANT_A);
  }
}

const aaB = await serve(makeReq('https://visiontokyo.jp/'), envOn(), { nowMs: DURING_AA, randomByte: 200 });
assert.equal(aaB.headers.get('X-VT-AB'), `${META_AA_TEST_ID}:B`);
assert.equal(await bodyOf(aaB), HTML_A, 'A/A arm B still serves the current page');

// Worker fetch path also serves A before the window
const workerBefore = await worker.fetch(makeReq('https://visiontokyo.jp/'), envOn({ __NOW_MS: BEFORE_WINDOW }), null);
assert.equal(await bodyOf(workerBefore), HTML_A);

// (b) during the window ~50/50 with sticky cookie; B returns apps/lp/b/index.html
assert.equal(selectActiveExperiment(EXPERIMENTS, 'meta', WINDOW_START).test_id, META_SIMPLE_YT_TEST_ID);
assert.equal(selectActiveExperiment(EXPERIMENTS, 'meta', WINDOW_MID).test_id, META_SIMPLE_YT_TEST_ID);
assert.equal(selectActiveExperiment(EXPERIMENTS, 'meta', WINDOW_END).test_id, META_SIMPLE_YT_TEST_ID);

let countA = 0;
let countB = 0;
const N = 1000;
for (let i = 0; i < N; i++) {
  const randomByte = i < 500 ? 10 : 200;
  const res = await serve(makeReq('https://visiontokyo.jp/'), envOn(), { nowMs: WINDOW_MID, randomByte });
  const body = await bodyOf(res);
  const cookie = (res.headers.get('Set-Cookie') || '').split(';')[0];
  if (randomByte < 128) {
    countA++;
    assert.equal(body, HTML_A);
    assert.equal(res.headers.get('X-VT-LP-Route'), VARIANT_A);
    assert.equal(res.headers.get('X-VT-AB'), `${META_SIMPLE_YT_TEST_ID}:A`);
    assert.ok(cookie.startsWith(`vt_ab_arm_meta=${META_SIMPLE_YT_TEST_ID}:A`));
  } else {
    countB++;
    assert.equal(body, HTML_B, 'arm B must return apps/lp/b/index.html');
    assert.equal(res.headers.get('X-VT-LP-Route'), VARIANT_B);
    assert.equal(res.headers.get('X-VT-AB'), `${META_SIMPLE_YT_TEST_ID}:B`);
    assert.ok(cookie.startsWith(`vt_ab_arm_meta=${META_SIMPLE_YT_TEST_ID}:B`));
  }
  const sticky = await serve(
    makeReq('https://visiontokyo.jp/', { cookie }),
    envOn(),
    { nowMs: WINDOW_MID, randomByte: randomByte < 128 ? 200 : 10 }
  );
  assert.equal(await bodyOf(sticky), body, 'sticky cookie keeps the same HTML');
  assert.equal(sticky.headers.get('Set-Cookie'), null);
}
assert.equal(countA, 500);
assert.equal(countB, 500);
assert.ok(countA / N >= 0.45 && countA / N <= 0.55);

let cryptoA = 0;
let cryptoB = 0;
for (let i = 0; i < 400; i++) {
  const res = await serve(makeReq('https://visiontokyo.jp/'), envOn(), { nowMs: WINDOW_MID });
  const body = await bodyOf(res);
  if (body === HTML_B) cryptoB++;
  else {
    assert.equal(body, HTML_A);
    cryptoA++;
  }
}
assert.equal(cryptoA + cryptoB, 400);
assert.ok(cryptoA / 400 >= 0.40 && cryptoA / 400 <= 0.60, `crypto split ${cryptoA}/${cryptoB}`);

const workerB = await worker.fetch(
  makeReq('https://visiontokyo.jp/'),
  envOn({ __NOW_MS: WINDOW_MID }),
  null
);
const workerBBody = await bodyOf(workerB);
assert.ok(workerBBody === HTML_A || workerBBody === HTML_B);

// (c) kill switch and SRM force A
const killed = await serve(
  makeReq('https://visiontokyo.jp/', { cookie: `vt_ab_arm_meta=${META_SIMPLE_YT_TEST_ID}:B` }),
  envOn({ AB_KILL_SWITCH: '1' }),
  { nowMs: WINDOW_MID, randomByte: 200 }
);
assert.equal(await bodyOf(killed), HTML_A);
assert.equal(killed.headers.get('X-VT-LP-Route'), VARIANT_A);

resetSrmCache();
const srmDb = {
  prepare() {
    return {
      bind() {
        return {
          async all() {
            return { results: [{ arm: 'A', cnt: 440 }, { arm: 'B', cnt: 560 }] };
          },
        };
      },
    };
  },
};
const srmRes = await serve(
  makeReq('https://visiontokyo.jp/', { cookie: `vt_ab_arm_meta=${META_SIMPLE_YT_TEST_ID}:B` }),
  envOn({ LP_DB: srmDb }),
  { nowMs: WINDOW_MID, randomByte: 200 }
);
assert.equal(await bodyOf(srmRes), HTML_A);
assert.equal(srmRes.headers.get('X-VT-AB-SRM'), 'HALT');
assert.equal(srmRes.headers.get('X-VT-LP-Route'), VARIANT_A);

// (d) bots never get B
for (const ua of [
  BOT_UA,
  'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 HeadlessChrome/131.0.0.0 Safari/537.36',
]) {
  const botRes = await serve(makeReq('https://visiontokyo.jp/', { ua }), envOn(), {
    nowMs: WINDOW_MID,
    randomByte: 200,
  });
  const botBody = await bodyOf(botRes);
  assert.equal(botBody, HTML_A, `bot must get A: ${ua}`);
  assert.notEqual(botBody, HTML_B);
  assert.equal(botRes.headers.get('X-VT-LP-Route'), VARIANT_A);
  assert.equal(botRes.headers.get('Set-Cookie'), null);
}

// (e) after 2027-01-15 everyone A
assert.equal(selectActiveExperiment(EXPERIMENTS, 'meta', AFTER_WINDOW)?.test_id, META_AA_TEST_ID);
const afterOnlyNew = [AA_RUNNING.status === 'running' ? { ...AA_RUNNING, status: 'draft' } : AA_RUNNING, { ...META_SIMPLE_YT_EXPERIMENT }];
assert.equal(selectActiveExperiment(afterOnlyNew, 'meta', AFTER_WINDOW), null);

for (const randomByte of [0, 200]) {
  const res = await serve(makeReq('https://visiontokyo.jp/'), envOn(), { nowMs: AFTER_WINDOW, randomByte });
  assert.equal(await bodyOf(res), HTML_A);
  assert.notEqual(res.headers.get('X-VT-LP-Route'), VARIANT_B);
}

const afterNoAa = await serveMetaRoot(
  makeReq('https://visiontokyo.jp/', { cookie: `vt_ab_arm_meta=${META_SIMPLE_YT_TEST_ID}:B` }),
  envOn(),
  null,
  { htmlA: HTML_A, htmlB: HTML_B, experiments: afterOnlyNew, nowMs: AFTER_WINDOW, randomByte: 200 }
);
assert.equal(await bodyOf(afterNoAa), HTML_A);
assert.equal(afterNoAa.headers.get('X-VT-LP-Route'), VARIANT_A);

console.log(JSON.stringify({ status: 'PASS', split: { countA, countB, n: N } }));
