/*
 * VISION TOKYO JOURNAL ビュー単位計測
 * - 記事ページ（<html data-journal-slug>）だけで動く独立スクリプト。
 * - LP計測・広告タグとは共有しない。保存領域（ブラウザ保存・クッキー）も使わない。
 * - 画面中央の約4%の判定線にかかっているビューを「いま見ているビュー」とする。
 * - 送信先は window.VISION_JOURNAL_ENDPOINT || "/api/journal-event"。送るのは送信先が明示されているか、
 *   window.VISION_JOURNAL_ENABLED === true（shared/journal-config.js が本番かつ有効時にのみ設定）の場合だけ。
 *   LP用の設定は参照しない。それ以外は何もしない。
 */
(function () {
  "use strict";

  var LOADED_FLAG = "__VT_JOURNAL_MEASUREMENT_LOADED__";
  var LOG_NAME = "__VT_JOURNAL_EVENTS__";
  var OBSERVER_OPTIONS = { rootMargin: "-48% 0px -48% 0px", threshold: 0 };
  var BAND_TOP = 0.48;
  var BAND_BOTTOM = 0.52;
  var DWELL_MS = 3000;
  var MAX_DWELL_S = 600;
  var BOTTOM_PX = 4;
  var TICK_MS = 500;
  var CTA_EXIT_WINDOW_MS = 30000;
  var EXIT_VIEW_COUNT = 4;

  var UTM_KEYS = ["utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term"];
  var CTA_TYPES = { hpb: true, line: true, related: true, text_link: true };
  var SLUG_RE = /^[a-z0-9][a-z0-9-]{0,79}$/;
  var VERSION_RE = /^[A-Za-z0-9._-]{1,20}$/;
  var VIEW_ID_RE = /^[a-z0-9_]{1,60}$/;
  var TRACK_ID_RE = /^[A-Za-z0-9_-]{1,100}$/;
  var UTM_VALUE_RE = /^[A-Za-z0-9._-]{1,100}$/;
  var LOCAL_PATH_RE = /^\/(?!\/)[A-Za-z0-9._~\/-]{0,200}$/;

  function has(obj, key) {
    return Object.prototype.hasOwnProperty.call(obj, key);
  }

  function queryParams(search) {
    try {
      return new URLSearchParams(typeof search === "string" ? search : "");
    } catch (e) {
      return null;
    }
  }

  /* 許可した値の形だけを通す。メール・電話番号・空白入りの文章などは捨てる。 */
  function cleanUtmValue(value) {
    if (typeof value !== "string") return "";
    var v = value.trim();
    if (!UTM_VALUE_RE.test(v)) return "";
    if (/[0-9]{10,}/.test(v)) return "";
    return v;
  }

  function readUtm(search) {
    var p = queryParams(search);
    var out = {};
    for (var i = 0; i < UTM_KEYS.length; i++) {
      out[UTM_KEYS[i]] = p ? cleanUtmValue(p.get(UTM_KEYS[i])) : "";
    }
    return out;
  }

  function readFlags(search) {
    var p = queryParams(search);
    var measurementTest = !!p && p.get("measurement_test") === "1";
    var vtTest = !!p && p.get("vt_test") === "1";
    return { testMode: measurementTest, isTest: measurementTest || vtTest };
  }

  function viewportBucket(h) {
    if (typeof h !== "number" || !(h > 0)) return "unknown";
    if (h < 700) return "lt700";
    if (h < 900) return "700-899";
    return "ge900";
  }

  /* 設定された送信先は同じオリジンだけ受け付ける（CSP connect-src 'self' に合わせる）。 */
  function sameOriginEndpoint(value, loc) {
    if (typeof value !== "string") return null;
    var v = value.trim();
    if (LOCAL_PATH_RE.test(v)) return v;
    try {
      var u = new URL(v);
      if (u.protocol === "https:" && loc && u.origin === loc.origin && !u.username && !u.password) {
        return u.href;
      }
    } catch (e) {
      /* 形式不正は無効扱い */
    }
    return null;
  }

  /*
   * 送信先の決定:
   * 1. measurement_test=1 はページ内記録だけ（送信しない）。
   * 2. VISION_JOURNAL_ENDPOINT が明示されているか VISION_JOURNAL_ENABLED === true のときだけ、
   *    window.VISION_JOURNAL_ENDPOINT || DEFAULT_ENDPOINT へ送る（同一オリジンのみ）。
   * 3. それ以外は送信しない（プレビュー・未有効時。失敗リクエストも出さない）。
   */
  var DEFAULT_ENDPOINT = "/api/journal-event";

  function resolveEndpoint(win, testMode) {
    if (testMode || !win || typeof win.fetch !== "function") return null;
    var explicit = win.VISION_JOURNAL_ENDPOINT;
    var hasExplicit = explicit !== undefined && explicit !== null && explicit !== "";
    if (!hasExplicit && win.VISION_JOURNAL_ENABLED !== true) return null;
    return sameOriginEndpoint(win.VISION_JOURNAL_ENDPOINT || DEFAULT_ENDPOINT, win.location);
  }

  /* 読み込みごとの使い捨ての乱数（16進20桁。メモリ内だけで保持）。 */
  function randomId(win) {
    var bytes = new Uint8Array(10);
    var c = win && win.crypto;
    if (c && typeof c.getRandomValues === "function") {
      c.getRandomValues(bytes);
    } else {
      for (var i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
    }
    var s = "";
    for (var j = 0; j < bytes.length; j++) s += (bytes[j] < 16 ? "0" : "") + bytes[j].toString(16);
    return s;
  }

  function seconds(ms) {
    var s = Math.round((ms || 0) / 1000);
    if (!(s > 0)) return 0;
    return s > MAX_DWELL_S ? MAX_DWELL_S : s;
  }

  function pad2(n) {
    return n < 10 ? "0" + n : String(n);
  }

  function start(win, doc) {
    if (!win || !doc || win[LOADED_FLAG]) return null;
    var html = doc.documentElement;
    var ds = (html && html.dataset) || {};
    var slug = ds.journalSlug;
    if (typeof slug !== "string" || !SLUG_RE.test(slug)) return null;
    win[LOADED_FLAG] = true;

    var version = typeof ds.journalVersion === "string" && VERSION_RE.test(ds.journalVersion) ? ds.journalVersion : "";
    var loc = win.location || {};
    var flags = readFlags(loc.search);
    var utm = readUtm(loc.search);
    var pageLoadId = randomId(win);
    var perf = win.performance;
    var now = perf && typeof perf.now === "function" ? function () { return perf.now(); } : function () { return Date.now(); };
    var log = null;
    if (flags.testMode) {
      log = Array.isArray(win[LOG_NAME]) ? win[LOG_NAME] : [];
      win[LOG_NAME] = log;
    }

    /* ビュー一覧（DOM順、同じIDは最初の1つ） */
    var views = [];
    var seen = {};
    var nodes = doc.querySelectorAll ? doc.querySelectorAll("[data-view-id]") : [];
    for (var i = 0; i < nodes.length; i++) {
      var id = nodes[i].getAttribute("data-view-id");
      if (typeof id !== "string" || !VIEW_ID_RE.test(id) || has(seen, id)) continue;
      seen[id] = true;
      var m = /^view_([0-9]{2})(?:_|$)/.exec(id);
      views.push({ id: id, el: nodes[i], num: m ? m[1] : pad2(views.length + 1) });
    }

    var st = {
      current: null,
      last: null,
      since: now(),
      visible: doc.visibilityState !== "hidden",
      dwell: {},
      entered: {},
      dwelled: {},
      maxIdx: -1,
      onLine: {},
      atBottom: false,
      exited: false,
      ctaAt: null,
      stopped: false
    };

    function indexOf(id) {
      for (var k = 0; k < views.length; k++) if (views[k].id === id) return k;
      return -1;
    }

    function transport(payload) {
      if (st.stopped) return;
      var endpoint = resolveEndpoint(win, flags.testMode);
      if (!endpoint) return;
      try {
        var req = win.fetch(endpoint, {
          method: "POST",
          keepalive: true,
          credentials: "omit",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload)
        });
        if (req && typeof req.then === "function") {
          req.then(function (res) {
            if (!res || !res.ok) st.stopped = true;
          }, function () {
            st.stopped = true;
          });
        }
      } catch (e) {
        st.stopped = true;
      }
    }

    function send(event, extra) {
      var p = {
        event: event,
        event_type: event,
        article_slug: slug,
        article_version: version,
        view_id: "",
        occurred_at: new Date().toISOString(),
        page_load_id: pageLoadId,
        is_test: flags.isTest,
        viewport_h_bucket: viewportBucket(win.innerHeight)
      };
      for (var u = 0; u < UTM_KEYS.length; u++) p[UTM_KEYS[u]] = utm[UTM_KEYS[u]];
      if (extra) for (var key in extra) if (has(extra, key)) p[key] = extra[key];
      if (log) {
        log.push(p);
        try {
          if (win.console && typeof win.console.info === "function") win.console.info("[VT journal]", event, p);
        } catch (e) {
          /* 表示できなくても計測は続ける */
        }
      }
      transport(p);
    }

    /* いま見ているビューに、表示中の時間だけ足す。 */
    function accumulate() {
      var t = now();
      var cur = st.current;
      if (cur && st.visible) {
        var d = t - st.since;
        if (d > 0) {
          st.dwell[cur] = (st.dwell[cur] || 0) + d;
          if (st.dwell[cur] >= DWELL_MS && !st.dwelled[cur]) {
            st.dwelled[cur] = true;
            send("journal_view_dwell_3s", { view_id: cur, dwell_s: 3 });
          }
        }
      }
      st.since = t;
    }

    function activate(id) {
      if (id === st.current) return;
      accumulate();
      st.current = id;
      if (!id) return;
      st.last = id;
      var idx = indexOf(id);
      if (idx > st.maxIdx) st.maxIdx = idx;
      if (!st.entered[id]) {
        st.entered[id] = true;
        send("journal_view_enter", { view_id: id });
      }
    }

    function viewportHeight() {
      return typeof win.innerHeight === "number" ? win.innerHeight : 0;
    }

    function checkBottom() {
      var se = doc.scrollingElement || doc.documentElement || {};
      var sh = Math.max(se.scrollHeight || 0, (doc.body && doc.body.scrollHeight) || 0);
      var h = viewportHeight();
      var y = typeof win.scrollY === "number" ? win.scrollY : (win.pageYOffset || se.scrollTop || 0);
      st.atBottom = sh - h > BOTTOM_PX && y + h >= sh - BOTTOM_PX;
    }

    function geometryOnLine() {
      var h = viewportHeight();
      var top = h * BAND_TOP;
      var bottom = h * BAND_BOTTOM;
      for (var k = 0; k < views.length; k++) {
        var r = views[k].el.getBoundingClientRect();
        st.onLine[views[k].id] = r.top < bottom && r.bottom > top;
      }
    }

    /* 判定線に複数かかったら、画面中央に最も近いビューを選ぶ。 */
    function pick() {
      if (st.atBottom && views.length) return views[views.length - 1].id;
      var center = viewportHeight() / 2;
      var best = null;
      var bestD = Infinity;
      for (var k = 0; k < views.length; k++) {
        if (!st.onLine[views[k].id]) continue;
        var r = views[k].el.getBoundingClientRect();
        var d = center >= r.top && center <= r.bottom ? 0 : Math.min(Math.abs(r.top - center), Math.abs(r.bottom - center));
        if (d < bestD) {
          bestD = d;
          best = views[k].id;
        }
      }
      return best;
    }

    var useGeometry = typeof win.IntersectionObserver !== "function";

    /* exit 送信後（アプリ切替から戻った場合など）も到達・滞在は数え続ける。exit は最初の1回だけ。 */
    function update() {
      if (useGeometry) geometryOnLine();
      checkBottom();
      activate(pick());
    }

    function safe(fn) {
      return function (ev) {
        try {
          fn(ev);
        } catch (e) {
          /* 計測の失敗でページの動作を止めない */
        }
      };
    }

    function exit(reason) {
      if (st.exited) return;
      accumulate();
      st.exited = true;
      var byNum = {};
      for (var k = 0; k < views.length; k++) {
        byNum[views[k].num] = (byNum[views[k].num] || 0) + (st.dwell[views[k].id] || 0);
      }
      var ctaRecent = st.ctaAt !== null && now() - st.ctaAt <= CTA_EXIT_WINDOW_MS;
      var extra = {
        view_id: st.last || "",
        max_view: st.maxIdx >= 0 ? views[st.maxIdx].id : "",
        last_view: st.last || "",
        exit_reason: ctaRecent ? "cta" : reason
      };
      for (var n = 1; n <= EXIT_VIEW_COUNT; n++) {
        extra["dwell_s_v" + pad2(n)] = seconds(byNum[pad2(n)]);
      }
      send("journal_exit", extra);
    }

    function onClick(ev) {
      if (!ev || (ev.type === "auxclick" && ev.button !== 1)) return;
      var t = ev.target;
      if (t && t.nodeType === 3) t = t.parentNode;
      if (!t || typeof t.closest !== "function") return;
      var el = t.closest("[data-jtrack-id]");
      if (!el) return;
      var trackId = el.getAttribute("data-jtrack-id");
      if (typeof trackId !== "string" || !TRACK_ID_RE.test(trackId)) return;
      var type = el.getAttribute("data-cta-type");
      type = typeof type === "string" && has(CTA_TYPES, type) ? type : "other";
      var viewEl = typeof el.closest === "function" ? el.closest("[data-view-id]") : null;
      var viewId = viewEl ? viewEl.getAttribute("data-view-id") : (st.current || st.last || "");
      if (typeof viewId !== "string" || !VIEW_ID_RE.test(viewId)) viewId = "";
      st.ctaAt = now();
      send("journal_cta_click", { view_id: viewId, track_id: trackId, cta_type: type });
    }

    function onVisibility() {
      accumulate();
      st.visible = doc.visibilityState !== "hidden";
      st.since = now();
      if (!st.visible) exit("hidden");
    }

    function onPageShow() {
      st.visible = doc.visibilityState !== "hidden";
      st.since = now();
    }

    var scheduled = false;
    function onScroll() {
      if (typeof win.requestAnimationFrame !== "function") {
        update();
        return;
      }
      if (scheduled) return;
      scheduled = true;
      win.requestAnimationFrame(function () {
        scheduled = false;
        safe(update)();
      });
    }

    if (!useGeometry && views.length) {
      var io = new win.IntersectionObserver(safe(function (entries) {
        for (var k = 0; k < entries.length; k++) {
          var id2 = entries[k].target && entries[k].target.getAttribute("data-view-id");
          if (typeof id2 === "string" && has(seen, id2)) st.onLine[id2] = !!entries[k].isIntersecting;
        }
        update();
      }), OBSERVER_OPTIONS);
      for (var v = 0; v < views.length; v++) io.observe(views[v].el);
    }

    var passive = { passive: true };
    win.addEventListener("scroll", safe(onScroll), passive);
    win.addEventListener("resize", safe(onScroll), passive);
    win.addEventListener("pagehide", safe(function () { exit("pagehide"); }));
    win.addEventListener("pageshow", safe(onPageShow));
    doc.addEventListener("visibilitychange", safe(onVisibility));
    doc.addEventListener("click", safe(onClick), true);
    doc.addEventListener("auxclick", safe(onClick), true);
    if (typeof win.setInterval === "function") win.setInterval(safe(accumulate), TICK_MS);
    safe(update)();

    return { pageLoadId: pageLoadId };
  }

  var api = {
    start: start,
    resolveEndpoint: resolveEndpoint,
    readUtm: readUtm,
    readFlags: readFlags,
    viewportBucket: viewportBucket,
    OBSERVER_OPTIONS: OBSERVER_OPTIONS
  };

  if (typeof module === "object" && module && module.exports) module.exports = api;

  if (typeof window !== "undefined" && typeof document !== "undefined") {
    try {
      start(window, document);
    } catch (e) {
      /* 計測の失敗でページの動作を止めない */
    }
  }
})();
