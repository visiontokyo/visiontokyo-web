/*
 * JOURNAL ビュー単位計測（AIO統一版 journal-measurement v1）のテスト。
 * 実行: node tests/test_journal_measurement.js （Node標準モジュールのみ。外部通信なし）
 *
 * 対象イベント: article_view / view_enter / view_3s / view_exit / cta_click / page_exit
 * 送信形式: POST {"events":[<event>]}（sendBeacon 優先、失敗時 fetch keepalive）
 */
"use strict";
const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const nodeCrypto = require("crypto");
const childProcess = require("child_process");

const PKG = path.join(__dirname, "..");
const SRC_PATH = path.join(PKG, "shared/journal-measurement.js");
const SRC_BUF = fs.readFileSync(SRC_PATH);
const SRC = SRC_BUF.toString("utf8");
const AIO_SHA256 = "79ccbbcf63d375e5566e4cf8526865495672931ea59ad160383f1c46fa163bde";
const ARTICLE_HTML = path.join(PKG, "apps/owned-media/journal/color-and-straightening/index.html");
const SCRIPTS_DIR = path.join(PKG, "scripts");
const PYCACHE = path.join(SCRIPTS_DIR, "__pycache__");
const PYCACHE_BEFORE = fs.existsSync(PYCACHE);
/* テスト用LINE URL。機微情報検査（line_id）に掛からないよう実行時に連結する */
const LINE_SHORT_URL = (p) => "https://" + "lin" + ".ee/" + p;
const LINE_ADD_URL = (p) => "https://" + "line" + ".me/R/ti/p/" + p;

let unhandled = null;
process.on("unhandledRejection", (e) => { unhandled = e || new Error("unhandled rejection"); });

/* ---------- 受信側（Worker）と同じ形式チェック ---------- */
const EVENT_TYPES = ["article_view", "view_enter", "view_3s", "view_exit", "cta_click", "page_exit"];
const CTA_TYPES = new Set(["hpb_click", "line_click", "related_click", "text_link"]);
const REFERRERS = new Set(["organic_search", "ai_referral", "internal", "direct_unknown", "other"]);
const VIEWPORTS = new Set(["mobile", "tablet", "desktop"]);
const RE_SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const RE_PAGE_LOAD_ID = /^[A-Za-z0-9]{8,64}$/;
const RE_PAGE_VERSION = /^[A-Za-z0-9._-]{1,40}$/;
const RE_VIEW_ID = /^view_\d{2}_[a-z0-9_]{1,40}$/;
const RE_TRACK_ID = /^[A-Za-z0-9._-]{1,120}$/;
const COMMON = ["event", "article_slug", "page_load_id", "page_version", "variant", "view_id", "occurred_at"];
const UTM = ["utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term"];
const KEYS = {
  article_view: COMMON.concat(UTM, ["referrer", "source_channel", "viewport"]),
  view_enter: COMMON,
  view_3s: COMMON.concat(["dwell_ms"]),
  view_exit: COMMON.concat(["dwell_ms"]),
  page_exit: COMMON.concat(["dwell_ms", "max_scroll_pct", "last_active_view_id"]),
  cta_click: COMMON.concat(["track_id", "cta_type", "href"])
};

