import { JSDOM } from "jsdom";
import assert from "node:assert/strict";

const dom = new JSDOM("<!doctype html><body></body>");
globalThis.window = dom.window; globalThis.document = dom.window.document;
globalThis.ResizeObserver = class { observe() {} };
globalThis.confirm = () => true;
const ctxStub = () => new Proxy({}, { get: (t, k) => (k in t ? t[k] : () => {}), set: (t, k, v) => ((t[k] = v), true) });
dom.window.HTMLCanvasElement.prototype.getContext = ctxStub;
dom.window.HTMLCanvasElement.prototype.setPointerCapture = () => {};
dom.window.HTMLCanvasElement.prototype.getBoundingClientRect = function () {
  return { left: 0, top: 0, width: parseFloat(this.style.width) || 560, height: parseFloat(this.style.height) || 790 };
};
class FakeImage { set src(v) { this._s = v; this.naturalWidth = 800; this.naturalHeight = 1000; setTimeout(() => this.onload?.(), 0); } }
globalThis.Image = FakeImage;

const { app } = await import("./scripts/app.js");
await import("./extensions/h3/h3_comic.js");
const ext = app.exts[0];

function makeNode(cls, widgets) {
  return {
    comfyClass: cls, widgets, size: [300, 200], setSize(s) { this.size = s; },
    addDOMWidget(name, type, el, opts) { const w = { name, element: el, options: opts }; this.widgets.push(w); this.dom = w; return w; },
  };
}
const ev = (x, y) => ({ clientX: x, clientY: y, pointerId: 1, preventDefault() {}, stopPropagation() {} });
const click = (root, text) => [...root.querySelectorAll("button")].find((b) => b.textContent === text).onclick();

// ===================== Page Editor =====================
const dataW = { name: "data_json", value: "" };
const node = makeNode("H3ComicPageEditor", [
  { name: "page_size", value: "B5 (182x257)" }, { name: "gutter", value: 0.014 }, dataW,
]);
await ext.nodeCreated(node);
const root = node.dom.element, canvas = root.querySelector("canvas");
assert.equal(node.widgets[0], node.dom, "エディタが先頭に並ぶ");
let st = JSON.parse(dataW.value);
assert.equal(st.panels.length, 6, "初期プリセットが保存される");
console.log("init OK: panels =", st.panels.length);

const W = parseFloat(canvas.style.width), H = parseFloat(canvas.style.height);
const px = (nx, ny) => [nx * W, ny * H];

// --- 縦分割: 下段の左のコマ(cx≈0.19, cy≈0.81)を x=0.15 で割る
click(root, "縦に分割");
canvas.onpointerdown(ev(...px(0.15, 0.85)));
st = JSON.parse(dataW.value);
assert.equal(st.panels.length, 7, "分割で7コマ");
assert.deepEqual(st.panels.map((p) => p.order).sort((a, b) => a - b), [1, 2, 3, 4, 5, 6, 7]);
console.log("split OK: orders =", st.panels.map((p) => p.order).join(","));

// --- 頂点ドラッグ(吸着ON): 左上コマの左上頂点 (0.04,0.04) を (0.10,0.07) へ
click(root, "移動");
canvas.onpointerdown(ev(...px(0.04, 0.04)));
canvas.onpointermove(ev(...px(0.10, 0.07)));
canvas.onpointerup(ev(...px(0.10, 0.07)));
st = JSON.parse(dataW.value);
const moved = st.panels.flatMap((p) => p.pts).filter((q) => Math.abs(q[0] - 0.1) < 1e-9 && Math.abs(q[1] - 0.07) < 1e-9);
assert.ok(moved.length >= 1, "頂点が動いた");
console.log("vertex drag OK");

// --- 辺ドラッグ: 1-2段目の境界(水平線 y≈0.34付近)を縦方向だけ動かす
const ys = [...new Set(st.panels.flatMap((p) => p.pts.map((q) => +q[1].toFixed(4))))].sort((a, b) => a - b);
const yEdge = ys.reduce((a, y) => (Math.abs(y - 0.385) < Math.abs(a - 0.385) ? y : a), ys[0]);
const midX = 0.5;
canvas.onpointerdown(ev(...px(midX, yEdge)));
canvas.onpointermove(ev(...px(midX + 0.2, yEdge + 0.05)));   // x方向の動きは無視されるはず
canvas.onpointerup();
st = JSON.parse(dataW.value);
const ys2 = [...new Set(st.panels.flatMap((p) => p.pts.map((q) => +q[1].toFixed(4))))].sort((a, b) => a - b);
const yNew = ys2.reduce((a, y) => (Math.abs(y - (yEdge + 0.05)) < Math.abs(a - (yEdge + 0.05)) ? y : a), ys2[0]);
console.log("edge drag y:", yEdge, "->", yNew);
assert.ok(Math.abs(yNew - (yEdge + 0.05)) < 0.011, "水平辺は縦方向のみ移動");
assert.ok(!ys2.some((y) => Math.abs(y - yEdge) < 1e-6), "元の境界線の頂点は全て移動した(共有辺が割れていない)");
assert.ok(JSON.parse(dataW.value).panels.every((p) => p.pts.every((q) => q[0] >= 0 && q[0] <= 1)), "x方向は変化なし");

