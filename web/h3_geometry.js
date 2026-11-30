// h3_geometry.js — コマ割りの幾何・状態操作(ComfyUI非依存。Nodeで単体テスト可能)
// 座標はすべてページ左上を(0,0)、右下を(1,1)とする正規化座標。

export const PAGE_SIZES = {
  "B5 (182x257)": [182, 257],
  "A4 (210x297)": [210, 297],
  "A5 (148x210)": [148, 210],
  "B6 (128x182)": [128, 182],
  "縦スクロール 1:3": [1, 3],
  "正方形 1:1": [1, 1],
  "見開き A4x2 (420x297)": [420, 297],
};
export const AREAS = { "4K": 4096 * 4096, "2K": 2048 * 2048, "1K": 1024 * 1024 };

export function pageRatio(name) {
  const s = PAGE_SIZES[name] || PAGE_SIZES["B5 (182x257)"];
  return s[1] / s[0]; // 高さ/幅
}
export function sizeFor(name, area) {
  const s = PAGE_SIZES[name] || PAGE_SIZES["B5 (182x257)"];
  const r = s[0] / s[1];
  const a = AREAS[area] || AREAS["4K"];
  const w = Math.max(32, Math.round(Math.sqrt(a * r) / 32) * 32);
  const h = Math.max(32, Math.round(Math.sqrt(a / r) / 32) * 32);
  return [w, h];
}

const EPS = 1e-6;
export const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
export const clamp01 = (v) => Math.min(1, Math.max(0, v));

export function bbox(pts) {
  const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}