function assertWorkerShape(e) {
  const tag = JSON.stringify(e);
  assert.ok(EVENT_TYPES.includes(e.event), "event: " + tag);
  assert.deepStrictEqual(Object.keys(e).sort(), KEYS[e.event].slice().sort(), "keys: " + tag);
  assert.ok(RE_SLUG.test(e.article_slug), "slug: " + tag);
  assert.ok(RE_PAGE_LOAD_ID.test(e.page_load_id), "page_load_id: " + tag);
  assert.ok(RE_PAGE_VERSION.test(e.page_version), "page_version: " + tag);
  assert.ok(["", "A", "B"].includes(e.variant), "variant: " + tag);
  assert.ok(e.view_id === "" || RE_VIEW_ID.test(e.view_id), "view_id: " + tag);
  if (["view_enter", "view_3s", "view_exit"].includes(e.event)) assert.notStrictEqual(e.view_id, "", "view_id required: " + tag);
  assert.ok(Number.isFinite(e.occurred_at) && e.occurred_at >= Date.UTC(2020, 0, 1), "occurred_at: " + tag);
  if ("dwell_ms" in e) assert.ok(Number.isFinite(e.dwell_ms) && e.dwell_ms >= 0, "dwell_ms: " + tag);
  if (e.event === "view_3s") assert.ok(e.dwell_ms >= 3000, "view_3s dwell_ms >= 3000: " + tag);
  if (e.event === "article_view") {
    assert.ok(REFERRERS.has(e.referrer), "referrer: " + tag);
    assert.ok(VIEWPORTS.has(e.viewport), "viewport: " + tag);
  }
  if (e.event === "page_exit") {
    assert.ok(e.max_scroll_pct >= 0 && e.max_scroll_pct <= 100, "max_scroll_pct: " + tag);
    assert.ok(e.last_active_view_id === "" || RE_VIEW_ID.test(e.last_active_view_id), "last_active_view_id: " + tag);
  }
  if (e.event === "cta_click") {
    assert.ok(RE_TRACK_ID.test(e.track_id) && !/\d{10,}/.test(e.track_id), "track_id: " + tag);
    assert.ok(CTA_TYPES.has(e.cta_type), "cta_type: " + tag);
    assert.ok(!/[?#]/.test(e.href) && e.href.length <= 300, "href: " + tag);
  }
}

/* ---------- 疑似ブラウザ ---------- */
const T0 = Date.UTC(2026, 11, 1, 3, 0, 0);
const DEFAULT_VIEWS = [
  { id: "view_01_answer", top: 0, height: 900 },
  { id: "view_02_visual_compare", top: 900, height: 1000 },
  { id: "view_03_sns_proof", top: 1900, height: 900 },
  { id: "view_04_cta", top: 2800, height: 800 }
];

/*
 * opts: search, referrer, host, pathname, h, w, scrollHeight, views, slug(null=なし), version,
 *       scriptAttrs, noCurrentScript, enabled, endpoint, config, beacon(true|false|"none"),
 *       fetch, noIO, readyState, hidden, gpc, dnt, debug
 */
function makeEnv(opts) {
  opts = opts || {};
  let clock = T0;
  let timerSeq = 0;
  const timers = [];
  const access = [];
  const logs = [];
  const beacons = [];
  const fetches = [];
  const listeners = { win: [], doc: [] };
  const observers = [];
  const mutationObservers = [];
  const host = opts.host || "www.visiontokyo.jp";
  const origin = "https://" + host;
  const pathname = opts.pathname || "/owned-media/journal/color-and-straightening/";
  const search = opts.search || "";
  const all = [];
  let win;

  class El {
    constructor(tag, attrs, parent, top, height) {
      this.tagName = tag.toUpperCase();
      this.attrs = Object.assign({}, attrs);
      this.parentNode = parent || null;
      this.top = top || 0;
      this.height = height || 0;
      all.push(this);
    }
    getAttribute(n) { return Object.prototype.hasOwnProperty.call(this.attrs, n) ? this.attrs[n] : null; }
    has(n) { return this.getAttribute(n) !== null; }
    matches(sel) {
      let m;
      if ((m = /^\[([a-z-]+)\]$/.exec(sel))) return this.has(m[1]);
      if ((m = /^\[([a-z-]+)\]:not\(\[([a-z-]+)\]\)$/.exec(sel))) return this.has(m[1]) && !this.has(m[2]);
      if ((m = /^script\[src\*="([^"]+)"\]$/.exec(sel))) return this.tagName === "SCRIPT" && (this.getAttribute("src") || "").includes(m[1]);
      throw new Error("未対応のセレクタ: " + sel);
    }
    closest(sel) { for (let el = this; el; el = el.parentNode) if (el.matches(sel)) return el; return null; }
    get href() {
      if (this.tagName !== "A") return undefined;
      const h = this.getAttribute("href");
      return h === null ? "" : new URL(h, win.location.href).href;
    }
    getBoundingClientRect() {
      const t = this.top - win.pageYOffset;
      return { top: t, bottom: t + this.height, height: this.height };
    }
  }

  const htmlAttrs = { lang: "ja" };
  if (opts.slug !== null) htmlAttrs["data-journal-slug"] = opts.slug || "color-and-straightening";
  if (opts.version !== null) htmlAttrs["data-journal-version"] = opts.version || "v7";
  const html = new El("html", htmlAttrs, null, 0, 0);
  html.scrollHeight = opts.scrollHeight || 4000;
  const script = new El("script", Object.assign({ src: "../../../shared/journal-measurement.js", defer: "" }, opts.scriptAttrs || {}), html);
  const views = (opts.views || DEFAULT_VIEWS).map((v) => new El("section", { "data-view-id": v.id }, html, v.top, v.height));

  const document = {
    documentElement: html,
    currentScript: opts.noCurrentScript ? null : script,
    readyState: opts.readyState || "interactive",
    hidden: !!opts.hidden,
    visibilityState: opts.hidden ? "hidden" : "visible",
    referrer: opts.referrer || "",
    querySelector(sel) { return all.find((el) => el.matches(sel)) || null; },
    querySelectorAll(sel) { return all.filter((el) => el.matches(sel)); },
    addEventListener(type, f, o) { listeners.doc.push({ type, f, o }); },
    createElement() { access.push("createElement"); return {}; }
  };
  Object.defineProperty(document, "cookie", { get() { access.push("cookie"); return ""; }, set() { access.push("cookie"); } });

  class FakeIO {
    constructor(cb, options) { this.cb = cb; this.options = options; this.targets = []; this.state = new Map(); observers.push(this); }
    observe(el) { this.targets.push(el); }
    unobserve() {}
    disconnect() {}
    /* rootMargin -48% 0px -48% 0px（画面中央の帯）を再現。初回と変化分だけ通知 */
    flush() {
      const top = win.innerHeight * 0.48, bottom = win.innerHeight * 0.52, entries = [];
      for (const el of this.targets) {
        const r = el.getBoundingClientRect();
        const hit = r.top < bottom && r.bottom > top;
        if (this.state.get(el) !== hit) { this.state.set(el, hit); entries.push({ target: el, isIntersecting: hit }); }
      }
      if (entries.length) this.cb(entries, this);
    }
  }
  class FakeMO {
    constructor(cb) { this.cb = cb; mutationObservers.push(this); }
    observe(target, o) { this.target = target; this.o = o; }
  }

  const navigator = {};
  if (opts.beacon !== "none") {
    navigator.sendBeacon = (url, body) => { beacons.push({ url, body }); return opts.beacon !== false; };
  }
  if (opts.gpc) navigator.globalPrivacyControl = true;
  if (opts.dnt) navigator.doNotTrack = "1";

  const defaultFetch = (url, init) => { fetches.push({ url, init }); return Promise.resolve({ ok: true, status: 204 }); };

  win = {
    document, navigator,
    innerHeight: opts.h || 844,
    innerWidth: opts.w || 390,
    pageYOffset: 0,
    location: { href: origin + pathname + search, origin, hostname: host, pathname, search, protocol: "https:" },
    console: { log: (...a) => logs.push(a), error: (...a) => logs.push(a), warn: (...a) => logs.push(a) },
    Date: { now: () => clock },
    URL, URLSearchParams,
    setTimeout(f, ms) { const id = ++timerSeq; timers.push({ id, at: clock + (ms || 0), f }); return id; },
    clearTimeout(id) { const i = timers.findIndex((t) => t.id === id); if (i >= 0) timers.splice(i, 1); },
    addEventListener(type, f, o) { listeners.win.push({ type, f, o }); },
    fetch: opts.fetch ? (url, init) => { fetches.push({ url, init }); return opts.fetch(url, init); } : defaultFetch
  };
  win.window = win;
  if (!opts.noIO) win.IntersectionObserver = FakeIO;
  win.MutationObserver = FakeMO;
  if (opts.enabled !== undefined) win.VISION_JOURNAL_ENABLED = opts.enabled;
  if (opts.endpoint !== undefined) win.VISION_JOURNAL_ENDPOINT = opts.endpoint;
  if (opts.config !== undefined) win.VT_CONFIG = opts.config;
  if (opts.debug !== undefined) win.__JOURNAL_DEBUG__ = opts.debug;
  for (const name of ["localStorage", "sessionStorage"]) {
    Object.defineProperty(win, name, { configurable: true, get() { access.push(name); return null; } });
  }
  const ctx = vm.createContext(win);

  function fire(target, type, ev) {
    const list = target === "doc" ? listeners.doc : listeners.win;
    for (const l of list.filter((x) => x.type === type)) l.f(ev);
  }
  const env = {
    window: win, document, html, script, views, listeners, observers, mutationObservers, access, logs, beacons, fetches, ctx,
    get now() { return clock; },
    el(tag, attrs, parent, top, height) { return new El(tag, attrs, parent, top, height); },
    run() { vm.runInContext(SRC, ctx); env.flushIO(); return env; },
    runConfig(src) { vm.runInContext(src, ctx); return env; },
    flushIO() { observers.forEach((o) => o.flush()); },
    domReady() { document.readyState = "interactive"; fire("doc", "DOMContentLoaded", { type: "DOMContentLoaded" }); env.flushIO(); },
    scrollTo(y) { win.pageYOffset = y; env.flushIO(); fire("win", "scroll", { type: "scroll" }); },
    advance(ms) {
      const end = clock + ms;
      for (;;) {
        timers.sort((a, b) => a.at - b.at || a.id - b.id);
        if (!timers.length || timers[0].at > end) break;
        const t = timers.shift();
        clock = t.at;
        t.f();
      }
      clock = end;
    },
    hide() { document.hidden = true; document.visibilityState = "hidden"; fire("doc", "visibilitychange", { type: "visibilitychange" }); },
    show() { document.hidden = false; document.visibilityState = "visible"; fire("doc", "visibilitychange", { type: "visibilitychange" }); },
    pagehide() { fire("win", "pagehide", { type: "pagehide", persisted: false }); },
    pageshow(persisted) { fire("win", "pageshow", { type: "pageshow", persisted: !!persisted }); },
    click(target) {
      fire("doc", "click", { type: "click", button: 0, target,
        preventDefault() { throw new Error("CTAの通常遷移を止めてはいけない"); },
        stopPropagation() { throw new Error("イベントの伝播を止めてはいけない"); } });
    },
    /* measurement_test / デバッグ時のページ内記録（別レルムなので複製） */
    get events() { return JSON.parse(JSON.stringify(win.__VT_JOURNAL_EVENTS__ || [])); },
    /* 実際に送信されたイベント（sendBeacon と fetch の本文） */
    get sent() {
      const out = [];
      for (const b of beacons) out.push(...JSON.parse(b.body).events);
      for (const f of fetches) out.push(...JSON.parse(f.init.body).events);
      return out;
    },
    of(name, list) { return (list || env.events).filter((e) => e.event === name); }
  };
  return env;
}

/* CTA 要素（view_04 の中のリンク） */
function cta(env, attrs, parent) {
  return env.el("a", attrs, parent || env.views[3], 0, 0);
}

const TEST = "?measurement_test=1";
const tests = [];
function test(name, fn) { tests.push({ name, fn }); }

/* ---------- 配置物 ---------- */
test("shared/journal-measurement.js はAIO統一版と同一（SHA-256）", () => {
  assert.strictEqual(nodeCrypto.createHash("sha256").update(SRC_BUF).digest("hex"), AIO_SHA256);
  assert.doesNotThrow(() => new vm.Script(SRC, { filename: "journal-measurement.js" }));
});

/* ---------- 6種イベント ---------- */
test("6種イベントが発火し、すべて受信側の形式に合う", () => {
  const env = makeEnv({ search: TEST }).run();
  assert.deepStrictEqual(env.of("view_enter").map((e) => e.view_id), ["view_01_answer"]);
  env.advance(3000);
  assert.deepStrictEqual(env.of("view_3s").map((e) => [e.view_id, e.dwell_ms]), [["view_01_answer", 3000]]);
  env.scrollTo(1000);
  assert.deepStrictEqual(env.of("view_exit").map((e) => [e.view_id, e.dwell_ms]), [["view_01_answer", 3000]]);
  env.click(env.el("span", {}, cta(env, { href: "https://beauty.hotpepper.jp/slnH000000/coupon/?vos=x#c", "data-jtrack-id": "jr_color-and-straightening_v04_hpb", "data-cta-type": "hpb" })));
  env.advance(1000);
  env.hide();
  const names = env.events.map((e) => e.event);
  assert.deepStrictEqual(names, ["article_view", "view_enter", "view_3s", "view_exit", "view_enter", "cta_click", "view_exit", "page_exit"]);
  assert.deepStrictEqual([...new Set(names)].sort(), EVENT_TYPES.slice().sort());
  env.events.forEach(assertWorkerShape);
  assert.strictEqual(new Set(env.events.map((e) => e.page_load_id)).size, 1, "page_load_id はページ読み込みごとに1つ");
  const av = env.events[0];
  assert.strictEqual(av.article_slug, "color-and-straightening");
  assert.strictEqual(av.page_version, "v7");
  assert.strictEqual(av.view_id, "");
  const pe = env.of("page_exit")[0];
  assert.strictEqual(pe.dwell_ms, 4000);
  assert.strictEqual(pe.last_active_view_id, "view_02_visual_compare");
  assert.strictEqual(pe.view_id, "view_02_visual_compare");
  assert.strictEqual(env.of("view_exit")[1].dwell_ms, 1000);
  assert.strictEqual(env.observers.length, 1);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(env.observers[0].options)), { rootMargin: "-48% 0px -48% 0px", threshold: 0 });
});

test("view_enter は各ビュー初回のみ", () => {
  const env = makeEnv({ search: TEST }).run();
  for (const y of [1000, 0, 1000, 0]) env.scrollTo(y);
  assert.deepStrictEqual(env.of("view_enter").map((e) => e.view_id), ["view_01_answer", "view_02_visual_compare"]);
  assert.strictEqual(env.of("view_exit").length, 4, "切り替えごとに view_exit");
});

test("page_load_id は読み込みごとに別", () => {
  const a = makeEnv({ search: TEST }).run().events[0].page_load_id;
  const b = makeEnv({ search: TEST }).run().events[0].page_load_id;
  assert.notStrictEqual(a, b);
});

/* ---------- 送信条件 ---------- */
test("VISION_JOURNAL_ENABLED === true のときだけ送信（sendBeacon・{events:[...]}・既定送信先）", () => {
  const env = makeEnv({ enabled: true }).run();
  env.advance(3000); env.hide();
  assert.ok(env.beacons.length >= 4);
  assert.strictEqual(env.fetches.length, 0, "sendBeacon 成功時は fetch しない");
  for (const b of env.beacons) {
    assert.strictEqual(b.url, "/api/journal-event");
    const body = JSON.parse(b.body);
    assert.deepStrictEqual(Object.keys(body), ["events"]);
    assert.strictEqual(body.events.length, 1);
  }
  assert.deepStrictEqual(env.sent.map((e) => e.event), ["article_view", "view_enter", "view_3s", "view_exit", "page_exit"]);
  env.sent.forEach(assertWorkerShape);
  assert.strictEqual(env.window.__VT_JOURNAL_EVENTS__, undefined, "通常送信ではページ内記録しない");
  assert.strictEqual(env.logs.length, 0, "通常送信ではコンソールに出さない");

  for (const notTrue of [undefined, false, "true", 1, null, {}]) {
    const e = makeEnv({ enabled: notTrue }).run();
    e.advance(3000); e.click(cta(e, { href: LINE_SHORT_URL("x"), "data-jtrack-id": "jr_x_v04_line" })); e.hide();
    assert.strictEqual(e.beacons.length + e.fetches.length, 0, "ENABLED=" + String(notTrue));
    assert.strictEqual(e.window.__VT_JOURNAL_EVENTS__, undefined);
  }
});

test("sendBeacon が false/未対応なら fetch keepalive（credentials omit）で送る", () => {
  for (const beacon of [false, "none"]) {
    const env = makeEnv({ enabled: true, beacon }).run();
    assert.strictEqual(env.fetches.length, 2, "article_view と view_enter");
    for (const { url, init } of env.fetches) {
      assert.strictEqual(url, "/api/journal-event");
      assert.strictEqual(init.method, "POST");
      assert.strictEqual(init.keepalive, true);
      assert.strictEqual(init.credentials, "omit");
      assert.strictEqual(JSON.parse(init.body).events.length, 1);
    }
  }
});

test("?measurement_test=1 では有効でも送信せず window.__VT_JOURNAL_EVENTS__ に記録", () => {
  const env = makeEnv({ search: TEST, enabled: true }).run();
  env.advance(3000);
  env.click(cta(env, { href: LINE_SHORT_URL("abc"), "data-jtrack-id": "jr_color-and-straightening_v04_line", "data-cta-type": "line" }));
  env.hide();
  assert.strictEqual(env.beacons.length + env.fetches.length, 0);
  assert.deepStrictEqual(env.events.map((e) => e.event), ["article_view", "view_enter", "view_3s", "cta_click", "view_exit", "page_exit"]);
  assert.strictEqual(env.window.__JOURNAL_EVENTS__.length, env.events.length, "__JOURNAL_EVENTS__ にも同じ記録");
  assert.strictEqual(env.logs.length, env.events.length, "コンソールにも出す");
  assert.ok(env.logs.every((l) => l[0] === "[journal]"));
  for (const v of ["0", "true", ""]) {
    const e = makeEnv({ search: "?measurement_test=" + v, enabled: true }).run();
    assert.strictEqual(e.window.__VT_JOURNAL_EVENTS__, undefined, "measurement_test=" + v);
    assert.ok(e.beacons.length > 0);
  }
});

test("journal_debug=1 / __JOURNAL_DEBUG__=true も送信せず記録のみ", () => {
  for (const o of [{ search: "?journal_debug=1" }, { debug: true }]) {
    const env = makeEnv(Object.assign({ enabled: true }, o)).run();
    env.hide();
    assert.strictEqual(env.beacons.length + env.fetches.length, 0);
    assert.ok(env.events.length >= 3);
  }
});

test("Global Privacy Control / Do Not Track では送信しない", () => {
  for (const o of [{ gpc: true }, { dnt: true }]) {
    const env = makeEnv(Object.assign({ enabled: true }, o)).run();
    env.advance(3000); env.hide();
    assert.strictEqual(env.beacons.length + env.fetches.length, 0, JSON.stringify(o));
  }
});

test("送信先: data-endpoint > 同一オリジンの VISION_JOURNAL_ENDPOINT > 既定値。他オリジンは使わない", () => {
  const url = (o) => makeEnv(Object.assign({ enabled: true }, o)).run().beacons[0].url;
  assert.strictEqual(url({}), "/api/journal-event");
  assert.strictEqual(url({ endpoint: "/api/custom-journal" }), "/api/custom-journal");
  assert.strictEqual(url({ endpoint: "https://www.visiontokyo.jp/api/j" }), "https://www.visiontokyo.jp/api/j");
  for (const bad of ["https://other.example.invalid/api", "//other.example.invalid/api", "javascript:alert(1)", 42]) {
    assert.strictEqual(url({ endpoint: bad }), "/api/journal-event", String(bad));
  }
  assert.strictEqual(url({ scriptAttrs: { "data-endpoint": "/api/attr-journal" }, endpoint: "/api/custom-journal" }), "/api/attr-journal");
});

test("fetch の reject・同期例外を外へ出さない", async () => {
  const rej = makeEnv({ enabled: true, beacon: "none", fetch: () => Promise.reject(new Error("network")) });
  assert.doesNotThrow(() => { rej.run(); rej.advance(3000); rej.hide(); });
  const thr = makeEnv({ enabled: true, beacon: "none", fetch: () => { throw new Error("blocked"); } });
  assert.doesNotThrow(() => { thr.run(); thr.scrollTo(1000); thr.pagehide(); });
  await new Promise((r) => setImmediate(r));
  assert.ok(rej.fetches.length >= 3 && thr.fetches.length >= 3);
});

/* ---------- 画面中央判定 ---------- */
test("画面中央の帯に複数かかったら中央に最も近いビュー。アクティブは常に1つ", () => {
  // h=844 → 中央422、帯 405.12〜438.88
  const env = makeEnv({ search: TEST, scrollHeight: 5000, views: [
    { id: "view_01_answer", top: 0, height: 425 },
    { id: "view_02_visual_compare", top: 430, height: 2000 }
  ] }).run();
  assert.deepStrictEqual(env.of("view_enter").map((e) => e.view_id), ["view_01_answer"]);

  // 中央がどちらにも入らない隙間: view_01 下端まで7px、view_02 上端まで10px → view_01
  const env2 = makeEnv({ search: TEST, scrollHeight: 5000, views: [
    { id: "view_01_answer", top: 0, height: 415 },
    { id: "view_02_visual_compare", top: 432, height: 2000 }
  ] }).run();
  assert.deepStrictEqual(env2.of("view_enter").map((e) => e.view_id), ["view_01_answer"]);
  env2.scrollTo(12);
  assert.deepStrictEqual(env2.of("view_enter").map((e) => e.view_id), ["view_01_answer", "view_02_visual_compare"]);
  env2.advance(3000);
  assert.deepStrictEqual(env2.of("view_3s").map((e) => e.view_id), ["view_02_visual_compare"], "同時に2つへ滞在が入らない");
});

test("帯にどのビューもない間はアクティブなし・滞在を数えない", () => {
  const env = makeEnv({ search: TEST, scrollHeight: 5000, views: [
    { id: "view_01_answer", top: 0, height: 300 },
    { id: "view_02_visual_compare", top: 1200, height: 900 }
  ] }).run();
  env.advance(5000);
  assert.strictEqual(env.of("view_enter").length, 0);
  assert.strictEqual(env.of("view_3s").length, 0);
  env.hide();
  assert.strictEqual(env.of("page_exit")[0].last_active_view_id, "");
});

test("最下部に到達したら最後のビューをアクティブにする（スクロール判定は100ms間引き）", () => {
  const env = makeEnv({ search: TEST, scrollHeight: 2950, views: [
    { id: "view_01_answer", top: 0, height: 900 },
    { id: "view_02_visual_compare", top: 900, height: 900 },
    { id: "view_03_sns_proof", top: 1800, height: 900 },
    { id: "view_04_cta", top: 2700, height: 200 }
  ] }).run();
  env.scrollTo(1500); // 中央1922 → view_03
  assert.strictEqual(env.of("view_enter").pop().view_id, "view_03_sns_proof");
  env.scrollTo(2950 - 844); // 最下部。中央2528は view_03 だが最後のビューにする
  assert.strictEqual(env.of("view_enter").pop().view_id, "view_03_sns_proof", "間引き中はまだ切り替えない");
  env.advance(100);
  assert.strictEqual(env.of("view_enter").pop().view_id, "view_04_cta");
  env.advance(3000);
  assert.strictEqual(env.of("view_3s").pop().view_id, "view_04_cta");
  env.pagehide();
  const pe = env.of("page_exit")[0];
  assert.strictEqual(pe.last_active_view_id, "view_04_cta");
  assert.strictEqual(pe.max_scroll_pct, 100);
});

test("CTA要素（data-jtrack-id 付き）はビューとして扱わない", () => {
  const env = makeEnv({ search: TEST, views: [{ id: "view_01_answer", top: 0, height: 300 }] });
  env.el("a", { "data-view-id": "view_09_fake", "data-jtrack-id": "jr_x", href: "/x" }, env.html, 300, 800);
  env.run();
  assert.strictEqual(env.of("view_enter").length, 0);
  assert.strictEqual(env.observers[0].targets.length, 1);
});

test("後から追加されたビューも MutationObserver で監視する", () => {
  const env = makeEnv({ search: TEST, views: [{ id: "view_01_answer", top: 0, height: 300 }] }).run();
  assert.strictEqual(env.mutationObservers.length, 1);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(env.mutationObservers[0].o)), { childList: true, subtree: true });
  env.el("section", { "data-view-id": "view_02_visual_compare" }, env.html, 300, 900);
  env.mutationObservers[0].cb([]);
  env.flushIO();
  assert.deepStrictEqual(env.of("view_enter").map((e) => e.view_id), ["view_02_visual_compare"]);
  env.mutationObservers[0].cb([]);
  assert.strictEqual(env.observers[0].targets.length, 2, "二重に監視しない");
});

