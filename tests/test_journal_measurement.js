/*
 * JOURNAL ビュー単位計測のテスト。
 * 実行: node tests/test_journal_measurement.js （Node標準モジュールのみ）
 */
"use strict";
const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const nodeCrypto = require("crypto");
const childProcess = require("child_process");

const SRC_PATH = path.join(__dirname, "../shared/journal-measurement.js");
const SRC = fs.readFileSync(SRC_PATH, "utf8");
const lib = require(SRC_PATH);

let unhandled = null;
process.on("unhandledRejection", (e) => { unhandled = e || new Error("unhandled rejection"); });

/* ---------- 疑似DOM ---------- */
class FakeElement {
  constructor(attrs, parent, docTop, height) {
    this.attrs = Object.assign({}, attrs);
    this.parentNode = parent || null;
    this.nodeType = 1;
    this.docTop = docTop || 0;
    this.height = height || 0;
    this.env = null;
  }
  getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null; }
  closest(sel) {
    const m = /^\[([a-z-]+)\]$/.exec(sel);
    assert.ok(m, "unexpected selector " + sel);
    for (let el = this; el; el = el.parentNode) {
      if (el.getAttribute && el.getAttribute(m[1]) !== null) return el;
    }
    return null;
  }
  getBoundingClientRect() {
    const y = this.env ? this.env.window.scrollY : 0;
    return { top: this.docTop - y, bottom: this.docTop + this.height - y, height: this.height };
  }
}

/*
 * opts.views: [{id, top, height}]（文書座標）
 * opts.scrollHeight, opts.h, opts.search, opts.host, opts.config, opts.fetch, opts.endpoint, opts.slug, opts.noIO
 */
function makeEnv(opts) {
  opts = opts || {};
  const access = [];
  const listeners = { win: {}, doc: {} };
  const intervals = [];
  const infos = [];
  const observers = [];
  let clock = 0;
  const host = opts.host || "www.visiontokyo.jp";
  const h = opts.h || 844;

  const html = { dataset: {} };
  if (opts.slug !== null) html.dataset.journalSlug = opts.slug || "color-and-straightening";
  html.dataset.journalVersion = opts.version || "v7";
  html.scrollHeight = opts.scrollHeight || 4000;

  const viewSpecs = opts.views || [
    { id: "view_01_answer", top: 0, height: 900 },
    { id: "view_02_visual_compare", top: 900, height: 1000 },
    { id: "view_03_sns_proof", top: 1900, height: 900 },
    { id: "view_04_cta", top: 2800, height: 800 }
  ];
  const views = viewSpecs.map((v) => new FakeElement({ "data-view-id": v.id }, null, v.top, v.height));

  const document = {
    documentElement: html,
    body: { scrollHeight: html.scrollHeight },
    visibilityState: "visible",
    querySelectorAll(sel) {
      assert.strictEqual(sel, "[data-view-id]");
      return views;
    },
    addEventListener(type, f, capture) { (listeners.doc[type] = listeners.doc[type] || []).push({ f, capture }); },
    createElement() { access.push("createElement"); return {}; }
  };
  Object.defineProperty(document, "cookie", {
    get() { access.push("cookie"); return ""; },
    set() { access.push("cookie"); }
  });

  class FakeIO {
    constructor(cb, options) { this.cb = cb; this.options = options; this.targets = []; this.state = new Map(); observers.push(this); }
    observe(el) { this.targets.push(el); }
    /* rootMargin -48% 0px -48% 0px を再現し、変化したものだけ通知する */
    fire() {
      const top = env.window.innerHeight * 0.48;
      const bottom = env.window.innerHeight * 0.52;
      const entries = [];
      for (const el of this.targets) {
        const r = el.getBoundingClientRect();
        const hit = r.top < bottom && r.bottom > top;
        if (this.state.get(el) !== hit) { this.state.set(el, hit); entries.push({ target: el, isIntersecting: hit }); }
      }
      if (entries.length) this.cb(entries, this);
    }
  }

  const window = {
    innerHeight: h,
    scrollY: 0,
    location: {
      search: opts.search || "",
      hostname: host,
      protocol: opts.protocol || "https:",
      origin: "https://" + host,
      href: "https://" + host + "/owned-media/journal/color-and-straightening/" + (opts.search || "")
    },
    performance: { now: () => clock },
    setInterval(f) { intervals.push(f); return intervals.length; },
    clearInterval() {},
    addEventListener(type, f) { (listeners.win[type] = listeners.win[type] || []).push(f); },
    console: { info: (...a) => infos.push(a) },
    crypto: { getRandomValues: (a) => nodeCrypto.randomFillSync(a) }
  };
  if (!opts.noIO) window.IntersectionObserver = FakeIO;
  if (opts.config !== undefined) window.VT_CONFIG = opts.config;
  if (opts.endpoint !== undefined) window.VISION_JOURNAL_ENDPOINT = opts.endpoint;
  if (opts.fetch) window.fetch = opts.fetch;
  for (const name of ["localStorage", "sessionStorage"]) {
    Object.defineProperty(window, name, { get() { access.push(name); return null; } });
  }

  const env = {
    window, document, views, listeners, intervals, infos, observers, access,
    /* vm 内の配列は別レルムなので、比較用に複製して返す */
    get events() { return JSON.parse(JSON.stringify(window.__VT_JOURNAL_EVENTS__ || [])); },
    run() {
      vm.runInNewContext(SRC, { window, document, URL, URLSearchParams });
      return env;
    },
    scrollTo(y) {
      window.scrollY = y;
      observers.forEach((o) => o.fire());
      (listeners.win.scroll || []).forEach((f) => f({ type: "scroll" }));
    },
    advance(ms) {
      for (let t = 0; t < ms; t += 500) { clock += Math.min(500, ms - t); intervals.forEach((f) => f()); }
    },
    setVisibility(state) {
      document.visibilityState = state;
      (listeners.doc.visibilitychange || []).forEach((l) => l.f({ type: "visibilitychange" }));
    },
    pagehide() { (listeners.win.pagehide || []).forEach((f) => f({ type: "pagehide", persisted: false })); },
    click(target, type) {
      const ev = { type: type || "click", button: type === "auxclick" ? 1 : 0, target,
        preventDefault() { throw new Error("CTAの通常遷移を止めてはいけない"); },
        stopPropagation() { throw new Error("イベントの伝播を止めてはいけない"); } };
      (listeners.doc[ev.type] || []).forEach((l) => l.f(ev));
    },
    of(name) { return env.events.filter((e) => e.event === name); }
  };
  views.forEach((v) => { v.env = env; });
  return env;
}

