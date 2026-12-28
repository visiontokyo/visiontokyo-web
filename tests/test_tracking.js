
const assert = require("assert");
const fs = require("fs");
const vm = require("vm");
const path = require("path");
const t = require("../shared/tracking.js");

function memory() {
  const m = new Map();
  return { getItem: k => m.has(k) ? m.get(k) : null, setItem: (k, v) => m.set(k, String(v)) };
}
const s = memory();
const query = "?utm_source=youtube&utm_medium=shorts&utm_campaign=hair_care&utm_content=Y001_sample&unknown=ignored";
const a = t.capture(query, s, "yt");
assert.deepStrictEqual(
  [a.utm_source, a.utm_medium, a.utm_campaign, a.utm_content],
  ["youtube", "shorts", "hair_care", "Y001_sample"]
);
assert.strictEqual(a.yt_content, "Y001_sample");
assert.strictEqual(a.unknown, undefined);
assert.deepStrictEqual(t.capture("", s, "yt"), a);

const config = { lineBaseUrl: "https://line.example.invalid/", hpbUrl: "https://booking.example.invalid/reserve" };
const l = t.links(config, a, "meta");
assert.strictEqual(new URL(l.line).pathname, "/r/youtube");
assert.strictEqual(new URL(l.line).searchParams.get("via"), "lp");
for (const k of t.UTM) {
  assert.strictEqual(new URL(l.line).searchParams.get(k), a[k]);
  assert.strictEqual(new URL(l.hpb).searchParams.get(k), a[k]);
}
const m = t.capture("?utm_source=meta&utm_medium=paid_social&utm_campaign=sample&utm_content=creative", s, "yt");
assert.strictEqual(m.yt_content, undefined);
assert.strictEqual(new URL(t.links(config, m, "meta").line).pathname, "/r/meta-ad");
assert.strictEqual(t.youtubeGroup("channel_profile"), "channel_profile");
assert.strictEqual(t.youtubeGroup("Y001_sample"), "video");
assert.strictEqual(t.youtubeGroup(""), "youtube_unknown");
assert.strictEqual(t.links({}, a, "youtube").line, null);
assert.strictEqual(t.links({lineBaseUrl: "javascript:alert(1)"}, a, "youtube").line, null);

const first = t.assign(s, "meta-test", () => 0.1);
assert.strictEqual(first, "A");
assert.strictEqual(t.assign(s, "meta-test", () => 0.9), "A");
assert.strictEqual(t.assign(s, "youtube-test", () => 0.9), "B");

// ページ読み込み時のリンク更新とクリック記録を確認する。
function element(type) {
  return {
    dataset: { cta: type }, attrs: {}, listeners: {},
    setAttribute(k, v) { this.attrs[k] = v; },
    removeAttribute(k) { delete this.attrs[k]; },
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null; },
    addEventListener(k, f) { this.listeners[k] = f; }
  };
}
const els = [element("line"), element("hpb")];
const window = { VT_CONFIG: Object.assign({couponId: "sample-coupon"}, config),
  sessionStorage: memory(), location: {search: query}, navigator: {} };
const document = { body: {dataset: {channel: "youtube", experiment: "youtube-test"}},
  querySelectorAll: () => els };
vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../shared/tracking.js"), "utf8"),
  {window, document, URL, URLSearchParams, Blob, Date, Math, JSON, Object, Number});
els[1].listeners.click({preventDefault() { throw new Error("unexpected"); }});
assert.strictEqual(window.VT_EVENTS.length, 2);
assert.strictEqual(window.VT_EVENTS[1].type, "hpb_click");
assert.strictEqual(window.VT_EVENTS[1].attribution.utm_content, "Y001_sample");
assert.strictEqual(window.VT_EVENTS[1].is_test, true);
console.log("tracking tests passed");