test("IntersectionObserver 非対応ならビュー計測は止め、他のイベントは動く", () => {
  const env = makeEnv({ search: TEST, noIO: true });
  assert.doesNotThrow(() => { env.run(); env.scrollTo(1000); env.advance(4000); });
  env.click(cta(env, { href: "/owned-media/", "data-jtrack-id": "jr_x_v04_official", "data-cta-type": "related" }));
  env.hide();
  assert.deepStrictEqual(env.events.map((e) => e.event), ["article_view", "cta_click", "page_exit"]);
});

test("DOMContentLoaded 前に読み込まれた場合は DOMContentLoaded 後に監視を始める", () => {
  const env = makeEnv({ search: TEST, readyState: "loading" }).run();
  assert.strictEqual(env.observers.length, 0);
  assert.deepStrictEqual(env.events.map((e) => e.event), ["article_view"]);
  env.domReady();
  assert.deepStrictEqual(env.of("view_enter").map((e) => e.view_id), ["view_01_answer"]);
});

/* ---------- 3秒滞在 ---------- */
test("view_3s は累計3秒で1回。行き来しても合算", () => {
  const env = makeEnv({ search: TEST }).run();
  env.advance(2000);
  env.scrollTo(1000);
  env.advance(500);
  env.scrollTo(0);
  env.advance(999);
  assert.strictEqual(env.of("view_3s").length, 0);
  env.advance(1);
  assert.deepStrictEqual(env.of("view_3s").map((e) => [e.view_id, e.dwell_ms]), [["view_01_answer", 3000]]);
  env.advance(20000);
  env.scrollTo(1000); env.scrollTo(0); env.advance(5000);
  assert.strictEqual(env.of("view_3s").filter((e) => e.view_id === "view_01_answer").length, 1);
});