const TEST = "?measurement_test=1";
const tests = [];
function test(name, fn) { tests.push({ name, fn }); }

/* ---------- 4イベントと共通フィールド ---------- */
test("4イベントの発火と共通フィールド", () => {
  const env = makeEnv({ search: TEST }).run();
  env.observers.forEach((o) => o.fire());
  assert.deepStrictEqual(env.of("journal_view_enter").map((e) => e.view_id), ["view_01_answer"]);
  env.advance(3000);
  assert.deepStrictEqual(env.of("journal_view_dwell_3s").map((e) => e.view_id), ["view_01_answer"]);
  const span = new FakeElement({}, new FakeElement({ "data-jtrack-id": "jr_color-and-straightening_v01_hpb", "data-cta-type": "hpb" }, env.views[0]));
  env.click(span);
  env.pagehide();
  const names = new Set(env.events.map((e) => e.event));
  for (const n of ["journal_view_enter", "journal_view_dwell_3s", "journal_cta_click", "journal_exit"]) assert.ok(names.has(n), n);
  const ids = new Set();
  for (const e of env.events) {
    assert.strictEqual(e.event_type, e.event);
    assert.strictEqual(e.article_slug, "color-and-straightening");
    assert.strictEqual(e.article_version, "v7");
    assert.ok(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(e.occurred_at));
    assert.strictEqual(e.is_test, true);
    assert.strictEqual(e.viewport_h_bucket, "700-899");
    for (const k of ["utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term"]) assert.strictEqual(e[k], "");
    assert.ok(typeof e.view_id === "string");
    ids.add(e.page_load_id);
  }
  assert.strictEqual(ids.size, 1);
  const id = [...ids][0];
  assert.ok(/^[0-9a-f]{20}$/.test(id), "page_load_id は16進20桁");
  assert.ok(!/^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(id), "UUID形式を使わない");
  assert.strictEqual(env.observers.length, 1);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(env.observers[0].options)), { rootMargin: "-48% 0px -48% 0px", threshold: 0 });
  assert.strictEqual(env.infos.length, env.events.length, "measurement_test では console.info にも出す");
});

test("enter は各ビュー初回のみ", () => {
  const env = makeEnv({ search: TEST }).run();
  env.scrollTo(0);
  env.scrollTo(1000);
  env.scrollTo(0);
  env.scrollTo(1000);
  assert.deepStrictEqual(env.of("journal_view_enter").map((e) => e.view_id), ["view_01_answer", "view_02_visual_compare"]);
});

