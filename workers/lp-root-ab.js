/**
 * Meta LP `/` A/B HTML routing for VISION TOKYO.
 *
 * Reuses workers/lp-ab-measurement.js (sticky cookie, bot exclusion, kill switch, SRM).
 * Time-gated: meta_20270109_simple_yt_base stays inactive until 2027-01-09 00:00 JST
 * and ends after 2027-01-15 23:59:59 JST. Deploying this module before the window
 * does not change `/` HTML.
 *
 * Zero PII: this module never reads IP addresses.
 */

import {
  assignArm,
  applyAbResponseHeaders,
  evaluateSplitGuard,
  toJstDate,
} from './lp-ab-measurement.js';

export const META_AA_TEST_ID = 'meta_20261230_aa_validation';
export const META_SIMPLE_YT_TEST_ID = 'meta_20270109_simple_yt_base';
export const VARIANT_A = 'QA_V3_HERO_A';
export const VARIANT_B = 'AD_LP_SIMPLE_YT_V1';
export const ARM_COOKIE_META = 'vt_ab_arm_meta';

export const META_SIMPLE_YT_EXPERIMENT = Object.freeze({
  test_id: META_SIMPLE_YT_TEST_ID,
  lp_channel: 'meta',
  path: '/',
  theme: 'lp_structure_simple_yt_base',
  primary_metric: 'hpb_click_rate',
  status: 'scheduled',
  start: '2027-01-09T00:00:00+09:00',
  end: '2027-01-15T23:59:59+09:00',
  arms: {
    A: VARIANT_A,
    B: VARIANT_B,
  },
  staff_policy: 'meta_lp_approved_stylists_only',
  notes:
    'A/B of current / (QA_V3_HERO_A) vs /yt/-base simple LP (AD_LP_SIMPLE_YT_V1). Time-gated 2027-01-09 00:00 JST through 2027-01-15 23:59:59 JST. Does not change A/A meta_20261230_aa_validation.',
});

const SRM_CACHE = new Map();
const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;

export function parseTimeMs(value, { endOfDay = false } = {}) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  const s = String(value).trim();
  if (DATE_ONLY_RE.test(s)) {
    const iso = endOfDay ? `${s}T23:59:59+09:00` : `${s}T00:00:00+09:00`;
    const t = Date.parse(iso);
    return Number.isFinite(t) ? t : null;
  }
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : null;
}

export function experimentWindow(exp) {
  if (!exp || typeof exp !== 'object') return { start: null, end: null };
  const window = exp.window || exp.planned_window_jst || {};
  const start = parseTimeMs(exp.start || exp.start_jst || window.start, { endOfDay: false });
  const end = parseTimeMs(exp.end || exp.end_jst || window.end, { endOfDay: true });
  return { start, end };
}

export function isExperimentInWindow(exp, nowMs) {
  const { start, end } = experimentWindow(exp);
  if (start != null && nowMs < start) return false;
  if (end != null && nowMs > end) return false;
  return true;
}

export function parseAbTestsConfig(env) {
  const sources = [env?.AB_TESTS_JSON, env?.AB_TESTS];
  for (const src of sources) {
    if (!src) continue;
    try {
      const obj = typeof src === 'string' ? JSON.parse(src) : src;
      const list = Array.isArray(obj) ? obj : obj && obj.experiments;
      if (Array.isArray(list)) return list;
    } catch (e) {
      // try the next source
    }
  }
  return [];
}

export function isExperimentEligible(exp, nowMs) {
  if (!exp || typeof exp.test_id !== 'string') return false;
  const status = String(exp.status || '');
  const { start } = experimentWindow(exp);
  if (status === 'scheduled') {
    return start != null && isExperimentInWindow(exp, nowMs);
  }
  if (status === 'running') {
    return isExperimentInWindow(exp, nowMs);
  }
  return false;
}

/**
 * Pick the active experiment for a channel.
 * A windowed experiment that is currently inside its window wins over an
 * open-ended A/A validation so 1/9 can start without rewriting the A/A record.
 */
export function selectActiveExperiment(experiments, channel, nowMs) {
  const list = Array.isArray(experiments) ? experiments : [];
  const eligible = list.filter((e) => e && e.lp_channel === channel && isExperimentEligible(e, nowMs));
  const windowed = eligible.filter((e) => experimentWindow(e).start != null);
  if (windowed.length) return windowed[0];
  return eligible[0] || null;
}

export function htmlForVariant(variantId, htmlA, htmlB) {
  if (variantId === VARIANT_B) return htmlB;
  return htmlA;
}