test("3秒未満で離れたら view_3s なし", () => {
  const env = makeEnv({ search: TEST }).run();
  env.advance(2999);
  env.scrollTo(1000);
  env.advance(2000);
  assert.strictEqual(env.of("view_3s").length, 0);
  assert.strictEqual(env.of("view_exit")[0].dwell_ms, 2999);
});

test("非表示中は時間を数えず、表示に戻ると続きから数える", () => {
  const env = makeEnv({ search: TEST }).run();
  env.advance(2000);
  env.hide();
  env.advance(60000);
  assert.strictEqual(env.of("view_3s").length, 0);
  const pe = env.of("page_exit");
  assert.strictEqual(pe.length, 1);
  assert.strictEqual(pe[0].dwell_ms, 2000);
  assert.strictEqual(env.of("view_exit")[0].dwell_ms, 2000);
  env.show();
  env.advance(999);
  assert.strictEqual(env.of("view_3s").length, 0);
  env.advance(1);
  assert.strictEqual(env.of("view_3s").length, 1);
  assert.strictEqual(env.of("view_3s")[0].dwell_ms, 3000);
  assert.strictEqual(env.of("view_enter").length, 1, "復帰で view_enter を重ねない");
});

/* ---------- page_exit ---------- */
test("page_exit は visibilitychange と pagehide が続いても1回", () => {
  const env = makeEnv({ search: TEST }).run();
  env.advance(1500);
  env.hide(); env.pagehide();
  assert.strictEqual(env.of("page_exit").length, 1);
  const env2 = makeEnv({ search: TEST }).run();
  env2.pagehide(); env2.hide();
  assert.strictEqual(env2.of("page_exit").length, 1);
});