/* ---------- 画面中央判定 ---------- */
test("判定線に複数かかったら中央に最も近いビュー。アクティブは常に1つ", () => {
  // h=844 → 中央422、判定線 405.12〜438.88
  const env = makeEnv({ search: TEST, views: [
    { id: "view_01_answer", top: 0, height: 425 },
    { id: "view_02_visual_compare", top: 430, height: 2000 }
  ], scrollHeight: 5000 }).run();
  env.scrollTo(0);
  assert.deepStrictEqual(env.of("journal_view_enter").map((e) => e.view_id), ["view_01_answer"]);
  // 中央がどちらにも入らない（隙間）: view_01 下端まで 7px、view_02 上端まで 10px → view_01
  const env2 = makeEnv({ search: TEST, views: [
    { id: "view_01_answer", top: 0, height: 415 },
    { id: "view_02_visual_compare", top: 432, height: 2000 }
  ], scrollHeight: 5000 }).run();
  env2.scrollTo(0);
  assert.deepStrictEqual(env2.of("journal_view_enter").map((e) => e.view_id), ["view_01_answer"]);
  // 少し下げると view_02 の方が近い
  env2.scrollTo(12);
  assert.deepStrictEqual(env2.of("journal_view_enter").map((e) => e.view_id), ["view_01_answer", "view_02_visual_compare"]);
  // 同じ時間に2つのビューへ滞在が入らない
  env2.advance(3000);
  assert.deepStrictEqual(env2.of("journal_view_dwell_3s").map((e) => e.view_id), ["view_02_visual_compare"]);
});

test("判定線にどのビューもない間は滞在を数えない", () => {
  const env = makeEnv({ search: TEST, views: [
    { id: "view_01_answer", top: 0, height: 300 },
    { id: "view_02_visual_compare", top: 1200, height: 900 }
  ], scrollHeight: 5000 }).run();
  env.scrollTo(0);
  assert.strictEqual(env.of("journal_view_enter").length, 0);
  env.advance(5000);
  assert.strictEqual(env.of("journal_view_dwell_3s").length, 0);
});

test("IntersectionObserver 非対応でも位置計算で同じ判定", () => {
  const env = makeEnv({ search: TEST, noIO: true }).run();
  assert.deepStrictEqual(env.of("journal_view_enter").map((e) => e.view_id), ["view_01_answer"]);
  env.scrollTo(1000);
  assert.deepStrictEqual(env.of("journal_view_enter").map((e) => e.view_id), ["view_01_answer", "view_02_visual_compare"]);
});

/* ---------- 3秒累計・非表示時停止 ---------- */
test("dwell_3s は累計3秒で1回。行き来しても合算", () => {
  const env = makeEnv({ search: TEST }).run();
  env.scrollTo(0);
  env.advance(2000);
  env.scrollTo(1000);
  env.advance(500);
  assert.strictEqual(env.of("journal_view_dwell_3s").length, 0);
  env.scrollTo(0);
  env.advance(1000);
  assert.deepStrictEqual(env.of("journal_view_dwell_3s").map((e) => e.view_id), ["view_01_answer"]);
  assert.strictEqual(env.of("journal_view_dwell_3s")[0].dwell_s, 3);
  env.advance(10000);
  assert.strictEqual(env.of("journal_view_dwell_3s").length, 1);
});

test("非表示中は時間を数えない", () => {
  const env = makeEnv({ search: TEST }).run();
  env.scrollTo(0);
  env.advance(2000);
  env.setVisibility("hidden");
  env.advance(60000);
  assert.strictEqual(env.of("journal_view_dwell_3s").length, 0);
  const exit = env.of("journal_exit");
  assert.strictEqual(exit.length, 1);
  assert.strictEqual(exit[0].exit_reason, "hidden");
  assert.strictEqual(exit[0].dwell_s_v01, 2);
  env.setVisibility("visible");
  env.advance(500);
  assert.strictEqual(env.of("journal_view_dwell_3s").length, 0);
  env.advance(500);
  assert.strictEqual(env.of("journal_view_dwell_3s").length, 1, "表示に戻ってからの時間は数える");
});

/* ---------- 最下部 ---------- */
test("最下部に到達したら最後のビューをアクティブにする", () => {
  const env = makeEnv({ search: TEST, scrollHeight: 2950, views: [
    { id: "view_01_answer", top: 0, height: 900 },
    { id: "view_02_visual_compare", top: 900, height: 900 },
    { id: "view_03_sns_proof", top: 1800, height: 900 },
    { id: "view_04_cta", top: 2700, height: 200 }
  ] }).run();
  env.scrollTo(0);
  env.scrollTo(1500); // 中央 1922 → view_03
  assert.strictEqual(env.of("journal_view_enter").pop().view_id, "view_03_sns_proof");
  env.scrollTo(2950 - 844); // 最下部。中央 2528 は view_03 のままだが最後のビューにする
  assert.strictEqual(env.of("journal_view_enter").pop().view_id, "view_04_cta");
  env.advance(3000);
  assert.strictEqual(env.of("journal_view_dwell_3s").pop().view_id, "view_04_cta");
  env.pagehide();
  const exit = env.of("journal_exit")[0];
  assert.strictEqual(exit.max_view, "view_04_cta");
  assert.strictEqual(exit.last_view, "view_04_cta");
  assert.strictEqual(exit.dwell_s_v04, 3);
  assert.strictEqual(exit.dwell_s_v03, 0);
});