function visitorIdFromRequest(req, res) {
  const cookie = req?.headers && typeof req.headers.get === 'function' ? req.headers.get('Cookie') || '' : '';
  const m = /(?:^|;\s*)vt_sid=([0-9a-f-]{36})(?:;|$)/i.exec(cookie);
  if (m) return m[1];
  const setCookie = res?.headers && typeof res.headers.get === 'function' ? res.headers.get('Set-Cookie') || '' : '';
  const m2 = /vt_sid=([0-9a-f-]{36})/i.exec(setCookie);
  return m2 ? m2[1] : null;
}

export async function checkSrmHalt(env, testId, nowMs = Date.now()) {
  if (!testId || !env || !env.LP_DB || typeof env.LP_DB.prepare !== 'function') {
    return { shouldAutoHalt: false, status: 'NO_DB' };
  }
  const cached = SRM_CACHE.get(testId);
  if (cached && nowMs - cached.ts < 60000) return cached.res;
  try {
    const q = await env.LP_DB.prepare(
      'SELECT arm, COUNT(*) AS cnt FROM lp_ab_assignments WHERE test_id = ? AND is_bot = 0 AND is_test = 0 GROUP BY arm'
    )
      .bind(testId)
      .all();
    let countA = 0;
    let countB = 0;
    for (const r of (q && q.results) || []) {
      if (r.arm === 'A') countA = Number(r.cnt) || 0;
      else if (r.arm === 'B') countB = Number(r.cnt) || 0;
    }
    const res = evaluateSplitGuard({ countA, countB });
    SRM_CACHE.set(testId, { ts: nowMs, res });
    return res;
  } catch (e) {
    return { shouldAutoHalt: false, status: 'ERR' };
  }
}

export function resetSrmCache() {
  SRM_CACHE.clear();
}

function logAssignment(env, ctx, assignment, visitorId) {
  if (!assignment || !assignment.shouldLogAssignment || !assignment.testId || !visitorId) return;
  if (!env || !env.LP_DB || typeof env.LP_DB.prepare !== 'function') return;
  const now = Date.now();
  const iso = new Date(now).toISOString();
  const jstDate = toJstDate(now);
  const p = Promise.resolve()
    .then(() =>
      env.LP_DB.prepare(
        'INSERT OR IGNORE INTO lp_ab_assignments (visitor_id, test_id, arm, assigned_at, jst_date, is_test, is_bot) VALUES (?, ?, ?, ?, ?, ?, ?)'
      )
        .bind(
          visitorId,
          assignment.testId,
          assignment.arm,
          iso,
          jstDate,
          assignment.isTest ? 1 : 0,
          assignment.isBot ? 1 : 0
        )
        .run()
    )
    .catch(() => {});
  if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(p);
}

function htmlResponse(html, method) {
  return new Response(method === 'HEAD' ? null : html, {
    status: 200,
    headers: { 'Content-Type': 'text/html; charset=utf-8' },
  });
}

/**
 * Serve `/` with A/B HTML selection.
 * htmlA must be the current production `/` page. htmlB is apps/lp/b/index.html.
 */
export async function serveMetaRoot(request, env, ctx, options = {}) {
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const htmlA = options.htmlA;
  const htmlB = options.htmlB;
  if (typeof htmlA !== 'string' || typeof htmlB !== 'string') {
    throw new Error('htmlA and htmlB are required');
  }

  const experiments = options.experiments || parseAbTestsConfig(env);
  const exp = selectActiveExperiment(experiments, 'meta', nowMs);
  const method = request?.method || 'GET';

  if (!exp) {
    const res = htmlResponse(htmlA, method);
    res.headers.set('X-VT-LP-Route', VARIANT_A);
    return res;
  }

  const srm = options.srm || (await checkSrmHalt(env, exp.test_id, nowMs));
  const effectiveEnv = srm.shouldAutoHalt ? { ...env, AB_KILL_SWITCH: '1' } : env;
  const runningCfg = { ...exp, status: 'running' };
  const assignment = assignArm(request, effectiveEnv, runningCfg, {
    randomByte: options.randomByte,
  });

  const serveB = assignment.arm === 'B' && assignment.variantId === VARIANT_B && !assignment.isBot;
  const html = serveB ? htmlB : htmlA;
  const res = htmlResponse(html, method);
  applyAbResponseHeaders(res.headers, assignment, VARIANT_A);
  if (srm.shouldAutoHalt) res.headers.set('X-VT-AB-SRM', 'HALT');
  if (assignment.shouldSetCookie && assignment.setCookieHeader) {
    res.headers.append('Set-Cookie', assignment.setCookieHeader);
  }
  const visitorId = options.visitorId || visitorIdFromRequest(request, res);
  logAssignment(env, ctx, assignment, visitorId);
  return res;
}

export function isMetaRootRequest(request) {
  if (!request || !['GET', 'HEAD'].includes(request.method)) return false;
  try {
    return new URL(request.url).pathname === '/';
  } catch (e) {
    return false;
  }
}