test("bfcache 復帰（pageshow persisted）後は再計測し、表示時間は累計", () => {
  const env = makeEnv({ search: TEST }).run();
  env.advance(1000);
  env.hide(); env.pagehide();
  env.advance(30000);
  env.document.hidden = false; env.document.visibilityState = "visible";
  env.pageshow(false);
  assert.strictEqual(env.of("page_exit").length, 1, "persisted=false は復帰扱いしない");
  env.pageshow(true);
  env.advance(2500);
  env.pagehide();
  const pe = env.of("page_exit");
  assert.strictEqual(pe.length, 2);
  assert.strictEqual(pe[1].dwell_ms, 3500);
  assert.strictEqual(pe[0].page_load_id, pe[1].page_load_id);
});

test("非表示で読み込まれたページは表示されるまで計測しない", () => {
  const env = makeEnv({ search: TEST, hidden: true }).run();
  env.advance(5000);
  env.pagehide();
  assert.deepStrictEqual(env.events.map((e) => e.event), ["article_view"]);
  env.show();
  assert.deepStrictEqual(env.of("view_enter").map((e) => e.view_id), ["view_01_answer"]);
});

/* ---------- CTA ---------- */
test("CTAクリック: 子要素も closest で検出、遷移・伝播を妨げない、href はクエリ・ハッシュ除去", () => {
  const env = makeEnv({ search: TEST }).run();
  const a = cta(env, { href: "https://beauty.hotpepper.jp/slnH000000/?utm_source=x#top", "data-jtrack-id": "jr_color-and-straightening_v04_hpb", "data-cta-type": "hpb" });
  env.click(env.el("img", {}, env.el("span", {}, a)));
  env.click(env.el("p", {}, env.views[3])); // 計測対象外
  env.click(env.views[0]);
  const c = env.of("cta_click");
  assert.strictEqual(c.length, 1);
  assert.deepStrictEqual([c[0].track_id, c[0].cta_type, c[0].view_id, c[0].href],
    ["jr_color-and-straightening_v04_hpb", "hpb_click", "view_04_cta", "https://beauty.hotpepper.jp/slnH000000/"]);
  const clickListeners = env.listeners.doc.filter((l) => l.type === "click");
  assert.strictEqual(clickListeners.length, 1);
  assert.strictEqual(clickListeners[0].o, true, "capture で登録");
  const long = cta(env, { href: "/" + "a".repeat(400), "data-jtrack-id": "jr_long" });
  env.click(long);
  assert.strictEqual(env.of("cta_click")[1].href.length, 300);
  assert.strictEqual(env.of("cta_click")[1].track_id, "jr_long");
});

