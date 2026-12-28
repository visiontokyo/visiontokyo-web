
/* LP共通の計測。初期状態では外部送信しない。 */
(function (root) {
  "use strict";
  const UTM = ["utm_source", "utm_medium", "utm_campaign", "utm_content"];
  const OPTIONAL = ["yt_content", "yt_medium", "yt_placement"];
  const SAFE = /^[A-Za-z0-9_-]{1,80}$/;

  function clean(value) {
    if (typeof value !== "string" || !SAFE.test(value)) return "";
    // 電話番号のような値は引き継がない。
    if (/^(?:0[789]0[0-9]{8}|81[789]0[0-9]{8})$/.test(value)) return "";
    return value;
  }

  function youtubeGroup(content) {
    if (content === "channel_profile") return "channel_profile";
    if (/^[A-Za-z][0-9]{1,8}_[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*$/.test(content || "")) return "video";
    return "youtube_unknown";
  }

  function capture(search, storage, key) {
    const params = new URLSearchParams(search || "");
    let saved = {};
    try { saved = JSON.parse(storage.getItem(key) || "{}") || {}; } catch (_) { saved = {}; }
    const incoming = UTM.some(k => params.has(k)) || OPTIONAL.some(k => params.has(k));
    const result = {};
    const source = incoming ? Object.fromEntries(params.entries()) : saved;
    for (const k of UTM.concat(OPTIONAL)) {
      const v = clean(source[k] || "");
      if (v) result[k] = v;
    }
    if (result.utm_source === "youtube") {
      if (!result.yt_content && result.utm_content) result.yt_content = result.utm_content;
      if (!result.yt_medium && result.utm_medium) result.yt_medium = result.utm_medium;
    }
    try { storage.setItem(key, JSON.stringify(result)); } catch (_) { /* 保存不可でも現在の表示では継続 */ }
    return result;
  }

  function https(value) {
    try {
      const u = new URL(value);
      return u.protocol === "https:" ? u : null;
    } catch (_) { return null; }
  }

  function attach(url, attribution) {
    for (const k of UTM.concat(OPTIONAL)) {
      url.searchParams.delete(k);
      if (attribution[k]) url.searchParams.set(k, attribution[k]);
    }
    return url;
  }

  function links(config, attribution, channel) {
    const result = { line: null, hpb: null };
    const youtube = channel === "youtube" || attribution.utm_source === "youtube";
    const base = https(config.lineBaseUrl || "");
    if (base) {
      base.pathname = youtube ? "/r/youtube" : "/r/meta-ad";
      base.search = "";
      base.hash = "";
      attach(base, attribution);
      base.searchParams.set("via", "lp");
      result.line = base.toString();
    }
    const hpb = https(config.hpbUrl || "");
    if (hpb) {
      attach(hpb, attribution);
      result.hpb = hpb.toString();
    }
    return result;
  }

  function assign(storage, experiment, random) {
    const key = "vt-ab:" + experiment;
    try {
      const saved = storage.getItem(key);
      if (saved === "A" || saved === "B") return saved;
    } catch (_) { /* 継続 */ }
    const variant = (random || Math.random)() < 0.5 ? "A" : "B";
    try { storage.setItem(key, variant); } catch (_) { /* 継続 */ }
    return variant;
  }

  const api = { UTM, clean, youtubeGroup, capture, links, assign };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  root.VTTracking = api;

  if (typeof document === "undefined") return;
  const body = document.body;
  const channel = body.dataset.channel;
  const experiment = body.dataset.experiment;
  const config = root.VT_CONFIG || {};
  const memory = {};
  const fallback = {
    getItem(k) { return Object.prototype.hasOwnProperty.call(memory, k) ? memory[k] : null; },
    setItem(k, v) { memory[k] = String(v); }
  };
  let storage = fallback;
  try { storage = root.sessionStorage; storage.getItem("vt-check"); } catch (_) { storage = fallback; }

  const attribution = capture(root.location.search, storage, "vt-attribution:" + channel);
  const variant = assign(storage, experiment);
  body.dataset.variant = variant;
  const destinations = links(config, attribution, channel);
  const params = new URLSearchParams(root.location.search);
  const isTest = config.trackingEnabled !== true || params.get("vt_test") === "1";
  root.VT_EVENTS = root.VT_EVENTS || [];

  function record(type, extra) {
    const event = Object.assign({
      type: type,
      channel: channel,
      experiment_id: experiment,
      variant: variant,
      is_test: isTest,
      occurred_at: new Date().toISOString(),
      attribution: Object.assign({}, attribution)
    }, extra || {});
    if (attribution.utm_source === "youtube" || channel === "youtube") {
      event.youtube_group = youtubeGroup(attribution.utm_content);
    }
    root.VT_EVENTS.push(event);
    const endpoint = https(config.eventsUrl || "");
    if (!isTest && endpoint && root.navigator && root.navigator.sendBeacon) {
      root.navigator.sendBeacon(endpoint.toString(), new Blob([JSON.stringify(event)], { type: "text/plain" }));
    }
  }

  const viewKey = "vt-view:" + channel + ":" + JSON.stringify(attribution);
  let last = 0;
  try { last = Number(storage.getItem(viewKey) || 0); } catch (_) { last = 0; }
  if (!last || Date.now() - last >= 60000) {
    record("lp_view");
    try { storage.setItem(viewKey, String(Date.now())); } catch (_) { /* 継続 */ }
  }

  document.querySelectorAll("[data-cta]").forEach(function (el) {
    const type = el.dataset.cta;
    if (type === "line" || type === "hpb") {
      const url = destinations[type];
      if (url) {
        el.setAttribute("href", url);
        el.removeAttribute("aria-disabled");
      } else {
        el.removeAttribute("href");
        el.setAttribute("aria-disabled", "true");
      }
    }
    el.addEventListener("click", function (event) {
      if (el.getAttribute("aria-disabled") === "true") {
        event.preventDefault();
        return;
      }
      const extra = {};
      if (type === "hpb") extra.coupon_id = config.couponId || null;
      if (type === "line") extra.line_route = "lp";
      record(type === "diagnosis" ? "diagnosis_start" : type + "_click", extra);
    });
  });
})(typeof window !== "undefined" ? window : globalThis);