export function centroid(pts) {
  const n = pts.length;
  return [pts.reduce((s, p) => s + p[0], 0) / n, pts.reduce((s, p) => s + p[1], 0) / n];
}
export function polyArea(pts) {
  let s = 0;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i], b = pts[(i + 1) % pts.length];
    s += a[0] * b[1] - b[0] * a[1];
  }
  return s / 2;
}
export function pointInPoly(p, pts) {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const [xi, yi] = pts[i], [xj, yj] = pts[j];
    if (yi > p[1] !== yj > p[1] && p[0] < ((xj - xi) * (p[1] - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
export function distToSeg(p, a, b) {
  const dx = b[0] - a[0], dy = b[1] - a[1];
  const l2 = dx * dx + dy * dy;
  let t = l2 ? ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l2 : 0;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(p[0] - (a[0] + dx * t), p[1] - (a[1] + dy * t));
}

// 同一直線上の頂点を除いた多角形(ガターの内側オフセット用)
export function simplify(pts) {
  const n = pts.length, out = [];
  for (let i = 0; i < n; i++) {
    const a = pts[(i + n - 1) % n], b = pts[i], c = pts[(i + 1) % n];
    const la = Math.hypot(b[0] - a[0], b[1] - a[1]), lb = Math.hypot(c[0] - b[0], c[1] - b[1]);
    if (la < EPS || lb < EPS) continue;
    const cross = (b[0] - a[0]) * (c[1] - b[1]) - (b[1] - a[1]) * (c[0] - b[0]);
    if (Math.abs(cross) / (la * lb) < 1e-4) continue;
    out.push(b);
  }
  return out.length >= 3 ? out : pts;
}
// 凸多角形を距離dだけ内側へ(Python側 core.inset と同一アルゴリズム)
export function inset(ptsIn, d) {
  const pts = simplify(ptsIn), n = pts.length;
  const sgn = polyArea(pts) > 0 ? 1 : -1;
  const lines = [];
  for (let i = 0; i < n; i++) {
    const a = pts[i], b = pts[(i + 1) % n];
    const dx = b[0] - a[0], dy = b[1] - a[1], L = Math.hypot(dx, dy) || 1;
    const nx = (-dy / L) * sgn, ny = (dx / L) * sgn;
    lines.push([[a[0] + nx * d, a[1] + ny * d], [dx, dy]]);
  }
  const out = [];
  for (let i = 0; i < n; i++) {
    const [p1, d1] = lines[(i + n - 1) % n], [p2, d2] = lines[i];
    const den = d1[0] * d2[1] - d1[1] * d2[0];
    if (Math.abs(den) < 1e-9) { out.push(p2); continue; }
    const t = ((p2[0] - p1[0]) * d2[1] - (p2[1] - p1[1]) * d2[0]) / den;
    out.push([p1[0] + d1[0] * t, p1[1] + d1[1] * t]);
  }
  return out;
}

// ---- 読み順(右→左、上→下)。Python側 core.rows_of と同一 ----
export function rowsOf(panels) {
  const items = panels.map((p, i) => {
    const [x0, y0, x1, y1] = bbox(p.pts);
    return { i, x0, y0, x1, y1 };
  });
  items.sort((a, b) => a.y0 - b.y0 || b.x1 - a.x1);
  const rows = [];
  for (const it of items) {
    let placed = false;
    for (const r of rows) {
      const ov = Math.min(r.y1, it.y1) - Math.max(r.y0, it.y0);
      if (ov > 0.5 * Math.min(r.y1 - r.y0, it.y1 - it.y0)) {
        r.m.push(it); r.y0 = Math.min(r.y0, it.y0); r.y1 = Math.max(r.y1, it.y1); placed = true; break;
      }
    }
    if (!placed) rows.push({ y0: it.y0, y1: it.y1, m: [it] });
  }
  rows.sort((a, b) => a.y0 - b.y0);
  for (const r of rows) r.m.sort((a, b) => b.x0 + b.x1 - (a.x0 + a.x1));
  return rows;
}
export function autoOrder(panels) {
  let k = 1;
  for (const r of rowsOf(panels)) for (const m of r.m) panels[m.i].order = k++;
}

// ---- 頂点・辺・コマの当たり判定 ----
export function hitPanel(panels, n) {
  for (let i = panels.length - 1; i >= 0; i--) if (pointInPoly(n, panels[i].pts)) return i;
  return -1;
}
export function groupAt(data, pt, eps = 1e-5) {
  const g = [];
  data.panels.forEach((p, pi) => p.pts.forEach((q, vi) => { if (dist(q, pt) < eps) g.push([pi, vi]); }));
  return g;
}
export function groupOnSegment(data, a, b, eps = 1e-5) {
  const g = [];
  data.panels.forEach((p, pi) => p.pts.forEach((q, vi) => { if (distToSeg(q, a, b) < eps) g.push([pi, vi]); }));
  return g;
}

// 水平/垂直な辺は、同一直線上でつながる辺をまとめて掴む(段の境界線を丸ごと動かす)。斜めの辺は辺そのもの。
export function collinearChain(data, a, b) {
  const horiz = Math.abs(a[1] - b[1]) < 1e-3, vert = Math.abs(a[0] - b[0]) < 1e-3;
  if (!horiz && !vert) return groupOnSegment(data, a, b);
  const ax = horiz ? 1 : 0, bx = horiz ? 0 : 1; // ax: 固定軸, bx: 走る軸
  const c = (a[ax] + b[ax]) / 2, iv = [];
  for (const p of data.panels) {
    const n = p.pts.length;
    for (let j = 0; j < n; j++) {
      const u = p.pts[j], v = p.pts[(j + 1) % n];
      if (Math.abs(u[ax] - c) < 1e-4 && Math.abs(v[ax] - c) < 1e-4) iv.push([Math.min(u[bx], v[bx]), Math.max(u[bx], v[bx])]);
    }
  }
  let lo = Math.min(a[bx], b[bx]), hi = Math.max(a[bx], b[bx]), changed = true;
  while (changed) {
    changed = false;
    for (const [l, h] of iv) {
      if (h >= lo - 1e-6 && l <= hi + 1e-6 && (l < lo - 1e-9 || h > hi + 1e-9)) { lo = Math.min(lo, l); hi = Math.max(hi, h); changed = true; }
    }
  }
  const g = [];
  data.panels.forEach((p, pi) => p.pts.forEach((q, vi) => {
    if (Math.abs(q[ax] - c) < 1e-4 && q[bx] >= lo - 1e-6 && q[bx] <= hi + 1e-6) g.push([pi, vi]);
  }));
  return g;
}

// ---- 分割 ----
// 凸多角形を軸平行線で2つに切る。axis=0: x=v(縦線)、axis=1: y=v(横線)。A=座標が小さい側(左/上)
export function cutPoly(pts, axis, v) {
  const n = pts.length, A = [], B = [];
  for (let i = 0; i < n; i++) {
    const a = pts[i], b = pts[(i + 1) % n];
    const sa = a[axis] - v, sb = b[axis] - v;
    if (Math.abs(sa) < EPS) { A.push(a); B.push(a); }
    else (sa < 0 ? A : B).push(a);
    if (sa * sb < 0 && Math.abs(sa) > EPS && Math.abs(sb) > EPS) {
      const t = sa / (sa - sb);
      const c = [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
      A.push(c); B.push([c[0], c[1]]);
    }
  }
  if (A.length < 3 || B.length < 3 || polyArea(A) === 0 || polyArea(B) === 0) return null;
  if (Math.abs(polyArea(A)) < 1e-4 || Math.abs(polyArea(B)) < 1e-4) return null;
  return [A, B];
}
// 他コマの辺上に新頂点(T字接合)を挿入し、辺共有を保つ
export function insertVertexOnEdges(panels, c, except) {
  panels.forEach((p, i) => {
    if (except.has(i)) return;
    const n = p.pts.length;
    for (let j = 0; j < n; j++) {
      const a = p.pts[j], b = p.pts[(j + 1) % n];
      if (distToSeg(c, a, b) < 1e-6 && dist(c, a) > 1e-6 && dist(c, b) > 1e-6) {
        p.pts.splice(j + 1, 0, [c[0], c[1]]);
        break;
      }
    }
  });
}
export function splitPanel(data, idx, axis, v) {
  const p = data.panels[idx];
  const res = cutPoly(p.pts, axis, v);
  if (!res) return false;
  const [A, B] = res;
  const cuts = A.filter((a) => B.some((b) => dist(a, b) < EPS));
  data.panels.splice(idx, 1, { pts: A, scene: p.scene || "" }, { pts: B, scene: "" });
  for (const c of cuts) insertVertexOnEdges(data.panels, c, new Set([idx, idx + 1]));
  data.manualOrder = false;
  autoOrder(data.panels);
  return true;
}
export function removePanel(data, idx) {
  if (data.panels.length <= 1) return false;
  data.panels.splice(idx, 1);
  data.manualOrder = false;
  autoOrder(data.panels);
  return true;
}

// ---- プリセット ----
function gridPreset(rows, margin = 0.04) {
  const panels = [];
  const H = 1 - 2 * margin, W = 1 - 2 * margin;
  const sumH = rows.reduce((a, r) => a + r.h, 0);
  let y = margin;
  for (const r of rows) {
    const h = (H * r.h) / sumH, sumW = r.cols.reduce((a, b) => a + b, 0);
    let x = margin;
    for (const c of r.cols) {
      const w = (W * c) / sumW;
      panels.push({ pts: [[x, y], [x + w, y], [x + w, y + h], [x, y + h]], scene: "" });
      x += w;
    }
    y += h;
  }
  return panels;
}
// cols は左から右の幅比。読み順は右→左なので、右端が大きいコマは末尾に大きい値を置く
export const PRESETS = {
  "3段 2-1-3 (テスト用)": () => gridPreset([{ h: 3, cols: [1, 2] }, { h: 2.4, cols: [1] }, { h: 2.6, cols: [1, 1, 1] }]),
  "4コマ縦": () => gridPreset([{ h: 1, cols: [1] }, { h: 1, cols: [1] }, { h: 1, cols: [1] }, { h: 1, cols: [1] }]),
  "2x2": () => gridPreset([{ h: 1, cols: [1, 1] }, { h: 1, cols: [1, 1] }]),
  "大ゴマ+下2コマ": () => gridPreset([{ h: 2, cols: [1] }, { h: 1, cols: [1, 1] }]),
  "斜め3段": () => {
    const m = 0.04, r = 1 - m;
    return [
      { pts: [[m, m], [r, m], [r, 0.36], [m, 0.30]], scene: "" },
      { pts: [[m, 0.30], [r, 0.36], [r, 0.66], [m, 0.72]], scene: "" },
      { pts: [[m, 0.72], [r, 0.66], [r, r], [m, r]], scene: "" },
    ];
  },
  "1コマ": () => gridPreset([{ h: 1, cols: [1] }]),
};
export function makePreset(name) {
  const f = PRESETS[name] || PRESETS["3段 2-1-3 (テスト用)"];
  const d = { v: 1, panels: f(), bubbles: [], manualOrder: false };
  autoOrder(d.panels);
  return d;
}
export function parseData(str) {
  try {
    const d = JSON.parse(str);
    if (d && Array.isArray(d.panels) && d.panels.length &&
        d.panels.every((p) => Array.isArray(p.pts) && p.pts.length >= 3)) {
      d.bubbles = Array.isArray(d.bubbles) ? d.bubbles : [];
      if (!d.panels.every((p) => Number.isInteger(p.order))) autoOrder(d.panels);
      return d;
    }
  } catch (e) { /* fallthrough */ }
  return makePreset("3段 2-1-3 (テスト用)");
}