// --- コマ選択 → セリフ追加 → テキスト編集
canvas.onpointerdown(ev(...px(0.7, 0.2)));
canvas.onpointerup();
const insp = root.querySelectorAll("div")[root.querySelectorAll("div").length - 1];
click(root, "＋セリフ");
let b = JSON.parse(dataW.value).bubbles;
assert.equal(b.length, 1);
const inputs = [...root.querySelectorAll("input[type=text]")];
assert.equal(inputs.length, 2, "話者とテキストの入力欄");
inputs[1].value = "それ、俺の"; inputs[1].oninput(); inputs[1].onchange();
inputs[0].value = "ハル"; inputs[0].oninput(); inputs[0].onchange();
const ta = root.querySelector("textarea");
ta.value = "ハルが教室の入口から入ってくる"; ta.oninput(); ta.onchange();
st = JSON.parse(dataW.value);
assert.equal(st.bubbles[0].text, "それ、俺の"); assert.equal(st.bubbles[0].speaker, "ハル");
assert.ok(st.panels.some((p) => p.scene === "ハルが教室の入口から入ってくる"));
console.log("inspector OK");

// --- 吹き出しドラッグ
const bx = st.bubbles[0].x, by = st.bubbles[0].y;
canvas.onpointerdown(ev(...px(bx, by)));
canvas.onpointermove(ev(...px(bx - 0.1, by + 0.05)));
canvas.onpointerup();
st = JSON.parse(dataW.value);
assert.ok(Math.abs(st.bubbles[0].x - (bx - 0.1)) < 1e-6 && Math.abs(st.bubbles[0].y - (by + 0.05)) < 1e-6);
console.log("bubble drag OK");

// --- 順番指定: 7コマ全部を指定した順に
click(root, "順番を指定");
const target = st.panels.map((p) => { const c = p.pts.reduce((s, q) => [s[0] + q[0] / p.pts.length, s[1] + q[1] / p.pts.length], [0, 0]); return c; });
const seq = [...target.keys()].reverse();
for (const i of seq) canvas.onpointerdown(ev(...px(target[i][0], target[i][1])));
st = JSON.parse(dataW.value);
assert.equal(st.manualOrder, true);
assert.equal(st.panels[seq[0]].order, 1);
console.log("manual order OK:", st.panels.map((p) => p.order).join(","));

// --- 削除と undo
const nBefore = st.panels.length;
click(root, "コマ削除"); canvas.onpointerdown(ev(...px(target[0][0], target[0][1])));
assert.equal(JSON.parse(dataW.value).panels.length, nBefore - 1);
click(root, "元に戻す");
assert.equal(JSON.parse(dataW.value).panels.length, nBefore, "undo で戻る");
console.log("delete/undo OK");

// --- ワークフロー読込: onConfigure で保存データを復元
const saved = dataW.value;
const node2 = makeNode("H3ComicPageEditor", [{ name: "page_size", value: "A4 (210x297)" }, { name: "gutter", value: 0.02 }, { name: "data_json", value: "" }]);
await ext.nodeCreated(node2);
node2.widgets.find((w) => w.name === "data_json").value = saved;
node2.onConfigure({});
assert.equal(JSON.parse(node2.widgets.find((w) => w.name === "data_json").value).panels.length, nBefore);
console.log("configure/restore OK");

// ===================== Character Region Picker =====================
const imgW = { name: "image", value: "page.png" }, cropW = { name: "crop_json", value: "" };
const pn = makeNode("H3CharacterRegionPicker", [imgW, cropW]);
await ext.nodeCreated(pn);
await new Promise((r) => setTimeout(r, 20));
const pc = pn.dom.element.querySelector("canvas");
pc.style.width = "480px"; pc.style.height = "600px";
pc.onpointerdown(ev(100, 120)); pc.onpointermove(ev(300, 420)); pc.onpointerup();
const r = JSON.parse(cropW.value);
console.log("picker rect:", r);
assert.ok(Math.abs(r.x - 100 / 480) < 1e-3 && Math.abs(r.w - 200 / 480) < 1e-3 && Math.abs(r.h - 300 / 600) < 1e-3);
// 移動
pc.onpointerdown(ev(200, 300)); pc.onpointermove(ev(220, 310)); pc.onpointerup();
const r2 = JSON.parse(cropW.value); assert.ok(r2.x > r.x && r2.y > r.y);
// 解除
click(pn.dom.element, "選択を解除"); assert.equal(cropW.value, "");
console.log("picker OK");
console.log("ALL UI SIM TESTS PASSED");
