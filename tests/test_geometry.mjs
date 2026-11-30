import assert from "node:assert/strict";
import fs from "node:fs";
import * as G from "../web/h3_geometry.js";

// 1. プリセット・斜め分割・コマ結合
const d = G.makePreset("1コマ");
assert.ok(G.splitPanelByLine(d, 0, [0.1, 0.2], [0.9, 0.8]), "斜め分割が成功する");
assert.equal(d.panels.length, 2);
assert.ok(G.mergePanels(d, 0, 1), "コマ結合が成功する");
assert.equal(d.panels.length, 1);

// 2. 脚本インポート
const sData = G.makePreset("3段 2-1-3 (テスト用)");
const cnt = G.applyScriptToData(sData, "#1 夕方の教室。\n[ナレーション] 放課後\n#2 ミオが驚く。\nミオ「えっ!?」");
assert.equal(cnt, 2);
assert.equal(sData.bubbles.length, 2);
assert.equal(sData.bubbles[1].kind, "speech");

// 3. Python比較データ書き出し
const insetXY = G.insetXY(G.makePreset("斜め3段").panels[1].pts.map((q) => [q[0] * 1000, q[1] * 1400]), 10, 18);
fs.writeFileSync("/tmp/h3_v2_sample.json", JSON.stringify({ std: sData, insetXY }));
console.log("ALL V2 JS TESTS PASSED");
