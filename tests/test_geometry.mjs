import assert from "node:assert/strict";
import fs from "node:fs";
import * as G from "../web/h3_geometry.js";

// 1. プリセットの読み順: テスト用「3段 2-1-3」は 右上=1, 左上=2, 中段=3, 下段は右→左で4,5,6
const d = G.makePreset("3段 2-1-3 (テスト用)");
assert.equal(d.panels.length, 6);
const orderByCx = d.panels.map(p => [G.centroid(p.pts)[0].toFixed(2), G.centroid(p.pts)[1].toFixed(2), p.order]);
console.log("preset orders (cx,cy,order):", JSON.stringify(orderByCx));
const top = d.panels.filter(p => G.centroid(p.pts)[1] < 0.3).sort((a,b)=>a.order-b.order);
assert.ok(G.centroid(top[0].pts)[0] > G.centroid(top[1].pts)[0], "1番目は右のコマ");
assert.deepEqual(d.panels.map(p=>p.order).sort(), [1,2,3,4,5,6]);

// 2. 分割: 縦分割で数が増え、T字接合の頂点が隣接コマに挿入される
const e = G.makePreset("2x2");
const before = e.panels.length;
assert.ok(G.splitPanel(e, 0, 0, 0.3)); // 左上コマを x=0.3 で縦分割
assert.equal(e.panels.length, before + 1);
// 分割で生じた上辺の点が、隣の(上に接する)コマには無いが、下のコマの辺には T 字頂点が入る
const bottomLeft = e.panels.find(p => G.centroid(p.pts)[0] < 0.5 && G.centroid(p.pts)[1] > 0.5);
assert.ok(bottomLeft.pts.length >= 5, "下のコマの辺にT字頂点が挿入される: " + bottomLeft.pts.length);

// 3. 辺ドラッグ用: 共有辺上の頂点が全て拾える
const grp = G.groupOnSegment(e, [0.04, 0.5], [0.96, 0.5]);
console.log("group on mid edge size:", grp.length);
assert.ok(grp.length >= 4);

// 3b. 段の境界(水平)は、右の大きいコマの下辺を掴んでも左の小さいコマの下辺ごと動く
const p3 = G.makePreset("3段 2-1-3 (テスト用)");
const rightTop = p3.panels.find(p => p.order === 1), yb = Math.max(...rightTop.pts.map(q=>q[1]));
const chain = G.collinearChain(p3, [0.5, yb], [0.96, yb]);
const chainYs = new Set(chain.map(([pi,vi]) => p3.panels[pi].pts[vi][1].toFixed(6)));
assert.equal(chainYs.size, 1);
// 上段2コマの下辺4頂点 + 中段コマの上辺2頂点 = 6
assert.equal(chain.length, 6, "境界線上の頂点数: " + chain.length);

// 4. 小さすぎる分割は拒否
assert.equal(G.splitPanel(G.makePreset("1コマ"), 0, 0, 0.0399), false);

// 5. 削除
const f = G.makePreset("2x2"); assert.ok(G.removePanel(f, 3)); assert.equal(f.panels.length, 3);
assert.equal(G.removePanel(G.makePreset("1コマ"), 0), false);

// 6. サイズ計算(B5/4K は32の倍数で約16MP)
const [w, h] = G.sizeFor("B5 (182x257)", "4K");
assert.equal(w % 32, 0); assert.equal(h % 32, 0);
console.log("B5 4K size:", w, h, (w*h/1e6).toFixed(2)+"MP");

// 7. Python と比較するためのデータを書き出す(斜め3段・分割済み2x2・3段2-1-3)
const out = { slanted: G.makePreset("斜め3段"), split: e, std: d };
out.std.bubbles = [
  { kind:"speech", speaker:"ミオ", text:"あれ?これ…", x:0.24, y:0.14 },
  { kind:"speech", speaker:"ハル", text:"それ、俺の", x:0.55, y:0.46 },
  { kind:"sfx", speaker:"", text:"ビュオッ", x:0.50, y:0.80 },
  { kind:"narration", speaker:"", text:"放課後の教室", x:0.80, y:0.07 },
];
out.std.panels[0].scene = "夕方の無人の教室。窓際の机に白い封筒。西日。";
out.std.panels[1].scene = "ミオが封筒に気づいて手に取る。バストアップ。";
fs.writeFileSync("/tmp/h3_sample.json", JSON.stringify(out));
// JS側のinset結果も書き出して Python と突き合わせる
const insetJS = G.inset(out.slanted.panels[1].pts.map(q=>[q[0]*1000,q[1]*1400]), 12);
fs.writeFileSync("/tmp/h3_inset_js.json", JSON.stringify(insetJS));
const rowsJS = G.rowsOf(out.std.panels).map(r=>r.m.map(m=>m.i));
fs.writeFileSync("/tmp/h3_rows_js.json", JSON.stringify(rowsJS));
console.log("ALL JS TESTS PASSED");