/* ---------- CTA ---------- */
test("CTAクリック（子要素も closest で検出、遷移は妨げない）", () => {
  const env = makeEnv({ search: TEST }).run();
  env.scrollTo(3000);
  const a = new FakeElement({ "data-jtrack-id": "jr_color-and-straightening_v04_hpb", "data-cta-type": "hpb" }, env.views[3]);
  const span = new FakeElement({}, a);
  const text = { nodeType: 3, parentNode: span };
  env.click(text);
  env.click(span, "auxclick");
  const b = new FakeElement({ "data-jtrack-id": "jr_color-and-straightening_v04_line", "data-cta-type": "unknown" }, env.views[3]);
  env.click(b);
  env.click(new FakeElement({}, env.views[3])); // 計測対象外
  env.click(new FakeElement({ "data-jtrack-id": "bad id <x>" }, env.views[3])); // 形式不正
  const c = env.of("journal_cta_click");
  assert.strictEqual(c.length, 3);
  assert.deepStrictEqual([c[0].track_id, c[0].cta_type, c[0].view_id], ["jr_color-and-straightening_v04_hpb", "hpb", "view_04_cta"]);
  assert.strictEqual(c[1].track_id, "jr_color-and-straightening_v04_hpb");
  assert.strictEqual(c[2].cta_type, "other");
  for (const l of env.listeners.doc.click) assert.strictEqual(l.capture, true);
  env.pagehide();
  assert.strictEqual(env.of("journal_exit")[0].exit_reason, "cta");
});

test("CTA種別 hpb / line / related / text_link", () => {
  const env = makeEnv({ search: TEST }).run();
  for (const t of ["hpb", "line", "related", "text_link"]) {
    env.click(new FakeElement({ "data-jtrack-id": "jr_color-and-straightening_v04_" + t, "data-cta-type": t }, env.views[3]));
  }
  assert.deepStrictEqual(env.of("journal_cta_click").map((e) => e.cta_type), ["hpb", "line", "related", "text_link"]);
});

/* ---------- exit ---------- */
test("exit は最初の1回だけ。dwell_s_v01〜v04 と上限600秒", () => {
  const env = makeEnv({ search: TEST }).run();
  env.scrollTo(0);
  env.advance(700000);
  env.scrollTo(1000);
  env.advance(4400);
  env.setVisibility("hidden");
  env.pagehide();
  env.setVisibility("visible");
  env.setVisibility("hidden");
  const exits = env.of("journal_exit");
  assert.strictEqual(exits.length, 1);
  const e = exits[0];
  assert.strictEqual(e.exit_reason, "hidden");
  assert.deepStrictEqual([e.dwell_s_v01, e.dwell_s_v02, e.dwell_s_v03, e.dwell_s_v04], [600, 4, 0, 0]);
  assert.strictEqual(e.max_view, "view_02_visual_compare");
  assert.strictEqual(e.last_view, "view_02_visual_compare");
  for (const k of ["utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term", "is_test", "viewport_h_bucket"]) assert.ok(k in e, k);
});

test("pagehide が先なら exit_reason=pagehide", () => {
  const env = makeEnv({ search: TEST }).run();
  env.scrollTo(0);
  env.pagehide();
  env.setVisibility("hidden");
  const exits = env.of("journal_exit");
  assert.strictEqual(exits.length, 1);
  assert.strictEqual(exits[0].exit_reason, "pagehide");
});

/* ---------- UTM ---------- */
test("UTMは許可キーだけ、形式不正・個人情報らしい値は空にする", () => {
  const at = "@";
  const mail = "someone" + at + "example.com";
  const phone = "090" + "1234" + "5678";
  const q = "?utm_source=youtube&utm_medium=shorts&utm_campaign=hair_care&utm_content=Y001_sample" +
    "&utm_term=" + encodeURIComponent(mail) + "&utm_id=x&gclid=abc&name=taro";
  const u = lib.readUtm(q);
  assert.deepStrictEqual(u, { utm_source: "youtube", utm_medium: "shorts", utm_campaign: "hair_care", utm_content: "Y001_sample", utm_term: "" });
  assert.strictEqual(lib.readUtm("?utm_content=" + phone).utm_content, "");
  assert.strictEqual(lib.readUtm("?utm_content=" + "a".repeat(101)).utm_content, "");
  assert.strictEqual(lib.readUtm("?utm_content=hello+world").utm_content, "");
  assert.strictEqual(lib.readUtm("?utm_content=%3Cscript%3E").utm_content, "");
  assert.strictEqual(lib.readUtm("").utm_source, "");

  const env = makeEnv({ search: TEST + q.replace("?", "&") }).run();
  env.scrollTo(0);
  const e = env.events[0];
  assert.strictEqual(e.utm_source, "youtube");
  assert.strictEqual(e.utm_term, "");
  for (const k of ["utm_id", "gclid", "name"]) assert.ok(!(k in e), k);
  assert.ok(!JSON.stringify(env.events).includes(at), "メールを含めない");
});

