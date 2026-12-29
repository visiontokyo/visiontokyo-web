"""B案（apps/lp/b/index.html）の期限切り替えとHPBリンクの検査。

ページに実際に入っている <script id="vt-seasonal-offer"> を Node の vm で実行し、
時計を差し替えて 2027-01-08 0:00 JST の前後の表示を確かめる。標準ライブラリと Node だけで動く。
"""
import json
import re
import shutil
import subprocess
import unittest
from html.parser import HTMLParser
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
PAGE = ROOT / "apps/lp/b/index.html"

OFFER_NAME = "年末年始にご予約の方限定"
OFFER_DEADLINE = "1月7日（木）23:59 予約受付まで"
FALLBACK_NAME = "渋谷の縮毛矯正×髪質改善"
LAST_SECOND = "2027-01-07T23:59:59+09:00"
BOUNDARY = "2027-01-08T00:00:00+09:00"
HPB_EXPECTED = {
    "hero_reservation": "CP00000011498303",
    "story_reservation": "CP00000011498303",
    "result_shuku_reservation": "CP00000011498303",
    "result_kaishitsu_reservation": "CP00000011500377",
}
VOID = {"area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr"}


class OfferElements(HTMLParser):
    """期限スクリプトが触る要素（data-offer-* と a[data-coupon-id]）と、表示中画面の構造を集める。"""

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.elements = []
        self.stack = []  # (tag, record or None, screen name or None)
        self.goto_links = []

    def handle_starttag(self, tag, attrs):
        a = {k: (v if v is not None else "") for k, v in attrs}
        screen = a.get("data-screen") or next((s for _, _, s in reversed(self.stack) if s), None)
        if "data-goto" in a:
            self.goto_links.append({"screen": screen, "target": a["data-goto"]})
        record = None
        if any(k.startswith("data-offer-") or k == "data-v4cd" for k in a) or (tag == "a" and "data-coupon-id" in a):
            record = {"tag": tag, "attrs": a, "text": "", "screen": screen}
            self.elements.append(record)
        if tag not in VOID:
            self.stack.append((tag, record, a.get("data-screen")))

    def handle_endtag(self, tag):
        for i in range(len(self.stack) - 1, -1, -1):
            if self.stack[i][0] == tag:
                del self.stack[i:]
                return

    def handle_data(self, data):
        for _, record, _ in self.stack:
            if record is not None:
                record["text"] += data


HARNESS = r"""
const vm = require('vm');
const input = JSON.parse(require('fs').readFileSync(0, 'utf8'));
let now = 0;
class FakeDate extends Date {
  constructor(...a) { super(...(a.length ? a : [now])); }
  static now() { return now; }
}
function makeEl(src) {
  const el = {
    tagName: src.tag.toUpperCase(), _attrs: Object.assign({}, src.attrs), textContent: src.text, style: { display: '' },
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(this._attrs, k) ? this._attrs[k] : null; },
    setAttribute(k, v) { this._attrs[k] = String(v); if (k === 'href') this._href = String(v); },
    hasAttribute(k) { return Object.prototype.hasOwnProperty.call(this._attrs, k); },
    appendChild(n) { this.textContent += (n && n.textContent) || ''; },
    parentNode: { style: { display: '' } },
  };
  Object.defineProperty(el, 'innerHTML', { get() { return el.textContent; }, set(v) { el.textContent = String(v); } });
  Object.defineProperty(el, 'href', {
    get() { return new URL(el._attrs.href || '', 'https://visiontokyo.jp/').toString(); },
    set(v) { el._attrs.href = String(v); },
  });
  return el;
}
const els = input.elements.map(makeEl);
const document = {
  hidden: false,
  querySelectorAll(sel) {
    const m = /^([a-z]*)\[([\w-]+)\]$/.exec(sel.trim());
    if (!m) throw new Error('unsupported selector: ' + sel);
    return els.filter(e => (!m[1] || e.tagName === m[1].toUpperCase()) && e.hasAttribute(m[2]));
  },
  createElement() { return { textContent: '\n' }; },
  createTextNode(t) { return { textContent: t }; },
  addEventListener() {},
};
const intervals = [];
const sandbox = { document, Date: FakeDate, URL, console,
  setInterval(fn, ms) { intervals.push({ fn, ms }); return intervals.length; },
  addEventListener() {} };
sandbox.window = sandbox;
function snapshot() {
  return els.map(e => ({ attrs: Object.assign({}, e._attrs), text: e.textContent, display: e.style.display }));
}
const out = {};
for (const step of input.steps) {
  now = Date.parse(step.at);
  if (step.load) vm.runInNewContext(input.script, sandbox, { filename: 'vt-seasonal-offer.js' });
  else intervals.forEach(i => i.fn());
  out[step.name] = { snapshot: snapshot(), intervalsMs: intervals.map(i => i.ms) };
}
process.stdout.write(JSON.stringify(out));
"""


class LpBSeasonalOfferTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.html = PAGE.read_text(encoding="utf-8")
        parser = OfferElements()
        parser.feed(cls.html)
        cls.elements = parser.elements
        cls.goto_links = parser.goto_links
        m = re.search(r'<script id="vt-seasonal-offer">(.*?)</script>', cls.html, re.S)
        if not m:
            raise AssertionError("B案に vt-seasonal-offer スクリプトがありません")
        cls.script = m.group(1)

    def run_steps(self, steps):
        node = shutil.which("node")
        self.assertIsNotNone(node, "Node.jsが必要です")
        result = subprocess.run(
            [node, "-e", HARNESS],
            input=json.dumps({"script": self.script, "elements": self.elements, "steps": steps}),
            capture_output=True, text=True, timeout=60,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        return json.loads(result.stdout)

    def pick(self, snap, attr):
        return [e for e in snap if attr in e["attrs"]]

    def hpb(self, snap):
        return {e["attrs"]["data-track-id"]: (e["attrs"]["data-coupon-id"], e["attrs"]["href"])
                for e in snap if "data-track-id" in e["attrs"]}

    def assert_campaign(self, snap):
        names, deadlines = self.pick(snap, "data-offer-name"), self.pick(snap, "data-offer-deadline")
        self.assertGreaterEqual(len(names), 2, "期限表示はファーストビュー付近と下部の再案内に必要")
        self.assertEqual({e["text"] for e in names}, {OFFER_NAME})
        self.assertEqual({e["text"] for e in deadlines}, {OFFER_DEADLINE})
        for e in self.pick(snap, "data-offer-benefit"):
            self.assertEqual(e["display"], "")

    def assert_fallback(self, snap):
        self.assertEqual({e["text"] for e in self.pick(snap, "data-offer-name")}, {FALLBACK_NAME})
        self.assertEqual({e["text"] for e in self.pick(snap, "data-offer-deadline")}, {""})
        for e in self.pick(snap, "data-offer-benefit"):
            self.assertEqual(e["display"], "none")
        joined = "".join(e["text"] for e in snap if e["display"] != "none")
        self.assertNotIn("1月7日", joined)

    def initial_hpb(self):
        links = {e["attrs"]["data-track-id"]: (e["attrs"]["data-coupon-id"], e["attrs"]["href"])
                 for e in self.elements if e["tag"] == "a" and "data-track-id" in e["attrs"]}
        return links

    def test_hpb_links_are_the_same_four_as_root(self):
        links = self.initial_hpb()
        self.assertEqual({k: v[0] for k, v in links.items()}, HPB_EXPECTED)
        for track_id, (coupon, href) in links.items():
            self.assertIn("couponId=" + coupon, href)
            self.assertNotIn("utm_", href)

    def test_before_boundary_shows_campaign(self):
        snap = self.run_steps([{"name": "s", "at": LAST_SECOND, "load": True}])["s"]["snapshot"]
        self.assert_campaign(snap)
        self.assertEqual(self.hpb(snap), self.initial_hpb())

    def test_at_boundary_switches_to_normal(self):
        snap = self.run_steps([{"name": "s", "at": BOUNDARY, "load": True}])["s"]["snapshot"]
        self.assert_fallback(snap)
        self.assertEqual(self.hpb(snap), self.initial_hpb())

    def test_page_left_open_across_boundary(self):
        out = self.run_steps([
            {"name": "open", "at": "2027-01-07T23:59:58+09:00", "load": True},
            {"name": "last", "at": LAST_SECOND, "load": False},
            {"name": "after", "at": "2027-01-08T00:00:01+09:00", "load": False},
        ])
        self.assertIn(1000, out["open"]["intervalsMs"], "1秒ごとの再描画がありません")
        self.assert_campaign(out["open"]["snapshot"])
        self.assert_campaign(out["last"]["snapshot"])
        self.assert_fallback(out["after"]["snapshot"])
        for name in ("open", "last", "after"):
            self.assertEqual(self.hpb(out[name]["snapshot"]), self.initial_hpb(), name)

    def test_no_link_from_kaishitsu_result_to_shuku_result(self):
        self.assertEqual([g for g in self.goto_links if g["screen"] == "kaishitsu-result"], [])
        self.assertNotIn("縮毛矯正（¥25,000）を見る", self.html)


if __name__ == "__main__":
    unittest.main()
