// h3_comic.js — H3 Comic v2 ビジュアルエディタ (実機ComfyUIレイアウト安定化 + 全機能実装)
import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";
import * as G from "./h3_geometry.js";

const CW = 960;
const INK = "#16140f", PAPER = "#fbfaf6", SELECT = "#d9e6f7";
const KIND = {
  speech: { label: "セリフ", color: "#3b6fb6" },
  thought: { label: "心の声", color: "#6d59a8" },
  shout: { label: "叫び", color: "#d43f3a" },
  sfx: { label: "擬音", color: "#c9552b" },
  narration: { label: "ナレーション", color: "#3f8a5b" },
};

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

// 実機ComfyUIの描画ループで復活しない強力な非表示処理
function hideWidget(w) {
  if (!w) return;
  w.origType = w.type;
  w.type = "hidden";
  w.hidden = true;
  w.computeSize = () => [0, -4];
  w.draw = () => {};
  for (const k of ["element", "inputEl"]) {
    if (w[k]) {
      w[k].style.display = "none";
      w[k].style.height = "0px";
      w[k].style.overflow = "hidden";
    }
  }
}

function onWidgetChange(w, fn) {
  if (!w) return;
  const orig = w.callback;
  w.callback = function (...a) { const r = orig?.apply(this, a); fn(...a); return r; };
}

function btnStyle(active, accent = false) {
  return {
    padding: "3px 8px", margin: "0 3px 3px 0", fontSize: "11.5px", cursor: "pointer", borderRadius: "5px",
    border: "1px solid " + (accent ? "#4f86f7" : active ? PAPER : "#505561"),
    background: accent ? "#2d55a6" : active ? PAPER : "#282b33",
    color: accent ? "#fff" : active ? INK : "#dce0e8", fontFamily: "inherit",
    whiteSpace: "nowrap",
  };
}

function fieldStyle(extra = {}) {
  return Object.assign({
    boxSizing: "border-box", background: "#15171c", color: "#e6e8ee",
    border: "1px solid #3c404d", borderRadius: "4px", fontSize: "12px",
    fontFamily: "inherit", padding: "4px 6px",
  }, extra);
}

function path(c, pts) {
  c.beginPath();
  pts.forEach((p, i) => (i ? c.lineTo(p[0], p[1]) : c.moveTo(p[0], p[1])));
  c.closePath();
}

// 吹き出し形状のプレビュー描画 (通常・雲形・トゲ・四角 + しっぽ)
function drawBubbleShape(c, b, x, y, rx, ry, H, selected) {
  const k = KIND[b.kind] || KIND.speech;
  c.save();
  c.fillStyle = "rgba(255,255,255,0.93)";
  c.strokeStyle = k.color;
  c.lineWidth = selected ? 6 : 3;

  // しっぽ描画 (通常・叫び)
  if (b.tail && (b.kind === "speech" || b.kind === "shout")) {
    const tx = b.tail[0] * CW, ty = b.tail[1] * H;
    const ang = Math.atan2(ty - y, tx - x);
    const px = -Math.sin(ang) * 14, py = Math.cos(ang) * 14;
    c.beginPath();
    c.moveTo(x + px, y + py);
    c.lineTo(tx, ty);
    c.lineTo(x - px, y - py);
    c.closePath();
    c.fill();
    c.stroke();
  }

  c.beginPath();
  if (b.kind === "narration") {
    c.rect(x - rx, y - ry, rx * 2, ry * 2);
  } else if (b.kind === "shout") {
    const spikes = 16;
    for (let i = 0; i < spikes * 2; i++) {
      const a = (i * Math.PI) / spikes;
      const mult = i % 2 === 0 ? 1.18 : 0.88;
      const px = x + Math.cos(a) * rx * mult, py = y + Math.sin(a) * ry * mult;
      i === 0 ? c.moveTo(px, py) : c.lineTo(px, py);
    }
    c.closePath();
  } else if (b.kind === "thought") {
    c.setLineDash([8, 6]);
    c.ellipse(x, y, rx, ry, 0, 0, Math.PI * 2);
  } else {
    c.ellipse(x, y, rx, ry, 0, 0, Math.PI * 2);
  }
  c.fill();
  c.stroke();
  c.setLineDash([]);

  // しっぽ先端ハンドル
  if (b.tail && (b.kind === "speech" || b.kind === "shout")) {
    const tx = b.tail[0] * CW, ty = b.tail[1] * H;
    c.beginPath();
    c.arc(tx, ty, 7, 0, Math.PI * 2);
    c.fillStyle = k.color;
    c.fill();
    c.strokeStyle = "#fff";
    c.lineWidth = 2;
    c.stroke();
  }

  c.fillStyle = k.color;
  c.font = `bold ${Math.max(16, Math.round(21 * (b.scale || 1)))}px sans-serif`;
  c.textAlign = "center";
  c.textBaseline = "middle";
  const t = (b.text || k.label).replace(/\n/g, " ").slice(0, 8);
  c.fillText(t, x, y);
  c.restore();
}

app.registerExtension({
  name: "H3Comic.VisualEditors",
  async nodeCreated(node) {
    const cls = node.comfyClass || node.type;
    if (cls === "H3ComicPageEditor") setupPageEditor(node);
    else if (cls === "H3CharacterRegionPicker") setupPicker(node);
  },
});