/* ---------- is_test ---------- */
test("is_test: measurement_test=1 / vt_test=1 / なし", () => {
  assert.deepStrictEqual(lib.readFlags("?measurement_test=1"), { testMode: true, isTest: true });
  assert.deepStrictEqual(lib.readFlags("?vt_test=1"), { testMode: false, isTest: true });
  assert.deepStrictEqual(lib.readFlags("?vt_test=0"), { testMode: false, isTest: false });
  assert.deepStrictEqual(lib.readFlags(""), { testMode: false, isTest: false });
});

test("通常アクセスではページ内記録・console.info をしない", () => {
  const env = makeEnv({}).run();
  env.scrollTo(0);
  assert.strictEqual(env.window.__VT_JOURNAL_EVENTS__, undefined);
  assert.strictEqual(env.infos.length, 0);
});

test("viewport_h_bucket", () => {
  assert.strictEqual(lib.viewportBucket(667), "lt700");
  assert.strictEqual(lib.viewportBucket(844), "700-899");
  assert.strictEqual(lib.viewportBucket(900), "ge900");
  assert.strictEqual(lib.viewportBucket(undefined), "unknown");
  const env = makeEnv({ search: TEST, h: 667 }).run();
  env.scrollTo(0);
  assert.strictEqual(env.events[0].viewport_h_bucket, "lt700");
});

/* ---------- 接続判定 ---------- */
const ENDPOINT = "/api/journal-event";

test("送信先の判定（明示 or VISION_JOURNAL_ENABLED===true のときだけ ENDPOINT || 既定値。VT_CONFIG には依存しない）", () => {
  const f = () => Promise.resolve({ ok: true });
  const w = (o) => Object.assign({ fetch: f, location: { hostname: "www.visiontokyo.jp", protocol: "https:", origin: "https://www.visiontokyo.jp" } }, o);
  assert.strictEqual(lib.resolveEndpoint(w({}), false), null, "送信先なし・未有効");
  for (const empty of [undefined, null, ""]) {
    assert.strictEqual(lib.resolveEndpoint(w({ VISION_JOURNAL_ENDPOINT: empty }), false), null, String(empty));
    assert.strictEqual(lib.resolveEndpoint(w({ VISION_JOURNAL_ENDPOINT: empty, VISION_JOURNAL_ENABLED: true }), false), ENDPOINT, "有効時は既定値 " + String(empty));
  }
  for (const notTrue of [false, "true", 1, undefined]) {
    assert.strictEqual(lib.resolveEndpoint(w({ VISION_JOURNAL_ENABLED: notTrue }), false), null, "ENABLED=" + String(notTrue));
  }
  assert.strictEqual(lib.resolveEndpoint(w({ VISION_JOURNAL_ENABLED: true }), true), null, "有効でも measurement_test は送らない");
  assert.strictEqual(lib.resolveEndpoint(w({ VISION_JOURNAL_ENABLED: true, VISION_JOURNAL_ENDPOINT: "/custom/journal" }), false), "/custom/journal", "明示が優先");
  assert.strictEqual(lib.resolveEndpoint(w({ VISION_JOURNAL_ENABLED: false, VISION_JOURNAL_ENDPOINT: ENDPOINT }), false), ENDPOINT, "明示されていれば送る");
  assert.strictEqual(lib.resolveEndpoint(w({ VT_CONFIG: { trackingEnabled: true } }), false), null, "LP計測が有効でも未有効なら送らない");
  assert.strictEqual(lib.resolveEndpoint(w({ VISION_JOURNAL_ENDPOINT: ENDPOINT }), false), ENDPOINT, "本番（送信先あり）");
  assert.strictEqual(lib.resolveEndpoint(w({ VISION_JOURNAL_ENDPOINT: ENDPOINT, VT_CONFIG: { trackingEnabled: false } }), false), ENDPOINT, "LP計測の無効設定に影響されない");
  assert.strictEqual(lib.resolveEndpoint(w({ VISION_JOURNAL_ENDPOINT: ENDPOINT }), true), null, "measurement_test");
  assert.strictEqual(lib.resolveEndpoint(w({ VISION_JOURNAL_ENDPOINT: ENDPOINT, fetch: undefined }), false), null, "fetchなし");
  // 設定された送信先は localhost でも使う（同一オリジンのみ）
  const local = { hostname: "localhost", protocol: "http:", origin: "http://localhost:8080" };
  assert.strictEqual(lib.resolveEndpoint(w({ location: local, VISION_JOURNAL_ENDPOINT: ENDPOINT }), false), ENDPOINT);
  assert.strictEqual(lib.resolveEndpoint(w({ location: local }), false), null, "localhost でも送信先なしなら送らない");
  assert.strictEqual(lib.resolveEndpoint(w({ VISION_JOURNAL_ENDPOINT: "https://www.visiontokyo.jp/api/journal-event" }), false), "https://www.visiontokyo.jp/api/journal-event");
  for (const bad of ["https://other.example.invalid/api", "//other.example.invalid/api", "javascript:void(0)", "http://www.visiontokyo.jp/api", "/a b", 42, true]) {
    assert.strictEqual(lib.resolveEndpoint(w({ VISION_JOURNAL_ENDPOINT: bad }), false), null, String(bad));
  }
});

