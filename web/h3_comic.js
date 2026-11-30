// h3_comic.js — H3 Comic のビジュアルエディタ(ComfyUIノード内に埋め込む)
import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";
import * as G from "./h3_geometry.js";

const CW = 960; // キャンバス内部解像度(幅)
const INK = "#16140f", PAPER = "#fbfaf6", SELECT = "#d9e6f7";
const KIND = {
  speech: { label: "セリフ", color: "#3b6fb6" },
  sfx: { label: "擬音", color: "#c9552b" },
  narration: { label: "ナレーション", color: "#3f8a5b" },
};

// ------------------------------------------------------------ 小物
function el(tag, props = {}, kids = []) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === "style") Object.assign(e.style, v);
    else if (k === "text") e.textContent = v;
    else if (k.startsWith("on")) e[k] = v;
    else e.setAttribute(k, v);
  }
  for (const c of kids) e.append(c);
  return e;
}
const getW = (node, name) => node.widgets?.find((w) => w.name === name);
function hideWidget(w) {
  if (!w) return;
  w.hidden = true;
  w.computeSize = () => [0, -4];
  for (const k of ["element", "inputEl"]) if (w[k]) w[k].style.display = "none";
}
function onWidgetChange(w, fn) {
  if (!w) return;
  const orig = w.callback;
  w.callback = function (...a) { const r = orig?.apply(this, a); fn(...a); return r; };
}
function btnStyle(active) {
  return {
    padding: "3px 8px", margin: "0 3px 3px 0", fontSize: "12px", cursor: "pointer", borderRadius: "4px",
    border: "1px solid " + (active ? PAPER : "#555a63"), background: active ? PAPER : "#2a2c31",
    color: active ? INK : "#d8dadf", fontFamily: "inherit",
  };
}
function path(c, pts) { c.beginPath(); pts.forEach((p, i) => (i ? c.lineTo(p[0], p[1]) : c.moveTo(p[0], p[1]))); c.closePath(); }

app.registerExtension({
  name: "H3Comic.VisualEditors",
  async nodeCreated(node) {
    const cls = node.comfyClass || node.type;
    if (cls === "H3ComicPageEditor") setupPageEditor(node);
    else if (cls === "H3CharacterRegionPicker") setupPicker(node);
  },
});