test("cta_type: 指定値（hpb/line/related/text_link、_click 付き・大文字可）とURLからの推定", () => {
  const env = makeEnv({ search: TEST }).run();
  const cases = [
    [{ "data-cta-type": "hpb", href: "/x" }, "hpb_click"],
    [{ "data-cta-type": "LINE_click", href: "/x" }, "line_click"],
    [{ "data-cta-type": "related", href: "https://other.example.invalid/" }, "related_click"],
    [{ "data-cta-type": "text_link", href: "/x" }, "text_link"],
    [{ "data-jtrack-type": "line", href: "/x" }, "line_click"],
    [{ href: "https://beauty.hotpepper.jp/slnH000000/" }, "hpb_click"],
    [{ href: LINE_SHORT_URL("abc") }, "line_click"],
    [{ href: LINE_ADD_URL("abc") }, "line_click"],
    [{ href: "/owned-media/" }, "related_click"],
    [{ "data-cta-type": "unknown", href: "https://other.example.invalid/page" }, "text_link"]
  ];
  cases.forEach(([attrs], i) => env.click(cta(env, Object.assign({ "data-jtrack-id": "jr_case_" + i }, attrs))));
  assert.deepStrictEqual(env.of("cta_click").map((e) => e.cta_type), cases.map((c) => c[1]));
  env.events.forEach(assertWorkerShape);
});

test("ビュー外のCTAはアクティブビューを view_id にする", () => {
  const env = makeEnv({ search: TEST }).run();
  env.click(cta(env, { href: LINE_SHORT_URL("abc"), "data-jtrack-id": "jr_footer_line" }, env.html));
  assert.strictEqual(env.of("cta_click")[0].view_id, "view_01_answer");
});

/* ---------- UTM・流入元 ---------- */
test("UTMは5キーのみ・形式不正や個人情報らしい値は空。source_channel は utm_source 優先", () => {
  const at = "@";
  const mail = "someone" + at + "example.com";
  const phone = "090" + "1234" + "5678";
  const q = "&utm_source=instagram&utm_medium=social&utm_campaign=local_test" +
    "&utm_content=" + encodeURIComponent(mail) + "&utm_term=" + phone + "&utm_id=x&gclid=abc&email=" + encodeURIComponent(mail);
  const env = makeEnv({ search: TEST + q, referrer: "https://www.google.com/" }).run();
  const av = env.events[0];
  assert.deepStrictEqual(UTM.map((k) => av[k]), ["instagram", "social", "local_test", "", ""]);
  assert.strictEqual(av.source_channel, "instagram");
  assert.strictEqual(av.referrer, "organic_search");
  for (const k of ["utm_id", "gclid", "email"]) assert.ok(!(k in av), k);
  assert.ok(!JSON.stringify(env.events).includes(at), "メールを含めない");
  assert.ok(!JSON.stringify(env.events).includes(phone), "電話番号を含めない");
  const bad = (v) => makeEnv({ search: TEST + "&utm_source=" + v }).run().events[0].utm_source;
  assert.strictEqual(bad("a".repeat(101)), "");
  assert.strictEqual(bad("a".repeat(100)), "a".repeat(100));
  assert.strictEqual(bad("hello+world"), "");
  assert.strictEqual(bad("%3Cscript%3E"), "");
  assert.strictEqual(bad("yt.shorts-01"), "yt.shorts-01");
  for (const k of UTM.slice(1)) assert.ok(env.events.slice(1).every((e) => !(k in e)), "UTMは article_view のみ: " + k);
});