function recordingFetch(result) {
  const calls = [];
  const fn = (url, init) => { calls.push({ url, init }); return typeof result === "function" ? result() : Promise.resolve(result); };
  fn.calls = calls;
  return fn;
}

test("送信先が未設定（プレビュー・未有効時）ならネットワーク送信しない", () => {
  const fetch = recordingFetch({ ok: true });
  const env = makeEnv({ fetch }).run();
  env.scrollTo(0); env.advance(4000); env.scrollTo(3000);
  env.click(new FakeElement({ "data-jtrack-id": "jr_x_v04_hpb", "data-cta-type": "hpb" }, env.views[3]));
  env.pagehide();
  assert.strictEqual(fetch.calls.length, 0);
});

test("LP用 VT_CONFIG.trackingEnabled=true だけでは送信しない（localhost も同様）", () => {
  const f1 = recordingFetch({ ok: true });
  makeEnv({ fetch: f1, config: { trackingEnabled: true } }).run().scrollTo(0);
  const f2 = recordingFetch({ ok: true });
  makeEnv({ fetch: f2, host: "localhost", protocol: "http:", config: { trackingEnabled: true } }).run().scrollTo(0);
  assert.strictEqual(f1.calls.length + f2.calls.length, 0);
});

test("measurement_test=1 は送信先があっても外部送信せずローカル記録のみ", () => {
  const fetch = recordingFetch({ ok: true });
  const env = makeEnv({ search: TEST, endpoint: ENDPOINT, fetch }).run();
  env.scrollTo(0); env.pagehide();
  assert.strictEqual(fetch.calls.length, 0);
  assert.ok(env.events.length >= 2);
});

test("送信先が設定されていれば fetch keepalive で送る（vt_test は is_test=true で送る）", async () => {
  const fetch = recordingFetch({ ok: true, status: 204 });
  const env = makeEnv({ search: "?vt_test=1&utm_source=youtube", endpoint: ENDPOINT, fetch }).run();
  env.scrollTo(0);
  await new Promise((r) => setImmediate(r));
  env.pagehide();
  assert.strictEqual(fetch.calls.length, 2);
  const { url, init } = fetch.calls[0];
  assert.strictEqual(url, "/api/journal-event");
  assert.strictEqual(init.method, "POST");
  assert.strictEqual(init.keepalive, true);
  assert.strictEqual(init.credentials, "omit");
  assert.strictEqual(init.headers["Content-Type"], "application/json");
  const body = JSON.parse(init.body);
  assert.strictEqual(body.event, "journal_view_enter");
  assert.strictEqual(body.is_test, true);
  assert.strictEqual(body.utm_source, "youtube");
  assert.strictEqual(JSON.parse(fetch.calls[1].init.body).event, "journal_exit");
  assert.strictEqual(env.window.__VT_JOURNAL_EVENTS__, undefined);
});

test("明示した送信先へ送る", () => {
  const fetch = recordingFetch({ ok: true });
  const env = makeEnv({ endpoint: "/custom/journal", host: "localhost", protocol: "http:", fetch }).run();
  env.scrollTo(0);
  assert.strictEqual(fetch.calls[0].url, "/custom/journal");
});

/* ---------- 送信失敗 ---------- */
test("HTTP 404 なら例外を出さず以後の送信を止める", async () => {
  const fetch = recordingFetch({ ok: false, status: 404 });
  const env = makeEnv({ endpoint: ENDPOINT, fetch }).run();
  env.scrollTo(0);
  await new Promise((r) => setImmediate(r));
  env.advance(4000); env.scrollTo(1000); env.pagehide();
  assert.strictEqual(fetch.calls.length, 1);
});