// ============================================================ Page Editor v2
function setupPageEditor(node) {
  const dataW = getW(node, "data_json");
  const sizeW = getW(node, "page_size");
  const gutXW = getW(node, "gutter_x") || getW(node, "gutter");
  const gutYW = getW(node, "gutter_y") || gutXW;
  const textModeW = getW(node, "text_mode");
  hideWidget(dataW);

  let state = G.makePreset("3段 2-1-3 (テスト用)");
  let activeTab = "layout"; // layout | script | meta | prompt
  let tool = "move"; // move | splitV | splitH | splitFree | merge | delete | order
  let sel = -1, selB = -1, mergeFirst = -1;
  let drag = null, hover = null, freeLine = null, snap = true;
  let hist = [], redoStack = [], lastCommitted = "", orderSeq = [];
  let bgImg = null, bgAlpha = 0.35;
  let modalWrap = null;

  // ---- ルートDOM (height: 100% + flex column で実機ComfyUIの枠内に完全に収める)
  const root = el("div", {
    tabindex: "0",
    style: {
      width: "100%", height: "100%", display: "flex", flexDirection: "column",
      boxSizing: "border-box", color: "#dce0e8", fontSize: "12px",
      overflow: "hidden", outline: "none", background: "#1a1c22", borderRadius: "6px", padding: "6px",
    },
  });

  // 上部タブバー
  const tabBar = el("div", { style: { display: "flex", gap: "4px", marginBottom: "6px", borderBottom: "1px solid #323642", paddingBottom: "4px", flexShrink: "0", flexWrap: "wrap" } });
  const TABS = [
    ["layout", "コマ割り"],
    ["script", "一覧/脚本"],
    ["meta", "キャラ・画風"],
    ["prompt", "プロンプト"],
  ];
  const tabBtns = {};
  for (const [id, label] of TABS) {
    const b = el("button", { text: label, onclick: () => setTab(id) });
    tabBtns[id] = b;
    tabBar.append(b);
  }
  const modalBtn = el("button", { text: "拡大編集", style: Object.assign(btnStyle(false, true), { marginLeft: "auto" }), onclick: () => toggleModal() });
  tabBar.append(modalBtn);

  // タブごとのコンテンツ領域 (ここだけスクロールさせる)
  const body = el("div", { style: { flex: "1", minHeight: "0", overflowY: "auto", overflowX: "hidden", display: "flex", flexDirection: "column" } });
  root.append(tabBar, body);

  // ---- タブ1: コマ割りビュー
  const layoutPane = el("div", { style: { display: "flex", flexDirection: "column", gap: "6px", flex: "1" } });
  const bar = el("div", { style: { display: "flex", flexWrap: "wrap", alignItems: "center" } });
  const workspace = el("div", { style: { display: "flex", flexDirection: "column", gap: "6px", flex: "1" } });
  const canvasBox = el("div", { style: { display: "flex", justifyContent: "center", alignItems: "flex-start" } });
  const canvas = el("canvas", { style: { display: "block", background: PAPER, borderRadius: "4px", touchAction: "none", maxWidth: "100%" } });
  canvas.width = CW;
  canvasBox.append(canvas);
  const insp = el("div", { style: { padding: "8px", background: "#22252e", borderRadius: "6px", border: "1px solid #323642" } });
  workspace.append(canvasBox, insp);
  layoutPane.append(bar, workspace);

  // ツールバーボタン
  const TOOLS = [
    ["move", "移動"], ["splitV", "縦分割"], ["splitH", "横分割"], ["splitFree", "斜め分割"],
    ["merge", "結合"], ["delete", "削除"], ["order", "順番指定"],
  ];
  const toolBtns = {};
  for (const [id, label] of TOOLS) {
    const b = el("button", { text: label, onclick: () => setTool(id) });
    toolBtns[id] = b; bar.append(b);
  }
  const snapBtn = el("button", { onclick: () => { snap = !snap; paintBar(); } });
  const undoBtn = el("button", { text: "戻す", title: "Ctrl+Z", onclick: () => undo() });
  const redoBtn = el("button", { text: "やり直し", title: "Ctrl+Y", onclick: () => redo() });
  const autoBtn = el("button", { text: "自動順", onclick: () => { state.manualOrder = false; G.autoOrder(state.panels); commit(); redraw(); renderInspector(); } });

  const presetSel = el("select", { style: fieldStyle({ marginRight: "3px", marginBottom: "3px", padding: "2px 4px" }) },
    [el("option", { text: "プリセット…", value: "" }), ...Object.keys(G.PRESETS).map((k) => el("option", { text: k, value: k }))]);
  presetSel.onchange = () => {
    if (!presetSel.value) return;
    const keepB = state.bubbles, keepM = state.meta;
    state = G.makePreset(presetSel.value);
    state.bubbles = keepB; state.meta = keepM;
    sel = -1; selB = -1; presetSel.value = "";
    commit(); redraw(); renderInspector();
  };

  // 下絵オーバーレイ読込 & JSON保存/読込
  const bgFile = el("input", { type: "file", accept: "image/*", style: { display: "none" } });
  bgFile.onchange = () => {
    const f = bgFile.files?.[0]; if (!f) return;
    const im = new Image();
    im.onload = () => { bgImg = im; redraw(); };
    im.src = URL.createObjectURL(f);
  };
  const bgBtn = el("button", { text: "下絵", title: "生成画像や下絵を背景に透過表示", style: btnStyle(false), onclick: () => bgFile.click() });
  const bgAlphaInp = el("input", { type: "range", min: "0", max: "0.9", step: "0.05", value: String(bgAlpha), title: "下絵の透過度", style: { width: "48px", marginRight: "4px" } });
  bgAlphaInp.oninput = () => { bgAlpha = parseFloat(bgAlphaInp.value); redraw(); };

  const exportBtn = el("button", { text: "JSON保存", style: btnStyle(false), onclick: () => {
    const blob = new Blob([JSON.stringify(state, null, 2)], { type: "application/json" });
    const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = "h3_comic_template.json"; a.click();
  }});
  const importFile = el("input", { type: "file", accept: ".json,application/json", style: { display: "none" } });
  importFile.onchange = async () => {
    const f = importFile.files?.[0]; if (!f) return;
    const txt = await f.text();
    state = G.parseData(txt); sel = -1; selB = -1; commit(); redraw(); renderActiveTab();
  };
  const importBtn = el("button", { text: "JSON読込", style: btnStyle(false), onclick: () => importFile.click() });

  bar.append(snapBtn, undoBtn, redoBtn, autoBtn, presetSel, bgBtn, bgAlphaInp, exportBtn, importBtn, bgFile, importFile);

  // ---- タブ2: 一覧 / 脚本インポート
  const scriptPane = el("div", { style: { display: "flex", flexDirection: "column", gap: "8px" } });
  // ---- タブ3: キャラ・画風・カスタムテンプレート
  const metaPane = el("div", { style: { display: "flex", flexDirection: "column", gap: "8px" } });
  // ---- タブ4: プロンプト確認
  const promptPane = el("div", { style: { display: "flex", flexDirection: "column", gap: "8px" } });

  function paintBar() {
    for (const [id] of TABS) Object.assign(tabBtns[id].style, btnStyle(activeTab === id));
    for (const [id] of TOOLS) Object.assign(toolBtns[id].style, btnStyle(tool === id));
    snapBtn.textContent = "吸着 " + (snap ? "ON" : "OFF");
    Object.assign(snapBtn.style, btnStyle(snap));
    Object.assign(undoBtn.style, btnStyle(false));
    Object.assign(redoBtn.style, btnStyle(false));
    Object.assign(autoBtn.style, btnStyle(false));
    modalBtn.textContent = modalWrap ? "通常に戻す" : "拡大編集";
  }

  function setTool(t) {
    tool = t; orderSeq = []; hover = null; freeLine = null; mergeFirst = -1;
    canvas.style.cursor = t === "move" ? "default" : "crosshair";
    paintBar(); redraw();
  }

  function setTab(t) {
    activeTab = t;
    paintBar();
    renderActiveTab();
  }

  function renderActiveTab() {
    body.replaceChildren();
    if (activeTab === "layout") {
      body.append(layoutPane);
      redraw();
      renderInspector();
    } else if (activeTab === "script") {
      renderScriptPane();
      body.append(scriptPane);
    } else if (activeTab === "meta") {
      renderMetaPane();
      body.append(metaPane);
    } else if (activeTab === "prompt") {
      renderPromptPane();
      body.append(promptPane);
    }
  }

  // ---- モーダル拡大編集
  let origParent = null;
  function toggleModal() {
    if (modalWrap) {
      if (origParent) origParent.append(root);
      modalWrap.remove();
      modalWrap = null;
      root.style.width = "100%";
      root.style.height = "100%";
      workspace.style.flexDirection = "column";
      workspace.style.alignItems = "stretch";
      workspace.style.flex = "1";
      canvasBox.style.flex = "";
      insp.style.width = "auto";
      insp.style.maxHeight = "";
      insp.style.overflowY = "";
      paintBar();
      requestAnimationFrame(() => { layoutCanvas(); redraw(); });
      return;
    }
    origParent = root.parentElement;
    modalWrap = el("div", {
      style: {
        position: "fixed", inset: "0", zIndex: "99999",
        background: "rgba(10,12,18,0.82)", backdropFilter: "blur(4px)",
        display: "flex", alignItems: "center", justifyContent: "center", padding: "20px",
      },
    });
    const dialog = el("div", {
      style: {
        width: "min(1280px, 96vw)", height: "min(900px, 92vh)",
        background: "#1a1c22", border: "1px solid #454b5c", borderRadius: "12px",
        boxShadow: "0 24px 64px rgba(0,0,0,0.7)", overflow: "hidden", display: "flex", flexDirection: "column",
      },
    });
    root.style.width = "100%";
    root.style.height = "100%";
    root.style.maxHeight = "100%";
    dialog.append(root);
    modalWrap.append(dialog);
    document.body.append(modalWrap);
    workspace.style.flexDirection = "row";
    workspace.style.alignItems = "stretch";
    workspace.style.flex = "1";
    workspace.style.minHeight = "0";
    canvasBox.style.flex = "1";
    canvasBox.style.minWidth = "0";
    canvasBox.style.alignItems = "center";
    canvasBox.style.justifyContent = "center";
    insp.style.width = "360px";
    insp.style.flexShrink = "0";
    insp.style.maxHeight = "100%";
    insp.style.overflowY = "auto";
    paintBar();
    requestAnimationFrame(() => { layoutCanvas(); redraw(); });
  }

  // ---- 状態保存 & Undo / Redo
  const snapJSON = () => JSON.stringify(state);
  function silentSave() { if (dataW) dataW.value = snapJSON(); }
  function commit() {
    const s = snapJSON();
    if (s !== lastCommitted) {
      if (lastCommitted) hist.push(lastCommitted);
      if (hist.length > 50) hist.shift();
      redoStack = [];
      lastCommitted = s;
    }
    if (dataW) dataW.value = s;
  }
  function undo() {
    if (!hist.length) return;
    redoStack.push(lastCommitted);
    const s = hist.pop();
    lastCommitted = s;
    if (dataW) dataW.value = s;
    state = G.parseData(s);
    sel = -1; selB = -1;
    renderActiveTab();
  }
  function redo() {
    if (!redoStack.length) return;
    hist.push(lastCommitted);
    const s = redoStack.pop();
    lastCommitted = s;
    if (dataW) dataW.value = s;
    state = G.parseData(s);
    sel = -1; selB = -1;
    renderActiveTab();
  }
  function load() {
    state = G.parseData(dataW?.value || "");
    lastCommitted = dataW?.value || "";
    if (!dataW?.value) commit();
    if (sel >= state.panels.length) sel = -1;
    renderActiveTab();
  }

  // キーボードショートカット (Ctrl+Z / Ctrl+Y / Delete)
  root.onkeydown = (e) => {
    if (e.target && (e.target.tagName === "INPUT" || e.target.tagName === "TEXTAREA")) return;
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z") {
      e.preventDefault(); e.stopPropagation();
      e.shiftKey ? redo() : undo();
    } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "y") {
      e.preventDefault(); e.stopPropagation(); redo();
    } else if (e.key === "Delete" || e.key === "Backspace") {
      if (selB >= 0 && state.bubbles[selB]) {
        e.preventDefault(); state.bubbles.splice(selB, 1); selB = -1; commit(); redraw(); renderInspector();
      } else if (sel >= 0 && G.removePanel(state, sel)) {
        e.preventDefault(); sel = -1; commit(); redraw(); renderInspector();
      }
    }
  };

  // ---- キャンバス描画
  const ratio = () => G.pageRatio(sizeW?.value);
  function layoutCanvas() {
    const r = ratio(), H = Math.round(CW * r);
    if (canvas.height !== H) canvas.height = H;
    const availW = Math.max(200, (canvasBox.clientWidth || root.clientWidth || 500) - 12);
    const maxH = modalWrap
      ? Math.max(420, (root.clientHeight || 700) - 100)
      : Math.max(280, Math.min(560, (root.clientHeight || 500) - 160));
    const w = Math.min(availW, maxH / r);
    canvas.style.width = Math.round(w) + "px";
    canvas.style.height = Math.round(w * r) + "px";
  }

  function redraw() {
    if (activeTab !== "layout") return;
    layoutCanvas();
    const H = canvas.height, c = canvas.getContext("2d");
    c.clearRect(0, 0, CW, H);
    c.fillStyle = PAPER;
    c.fillRect(0, 0, CW, H);

    // 下絵オーバーレイ
    if (bgImg) {
      c.save();
      c.globalAlpha = bgAlpha;
      c.drawImage(bgImg, 0, 0, CW, H);
      c.restore();
    }

    const gx = ((+gutXW?.value || 0.014) * CW) / 2;
    const gy = ((+gutYW?.value || 0.020) * CW) / 2;
    const big = Math.min(CW, H) * 0.11;

    state.panels.forEach((p, i) => {
      const basePts = G.applyBleed(p.pts, p.bleed).map((q) => [q[0] * CW, q[1] * H]);
      const ins = p.bleed ? basePts : G.insetXY(basePts, gx, gy);
      path(c, ins);
      c.fillStyle = i === mergeFirst ? "rgba(255,210,74,0.45)" : i === sel ? (bgImg ? "rgba(217,230,247,0.55)" : SELECT) : (bgImg ? "rgba(255,255,255,0.22)" : "#ffffff");
      c.fill();
      if (p.borderless) {
        c.save(); c.setLineDash([10, 8]); c.lineWidth = 2.5; c.strokeStyle = "rgba(22,20,15,0.4)"; c.stroke(); c.restore();
      } else {
        c.lineWidth = i === sel ? 5 : 3.5; c.strokeStyle = INK; c.lineJoin = "round"; c.stroke();
      }
      const ct = G.centroid(ins);
      c.textAlign = "center"; c.textBaseline = "middle";
      c.fillStyle = "rgba(22,20,15,0.18)"; c.font = `bold ${big}px sans-serif`;
      c.fillText(p.order || "?", ct[0], ct[1]);
      const labelTxt = (p.play || p.scene || "").trim();
      if (labelTxt) {
        c.fillStyle = p.play ? "rgba(90,40,140,0.85)" : "rgba(22,20,15,0.75)";
        c.font = "21px sans-serif";
        c.fillText(labelTxt.slice(0, 14) + (labelTxt.length > 14 ? "…" : ""), ct[0], ct[1] + big * 0.72);
      }
    });

    if (tool === "move") {
      for (const p of state.panels) for (const q of p.pts) {
        c.beginPath(); c.arc(q[0] * CW, q[1] * H, 6, 0, Math.PI * 2); c.fillStyle = "#e0385a"; c.fill();
      }
    }
    if (hover && (tool === "splitV" || tool === "splitH")) {
      const bb = G.bbox(state.panels[hover.panel].pts);
      c.save(); c.setLineDash([14, 9]); c.lineWidth = 3; c.strokeStyle = "#e0385a"; c.beginPath();
      if (tool === "splitV") { c.moveTo(hover.v * CW, bb[1] * H); c.lineTo(hover.v * CW, bb[3] * H); }
      else { c.moveTo(bb[0] * CW, hover.v * H); c.lineTo(bb[2] * CW, hover.v * H); }
      c.stroke(); c.restore();
    }
    if (freeLine) {
      c.save(); c.setLineDash([12, 8]); c.lineWidth = 4; c.strokeStyle = "#e0385a";
      c.beginPath();
      c.moveTo(freeLine.a[0] * CW, freeLine.a[1] * H);
      c.lineTo(freeLine.b[0] * CW, freeLine.b[1] * H);
      c.stroke(); c.restore();
    }

    state.bubbles.forEach((b, i) => {
      const sc = b.scale || 1.0;
      drawBubbleShape(c, b, b.x * CW, b.y * H, 68 * sc, 50 * sc, H, i === selB);
    });

    if (tool === "order" || tool === "merge" || tool === "splitFree") {
      c.fillStyle = "rgba(22,20,15,0.85)"; c.font = "bold 24px sans-serif"; c.textAlign = "left";
      const msg = tool === "order" ? `読む順にクリック (${orderSeq.length}/${state.panels.length})`
        : tool === "merge" ? (mergeFirst < 0 ? "結合する1つ目のコマをクリック" : "結合する2つ目のコマをクリック")
        : "コマの上で2点ドラッグして斜め分割";
      c.fillText(msg, 18, 32);
    }
  }

  // ---- ポインタ操作
  const norm = (e) => { const r = canvas.getBoundingClientRect(); return [(e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height]; };
  const toPx = (n) => [n[0] * CW, n[1] * canvas.height];
  const sn = (v) => (snap ? Math.round(v / 0.01) * 0.01 : v);

  function hitTail(P) {
    for (let i = state.bubbles.length - 1; i >= 0; i--) {
      const b = state.bubbles[i];
      if (b.tail && (b.kind === "speech" || b.kind === "shout")) {
        if (G.dist(P, toPx(b.tail)) < 16) return i;
      }
    }
    return -1;
  }
  function hitBubble(P) {
    for (let i = state.bubbles.length - 1; i >= 0; i--) {
      const b = state.bubbles[i], sc = b.scale || 1.0;
      const dx = (P[0] - b.x * CW) / (68 * sc), dy = (P[1] - b.y * canvas.height) / (50 * sc);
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
    root.focus();
    canvas.setPointerCapture(e.pointerId);
    const n = norm(e), P = toPx(n);
    if (tool === "move") {
      const ti = hitTail(P);
      if (ti >= 0) {
        selB = ti;
        drag = { type: "tail", i: ti };
        redraw(); return;
      }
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
        const free = horiz ? [false, true] : vert ? [true, false] : [true, true];
        drag = { type: "vertex", start: n, group, init: group.map(([pi, vi]) => [...state.panels[pi].pts[vi]]), free };
        return;
      }
      sel = G.hitPanel(state.panels, n); selB = -1; renderInspector(); redraw();
    } else if (tool === "splitV" || tool === "splitH") {
      const pi = G.hitPanel(state.panels, n);
      if (pi < 0) return;
      if (G.splitPanel(state, pi, tool === "splitV" ? 0 : 1, sn(tool === "splitV" ? n[0] : n[1]))) {
        sel = pi; commit();
      }
      hover = null; redraw(); renderInspector();
    } else if (tool === "splitFree") {
      freeLine = { a: n, b: n };
      redraw();
    } else if (tool === "merge") {
      const pi = G.hitPanel(state.panels, n);
      if (pi < 0) return;
      if (mergeFirst < 0) { mergeFirst = pi; redraw(); }
      else if (mergeFirst === pi) { mergeFirst = -1; redraw(); }
      else {
        if (G.mergePanels(state, mergeFirst, pi)) { sel = Math.min(mergeFirst, pi); commit(); }
        mergeFirst = -1; redraw(); renderInspector();
      }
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
    if (freeLine) {
      freeLine.b = [G.clamp01(n[0]), G.clamp01(n[1])];
      redraw(); return;
    }
    if (drag) {
      if (drag.type === "tail") {
        state.bubbles[drag.i].tail = [G.clamp01(n[0]), G.clamp01(n[1])];
      } else if (drag.type === "bubble") {
        const b = state.bubbles[drag.i];
        const dx = G.clamp01(n[0] + drag.off[0]) - b.x, dy = G.clamp01(n[1] + drag.off[1]) - b.y;
        b.x = G.clamp01(b.x + dx); b.y = G.clamp01(b.y + dy);
        if (b.tail) b.tail = [G.clamp01(b.tail[0] + dx), G.clamp01(b.tail[1] + dy)];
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
      canvas.style.cursor = hitTail(P) >= 0 ? "crosshair" : hitBubble(P) >= 0 ? "grab" : hitVertex(P) ? "move" : hitEdge(P) ? "grab" : "default";
    }
  };

  canvas.onpointerup = () => {
    if (freeLine) {
      const mid = [(freeLine.a[0] + freeLine.b[0]) / 2, (freeLine.a[1] + freeLine.b[1]) / 2];
      const pi = G.hitPanel(state.panels, mid);
      if (pi >= 0 && G.dist(freeLine.a, freeLine.b) > 0.03) {
        if (G.splitPanelByLine(state, pi, freeLine.a, freeLine.b)) { sel = pi; commit(); }
      }
      freeLine = null; redraw(); renderInspector(); return;
    }
    if (!drag) return;
    if (drag.type === "bubble") sel = G.hitPanel(state.panels, [state.bubbles[drag.i].x, state.bubbles[drag.i].y]);
    else if (drag.type === "vertex" && !state.manualOrder) G.autoOrder(state.panels);
    drag = null; commit(); redraw(); renderInspector();
  };

  // ---- インスペクタ (選択中コマ)
  function renderInspector() {
    insp.replaceChildren();
    if (sel < 0 || !state.panels[sel]) {
      insp.append(el("div", { text: "コマをクリックすると、状況・断ち切り・セリフを編集できます。", style: { opacity: ".75" } }));
      return;
    }
    const p = state.panels[sel];
    const head = el("div", { style: { display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: "6px", flexWrap: "wrap", gap: "6px" } });
    head.append(el("span", { text: `コマ${p.order}`, style: { fontWeight: "bold", fontSize: "13px" } }));

    const flags = el("div", { style: { display: "flex", gap: "10px", alignItems: "center" } });
    const mkChk = (label, key) => {
      const cb = el("input", { type: "checkbox" });
      cb.checked = !!p[key];
      cb.onchange = () => { p[key] = cb.checked; commit(); redraw(); };
      return el("label", { style: { display: "flex", alignItems: "center", gap: "4px", cursor: "pointer", fontSize: "11.5px" } }, [cb, label]);
    };
    flags.append(mkChk("断ち切り(ブリード)", "bleed"), mkChk("枠なし", "borderless"));
    head.append(flags);
    insp.append(head);

    // プレイ指示（エロ漫画の連続アクション向け・優先）
    const playTa = el("textarea", {
      rows: "2",
      placeholder: "このコマのプレイ（例: 女性がペニスを舐める / 口内射精）",
      style: fieldStyle({ width: "100%", resize: "vertical", borderColor: "#6b4c9a" }),
    });
    playTa.value = p.play || "";
    playTa.oninput = () => { p.play = playTa.value; silentSave(); redraw(); };
    playTa.onchange = () => commit();
    playTa.onpointerdown = playTa.onkeydown = (e) => e.stopPropagation();
    insp.append(el("div", { text: "プレイ指示（優先）", style: { fontSize: "11px", color: "#c4b5fd", marginBottom: "2px" } }), playTa);

    const ta = el("textarea", { rows: "2", placeholder: "このコマの絵(状況・構図・表情) ※プレイと併用可", style: fieldStyle({ width: "100%", resize: "vertical" }) });
    ta.value = p.scene || "";
    ta.oninput = () => { p.scene = ta.value; silentSave(); redraw(); };
    ta.onchange = () => commit();
    ta.onpointerdown = ta.onkeydown = (e) => e.stopPropagation();
    insp.append(el("div", { text: "状況・構図（任意）", style: { fontSize: "11px", opacity: ".7", margin: "6px 0 2px" } }), ta);

    const mine = state.bubbles.map((b, i) => [b, i]).filter(([b]) => G.hitPanel(state.panels, [b.x, b.y]) === sel);
    for (const [b, bi] of mine) {
      const row = el("div", { style: { display: "flex", flexWrap: "wrap", gap: "4px", marginTop: "5px", alignItems: "center", padding: "4px", background: "#1a1c22", borderRadius: "4px" } });
      const kindSel = el("select", { style: fieldStyle({ width: "86px" }) }, Object.entries(KIND).map(([k, v]) => el("option", { text: v.label, value: k })));
      kindSel.value = b.kind || "speech";
      kindSel.onchange = () => {
        b.kind = kindSel.value;
        if ((b.kind === "speech" || b.kind === "shout") && !b.tail) b.tail = [G.clamp01(b.x - 0.05), G.clamp01(b.y + 0.07)];
        commit(); redraw();
      };
      const who = el("input", { type: "text", placeholder: "話者", style: fieldStyle({ width: "58px" }) }); who.value = b.speaker || "";
      who.oninput = () => { b.speaker = who.value; silentSave(); }; who.onchange = () => commit();
      const tx = el("input", { type: "text", placeholder: "テキスト(\nで改列)", style: fieldStyle({ flex: "1", minWidth: "90px" }) }); tx.value = b.text || "";
      tx.oninput = () => { b.text = tx.value; silentSave(); redraw(); }; tx.onchange = () => commit();
      const sc = el("input", { type: "number", min: "0.5", max: "2.5", step: "0.1", title: "文字サイズ倍率", style: fieldStyle({ width: "48px" }) });
      sc.value = String(b.scale || 1.0);
      sc.oninput = () => { b.scale = Math.max(0.5, Math.min(2.5, parseFloat(sc.value) || 1.0)); silentSave(); redraw(); };
      sc.onchange = () => commit();
      for (const inp of [who, tx, sc]) inp.onkeydown = inp.onpointerdown = (e) => e.stopPropagation();
      const del = el("button", { text: "×", style: btnStyle(false), onclick: () => { state.bubbles.splice(bi, 1); selB = -1; commit(); redraw(); renderInspector(); } });
      row.append(kindSel, who, tx, sc, del);
      row.onmouseenter = () => { selB = bi; redraw(); };
      insp.append(row);
    }

    const add = el("div", { style: { marginTop: "6px", display: "flex", flexWrap: "wrap" } });
    for (const [k, v] of Object.entries(KIND)) {
      add.append(el("button", { text: "＋" + v.label, style: btnStyle(false), onclick: () => addBubble(k) }));
    }
    insp.append(add);
  }

  function addBubble(kind) {
    const bb = G.bbox(state.panels[sel].pts), w = bb[2] - bb[0], h = bb[3] - bb[1];
    const n = state.bubbles.filter((b) => G.hitPanel(state.panels, [b.x, b.y]) === sel).length;
    const bx = G.clamp01(bb[2] - w * (0.25 + 0.18 * (n % 3)));
    const by = G.clamp01(bb[1] + h * (0.22 + 0.2 * (n % 3)));
    state.bubbles.push({
      kind, speaker: "", text: "", x: bx, y: by, scale: 1.0,
      tail: kind === "speech" || kind === "shout" ? [G.clamp01(bx - w * 0.12), G.clamp01(by + h * 0.15)] : null,
    });
    selB = state.bubbles.length - 1; commit(); redraw(); renderInspector();
  }

  // ---- タブ2: 一覧編集 + 脚本インポート
  function renderScriptPane() {
    scriptPane.replaceChildren();
    const importBox = el("div", { style: { padding: "8px", background: "#22252e", borderRadius: "6px", border: "1px solid #323642" } });
    importBox.append(el("div", { text: "脚本テキスト一括インポート", style: { fontWeight: "bold", marginBottom: "4px" } }));
    const scriptTa = el("textarea", {
      rows: "5",
      placeholder: "#1 夕方の教室。机に白い封筒。\n[ナレーション] 放課後の教室\n#2 ミオが封筒を手に取る。\nミオ「あれ？これ…」",
      style: fieldStyle({ width: "100%", resize: "vertical" }),
    });
    scriptTa.onpointerdown = scriptTa.onkeydown = (e) => e.stopPropagation();
    const applyBtn = el("button", {
      text: "全コマに流し込む",
      style: Object.assign(btnStyle(false, true), { marginTop: "4px" }),
      onclick: () => {
        const cnt = G.applyScriptToData(state, scriptTa.value);
        if (cnt > 0) { commit(); renderScriptPane(); }
      },
    });
    importBox.append(scriptTa, applyBtn);
    scriptPane.append(importBox);

    const listBox = el("div", { style: { display: "flex", flexDirection: "column", gap: "6px" } });
    const ordered = [...state.panels].map((p, i) => [p, i]).sort((a, b) => (a[0].order || 0) - (b[0].order || 0));
    for (const [p, idx] of ordered) {
      const card = el("div", { style: { padding: "6px 8px", background: "#22252e", borderRadius: "6px", border: "1px solid #323642" } });
      card.append(el("div", { text: `コマ ${p.order}`, style: { fontWeight: "bold", marginBottom: "4px", color: "#93c5fd" } }));
      const playTa = el("textarea", { rows: "1", placeholder: "プレイ指示（例: ペニスを舐める）", style: fieldStyle({ width: "100%", resize: "vertical", borderColor: "#6b4c9a" }) });
      playTa.value = p.play || "";
      playTa.oninput = () => { p.play = playTa.value; silentSave(); };
      playTa.onchange = () => commit();
      playTa.onpointerdown = playTa.onkeydown = (e) => e.stopPropagation();
      card.append(playTa);
      const ta = el("textarea", { rows: "2", placeholder: "このコマの絵（状況・構図）", style: fieldStyle({ width: "100%", resize: "vertical", marginTop: "4px" }) });
      ta.value = p.scene || "";
      ta.oninput = () => { p.scene = ta.value; silentSave(); };
      ta.onchange = () => commit();
      ta.onpointerdown = ta.onkeydown = (e) => e.stopPropagation();
      card.append(ta);
      const mine = state.bubbles.filter((b) => G.hitPanel(state.panels, [b.x, b.y]) === idx);
      for (const b of mine) {
        const row = el("div", { style: { display: "flex", gap: "4px", marginTop: "4px" } });
        const who = el("input", { type: "text", placeholder: "話者", style: fieldStyle({ width: "68px" }) }); who.value = b.speaker || "";
        who.oninput = () => { b.speaker = who.value; silentSave(); }; who.onchange = () => commit();
        const tx = el("input", { type: "text", placeholder: "セリフ", style: fieldStyle({ flex: "1" }) }); tx.value = b.text || "";
        tx.oninput = () => { b.text = tx.value; silentSave(); }; tx.onchange = () => commit();
        who.onpointerdown = who.onkeydown = tx.onpointerdown = tx.onkeydown = (e) => e.stopPropagation();
        row.append(who, tx);
        card.append(row);
      }
      listBox.append(card);
    }
    scriptPane.append(listBox);
  }

  // ---- タブ3: キャラ・画風・設定 (multilineをDOM内に統合)
  function renderMetaPane() {
    metaPane.replaceChildren();
    state.meta = Object.assign(G.defaultMeta(), state.meta || {});
    const mkArea = (label, key, rows, ph) => {
      const wrap = el("div", { style: { display: "flex", flexDirection: "column", gap: "3px" } });
      wrap.append(el("label", { text: label, style: { fontWeight: "bold", color: "#cbd5e1" } }));
      const ta = el("textarea", { rows: String(rows), placeholder: ph, style: fieldStyle({ width: "100%", resize: "vertical" }) });
      ta.value = state.meta[key] || "";
      ta.oninput = () => { state.meta[key] = ta.value; silentSave(); };
      ta.onchange = () => commit();
      ta.onpointerdown = ta.onkeydown = (e) => e.stopPropagation();
      wrap.append(ta);
      return wrap;
    };

    const langRow = el("div", { style: { display: "flex", alignItems: "center", gap: "8px" } });
    langRow.append(el("span", { text: "プロンプト言語:", style: { fontWeight: "bold" } }));
    const langSel = el("select", { style: fieldStyle() }, [
      el("option", { text: "日本語 (H3推奨)", value: "ja" }),
      el("option", { text: "English (汎用モデル向け)", value: "en" }),
    ]);
    langSel.value = state.meta.promptLang || "ja";
    langSel.onchange = () => { state.meta.promptLang = langSel.value; commit(); };
    langRow.append(langSel);

    // ページ全体のプレイ内容（エロ漫画連続アクション向け）
    const playWrap = el("div", { style: { display: "flex", flexDirection: "column", gap: "3px", padding: "8px", background: "#2a2438", borderRadius: "6px", border: "1px solid #5b4578" } });
    playWrap.append(el("label", { text: "ページ全体のプレイ内容（最重要）", style: { fontWeight: "bold", color: "#e9d5ff" } }));
    const playOverallTa = el("textarea", {
      rows: "3",
      placeholder: "例: フェラのしはじめから口内射精、顔面ぶっかけまでの連続シーン\n例: 正常位で徐々に激しくなり中出しで終わる",
      style: fieldStyle({ width: "100%", resize: "vertical", borderColor: "#7c5cbf" }),
    });
    playOverallTa.value = state.meta.play_overall || "";
    playOverallTa.oninput = () => { state.meta.play_overall = playOverallTa.value; silentSave(); };
    playOverallTa.onchange = () => commit();
    playOverallTa.onpointerdown = playOverallTa.onkeydown = (e) => e.stopPropagation();
    playWrap.append(playOverallTa);

    const intensityRow = el("div", { style: { display: "flex", alignItems: "center", gap: "8px", marginTop: "4px" } });
    intensityRow.append(el("span", { text: "描写強度:", style: { fontSize: "11.5px" } }));
    const intSel = el("select", { style: fieldStyle() }, [
      el("option", { text: "控えめ (soft)", value: "soft" }),
      el("option", { text: "標準 (normal)", value: "normal" }),
      el("option", { text: "露骨 (hard)", value: "hard" }),
    ]);
    intSel.value = state.meta.play_intensity || "normal";
    intSel.onchange = () => { state.meta.play_intensity = intSel.value; commit(); };
    intensityRow.append(intSel);
    playWrap.append(intensityRow);

    // キャラリファレンス固定スイッチ
    const refRow = el("div", { style: { display: "flex", alignItems: "center", gap: "8px", marginTop: "8px", padding: "6px 8px", background: "#1e3a2f", borderRadius: "6px", border: "1px solid #2d6a4f" } });
    const refCb = el("input", { type: "checkbox" });
    refCb.checked = state.meta.use_char_ref !== false;
    refCb.onchange = () => { state.meta.use_char_ref = refCb.checked; commit(); };
    refRow.append(
      refCb,
      el("span", { text: "キャラリファレンス固定（登場女性は参照キャラに統一）", style: { fontSize: "12px", color: "#b7f0d0" } })
    );
    playWrap.append(refRow);

    metaPane.append(
      playWrap,
      langRow,
      mkArea("画風 (style)", "style", 2, "白黒、ペン画の線、スクリーントーン使用"),
      mkArea("キャラクター設定 (characters)", "characters", 4, "ミオ:高校2年女子、黒髪ボブ、赤いリボン、セーラー服。"),
      mkArea("参照画像の補足 (ref_notes)", "ref_notes", 2, "追加の参照指示があれば記入"),
      mkArea("カスタムヘッダー (空欄なら標準用途文)", "customHeader", 2, "独自テンプレートを使う場合のみ記入")
    );
  }

  // ---- タブ4: プロンプト即時確認
  function renderPromptPane() {
    promptPane.replaceChildren();
    const txt = G.buildPromptPreview(state, textModeW?.value || G.TEXT_MODES[0], []);
    const top = el("div", { style: { display: "flex", justifyContent: "space-between", alignItems: "center" } });
    top.append(el("span", { text: "リアルタイム生成プロンプト (プレビュー)", style: { fontWeight: "bold" } }));
    const copyBtn = el("button", { text: "コピー", style: btnStyle(false, true), onclick: () => { ta.select(); document.execCommand("copy"); } });
    top.append(copyBtn);
    const ta = el("textarea", { rows: "18", readonly: "true", style: fieldStyle({ width: "100%", fontFamily: "monospace", lineHeight: "1.5" }) });
    ta.value = txt;
    ta.onpointerdown = (e) => e.stopPropagation();
    promptPane.append(top, ta);
  }

  // ---- ComfyUI ウィジェット登録 (実機崩れ対策済み)
  const calcHeight = (w = 560) => {
    const r = ratio(), cw = Math.min(Math.max(240, (w || 560) - 24), 520 / r);
    return Math.round(cw * r) + 290;
  };
  const domW = node.addDOMWidget("h3_page_editor", "h3editor", root, {
    serialize: false,
    hideOnZoom: false,
    getMinHeight: () => calcHeight(node.size?.[0]),
  });
  domW.computeSize = (w) => [w || 560, calcHeight(w)];
  const idx = node.widgets.indexOf(domW);
  if (idx > 0) { node.widgets.splice(idx, 1); node.widgets.unshift(domW); }

  onWidgetChange(sizeW, () => { redraw(); node.setDirtyCanvas?.(true, true); });
  onWidgetChange(gutXW, redraw);
  onWidgetChange(gutYW, redraw);
  onWidgetChange(textModeW, () => { if (activeTab === "prompt") renderPromptPane(); });

  const prevCfg = node.onConfigure;
  node.onConfigure = function (...a) { const r = prevCfg?.apply(this, a); load(); return r; };
  new ResizeObserver(() => redraw()).observe(root);

  // 1フレーム後に初期サイズを確定 (nodeCreated直後の上書き対策)
  requestAnimationFrame(() => {
    if (!node._h3Sized) {
      node._h3Sized = true;
      node.setSize?.([Math.max(node.size?.[0] || 0, 580), Math.max(node.size?.[1] || 0, calcHeight(580) + 180)]);
    }
  });
  paintBar(); setTool("move"); load();
}

// ============================================================ Character Region Picker v2
function setupPicker(node) {
  const imgW = getW(node, "image"), cropW = getW(node, "crop_json"), modeW = getW(node, "mode");
  hideWidget(cropW);
  if (imgW) {
    const hidePreview = () => {
      try {
        const el = imgW.element || imgW.inputEl || null;
        if (el) {
          el.querySelectorAll?.("img").forEach((im) => {
            im.style.maxHeight = "48px";
            im.style.maxWidth = "80px";
            im.style.objectFit = "contain";
          });
          el.style.maxHeight = "64px";
          el.style.overflow = "hidden";
        }
        const origCompute = imgW.computeSize?.bind(imgW);
        imgW.computeSize = (width) => {
          const s = origCompute ? origCompute(width) : [width || 200, 60];
          return [s[0], Math.min(s[1] || 60, 56)];
        };
      } catch (e) {}
    };
    hidePreview();
    setTimeout(hidePreview, 50);
    setTimeout(hidePreview, 300);
    onWidgetChange(imgW, () => setTimeout(hidePreview, 30));
  }
  let img = null, rect = null, drag = null;
  let zoom = 1, pan = [0, 0];

  const root = el("div", {
    style: {
      width: "100%", height: "100%", display: "flex", flexDirection: "column",
      boxSizing: "border-box", color: "#dce0e8", fontSize: "12px", overflow: "hidden",
      background: "#1a1c22", borderRadius: "6px", padding: "6px",
    },
  });
  const bar = el("div", { style: { display: "flex", flexWrap: "wrap", alignItems: "center", marginBottom: "4px", flexShrink: "0" } });
  const zoomLabel = el("span", { text: "100%", style: { fontSize: "11px", margin: "0 6px 3px 2px", opacity: ".85" } });
  bar.append(
    el("button", { text: "全体選択", style: btnStyle(false), onclick: () => { rect = { x: 0, y: 0, w: 1, h: 1 }; save(); draw(); } }),
    el("button", { text: "解除", style: btnStyle(false), onclick: () => { rect = null; save(); draw(); } }),
    el("button", { text: "＋拡大", style: btnStyle(false), onclick: () => setZoom(zoom * 1.4) }),
    el("button", { text: "－縮小", style: btnStyle(false), onclick: () => setZoom(zoom / 1.4) }),
    el("button", { text: "1:1", style: btnStyle(false), onclick: () => { zoom = 1; pan = [0, 0]; updateZoomLabel(); draw(); } }),
    zoomLabel
  );

  const stage = el("div", { style: { flex: "1", minHeight: "0", position: "relative", display: "flex", justifyContent: "center", alignItems: "center", background: "#14161b", borderRadius: "4px", overflow: "hidden" } });
  const canvas = el("canvas", { style: { display: "block", width: "100%", height: "100%", objectFit: "contain", touchAction: "none", cursor: "crosshair" } });
  const thumb = el("canvas", { width: "96", height: "96", style: { position: "absolute", right: "8px", bottom: "8px", border: "2px solid #ffd24a", borderRadius: "4px", background: "#111", display: "none", boxShadow: "0 4px 12px rgba(0,0,0,0.6)" } });
  stage.append(canvas, thumb);
  const info = el("div", { style: { marginTop: "4px", fontSize: "11px", opacity: ".85", flexShrink: "0" } });
  root.append(bar, stage, info);

  function updateZoomLabel() { zoomLabel.textContent = Math.round(zoom * 100) + "%"; }
  function setZoom(z) {
    zoom = Math.max(1, Math.min(4, z));
    if (zoom === 1) pan = [0, 0];
    updateZoomLabel();
    draw();
  }
  function save() {
    if (!cropW) return;
    cropW.value = rect ? JSON.stringify({ x: +rect.x.toFixed(4), y: +rect.y.toFixed(4), w: +rect.w.toFixed(4), h: +rect.h.toFixed(4) }) : "";
  }
  function loadRect() {
    try { const r = JSON.parse(cropW?.value || ""); rect = r && r.w > 0 && r.h > 0 ? r : null; } catch { rect = null; }
  }
  function loadImg() {
    const v = imgW?.value; if (!v) return;
    const i = v.lastIndexOf("/"), sub = i >= 0 ? v.slice(0, i) : "", name = i >= 0 ? v.slice(i + 1) : v;
    const im = new Image();
    im.onload = () => { img = im; zoom = 1; pan = [0, 0]; updateZoomLabel(); draw(); };
    im.src = api.apiURL(`/view?filename=${encodeURIComponent(name)}&type=input&subfolder=${encodeURIComponent(sub)}&r=${Date.now()}`);
  }

  function getImgTransform() {
    const cw = canvas.width, ch = canvas.height;
    if (!img) return { ox: 0, oy: 0, dw: cw, dh: ch };
    const s = Math.min(cw / img.naturalWidth, ch / img.naturalHeight) * zoom;
    const dw = img.naturalWidth * s, dh = img.naturalHeight * s;
    const ox = (cw - dw) / 2 + pan[0], oy = (ch - dh) / 2 + pan[1];
    return { ox, oy, dw, dh };
  }

  function draw() {
    const sw = Math.max(220, stage.clientWidth || 380), sh = Math.max(180, stage.clientHeight || 320);
    if (canvas.width !== sw || canvas.height !== sh) { canvas.width = sw; canvas.height = sh; }
    const c = canvas.getContext("2d");
    c.clearRect(0, 0, sw, sh);
    c.fillStyle = "#14161b"; c.fillRect(0, 0, sw, sh);
    if (!img) {
      c.fillStyle = "#888"; c.font = "14px sans-serif"; c.textAlign = "center"; c.textBaseline = "middle";
      c.fillText("画像を選択してください", sw / 2, sh / 2);
      thumb.style.display = "none";
      return;
    }
    const { ox, oy, dw, dh } = getImgTransform();
    c.drawImage(img, ox, oy, dw, dh);
    if (rect) {
      const x = ox + rect.x * dw, y = oy + rect.y * dh, w = rect.w * dw, h = rect.h * dh;
      c.fillStyle = "rgba(0,0,0,0.55)";
      c.beginPath(); c.rect(ox, oy, dw, dh); c.rect(x, y, w, h); c.fill("evenodd");
      c.lineWidth = 2; c.strokeStyle = "#ffd24a"; c.strokeRect(x, y, w, h);
      c.fillStyle = "#ffd24a";
      for (const [px, py] of [[x, y], [x + w, y], [x, y + h], [x + w, y + h]]) c.fillRect(px - 5, py - 5, 10, 10);

      const pw = Math.round(rect.w * img.naturalWidth), ph = Math.round(rect.h * img.naturalHeight);
      const ar = (pw / Math.max(1, ph)).toFixed(2);
      info.textContent = `選択: ${pw}×${ph}px (比 ${ar}) / 元画像 ${img.naturalWidth}×${img.naturalHeight}`;

      // cropサムネイル即時確認
      if (!modeW || String(modeW.value).startsWith("crop")) {
        thumb.style.display = "block";
        const tc = thumb.getContext("2d");
        tc.clearRect(0, 0, 96, 96);
        tc.fillStyle = "#111"; tc.fillRect(0, 0, 96, 96);
        const ts = Math.min(96 / Math.max(1, pw), 96 / Math.max(1, ph));
        const tw = pw * ts, th = ph * ts;
        tc.drawImage(img, rect.x * img.naturalWidth, rect.y * img.naturalHeight, pw, ph, (96 - tw) / 2, (96 - th) / 2, tw, th);
      } else thumb.style.display = "none";
    } else {
      info.textContent = "ドラッグで人物の領域を指定 / ホイールで拡大 / 右ドラッグでパン";
      thumb.style.display = "none";
    }
  }

  const toNorm = (e) => {
    const r = canvas.getBoundingClientRect();
    const px = ((e.clientX - r.left) / r.width) * canvas.width;
    const py = ((e.clientY - r.top) / r.height) * canvas.height;
    const { ox, oy, dw, dh } = getImgTransform();
    return [G.clamp01((px - ox) / dw), G.clamp01((py - oy) / dh)];
  };

  canvas.oncontextmenu = (e) => e.preventDefault();
  canvas.onwheel = (e) => {
    if (!img) return;
    e.preventDefault(); e.stopPropagation();
    setZoom(zoom * (e.deltaY < 0 ? 1.18 : 0.85));
  };
  canvas.onpointerdown = (e) => {
    e.preventDefault(); e.stopPropagation(); if (!img) return;
    canvas.setPointerCapture(e.pointerId);
    if (e.button === 1 || e.button === 2 || e.shiftKey) {
      drag = { type: "pan", sx: e.clientX, sy: e.clientY, op: [...pan] };
      return;
    }
    const n = toNorm(e), tol = 0.04 / zoom;
    if (rect) {
      const corners = [[rect.x, rect.y], [rect.x + rect.w, rect.y], [rect.x, rect.y + rect.h], [rect.x + rect.w, rect.y + rect.h]];
      const ci = corners.findIndex((c) => Math.hypot(c[0] - n[0], c[1] - n[1]) < tol);
      if (ci >= 0) { drag = { type: "new", a: corners[3 - ci] }; return; }
      if (n[0] > rect.x && n[0] < rect.x + rect.w && n[1] > rect.y && n[1] < rect.y + rect.h) {
        drag = { type: "move", off: [n[0] - rect.x, n[1] - rect.y] }; return;
      }
    }
    drag = { type: "new", a: n }; rect = { x: n[0], y: n[1], w: 0, h: 0 };
  };
  canvas.onpointermove = (e) => {
    if (!drag) return;
    if (drag.type === "pan") {
      pan = [drag.op[0] + (e.clientX - drag.sx), drag.op[1] + (e.clientY - drag.sy)];
      draw(); return;
    }
    const n = toNorm(e);
    if (drag.type === "new") rect = { x: Math.min(drag.a[0], n[0]), y: Math.min(drag.a[1], n[1]), w: Math.abs(n[0] - drag.a[0]), h: Math.abs(n[1] - drag.a[1]) };
    else rect = { ...rect, x: Math.min(1 - rect.w, Math.max(0, n[0] - drag.off[0])), y: Math.min(1 - rect.h, Math.max(0, n[1] - drag.off[1])) };
    draw();
  };
  canvas.onpointerup = () => { if (!drag) return; const wasPan = drag.type === "pan"; drag = null; if (!wasPan && rect && (rect.w < 0.01 || rect.h < 0.01)) rect = null; if (!wasPan) save(); draw(); };

  const domW = node.addDOMWidget("h3_region_picker", "h3picker", root, {
    serialize: false, hideOnZoom: false, getMinHeight: () => 520,
  });
  domW.computeSize = (w) => [w || 480, Math.max(520, (w || 480) * 1.15)];
  const i0 = node.widgets.indexOf(domW);
  if (i0 > 0) { node.widgets.splice(i0, 1); node.widgets.unshift(domW); }
  if (imgW) {
    const ii = node.widgets.indexOf(imgW);
    if (ii >= 0) { node.widgets.splice(ii, 1); node.widgets.push(imgW); }
  }
  onWidgetChange(imgW, () => { rect = null; save(); loadImg(); });
  onWidgetChange(modeW, draw);
  const prevCfg = node.onConfigure;
  node.onConfigure = function (...a) { const r = prevCfg?.apply(this, a); loadRect(); loadImg(); return r; };
  new ResizeObserver(() => draw()).observe(stage);
  requestAnimationFrame(() => {
    if (!node._h3Sized) {
      node._h3Sized = true;
      node.setSize?.([Math.max(node.size?.[0] || 0, 520), Math.max(node.size?.[1] || 0, 720)]);
    }
  });
  draw(); setTimeout(() => { loadRect(); loadImg(); }, 0);
}