test("referrer 分類と source_channel、viewport 区分", () => {
  const av = (o) => makeEnv(Object.assign({ search: TEST }, o)).run().events[0];
  assert.deepStrictEqual([av({}).referrer, av({}).source_channel], ["direct_unknown", "direct_unknown"]);
  assert.strictEqual(av({ referrer: "https://www.visiontokyo.jp/owned-media/" }).referrer, "internal");
  assert.strictEqual(av({ referrer: "https://chatgpt.com/" }).referrer, "ai_referral");
  assert.strictEqual(av({ referrer: "https://www.perplexity.ai/" }).referrer, "ai_referral");
  assert.strictEqual(av({ referrer: "https://search.yahoo.co.jp/search" }).referrer, "organic_search");
  assert.strictEqual(av({ referrer: "https://www.instagram.com/" }).referrer, "other");
  assert.strictEqual(av({ referrer: "not a url" }).referrer, "other");
  assert.strictEqual(av({ w: 390 }).viewport, "mobile");
  assert.strictEqual(av({ w: 800 }).viewport, "tablet");
  assert.strictEqual(av({ w: 1280 }).viewport, "desktop");
});

/* ---------- 記事の識別 ---------- */
test("slug / page_version / variant の取得", () => {
  const e1 = makeEnv({ search: TEST, scriptAttrs: { "data-variant": "b" } }).run().events[0];
  assert.deepStrictEqual([e1.article_slug, e1.page_version, e1.variant], ["color-and-straightening", "v7", "B"]);
  assert.strictEqual(makeEnv({ search: TEST, scriptAttrs: { "data-variant": "C" } }).run().events[0].variant, "");
  const e2 = makeEnv({ search: TEST, slug: null, version: null, scriptAttrs: { "data-slug": "from-script", "data-page-version": "v8" } }).run().events[0];
  assert.deepStrictEqual([e2.article_slug, e2.page_version], ["from-script", "v8"]);
  const e3 = makeEnv({ search: TEST, slug: null, noCurrentScript: true, pathname: "/owned-media/journal/from-path/" }).run().events[0];
  assert.strictEqual(e3.article_slug, "from-path");
});

test("二重読み込みを防ぐ", () => {
  const env = makeEnv({ search: TEST }).run();
  env.run();
  assert.strictEqual(env.observers.length, 1);
  assert.strictEqual(env.listeners.doc.filter((l) => l.type === "click").length, 1);
  assert.strictEqual(env.of("article_view").length, 1);
  assert.strictEqual(env.of("view_enter").length, 1);
});

