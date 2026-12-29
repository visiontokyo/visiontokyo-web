/**
 * VISION TOKYO LP Worker entry used by this repository's tests and as the
 * production routing patch for `/`.
 *
 * Existing production routes (/yt/, /official-site/, /journal/, /owned-media/,
 * /api/*) stay on the live visiontokyo-lp-v2 bundle. This file adds the
 * time-gated Meta `/` A/B HTML switch and keeps /api/lp-event on the Week 1
 * measurement module. Do not deploy this file as a full replacement of the
 * live Worker: production still has modules and assets that are not in git.
 */

import { handleLpEventRequest } from './lp-ab-measurement.js';
import { isMetaRootRequest, serveMetaRoot } from './lp-root-ab.js';

async function loadHtml(env, key, fallbackPath) {
  if (env && typeof env[key] === 'string') return env[key];
  if (env && env.ASSETS && typeof env.ASSETS.fetch === 'function' && fallbackPath) {
    const r = await env.ASSETS.fetch(new Request(`https://visiontokyo.jp${fallbackPath}`));
    if (r.ok) return await r.text();
  }
  return null;
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (url.pathname === '/api/lp-event') {
      return handleLpEventRequest(request, env, ctx);
    }

    if (isMetaRootRequest(request)) {
      const htmlA = (await loadHtml(env, 'META_LP_A_HTML', '/lp/meta/index.html')) || '';
      const htmlB = (await loadHtml(env, 'META_LP_B_HTML', '/lp/b/index.html')) || '';
      if (!htmlA || !htmlB) {
        return new Response('LP HTML unavailable', { status: 500 });
      }
      return serveMetaRoot(request, env, ctx, {
        htmlA,
        htmlB,
        nowMs: env && Number.isFinite(env.__NOW_MS) ? env.__NOW_MS : Date.now(),
      });
    }

    if (env && env.ASSETS && typeof env.ASSETS.fetch === 'function') {
      return env.ASSETS.fetch(request);
    }
    return new Response('Not Found', { status: 404 });
  },
};