// ============================================================ Page Editor
function setupPageEditor(node) {
  const dataW = getW(node, "data_json"), sizeW = getW(node, "page_size"), gutW = getW(node, "gutter");
  hideWidget(dataW);

  let state = G.makePreset("3段 2-1-3 (テスト用)");
  let tool = "move", sel = -1, selB = -1, drag = null, hover = null, snap = true;
  let hist = [], lastCommitted = "", orderSeq = [];

  // ---- DOM
  const root = el("div", { style: { width: "100%", boxSizing: "border-box", color: "#d8dadf", fontSize: "12px", overflowY: "auto" } });
  const bar = el("div", { style: { display: "flex", flexWrap: "wrap", alignItems: "center", marginBottom: "4px" } });
  const canvas = el("canvas", { style: { display: "block", margin: "0 auto", background: PAPER, borderRadius: "3px", touchAction: "none" } });
  canvas.width = CW;
  const insp = el("div", { style: { marginTop: "6px", padding: "6px", background: "#222428", borderRadius: "4px" } });
  root.append(bar, canvas, insp);

  const TOOLS = [
    ["move", "移動"], ["splitV", "縦に分割"], ["splitH", "横に分割"], ["delete", "コマ削除"], ["order", "順番を指定"],
  ];
  const toolBtns = {};
  for (const [id, label] of TOOLS) {
    const b = el("button", { text: label, onclick: () => setTool(id) });
    toolBtns[id] = b; bar.append(b);
  }
  const snapBtn = el("button", { onclick: () => { snap = !snap; paintBar(); } });
  const undoBtn = el("button", { text: "元に戻す", onclick: () => undo() });
  const autoBtn = el("button", { text: "順番を自動", onclick: () => { state.manualOrder = false; G.autoOrder(state.panels); commit(); redraw(); renderInspector(); } });
  const presetSel = el("select", { style: { fontSize: "12px", background: "#2a2c31", color: "#d8dadf", border: "1px solid #555a63", borderRadius: "4px", marginBottom: "3px" } },
    [el("option", { text: "プリセット…", value: "" }), ...Object.keys(G.PRESETS).map((k) => el("option", { text: k, value: k }))]);
  presetSel.onchange = () => {
    if (!presetSel.value) return;
    const keep = state.bubbles;
    state = G.makePreset(presetSel.value); state.bubbles = keep; sel = -1; selB = -1;
    presetSel.value = ""; commit(); redraw(); renderInspector();
  };
  bar.append(snapBtn, undoBtn, autoBtn, presetSel);

  function paintBar() {
    for (const [id] of TOOLS) Object.assign(toolBtns[id].style, btnStyle(tool === id));
    snapBtn.textContent = "吸着 " + (snap ? "ON" : "OFF");
    Object.assign(snapBtn.style, btnStyle(snap));
    Object.assign(undoBtn.style, btnStyle(false)); Object.assign(autoBtn.style, btnStyle(false));
  }
  function setTool(t) { tool = t; orderSeq = []; hover = null; canvas.style.cursor = t === "move" ? "default" : "crosshair"; paintBar(); redraw(); }

  // ---- 状態の保存(履歴は「確定」時のみ)
  const snapJSON = () => JSON.stringify(state);
  function silentSave() { dataW.value = snapJSON(); }
  function commit() {
    const s = snapJSON();
    if (s !== lastCommitted) { hist.push(lastCommitted); if (hist.length > 40) hist.shift(); lastCommitted = s; }
    dataW.value = s;
  }
  function undo() {
    if (!hist.length) return;
    const s = hist.pop(); lastCommitted = s; dataW.value = s;
    state = G.parseData(s); sel = -1; selB = -1; redraw(); renderInspector();
  }
  function load() {
    state = G.parseData(dataW.value || "");
    lastCommitted = dataW.value || "";
    if (!dataW.value) { commit(); }
    if (sel >= state.panels.length) sel = -1;
    redraw(); renderInspector();
  }

  // ---- 描画
  const ratio = () => G.pageRatio(sizeW?.value);
  function layoutCanvas() {
    const r = ratio(), H = Math.round(CW * r);
    if (canvas.height !== H) canvas.height = H;
    const avail = Math.max(220, (root.clientWidth || 520) - 8);
    const w = Math.min(avail, 560 / r);
    canvas.style.width = w + "px"; canvas.style.height = w * r + "px";
  }
  function redraw() {
    layoutCanvas();
    const H = canvas.height, c = canvas.getContext("2d");
    c.clearRect(0, 0, CW, H); c.fillStyle = PAPER; c.fillRect(0, 0, CW, H);
    const g = ((+gutW?.value || 0.014) * CW) / 2, big = Math.min(CW, H) * 0.12;
    state.panels.forEach((p, i) => {
      const ins = G.inset(p.pts.map((q) => [q[0] * CW, q[1] * H]), g);
      path(c, ins);
      c.fillStyle = i === sel ? SELECT : "#ffffff"; c.fill();
      c.lineWidth = i === sel ? 5 : 3.5; c.strokeStyle = INK; c.lineJoin = "round"; c.stroke();
      const ct = G.centroid(ins);
      c.textAlign = "center"; c.textBaseline = "middle";
      c.fillStyle = "rgba(22,20,15,.16)"; c.font = `bold ${big}px sans-serif`;
      c.fillText(p.order || "?", ct[0], ct[1]);
      if (p.scene) {
        c.fillStyle = "rgba(22,20,15,.7)"; c.font = "22px sans-serif";
        c.fillText(p.scene.slice(0, 14) + (p.scene.length > 14 ? "…" : ""), ct[0], ct[1] + big * 0.75);
      }
    });
    if (tool === "move") {
      for (const p of state.panels) for (const q of p.pts) {
        c.beginPath(); c.arc(q[0] * CW, q[1] * H, 6, 0, 7); c.fillStyle = "#e0385a"; c.fill();
      }
    }
    if (hover && (tool === "splitV" || tool === "splitH")) {
      const bb = G.bbox(state.panels[hover.panel].pts);
      c.save(); c.setLineDash([14, 9]); c.lineWidth = 3; c.strokeStyle = "#e0385a"; c.beginPath();
      if (tool === "splitV") { c.moveTo(hover.v * CW, bb[1] * H); c.lineTo(hover.v * CW, bb[3] * H); }
      else { c.moveTo(bb[0] * CW, hover.v * H); c.lineTo(bb[2] * CW, hover.v * H); }
      c.stroke(); c.restore();
    }
    state.bubbles.forEach((b, i) => {
      const k = KIND[b.kind] || KIND.speech, x = b.x * CW, y = b.y * H;
      c.beginPath(); c.ellipse(x, y, 72, 54, 0, 0, 7);
      c.fillStyle = "rgba(255,255,255,.92)"; c.fill();
      c.lineWidth = i === selB ? 6 : 3; c.strokeStyle = k.color; c.stroke();
      c.fillStyle = k.color; c.font = "bold 22px sans-serif"; c.textAlign = "center"; c.textBaseline = "middle";
      const t = (b.text || k.label).slice(0, 7);
      c.fillText(t, x, y);
    });
    if (tool === "order") {
      c.fillStyle = "rgba(22,20,15,.8)"; c.font = "bold 26px sans-serif"; c.textAlign = "left";
      c.fillText(`読む順にコマをクリック (${orderSeq.length}/${state.panels.length})`, 20, 34);
    }
  }

  // ---- ポインタ操作
  const norm = (e) => { const r = canvas.getBoundingClientRect(); return [(e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height]; };
  const toPx = (n) => [n[0] * CW, n[1] * canvas.height];
  const sn = (v) => (snap ? Math.round(v / 0.01) * 0.01 : v);
  function hitBubble(P) {
    for (let i = state.bubbles.length - 1; i >= 0; i--) {
      const b = state.bubbles[i], dx = (P[0] - b.x * CW) / 72, dy = (P[1] - b.y * canvas.height) / 54;
      if (dx * dx + dy * dy <= 1) return i;
    }
    return -1;
  }
  function hitVertex(P) {
    let best = null, bd = 16;
    for (const p of state.panels) for (const q of p.pts) {
      const d = G.dist(P, toPx(q)); if (d < bd) { bd = d; best = q; }
    }
    return best;
  }
  function hitEdge(P) {
    let best = null, bd = 10;
    for (const p of state.panels) for (let j = 0; j < p.pts.length; j++) {
      const a = p.pts[j], b = p.pts[(j + 1) % p.pts.length];
      const d = G.distToSeg(P, toPx(a), toPx(b)); if (d < bd) { bd = d; best = [a, b]; }
    }
    return best;
  }

  canvas.onpointerdown = (e) => {
    e.preventDefault(); e.stopPropagation();
    canvas.setPointerCapture(e.pointerId);
    const n = norm(e), P = toPx(n);
    if (tool === "move") {
      const bi = hitBubble(P);
      if (bi >= 0) {
        selB = bi;
        sel = G.hitPanel(state.panels, [state.bubbles[bi].x, state.bubbles[bi].y]);
        drag = { type: "bubble", i: bi, off: [state.bubbles[bi].x - n[0], state.bubbles[bi].y - n[1]] };
        renderInspector(); redraw(); return;
      }
      const v = hitVertex(P);
      if (v) {
        const group = G.groupAt(state, v);
        drag = { type: "vertex", start: n, group, init: group.map(([pi, vi]) => [...state.panels[pi].pts[vi]]), free: [true, true] };
        return;
      }
      const ed = hitEdge(P);
      if (ed) {
        const group = G.collinearChain(state, ed[0], ed[1]);
        const horiz = Math.abs(ed[0][1] - ed[1][1]) < 1e-3, vert = Math.abs(ed[0][0] - ed[1][0]) < 1e-3;
        // 水平な辺は縦方向だけ、垂直な辺は横方向だけ動かす(斜めの辺は自由)
        const free = horiz ? [false, true] : vert ? [true, false] : [true, true];
        drag = { type: "vertex", start: n, group, init: group.map(([pi, vi]) => [...state.panels[pi].pts[vi]]), free };
        return;
      }
      sel = G.hitPanel(state.panels, n); selB = -1; renderInspector(); redraw();
    } else if (tool === "splitV" || tool === "splitH") {
      const pi = G.hitPanel(state.panels, n);
      if (pi < 0) return;
      const ok = G.splitPanel(state, pi, tool === "splitV" ? 0 : 1, sn(tool === "splitV" ? n[0] : n[1]));
      if (ok) { sel = pi; commit(); }
      hover = null; redraw(); renderInspector();
    } else if (tool === "delete") {
      const pi = G.hitPanel(state.panels, n);
      if (pi >= 0 && G.removePanel(state, pi)) { sel = -1; commit(); redraw(); renderInspector(); }
    } else if (tool === "order") {
      const pi = G.hitPanel(state.panels, n);
      if (pi < 0 || orderSeq.includes(pi)) return;
      if (orderSeq.length === 0) state.panels.forEach((p) => (p.order = 0));
      orderSeq.push(pi); state.panels[pi].order = orderSeq.length;
      if (orderSeq.length === state.panels.length) { state.manualOrder = true; commit(); setTool("move"); renderInspector(); }
      else redraw();
    }
  };
  canvas.onpointermove = (e) => {
    const n = norm(e);
    if (drag) {
      if (drag.type === "bubble") {
        const b = state.bubbles[drag.i];
        b.x = G.clamp01(n[0] + drag.off[0]); b.y = G.clamp01(n[1] + drag.off[1]);
      } else {
        const d = [n[0] - drag.start[0], n[1] - drag.start[1]];
        drag.group.forEach(([pi, vi], k) => {
          const q = drag.init[k];
          const nx = drag.free[0] ? G.clamp01(sn(q[0] + d[0])) : q[0];
          const ny = drag.free[1] ? G.clamp01(sn(q[1] + d[1])) : q[1];
          state.panels[pi].pts[vi] = [nx, ny];
        });
      }
      redraw(); return;
    }
    if (tool === "splitV" || tool === "splitH") {
      const pi = G.hitPanel(state.panels, n);
      hover = pi < 0 ? null : { panel: pi, v: sn(tool === "splitV" ? n[0] : n[1]) };
      redraw();
    } else if (tool === "move") {
      const P = toPx(n);
      canvas.style.cursor = hitBubble(P) >= 0 ? "grab" : hitVertex(P) ? "move" : hitEdge(P) ? "grab" : "default";
    }
  };
  canvas.onpointerup = () => {
    if (!drag) return;
    if (drag.type === "bubble") { sel = G.hitPanel(state.panels, [state.bubbles[drag.i].x, state.bubbles[drag.i].y]); }
    else if (!state.manualOrder) G.autoOrder(state.panels);
    drag = null; commit(); redraw(); renderInspector();
  };
  canvas.onpointerleave = () => { if (!drag) { hover = null; redraw(); } };

  // ---- インスペクタ(選択中コマの状況・セリフ)
  function field(extra) {
    return Object.assign({ boxSizing: "border-box", background: "#17181b", color: "#e6e7ea", border: "1px solid #3d4046", borderRadius: "3px", fontSize: "12px", fontFamily: "inherit" }, extra);
  }
  function renderInspector() {
    insp.replaceChildren();
    if (sel < 0 || !state.panels[sel]) {
      insp.append(el("div", { text: "コマをクリックすると、状況やセリフを編集できます。", style: { opacity: ".7" } }));
      return;
    }
    const p = state.panels[sel];
    insp.append(el("div", { text: `コマ${p.order}`, style: { fontWeight: "bold", marginBottom: "4px" } }));
    const ta = el("textarea", { rows: "3", placeholder: "このコマの絵(状況・構図・表情)", style: field({ width: "100%", resize: "vertical" }) });
    ta.value = p.scene || "";
    ta.oninput = () => { p.scene = ta.value; silentSave(); redraw(); };
    ta.onchange = () => commit();
    ta.onpointerdown = ta.onkeydown = (e) => e.stopPropagation();
    insp.append(ta);

    const mine = state.bubbles.map((b, i) => [b, i]).filter(([b]) => G.hitPanel(state.panels, [b.x, b.y]) === sel);
    for (const [b, bi] of mine) {
      const row = el("div", { style: { display: "flex", gap: "4px", marginTop: "4px", alignItems: "center" } });
      const kindSel = el("select", { style: field({ width: "92px" }) }, Object.entries(KIND).map(([k, v]) => el("option", { text: v.label, value: k })));
      kindSel.value = b.kind || "speech";
      kindSel.onchange = () => { b.kind = kindSel.value; commit(); redraw(); };
      const who = el("input", { type: "text", placeholder: "話者", style: field({ width: "64px" }) }); who.value = b.speaker || "";
      who.oninput = () => { b.speaker = who.value; silentSave(); }; who.onchange = () => commit();
      const tx = el("input", { type: "text", placeholder: "テキスト", style: field({ flex: "1", minWidth: "0" }) }); tx.value = b.text || "";
      tx.oninput = () => { b.text = tx.value; silentSave(); redraw(); }; tx.onchange = () => commit();
      for (const inp of [who, tx]) inp.onkeydown = inp.onpointerdown = (e) => e.stopPropagation();
      const del = el("button", { text: "×", style: btnStyle(false), onclick: () => { state.bubbles.splice(bi, 1); selB = -1; commit(); redraw(); renderInspector(); } });
      row.append(kindSel, who, tx, del);
      row.onmouseenter = () => { selB = bi; redraw(); };
      insp.append(row);
    }
    const add = el("div", { style: { marginTop: "6px" } });
    for (const [k, v] of Object.entries(KIND)) {
      add.append(el("button", { text: "＋" + v.label, style: btnStyle(false), onclick: () => addBubble(k) }));
    }
    insp.append(add);
  }
  function addBubble(kind) {
    const bb = G.bbox(state.panels[sel].pts), w = bb[2] - bb[0], h = bb[3] - bb[1];
    const n = state.bubbles.filter((b) => G.hitPanel(state.panels, [b.x, b.y]) === sel).length;
    state.bubbles.push({ kind, speaker: "", text: "", x: G.clamp01(bb[2] - w * (0.25 + 0.18 * (n % 3))), y: G.clamp01(bb[1] + h * (0.22 + 0.2 * (n % 3))) });
    selB = state.bubbles.length - 1; commit(); redraw(); renderInspector();
  }

  // ---- ウィジェット登録
  const domW = node.addDOMWidget("h3_page_editor", "h3editor", root, { serialize: false, hideOnZoom: false });
  domW.computeSize = (w) => {
    const r = ratio(), cw = Math.min(w - 16, 560 / r);
    return [w, Math.round(cw * r) + 300];
  };
  const idx = node.widgets.indexOf(domW);
  if (idx > 0) { node.widgets.splice(idx, 1); node.widgets.unshift(domW); }
  onWidgetChange(sizeW, redraw); onWidgetChange(gutW, redraw);
  const prevCfg = node.onConfigure;
  node.onConfigure = function (...a) { const r = prevCfg?.apply(this, a); load(); return r; };
  new ResizeObserver(() => redraw()).observe(root);
  node.setSize([Math.max(node.size?.[0] || 0, 620), Math.max(node.size?.[1] || 0, 1000)]);
  paintBar(); setTool("move"); load();
}

// ============================================================ Character Region Picker
function setupPicker(node) {
  const imgW = getW(node, "image"), cropW = getW(node, "crop_json");
  hideWidget(cropW);
  let img = null, rect = null, drag = null;

  const root = el("div", { style: { width: "100%", boxSizing: "border-box", color: "#d8dadf", fontSize: "12px" } });
  const canvas = el("canvas", { style: { display: "block", margin: "0 auto", background: "#222428", borderRadius: "3px", touchAction: "none", cursor: "crosshair" } });
  const info = el("div", { style: { marginTop: "4px", opacity: ".8" } });
  const bar = el("div", { style: { marginBottom: "4px" } }, [
    el("button", { text: "全体を選択", style: btnStyle(false), onclick: () => { rect = { x: 0, y: 0, w: 1, h: 1 }; save(); draw(); } }),
    el("button", { text: "選択を解除", style: btnStyle(false), onclick: () => { rect = null; save(); draw(); } }),
  ]);
  root.append(bar, canvas, info);

  function save() { cropW.value = rect ? JSON.stringify({ x: +rect.x.toFixed(4), y: +rect.y.toFixed(4), w: +rect.w.toFixed(4), h: +rect.h.toFixed(4) }) : ""; }
  function loadRect() {
    try { const r = JSON.parse(cropW.value); rect = r && r.w > 0 && r.h > 0 ? r : null; } catch { rect = null; }
  }
  function loadImg() {
    const v = imgW?.value; if (!v) return;
    const i = v.lastIndexOf("/"), sub = i >= 0 ? v.slice(0, i) : "", name = i >= 0 ? v.slice(i + 1) : v;
    const im = new Image();
    im.onload = () => { img = im; draw(); };
    im.src = api.apiURL(`/view?filename=${encodeURIComponent(name)}&type=input&subfolder=${encodeURIComponent(sub)}&r=${Date.now()}`);
  }
  function draw() {
    const avail = Math.max(220, (root.clientWidth || 480) - 8);
    if (!img) { canvas.width = 480; canvas.height = 240; const c = canvas.getContext("2d"); c.fillStyle = "#222428"; c.fillRect(0, 0, 480, 240); c.fillStyle = "#888"; c.font = "16px sans-serif"; c.textAlign = "center"; c.fillText("画像を選択してください", 240, 120); return; }
    const s = Math.min(1, 900 / Math.max(img.naturalWidth, img.naturalHeight));
    const cw = Math.round(img.naturalWidth * s), ch = Math.round(img.naturalHeight * s);
    canvas.width = cw; canvas.height = ch;
    const dispW = Math.min(avail, 520, (480 * cw) / ch);
    canvas.style.width = dispW + "px"; canvas.style.height = (dispW * ch) / cw + "px";
    const c = canvas.getContext("2d");
    c.drawImage(img, 0, 0, cw, ch);
    if (rect) {
      const x = rect.x * cw, y = rect.y * ch, w = rect.w * cw, h = rect.h * ch;
      c.fillStyle = "rgba(0,0,0,.55)"; c.beginPath(); c.rect(0, 0, cw, ch); c.rect(x, y, w, h); c.fill("evenodd");
      c.lineWidth = Math.max(2, cw / 300); c.strokeStyle = "#ffd24a"; c.strokeRect(x, y, w, h);
      c.fillStyle = "#ffd24a";
      for (const [px, py] of [[x, y], [x + w, y], [x, y + h], [x + w, y + h]]) c.fillRect(px - 6, py - 6, 12, 12);
      info.textContent = `選択: ${Math.round(rect.w * img.naturalWidth)}×${Math.round(rect.h * img.naturalHeight)}px (元画像 ${img.naturalWidth}×${img.naturalHeight})`;
    } else info.textContent = "ドラッグで人物の領域を指定(未指定なら画像全体)";
  }
  const norm = (e) => { const r = canvas.getBoundingClientRect(); return [G.clamp01((e.clientX - r.left) / r.width), G.clamp01((e.clientY - r.top) / r.height)]; };
  canvas.onpointerdown = (e) => {
    e.preventDefault(); e.stopPropagation(); if (!img) return;
    canvas.setPointerCapture(e.pointerId);
    const n = norm(e), r = canvas.getBoundingClientRect(), tol = 14 / r.width;
    if (rect) {
      const corners = [[rect.x, rect.y], [rect.x + rect.w, rect.y], [rect.x, rect.y + rect.h], [rect.x + rect.w, rect.y + rect.h]];
      const ci = corners.findIndex((c) => Math.hypot(c[0] - n[0], c[1] - n[1]) < tol * 1.2);
      if (ci >= 0) { drag = { type: "new", a: corners[3 - ci] }; return; }
      if (n[0] > rect.x && n[0] < rect.x + rect.w && n[1] > rect.y && n[1] < rect.y + rect.h) { drag = { type: "move", off: [n[0] - rect.x, n[1] - rect.y] }; return; }
    }
    drag = { type: "new", a: n }; rect = { x: n[0], y: n[1], w: 0, h: 0 };
  };
  canvas.onpointermove = (e) => {
    if (!drag) return; const n = norm(e);
    if (drag.type === "new") rect = { x: Math.min(drag.a[0], n[0]), y: Math.min(drag.a[1], n[1]), w: Math.abs(n[0] - drag.a[0]), h: Math.abs(n[1] - drag.a[1]) };
    else rect = { ...rect, x: Math.min(1 - rect.w, Math.max(0, n[0] - drag.off[0])), y: Math.min(1 - rect.h, Math.max(0, n[1] - drag.off[1])) };
    draw();
  };
  canvas.onpointerup = () => { if (!drag) return; drag = null; if (rect && (rect.w < 0.01 || rect.h < 0.01)) rect = null; save(); draw(); };

  const domW = node.addDOMWidget("h3_region_picker", "h3picker", root, { serialize: false, hideOnZoom: false });
  domW.computeSize = (w) => [w, 460];
  const i0 = node.widgets.indexOf(domW);
  if (i0 > 0) { node.widgets.splice(i0, 1); node.widgets.unshift(domW); }
  onWidgetChange(imgW, () => { rect = null; save(); loadImg(); });
  const prevCfg = node.onConfigure;
  node.onConfigure = function (...a) { const r = prevCfg?.apply(this, a); loadRect(); loadImg(); return r; };
  node.setSize([Math.max(node.size?.[0] || 0, 460), Math.max(node.size?.[1] || 0, 720)]);
  draw(); setTimeout(() => { loadRect(); loadImg(); }, 0);
}