test("fetch の reject・同期例外を外へ出さない", async () => {
  const rejecting = recordingFetch(() => Promise.reject(new Error("network")));
  const env = makeEnv({ endpoint: ENDPOINT, fetch: rejecting }).run();
  env.scrollTo(0);
  await new Promise((r) => setImmediate(r));
  env.scrollTo(1000);
  assert.strictEqual(rejecting.calls.length, 1);

  const throwing = recordingFetch(() => { throw new Error("blocked"); });
  const env2 = makeEnv({ endpoint: ENDPOINT, fetch: throwing }).run();
  assert.doesNotThrow(() => { env2.scrollTo(0); env2.scrollTo(1000); env2.pagehide(); });
  assert.strictEqual(throwing.calls.length, 1);
});

/* ---------- 動作条件・二重読み込み ---------- */
test("data-journal-slug がないページでは何もしない", () => {
  const env = makeEnv({ search: TEST, slug: null }).run();
  env.scrollTo(0);
  assert.strictEqual(env.observers.length, 0);
  assert.deepStrictEqual(env.listeners.win, {});
  assert.deepStrictEqual(env.listeners.doc, {});
  assert.strictEqual(env.window.__VT_JOURNAL_EVENTS__, undefined);
  const bad = makeEnv({ search: TEST, slug: "Bad Slug<>" }).run();
  assert.strictEqual(bad.observers.length, 0);
});

test("二重読み込みを防ぐ", () => {
  const env = makeEnv({ search: TEST }).run();
  env.run();
  assert.strictEqual(env.observers.length, 1);
  assert.strictEqual(env.listeners.doc.click.length, 1);
  env.scrollTo(0);
  assert.strictEqual(env.of("journal_view_enter").length, 1);
});

