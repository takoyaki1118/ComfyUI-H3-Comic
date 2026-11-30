// h3_geometry.js — コマ割りの幾何・状態操作・脚本パース・プロンプト生成 (ComfyUI非依存)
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
export const TEXT_MODES = ["モデルに文字を描かせる", "吹き出しは空欄", "文字なし"];
export const KIND_LABEL = {
  speech: "吹き出し",
  thought: "心の声の吹き出し",
  shout: "叫びのギザギザ吹き出し",
  sfx: "擬音",
  narration: "ナレーション枠",
};

export function pageRatio(name) {
  const s = PAGE_SIZES[name] || PAGE_SIZES["B5 (182x257)"];
  return s[1] / s[0];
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

// 縦横個別ガター対応のオフセット (Python側 core.inset_xy と同一アルゴリズム)
export function insetXY(ptsIn, dxIn, dyIn = dxIn) {
  const pts = simplify(ptsIn), n = pts.length;
  const sgn = polyArea(pts) > 0 ? 1 : -1;
  const lines = [];
  for (let i = 0; i < n; i++) {
    const a = pts[i], b = pts[(i + 1) % n];
    const vx = b[0] - a[0], vy = b[1] - a[1], L = Math.hypot(vx, vy) || 1;
    const nx = (-vy / L) * sgn, ny = (vx / L) * sgn;
    lines.push([[a[0] + nx * dxIn, a[1] + ny * dyIn], [vx, vy]]);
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
export function inset(ptsIn, d) {
  return insetXY(ptsIn, d, d);
}

// 断ち切り(bleed)適用: 外周(margin付近)の座標をページ端(0または1)まで拡張
export function applyBleed(pts, bleed, margin = 0.05) {
  if (!bleed) return pts;
  return pts.map(([x, y]) => [
    x <= margin ? 0 : x >= 1 - margin ? 1 : x,
    y <= margin ? 0 : y >= 1 - margin ? 1 : y,
  ]);
}

// ---- 読み順(右→左、上→下) ----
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

// ---- 当たり判定・頂点グループ ----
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
export function collinearChain(data, a, b) {
  const horiz = Math.abs(a[1] - b[1]) < 1e-3, vert = Math.abs(a[0] - b[0]) < 1e-3;
  if (!horiz && !vert) return groupOnSegment(data, a, b);
  const ax = horiz ? 1 : 0, bx = horiz ? 0 : 1;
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

// ---- 分割 (軸平行 + 斜め自由線) ----
export function cutPoly(pts, axis, v) {
  const p1 = axis === 0 ? [v, 0] : [0, v];
  const p2 = axis === 0 ? [v, 1] : [1, v];
  return cutPolyLine(pts, p1, p2);
}

export function cutPolyLine(pts, p1, p2) {
  const dx = p2[0] - p1[0], dy = p2[1] - p1[1];
  const L = Math.hypot(dx, dy);
  if (L < 1e-5) return null;
  const side = (q) => ((q[0] - p1[0]) * dy - (q[1] - p1[1]) * dx) / L;
  const n = pts.length, A = [], B = [];
  for (let i = 0; i < n; i++) {
    const a = pts[i], b = pts[(i + 1) % n];
    const sa = side(a), sb = side(b);
    if (Math.abs(sa) < EPS) { A.push(a); B.push(a); }
    else (sa < 0 ? A : B).push(a);
    if (sa * sb < 0 && Math.abs(sa) > EPS && Math.abs(sb) > EPS) {
      const t = sa / (sa - sb);
      const c = [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
      A.push(c); B.push([c[0], c[1]]);
    }
  }
  if (A.length < 3 || B.length < 3) return null;
  if (Math.abs(polyArea(A)) < 1e-4 || Math.abs(polyArea(B)) < 1e-4) return null;
  return [A, B];
}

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
  return _applySplit(data, idx, res);
}

export function splitPanelByLine(data, idx, p1, p2) {
  const p = data.panels[idx];
  const res = cutPolyLine(p.pts, p1, p2);
  if (!res) return false;
  return _applySplit(data, idx, res);
}

function _applySplit(data, idx, [A, B]) {
  const p = data.panels[idx];
  const cuts = A.filter((a) => B.some((b) => dist(a, b) < EPS));
  const baseFlags = { bleed: !!p.bleed, borderless: !!p.borderless };
  data.panels.splice(idx, 1,
    { pts: A, scene: p.scene || "", play: p.play || "", ...baseFlags },
    { pts: B, scene: "", play: "", ...baseFlags }
  );
  for (const c of cuts) insertVertexOnEdges(data.panels, c, new Set([idx, idx + 1]));
  data.manualOrder = false;
  autoOrder(data.panels);
  return true;
}

// ---- コマの結合 (2コマの凸包マージ) ----
function convexHull(points) {
  const pts = points.map((p) => [p[0], p[1]]).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const uniq = [];
  for (const p of pts) {
    if (!uniq.length || dist(uniq[uniq.length - 1], p) > 1e-5) uniq.push(p);
  }
  if (uniq.length < 3) return uniq;
  const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lower = [];
  for (const p of uniq) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) lower.pop();
    lower.push(p);
  }
  const upper = [];
  for (let i = uniq.length - 1; i >= 0; i--) {
    const p = uniq[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) upper.pop();
    upper.push(p);
  }
  upper.pop(); lower.pop();
  return simplify(lower.concat(upper));
}

export function mergePanels(data, i1, i2) {
  if (i1 === i2 || i1 < 0 || i2 < 0 || i1 >= data.panels.length || i2 >= data.panels.length) return false;
  const p1 = data.panels[i1], p2 = data.panels[i2];
  const mergedPts = convexHull([...p1.pts, ...p2.pts]);
  if (mergedPts.length < 3) return false;
  const mergedScene = [p1.scene, p2.scene].filter((s) => s && s.trim()).join(" ");
  const keep = Math.min(i1, i2), drop = Math.max(i1, i2);
  data.panels[keep] = {
    pts: mergedPts,
    scene: mergedScene, play: [p1.play, p2.play].filter(s => s && s.trim()).join(" "),
    bleed: !!(p1.bleed || p2.bleed),
    borderless: !!(p1.borderless && p2.borderless),
  };
  data.panels.splice(drop, 1);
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

// ---- 脚本テキストのパース & 自動流し込み ----
export function parseScript(text) {
  const blocks = [];
  let cur = null;
  for (const raw of (text || "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const mh = line.match(/^(?:#|コマ)(\d+)[:：\s]*(.*)$/);
    if (mh) {
      cur = { order: parseInt(mh[1], 10), scene: (mh[2] || "").trim(), bubbles: [] };
      blocks.push(cur);
      continue;
    }
    if (!cur) {
      cur = { order: blocks.length + 1, scene: "", bubbles: [] };
      blocks.push(cur);
    }
    const mTag = line.match(/^\[(ナレーション|擬音|心の声|叫び|セリフ)\]\s*(.+)$/);
    if (mTag) {
      const map = { "ナレーション": "narration", "擬音": "sfx", "心の声": "thought", "叫び": "shout", "セリフ": "speech" };
      cur.bubbles.push({ kind: map[mTag[1]] || "speech", speaker: "", text: mTag[2].replace(/^[「『]|[」』]$/g, "") });
      continue;
    }
    const mSpeech = line.match(/^([^「『:\[\]]+?)[:：]?[「『](.+)[」』]$/);
    if (mSpeech) {
      const txt = mSpeech[2].trim();
      const kind = txt.endsWith("！") || txt.endsWith("!") ? "shout" : "speech";
      cur.bubbles.push({ kind, speaker: mSpeech[1].trim(), text: txt });
      continue;
    }
    cur.scene = cur.scene ? cur.scene + " " + line : line;
  }
  return blocks;
}

export function applyScriptToData(data, scriptText) {
  const blocks = parseScript(scriptText);
  if (!blocks.length) return 0;
  const byOrder = new Map();
  data.panels.forEach((p, idx) => byOrder.set(p.order, idx));
  let applied = 0;
  const newBubbles = [];
  const touchedPanels = new Set();

  for (const blk of blocks) {
    const idx = byOrder.has(blk.order) ? byOrder.get(blk.order) : blk.order - 1;
    if (idx < 0 || idx >= data.panels.length) continue;
    const p = data.panels[idx];
    if (blk.scene) p.scene = blk.scene;
    touchedPanels.add(idx);
    const bb = bbox(p.pts), w = bb[2] - bb[0], h = bb[3] - bb[1];
    blk.bubbles.forEach((b, bi) => {
      const bx = clamp01(bb[2] - w * (0.24 + 0.22 * (bi % 3)));
      const by = clamp01(bb[1] + h * (0.24 + 0.22 * Math.floor(bi / 3)));
      newBubbles.push({
        kind: b.kind || "speech",
        speaker: b.speaker || "",
        text: b.text || "",
        x: bx,
        y: by,
        scale: 1.0,
        tail: b.kind === "speech" || b.kind === "shout" ? [clamp01(bx - w * 0.12), clamp01(by + h * 0.16)] : null,
      });
    });
    applied++;
  }
  // 変更対象コマの古いバブルを置換
  data.bubbles = (data.bubbles || []).filter((b) => !touchedPanels.has(hitPanel(data.panels, [b.x, b.y]))).concat(newBubbles);
  return applied;
}

// ---- リアルタイムプロンプトプレビュー (core.py build_prompt と同等) ----
const POS9 = {
  "0,0": "左上", "1,0": "上部中央", "2,0": "右上",
  "0,1": "左寄り中段", "1,1": "中央", "2,1": "右寄り中段",
  "0,2": "左下", "1,2": "下部中央", "2,2": "右下",
};
function relPos(b, bb) {
  const rx = (b.x - bb[0]) / Math.max(1e-6, bb[2] - bb[0]);
  const ry = (b.y - bb[1]) / Math.max(1e-6, bb[3] - bb[1]);
  return POS9[`${rx < 0.34 ? 0 : rx > 0.66 ? 2 : 1},${ry < 0.34 ? 0 : ry > 0.66 ? 2 : 1}`];
}
export function ownerPanel(panels, x, y) {
  const idx = hitPanel(panels, [x, y]);
  if (idx >= 0) return idx;
  let best = 0, bd = 1e9;
  panels.forEach((p, i) => {
    const bb = bbox(p.pts);
    const d = Math.hypot((bb[0] + bb[2]) / 2 - x, (bb[1] + bb[3]) / 2 - y);
    if (d < bd) { best = i; bd = d; }
  });
  return best;
}
export function buildPromptPreview(data, textMode = TEXT_MODES[0], refRoles = []) {
  const meta = data.meta || {};
  const lang = meta.promptLang || "ja";
  const style = meta.style ?? "白黒、ペン画の線、スクリーントーン使用";
  const characters = meta.characters || "";
  const refNotes = meta.ref_notes || "";
  const customHeader = meta.customHeader || "";
  const playOverall = (meta.play_overall || "").trim();
  const playIntensity = (meta.play_intensity || "normal").toLowerCase();

  const panels = data.panels, bubbles = data.bubbles || [];
  const rows = rowsOf(panels);
  const totalH = rows.reduce((s, r) => s + (r.y1 - r.y0), 0) || 1;
  const layoutLines = [lang === "en" ? `Total ${panels.length} panels in ${rows.length} rows.` : `全${panels.length}コマ。${rows.length}段(rows)構成。`];
  const where = {};
  rows.forEach((r, ri) => {
    const ws = r.m.map((m) => m.x1 - m.x0);
    const sw = ws.reduce((a, b) => a + b, 0) || 1;
    const names = r.m.map((m) => (lang === "en" ? `Panel ${panels[m.i].order}` : `コマ${panels[m.i].order}`)).join(lang === "en" ? ", " : "、");
    const wp = ws.map((w) => `${Math.round((w / sw) * 100)}%`).join("・");
    const hp = Math.round(((r.y1 - r.y0) / totalH) * 100);
    layoutLines.push(lang === "en"
      ? `Row ${ri + 1}: ${r.m.length} cols, height ~${hp}%, right-to-left: ${names} (width ${wp}).`
      : `${ri + 1}段目:${r.m.length}列(columns)、高さ約${hp}%、右から${names}(幅 ${wp})。`);
    r.m.forEach((m, ci) => { where[m.i] = lang === "en" ? `Row ${ri + 1}, #${ci + 1} from right` : `${ri + 1}段目・右から${ci + 1}番目`; });
  });

  const order = panels.map((_, i) => i).sort((a, b) => (panels[a].order || 0) - (panels[b].order || 0));
  const out = [];
  if (customHeader.trim()) {
    out.push(customHeader.trim());
  } else if (lang === "en") {
    out.push("[Purpose] Japanese black-and-white manga page. <Picture 1> is the panel frame layout. Keep panel positions, sizes, and borders strictly as given. Reading order is right-to-left, top-to-bottom.");
  } else {
    out.push("【用途】日本の白黒漫画の原稿1ページ。<Picture 1>はコマ割りの枠線画像で、枠の位置・大きさ・数・枠線は変更せず、枠の内側にだけ絵を描く。枠からはみ出さない。読み順は右から左、上から下。");
  }

  const refs = refRoles.filter((r) => r && r.trim()).map((r) => r.trim());
  if (refNotes.trim()) refs.push(refNotes.trim());
  if (refs.length) out.push((lang === "en" ? "[Reference Roles]\n" : "【参照画像の役割】\n") + refs.join("\n"));
  if (characters.trim()) out.push((lang === "en" ? "[Characters]\n" : "【キャラクター】\n") + characters.trim());

  const useCharRef = meta.use_char_ref !== false;
  if (useCharRef) {
    if (lang === "en") {
      out.push("[Character Reference Lock]\nAll female characters that appear must match the appearance (face, hair, outfit, body type) of the female reference image (<Picture 2> if provided). All male characters must match the male reference (<Picture 3> if provided). Do not invent a different face or hairstyle. Keep poses and actions as specified per panel.");
    } else {
      out.push("【キャラリファレンス固定】\n登場する女性キャラクターはすべて女性参照画像（通常 <Picture 2>）の外見（顔立ち・髪型・服装・体型）に統一する。男性が登場する場合は男性参照（通常 <Picture 3>）に合わせる。参照と違う顔・髪型を作らない。ポーズや行動は各コマの指定に従う。");
    }
  }

  if (playOverall) {
    if (lang === "en") {
      const intensityNote = {
        soft: "Keep the depiction relatively restrained.",
        hard: "Depict the sexual acts and fluids explicitly and clearly.",
        normal: "Depict the sexual acts clearly with visible contact and body state.",
      }[playIntensity] || "Depict the sexual acts clearly with visible contact and body state.";
      out.push(`[Overall Play Sequence]\n${playOverall}\n${intensityNote} Each panel shows a distinct frozen moment of the continuous action. Keep character appearance consistent across all panels using the reference images.`);
    } else {
      const intensityNote = {
        soft: "描写は比較的控えめに。",
        hard: "性行為と液体を明確かつ露骨に描写する。",
        normal: "接触点・体の向き・液体の状態をはっきり描く。",
      }[playIntensity] || "接触点・体の向き・液体の状態をはっきり描く。";
      out.push(`【ページ全体のプレイ】\n${playOverall}\n${intensityNote} 各コマはその連続動作の中の明確な一瞬を描く。キャラクターの外見は参照画像に合わせて全コマで一貫させる。`);
    }
  }

  out.push((lang === "en" ? "[Layout]\n" : "【レイアウト】\n") + layoutLines.join("\n"));

  const scenes = order.map((i) => {
    const p = panels[i];
    const flags = [];
    if (p.bleed) flags.push(lang === "en" ? "bleed to page edge" : "断ち切り");
    if (p.borderless) flags.push(lang === "en" ? "borderless" : "枠線なし");
    const fStr = flags.length ? `[${flags.join("/")}] ` : "";

    const play = (p.play || "").trim();
    const scene = (p.scene || "").trim();
    let content;
    if (play && scene) content = lang === "en" ? `${play}. ${scene}` : `${play}。${scene}`;
    else if (play) content = play;
    else if (scene) content = scene;
    else if (playOverall) content = lang === "en" ? "(Continue the overall play sequence naturally)" : "(全体のプレイの流れに合わせて自然に描く)";
    else content = lang === "en" ? "(Draw naturally following the story)" : "(状況の指定なし。物語の流れに合わせて描く)";

    if (play || playOverall) {
      content += lang === "en"
        ? " Show clear body orientation, contact points, hands, and visible fluids or clothing state."
        : " 体の向き・接触点・手の位置・衣服の状態・液体があれば明確に描く。";
    }

    return lang === "en" ? `Panel ${p.order} (${where[i]}): ${fStr}${content}` : `コマ${p.order}(${where[i]}):${fStr}${content}`;
  });
  out.push((lang === "en" ? "[Panel Scenes]\n" : "【各コマの絵】\n") + scenes.join("\n"));

  const per = {};
  for (const b of bubbles) { const ow = ownerPanel(panels, b.x, b.y); (per[ow] ||= []).push(b); }
  const tlines = [];
  for (const i of order) {
    for (const b of (per[i] || [])) {
      const kind = b.kind || "speech", label = KIND_LABEL[kind] || "吹き出し";
      const pos = relPos(b, bbox(panels[i].pts));
      const who = (b.speaker || "").trim(), text = (b.text || "").trim();
      if (textMode === TEXT_MODES[0]) {
        if (!text) continue;
        let attr = kind === "sfx" ? "描き文字" : "縦書き";
        if (who && (kind === "speech" || kind === "shout" || kind === "thought")) attr += `、${who}のセリフ`;
        tlines.push(`・コマ${panels[i].order}の${label}(${attr}、コマ内の${pos}):「${text}」`);
      } else if (textMode === TEXT_MODES[1] && kind !== "sfx") {
        tlines.push(`・コマ${panels[i].order}の${label}(空欄、コマ内の${pos})`);
      }
    }
  }
  if (textMode === TEXT_MODES[0]) out.push("【文字】表示する文字は次の引用のみ。それ以外の文字は一切入れない。\n" + (tlines.join("\n") || "(なし)"));
  else if (textMode === TEXT_MODES[1]) out.push("【文字】吹き出しは描くが中身は空欄にする。文字・擬音・数字は一切入れない。吹き出しの位置:\n" + (tlines.join("\n") || "(吹き出しなし)"));
  else out.push("【文字】no text, letters or numbers in the image. 吹き出しも描かない。");
  if (style.trim()) out.push((lang === "en" ? "[Style] " : "【画風】") + style.trim());
  return out.join("\n\n");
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
      panels.push({ pts: [[x, y], [x + w, y], [x + w, y + h], [x, y + h]], scene: "", play: "", bleed: false, borderless: false });
      x += w;
    }
    y += h;
  }
  return panels;
}
export const PRESETS = {
  "3段 2-1-3 (テスト用)": () => gridPreset([{ h: 3, cols: [1, 2] }, { h: 2.4, cols: [1] }, { h: 2.6, cols: [1, 1, 1] }]),
  "4コマ縦": () => gridPreset([{ h: 1, cols: [1] }, { h: 1, cols: [1] }, { h: 1, cols: [1] }, { h: 1, cols: [1] }]),
  "2x2": () => gridPreset([{ h: 1, cols: [1, 1] }, { h: 1, cols: [1, 1] }]),
  "大ゴマ+下2コマ": () => gridPreset([{ h: 2, cols: [1] }, { h: 1, cols: [1, 1] }]),
  "斜め3段": () => {
    const m = 0.04, r = 1 - m;
    return [
      { pts: [[m, m], [r, m], [r, 0.36], [m, 0.30]], scene: "", play: "", bleed: false, borderless: false },
      { pts: [[m, 0.30], [r, 0.36], [r, 0.66], [m, 0.72]], scene: "", play: "", bleed: false, borderless: false },
      { pts: [[m, 0.72], [r, 0.66], [r, r], [m, r]], scene: "", play: "", bleed: false, borderless: false },
    ];
  },
  "1コマ": () => gridPreset([{ h: 1, cols: [1] }]),
};
export function defaultMeta() {
  return {
    style: "白黒、ペン画の線、スクリーントーン使用",
    characters: "",
    ref_notes: "",
    promptLang: "ja",
    customHeader: "",
    play_overall: "",
    play_intensity: "normal",
    use_char_ref: true,
  };
}
export function makePreset(name) {
  const f = PRESETS[name] || PRESETS["3段 2-1-3 (テスト用)"];
  const panels = f().map((p) => ({ ...p, play: p.play || "" }));
  const d = { v: 2, panels, bubbles: [], manualOrder: false, meta: defaultMeta() };
  autoOrder(d.panels);
  return d;
}
export function parseData(str) {
  try {
    const d = JSON.parse(str);
    if (d && Array.isArray(d.panels) && d.panels.length &&
        d.panels.every((p) => Array.isArray(p.pts) && p.pts.length >= 3)) {
      d.bubbles = Array.isArray(d.bubbles) ? d.bubbles : [];
      d.meta = Object.assign(defaultMeta(), d.meta || {});
      d.panels.forEach((p) => {
        p.bleed = !!p.bleed;
        p.borderless = !!p.borderless;
        if (typeof p.play !== "string") p.play = "";
        if (typeof p.scene !== "string") p.scene = "";
      });
      if (!d.panels.every((p) => Number.isInteger(p.order))) autoOrder(d.panels);
      return d;
    }
  } catch (e) { /* fallthrough */ }
  return makePreset("3段 2-1-3 (テスト用)");
}