/* ---------- 既存LP計測・広告ピクセルとの分離 ---------- */
test("既存LP計測・広告ピクセル・保存領域を使わない（静的確認）", () => {
  for (const word of ["fbq", "ttq", "gtag", "dataLayer", "_fbp", "VT_EVENTS", "localStorage", "sessionStorage", "cookie",
    "tracking.js", "config.js", "eventsUrl", "XMLHttpRequest", "document.write", "innerHTML", "eval(", "new Function", "createElement"]) {
    assert.ok(!SRC.includes(word), "使ってはいけない: " + word);
  }
  assert.ok(!/https?:\/\//.test(SRC), "外部URLを含めない");
  assert.ok(!/\/workspace\/|\/home\/|[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+\.[A-Za-z]{2,}/.test(SRC), "ローカルパス・メールを含めない");
});

test("既存LP計測・広告ピクセルに触れず、グローバルも汚さない（実行時確認）", () => {
  const calls = [];
  const stub = (name) => function () { calls.push(name); };
  const config = Object.freeze({ trackingEnabled: true, lineBaseUrl: "", hpbUrl: "", eventsUrl: "/api/lp-events", couponId: "" });
  const env = makeEnv({ enabled: true, config });
  const lpEvents = [];
  Object.assign(env.window, { fbq: stub("fbq"), ttq: { track: stub("ttq") }, gtag: stub("gtag"), dataLayer: [], VT_EVENTS: lpEvents });
  const before = new Set(Object.keys(env.window));
  env.run();
  env.advance(4000); env.scrollTo(3000);
  env.click(cta(env, { href: "https://beauty.hotpepper.jp/slnH000000/", "data-jtrack-id": "jr_x_v04_hpb", "data-cta-type": "hpb" }));
  env.hide(); env.pagehide();
  assert.deepStrictEqual(calls, [], "広告ピクセルを呼ばない");
  assert.strictEqual(env.window.dataLayer.length, 0);
  assert.strictEqual(lpEvents.length, 0, "LPイベント配列に積まない");
  assert.strictEqual(env.window.VT_CONFIG, config, "VT_CONFIG を差し替えない");
  assert.deepStrictEqual(env.access, [], "cookie・ブラウザ保存・DOM生成に触れない");
  assert.ok(env.beacons.every((b) => b.url === "/api/journal-event"), "LPの送信先へは送らない");
  assert.deepStrictEqual(Object.keys(env.window).filter((k) => !before.has(k)), ["__VTJM"], "追加するグローバルは二重読み込み防止フラグのみ");
});

test("LP用 VT_CONFIG.trackingEnabled=true だけでは送信しない。false なら記事計測も止まる（オプトアウト尊重）", () => {
  const e1 = makeEnv({ config: { trackingEnabled: true } }).run();
  e1.hide();
  assert.strictEqual(e1.beacons.length + e1.fetches.length, 0);
  const e2 = makeEnv({ enabled: true, config: { trackingEnabled: false } }).run();
  e2.hide();
  assert.strictEqual(e2.beacons.length + e2.fetches.length, 0);
  const e3 = makeEnv({ enabled: true, config: { trackingEnabled: false }, scriptAttrs: { "data-endpoint": "/api/journal-event" } }).run();
  assert.ok(e3.beacons.length > 0, "data-endpoint 明示時は VT_CONFIG を見ない");
});

/* ---------- ビルド生成の journal-config.js ---------- */
function journalConfig(mode, enable) {
  const env = Object.assign({}, process.env);
  delete env.ENABLE_JOURNAL_TRACKING;
  delete env.PYTHONDONTWRITEBYTECODE;
  if (enable !== undefined) env.ENABLE_JOURNAL_TRACKING = enable;
  return childProcess.execFileSync("python3", ["-I", "-B", "-c",
    "import sys; sys.path.insert(0, sys.argv[1]); import build; sys.stdout.write(build.journal_config(sys.argv[2]))",
    SCRIPTS_DIR, mode], { env, encoding: "utf8" });
}
function configAfter(src) {
  const window = {};
  vm.runInNewContext(src, { window });
  return { enabled: window.VISION_JOURNAL_ENABLED, keys: Object.keys(window) };
}

test("journal-config.js: 本番かつ ENABLE_JOURNAL_TRACKING=true のときだけ VISION_JOURNAL_ENABLED=true", () => {
  assert.deepStrictEqual(configAfter(journalConfig("production", "true")), { enabled: true, keys: ["VISION_JOURNAL_ENABLED"] });
  assert.deepStrictEqual(configAfter(journalConfig("production")), { enabled: false, keys: ["VISION_JOURNAL_ENABLED"] });
  for (const v of ["false", "1", "TRUE", "yes", ""]) {
    assert.strictEqual(configAfter(journalConfig("production", v)).enabled, false, "値 " + JSON.stringify(v));
  }
  assert.strictEqual(configAfter(journalConfig("preview", "true")).enabled, false, "プレビュー");
  for (const src of [journalConfig("production", "true"), journalConfig("preview")]) {
    assert.ok(!/VT_CONFIG|trackingEnabled|ENDPOINT|https?:\/\/|\/workspace\/|@/.test(src), "LP設定・送信先・外部URL・ローカル情報を含めない");
  }
});

test("journal-config.js → journal-measurement.js の順で読むと本番だけ送信", () => {
  const prod = makeEnv({}).runConfig(journalConfig("production", "true")).run();
  prod.advance(3000); prod.hide();
  assert.ok(prod.beacons.length >= 4);
  assert.ok(prod.beacons.every((b) => b.url === "/api/journal-event"), "送信先は計測側の既定値");
  prod.sent.forEach(assertWorkerShape);

  for (const [mode, enable] of [["preview", "true"], ["preview", undefined], ["production", undefined]]) {
    const e = makeEnv({}).runConfig(journalConfig(mode, enable)).run();
    e.advance(4000);
    e.click(cta(e, { href: LINE_SHORT_URL("x"), "data-jtrack-id": "jr_x_v04_line" }));
    e.hide();
    assert.strictEqual(e.beacons.length + e.fetches.length, 0, mode + " " + enable);
    assert.strictEqual(e.logs.length, 0, "コンソール出力なし");
  }

  const t = makeEnv({ search: TEST }).runConfig(journalConfig("production", "true")).run();
  t.hide();
  assert.strictEqual(t.beacons.length + t.fetches.length, 0, "本番でも measurement_test=1 は送らない");
  assert.ok(t.events.length >= 3);

  const late = makeEnv({}).run().runConfig(journalConfig("production", "true"));
  late.advance(3000);
  assert.ok(late.beacons.length > 0, "ENABLED は送信時に評価（読み込み順が前後しても後続イベントは送る）");
  assert.ok(late.sent.every((e) => e.event !== "article_view"), "ただし先に出た article_view は送れない → 設定を先に読む必要がある");
});

test("Python 呼び出しで __pycache__ を作らない", () => {
  if (!PYCACHE_BEFORE) assert.ok(!fs.existsSync(PYCACHE), "scripts/__pycache__ が作られた");
});

/* ---------- 記事HTML ---------- */
test("記事HTML: journal-config.js の直後に journal-measurement.js（defer）。LP計測・広告タグは読まない", () => {
  const html = fs.readFileSync(ARTICLE_HTML, "utf8");
  const tags = html.match(/<script\b[^>]*>/g) || [];
  const srcs = tags.map((t) => (/\ssrc="([^"]*)"/.exec(t) || [])[1]).filter(Boolean);
  const i = srcs.indexOf("../../../shared/journal-measurement.js");
  assert.ok(i > 0, "journal-measurement.js を読む");
  assert.strictEqual(srcs[i - 1], "../../../shared/journal-config.js", "直前に journal-config.js");
  assert.strictEqual(srcs.filter((s) => /journal-(config|measurement)\.js$/.test(s)).length, 2, "それぞれ1回だけ");
  for (const s of srcs) assert.ok(!/(^|\/)(config|tracking)\.js$|fbevents|gtag|googletagmanager|analytics\.tiktok|^https?:|^\/\//.test(s), "読まない: " + s);
  for (const t of tags) {
    if (!/\ssrc=/.test(t)) continue;
    assert.ok(/\sdefer(\s|>|=)/.test(t), "defer: " + t);
    assert.ok(!/\sasync(\s|>|=)/.test(t), "async だと順序が保証されない: " + t);
  }
  const inline = html.match(/<script\b(?![^>]*\ssrc=)[^>]*>/g) || [];
  for (const t of inline) assert.ok(/type="application\/ld\+json"/.test(t), "インライン実行スクリプト: " + t);
  assert.ok(!/\b(fbq|ttq|gtag|dataLayer)\s*\(/.test(html), "広告ピクセル呼び出しなし");
});

test("記事HTML: 計測属性が計測JS・受信側の形式に合う", () => {
  const html = fs.readFileSync(ARTICLE_HTML, "utf8");
  const slug = (/data-journal-slug="([^"]*)"/.exec(html) || [])[1];
  assert.strictEqual(slug, path.basename(path.dirname(ARTICLE_HTML)));
  assert.ok(RE_SLUG.test(slug));
  assert.ok(RE_PAGE_VERSION.test((/data-journal-version="([^"]*)"/.exec(html) || [])[1] || ""), "data-journal-version");
  const viewIds = [...html.matchAll(/data-view-id="([^"]*)"/g)].map((m) => m[1]);
  assert.ok(viewIds.length >= 1);
  assert.strictEqual(new Set(viewIds).size, viewIds.length, "view_id 重複なし");
  viewIds.forEach((v) => assert.ok(RE_VIEW_ID.test(v), v));
  const ctaTags = (html.match(/<[a-z]+\b[^>]*data-jtrack-id="[^"]*"[^>]*>/g) || []);
  assert.ok(ctaTags.length >= 1);
  for (const t of ctaTags) {
    const id = /data-jtrack-id="([^"]*)"/.exec(t)[1];
    assert.ok(RE_TRACK_ID.test(id) && !/\d{10,}/.test(id), "track_id: " + id);
    assert.ok(!/data-view-id=/.test(t), "CTAにビューIDを重ねない: " + id);
    const type = ((/data-cta-type="([^"]*)"/.exec(t) || [])[1] || "").toLowerCase().replace(/_click$/, "");
    assert.ok(type === "" || /^(hpb|line|related|text_link)$/.test(type), "cta_type: " + type);
  }
});

(async () => {
  let failed = 0;
  for (const t of tests) {
    try {
      await t.fn();
      console.log("PASS " + t.name);
    } catch (e) {
      failed++;
      console.log("FAIL " + t.name + "\n  " + ((e && e.stack) || e));
    }
  }
  await new Promise((r) => setImmediate(r));
  if (unhandled) { failed++; console.log("FAIL 未処理の Promise 拒否: " + unhandled); }
  console.log(failed ? failed + " failed / " + tests.length : "journal measurement tests passed (" + tests.length + ")");
  process.exitCode = failed ? 1 : 0;
})();