/* ---------- 既存計測との分離 ---------- */
test("既存LP計測・広告タグ・保存領域と分離", () => {
  const code = SRC.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
  for (const word of ["fbq", "ttq", "dataLayer", "VT_EVENTS", "localStorage", "sessionStorage", "cookie",
    "tracking.js", "lp-measurement", "gtag", "sendBeacon", "XMLHttpRequest", "document.write", "innerHTML", "eval(",
    "VT_CONFIG", "trackingEnabled", "config.js"]) {
    assert.ok(!code.includes(word), "使ってはいけない: " + word);
  }
  assert.ok(!/https?:\/\//.test(code), "外部URLを含めない");
  const env = makeEnv({ search: TEST }).run();
  env.scrollTo(0); env.advance(4000);
  env.click(new FakeElement({ "data-jtrack-id": "jr_x_v01_hpb", "data-cta-type": "hpb" }, env.views[0]));
  env.setVisibility("hidden"); env.pagehide();
  assert.deepStrictEqual(env.access, [], "cookie・ブラウザ保存・DOM生成（テストUI）に触れない");
  for (const g of ["VT_EVENTS", "fbq", "ttq", "dataLayer"]) assert.ok(!(g in env.window), g);
  assert.ok(!("VT_CONFIG" in env.window), "VT_CONFIG を作らない");
  assert.ok(!("VISION_JOURNAL_ENDPOINT" in env.window), "送信先を自分で設定しない");
  assert.ok(!("VISION_JOURNAL_ENABLED" in env.window), "有効フラグを自分で設定しない");
});

test("既存の VT_CONFIG に触れず、変更もしない", () => {
  const config = Object.freeze({ trackingEnabled: true, lineBaseUrl: "", hpbUrl: "", eventsUrl: "", couponId: "" });
  const fetch = recordingFetch({ ok: true });
  const env = makeEnv({ config, fetch }).run();
  env.scrollTo(0); env.pagehide();
  assert.strictEqual(env.window.VT_CONFIG, config);
  assert.strictEqual(fetch.calls.length, 0);
});

/* ---------- ビルド生成の journal-config.js ---------- */
const BUILD_DIR = path.join(__dirname, "../scripts");
function journalConfig(mode, enable) {
  const env = Object.assign({}, process.env);
  delete env.ENABLE_JOURNAL_TRACKING;
  if (enable !== undefined) env.ENABLE_JOURNAL_TRACKING = enable;
  return childProcess.execFileSync("python3", ["-I", "-B", "-c",
    "import sys; sys.path.insert(0, sys.argv[1]); import build; sys.stdout.write(build.journal_config(sys.argv[2]))",
    BUILD_DIR, mode], { env, encoding: "utf8" });
}
function configAfter(configSrc) {
  const window = {};
  vm.runInNewContext(configSrc, { window });
  return { enabled: window.VISION_JOURNAL_ENABLED, endpointSet: "VISION_JOURNAL_ENDPOINT" in window };
}

test("journal-config.js: 本番かつ ENABLE_JOURNAL_TRACKING=true のときだけ ENABLED=true（送信先は既定値に任せる）", () => {
  assert.deepStrictEqual(configAfter(journalConfig("production", "true")), { enabled: true, endpointSet: false });
  assert.deepStrictEqual(configAfter(journalConfig("production")), { enabled: false, endpointSet: false }, "未有効");
  for (const v of ["false", "1", "TRUE", "yes", ""]) {
    assert.deepStrictEqual(configAfter(journalConfig("production", v)), { enabled: false, endpointSet: false }, "値 " + JSON.stringify(v));
  }
  assert.deepStrictEqual(configAfter(journalConfig("preview", "true")), { enabled: false, endpointSet: false }, "プレビュー");
  assert.deepStrictEqual(configAfter(journalConfig("preview")), { enabled: false, endpointSet: false }, "プレビュー・未有効");
  for (const src of [journalConfig("production", "true"), journalConfig("preview")]) {
    assert.ok(!/VT_CONFIG|trackingEnabled|https?:\/\//.test(src), "LP設定・外部URLを含めない");
  }
});

test("journal-config.js → journal-measurement.js の順で読むと送信先へ送る", () => {
  const fetch = recordingFetch({ ok: true });
  const env = makeEnv({ fetch });
  vm.runInNewContext(journalConfig("production", "true"), { window: env.window });
  env.run();
  env.scrollTo(0);
  assert.strictEqual(fetch.calls.length, 1);
  assert.strictEqual(fetch.calls[0].url, ENDPOINT);

  const fetch2 = recordingFetch({ ok: true });
  const env2 = makeEnv({ fetch: fetch2 });
  vm.runInNewContext(journalConfig("preview", "true"), { window: env2.window });
  env2.run();
  env2.scrollTo(0); env2.advance(4000);
  env2.click(new FakeElement({ "data-jtrack-id": "jr_x_v04_hpb", "data-cta-type": "hpb" }, env2.views[3]));
  env2.pagehide();
  assert.strictEqual(fetch2.calls.length, 0, "プレビューでは fetch しない（失敗リクエスト・コンソールエラーなし）");

  // プレビューで measurement_test=1 はコンソールとページ内記録だけ
  const fetch3 = recordingFetch({ ok: true });
  const env3 = makeEnv({ search: TEST, fetch: fetch3 });
  vm.runInNewContext(journalConfig("preview"), { window: env3.window });
  env3.run();
  env3.scrollTo(0); env3.pagehide();
  assert.strictEqual(fetch3.calls.length, 0);
  assert.ok(env3.events.length >= 2);
  assert.strictEqual(env3.infos.length, env3.events.length);
});

test("記事HTMLは journal-measurement.js の直前で journal-config.js を読み、LP用 config.js は読まない", () => {
  const html = fs.readFileSync(path.join(__dirname, "../apps/owned-media/journal/color-and-straightening/index.html"), "utf8");
  const scripts = html.match(/<script\b[^>]*>/g) || [];
  const srcs = scripts.map((t) => (/\ssrc="([^"]*)"/.exec(t) || [])[1]).filter(Boolean);
  const i = srcs.indexOf("../../../shared/journal-measurement.js");
  assert.ok(i > 0, "journal-measurement.js を読む");
  assert.strictEqual(srcs[i - 1], "../../../shared/journal-config.js", "直前に journal-config.js");
  assert.ok(!srcs.some((s) => /(^|\/)config\.js$/.test(s)), "shared/config.js を読まない");
  for (const t of scripts) {
    if (/\ssrc=/.test(t)) assert.ok(/\sdefer(\s|>|=)/.test(t), "defer: " + t);
  }
  // インライン実行スクリプト禁止（JSON-LD のみ許可）
  const inline = html.match(/<script\b(?![^>]*\ssrc=)[^>]*>/g) || [];
  for (const t of inline) assert.ok(/type="application\/ld\+json"/.test(t), "インライン実行スクリプト: " + t);
});

(async () => {
  let failed = 0;
  for (const t of tests) {
    try {
      await t.fn();
      console.log("PASS " + t.name);
    } catch (e) {
      failed++;
      console.log("FAIL " + t.name + "\n  " + (e && e.stack || e));
    }
  }
  await new Promise((r) => setImmediate(r));
  if (unhandled) { failed++; console.log("FAIL 未処理の Promise 拒否: " + unhandled); }
  console.log(failed ? failed + " failed / " + tests.length : "journal measurement tests passed (" + tests.length + ")");
  process.exitCode = failed ? 1 : 0;
})();
