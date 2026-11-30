"""H3 Comic の純粋ロジック。torch / ComfyUI に依存しないので単体テストできる。"""
import json
import math
import os

from PIL import Image, ImageDraw, ImageFont

PAGE_SIZES = {
    "B5 (182x257)": (182, 257),
    "A4 (210x297)": (210, 297),
    "A5 (148x210)": (148, 210),
    "B6 (128x182)": (128, 182),
    "縦スクロール 1:3": (1, 3),
    "正方形 1:1": (1, 1),
    "見開き A4x2 (420x297)": (420, 297),
}
AREAS = {"4K": 4096 * 4096, "2K": 2048 * 2048, "1K": 1024 * 1024}
TEXT_MODES = ["モデルに文字を描かせる", "吹き出しは空欄", "文字なし"]
KIND_LABEL = {"speech": "吹き出し", "sfx": "擬音", "narration": "ナレーション枠"}


def size_for(page_size, area):
    pw, ph = PAGE_SIZES.get(page_size, PAGE_SIZES["B5 (182x257)"])
    r, a = pw / ph, AREAS.get(area, AREAS["4K"])
    w = max(32, round(math.sqrt(a * r) / 32) * 32)
    h = max(32, round(math.sqrt(a / r) / 32) * 32)
    return w, h


# ---------------------------------------------------------------- 幾何
def _area(p):
    return 0.5 * sum(p[i][0] * p[(i + 1) % len(p)][1] - p[(i + 1) % len(p)][0] * p[i][1] for i in range(len(p)))


def simplify(pts, eps=1e-9):
    n, out = len(pts), []
    for i in range(n):
        a, b, c = pts[i - 1], pts[i], pts[(i + 1) % n]
        la, lb = math.hypot(b[0] - a[0], b[1] - a[1]), math.hypot(c[0] - b[0], c[1] - b[1])
        if la < eps or lb < eps:
            continue
        cross = (b[0] - a[0]) * (c[1] - b[1]) - (b[1] - a[1]) * (c[0] - b[0])
        if abs(cross) / (la * lb) < 1e-4:
            continue
        out.append(b)
    return out if len(out) >= 3 else list(pts)


def inset(pts_in, d):
    pts = simplify(pts_in)
    n = len(pts)
    sgn = 1 if _area(pts) > 0 else -1
    lines = []
    for i in range(n):
        a, b = pts[i], pts[(i + 1) % n]
        dx, dy = b[0] - a[0], b[1] - a[1]
        L = math.hypot(dx, dy) or 1.0
        nx, ny = -dy / L * sgn, dx / L * sgn
        lines.append(((a[0] + nx * d, a[1] + ny * d), (dx, dy)))
    out = []
    for i in range(n):
        (p1, d1), (p2, d2) = lines[i - 1], lines[i]
        den = d1[0] * d2[1] - d1[1] * d2[0]
        if abs(den) < 1e-9:
            out.append(p2)
            continue
        t = ((p2[0] - p1[0]) * d2[1] - (p2[1] - p1[1]) * d2[0]) / den
        out.append((p1[0] + d1[0] * t, p1[1] + d1[1] * t))
    return out


def point_in_poly(p, pts):
    inside, j = False, len(pts) - 1
    for i in range(len(pts)):
        xi, yi = pts[i]
        xj, yj = pts[j]
        if (yi > p[1]) != (yj > p[1]) and p[0] < (xj - xi) * (p[1] - yi) / (yj - yi) + xi:
            inside = not inside
        j = i
    return inside


def _bbox(pts):
    xs, ys = [q[0] for q in pts], [q[1] for q in pts]
    return min(xs), min(ys), max(xs), max(ys)


def rows_of(panels):
    """読み順(右→左、上→下)の行グルーピング。web/h3_geometry.js の rowsOf と同一。"""
    items = []
    for i, p in enumerate(panels):
        x0, y0, x1, y1 = _bbox(p["pts"])
        items.append(dict(i=i, x0=x0, y0=y0, x1=x1, y1=y1))
    items.sort(key=lambda t: (t["y0"], -t["x1"]))
    rows = []
    for it in items:
        for r in rows:
            ov = min(r["y1"], it["y1"]) - max(r["y0"], it["y0"])
            if ov > 0.5 * min(r["y1"] - r["y0"], it["y1"] - it["y0"]):
                r["m"].append(it)
                r["y0"], r["y1"] = min(r["y0"], it["y0"]), max(r["y1"], it["y1"])
                break
        else:
            rows.append(dict(y0=it["y0"], y1=it["y1"], m=[it]))
    rows.sort(key=lambda r: r["y0"])
    for r in rows:
        r["m"].sort(key=lambda t: -(t["x0"] + t["x1"]))
    return rows


# ---------------------------------------------------------------- データ
def default_data():
    m = 0.04
    return {"v": 1, "panels": [{"pts": [[m, m], [1 - m, m], [1 - m, 1 - m], [m, 1 - m]], "scene": "", "order": 1}],
            "bubbles": [], "manualOrder": False}


def parse_data(s):
    try:
        d = json.loads(s) if isinstance(s, str) and s.strip() else None
    except Exception:
        d = None
    ok = (isinstance(d, dict) and isinstance(d.get("panels"), list) and d["panels"]
          and all(isinstance(p.get("pts"), list) and len(p["pts"]) >= 3 for p in d["panels"]))
    if not ok:
        d = default_data()
    d["bubbles"] = [b for b in d.get("bubbles", []) if isinstance(b, dict) and "x" in b and "y" in b]
    if not all(isinstance(p.get("order"), int) for p in d["panels"]):
        k = 1
        for r in rows_of(d["panels"]):
            for m in r["m"]:
                d["panels"][m["i"]]["order"] = k
                k += 1
    return d


# ---------------------------------------------------------------- 枠線画像
def render_frames(panels, W, H, gutter, line_frac):
    img = Image.new("RGB", (W, H), (255, 255, 255))
    dr = ImageDraw.Draw(img)
    lw, g = max(2, round(line_frac * W)), gutter * W / 2
    for p in panels:
        pts = [(x * W, y * H) for x, y in p["pts"]]
        poly = inset(pts, g)
        dr.polygon(poly, fill=(255, 255, 255))
        dr.line(poly + [poly[0]], fill=(0, 0, 0), width=lw, joint="curve")
    return img


# ---------------------------------------------------------------- プロンプト
_POS9 = {(0, 0): "左上", (1, 0): "上部中央", (2, 0): "右上",
         (0, 1): "左寄り中段", (1, 1): "中央", (2, 1): "右寄り中段",
         (0, 2): "左下", (1, 2): "下部中央", (2, 2): "右下"}


def _rel_pos(b, bb):
    rx = (b["x"] - bb[0]) / max(1e-6, bb[2] - bb[0])
    ry = (b["y"] - bb[1]) / max(1e-6, bb[3] - bb[1])
    return _POS9[(0 if rx < 0.34 else 2 if rx > 0.66 else 1, 0 if ry < 0.34 else 2 if ry > 0.66 else 1)]


def owner_panel(panels, x, y):
    for i, p in enumerate(panels):
        if point_in_poly((x, y), p["pts"]):
            return i
    best, bd = 0, 1e9
    for i, p in enumerate(panels):
        bb = _bbox(p["pts"])
        d = math.hypot((bb[0] + bb[2]) / 2 - x, (bb[1] + bb[3]) / 2 - y)
        if d < bd:
            best, bd = i, d
    return best


def describe_layout(panels):
    rows = rows_of(panels)
    total_h = sum(r["y1"] - r["y0"] for r in rows) or 1
    lines = [f"全{len(panels)}コマ。{len(rows)}段(rows)構成。"]
    where = {}
    for ri, r in enumerate(rows):
        widths = [m["x1"] - m["x0"] for m in r["m"]]
        sw = sum(widths) or 1
        names = "、".join(f"コマ{panels[m['i']]['order']}" for m in r["m"])
        wp = "・".join(f"{round(w / sw * 100)}%" for w in widths)
        hp = round((r["y1"] - r["y0"]) / total_h * 100)
        lines.append(f"{ri + 1}段目:{len(r['m'])}列(columns)、高さ約{hp}%、右から{names}(幅 {wp})。")
        for ci, m in enumerate(r["m"]):
            where[m["i"]] = f"{ri + 1}段目・右から{ci + 1}番目"
    return "\n".join(lines), where


def build_prompt(data, text_mode, style, characters, ref_notes, ref_roles):
    panels, bubbles = data["panels"], data["bubbles"]
    layout, where = describe_layout(panels)
    order = sorted(range(len(panels)), key=lambda i: panels[i]["order"])
    num = {i: panels[i]["order"] for i in range(len(panels))}

    out = ["【用途】日本の白黒漫画の原稿1ページ。<Picture 1>はコマ割りの枠線画像で、"
           "枠の位置・大きさ・数・枠線は変更せず、枠の内側にだけ絵を描く。枠からはみ出さない。"
           "読み順は右から左、上から下。"]
    refs = [r.strip() for r in ref_roles if r and r.strip()]
    if ref_notes.strip():
        refs.append(ref_notes.strip())
    if refs:
        out.append("【参照画像の役割】\n" + "\n".join(refs))
    if characters.strip():
        out.append("【キャラクター】\n" + characters.strip())
    out.append("【レイアウト】\n" + layout)
    scenes = []
    for i in order:
        s = (panels[i].get("scene") or "").strip() or "(状況の指定なし。物語の流れに合わせて描く)"
        scenes.append(f"コマ{num[i]}({where[i]}):{s}")
    out.append("【各コマの絵】\n" + "\n".join(scenes))

    per = {}
    for b in bubbles:
        per.setdefault(owner_panel(panels, b["x"], b["y"]), []).append(b)
    tlines = []
    for i in order:
        for b in per.get(i, []):
            kind = b.get("kind", "speech")
            label = KIND_LABEL.get(kind, "吹き出し")
            pos = _rel_pos(b, _bbox(panels[i]["pts"]))
            who = (b.get("speaker") or "").strip()
            text = (b.get("text") or "").strip()
            if text_mode == TEXT_MODES[0]:
                if not text:
                    continue
                attr = ("描き文字" if kind == "sfx" else "縦書き")
                if who and kind == "speech":
                    attr += f"、{who}のセリフ、口元の近く"
                tlines.append(f"・コマ{num[i]}の{label}({attr}、コマ内の{pos}):「{text}」")
            elif text_mode == TEXT_MODES[1] and kind != "sfx":
                tlines.append(f"・コマ{num[i]}の{label}(空欄、コマ内の{pos})")
    if text_mode == TEXT_MODES[0]:
        out.append("【文字】表示する文字は次の引用のみ。それ以外の文字は一切入れない。\n" + ("\n".join(tlines) or "(なし)"))
    elif text_mode == TEXT_MODES[1]:
        out.append("【文字】吹き出しは描くが中身は空欄にする。文字・擬音・数字は一切入れない。吹き出しの位置:\n"
                   + ("\n".join(tlines) or "(吹き出しなし)"))
    else:
        out.append("【文字】no text, letters or numbers in the image. 吹き出しも描かない。")
    if style.strip():
        out.append("【画風】" + style.strip())
    return "\n\n".join(out)


# ---------------------------------------------------------------- 写植(縦書き)
_VERT_ROT = set("ー—―…~〜()（）「」『』[]【】〈〉《》-")
_VERT_SHIFT = set("。、，．")
_FONT_CANDIDATES = [
    "C:/Windows/Fonts/YuGothB.ttc", "C:/Windows/Fonts/meiryo.ttc", "C:/Windows/Fonts/msgothic.ttc",
    "/System/Library/Fonts/ヒラギノ角ゴシック W6.ttc", "/System/Library/Fonts/ヒラギノ角ゴシック W3.ttc",
    "/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc", "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
    "/usr/share/fonts/truetype/noto/NotoSansCJK-Regular.ttc", "/usr/share/fonts/noto-cjk/NotoSansCJK-Regular.ttc",
]


def find_font(path=""):
    for c in ([path] if path else []) + _FONT_CANDIDATES:
        if c and os.path.isfile(c):
            return c
    raise FileNotFoundError("日本語フォントが見つかりません。font_path に .ttf/.ttc/.otf のパスを指定してください。")


def _draw_char(img, dr, ch, cx, cy, font, size, fill, stroke_w, stroke_fill):
    if ch in _VERT_ROT:
        tmp = Image.new("RGBA", (size * 2, size * 2), (0, 0, 0, 0))
        ImageDraw.Draw(tmp).text((size, size), ch, font=font, fill=fill, anchor="mm",
                                 stroke_width=stroke_w, stroke_fill=stroke_fill)
        tmp = tmp.rotate(-90)
        img.paste(tmp, (int(cx - size), int(cy - size)), tmp)
        return
    if ch in _VERT_SHIFT:
        cx, cy = cx + size * 0.5, cy - size * 0.5
    dr.text((cx, cy), ch, font=font, fill=fill, anchor="mm", stroke_width=stroke_w, stroke_fill=stroke_fill)


def letter_page(img, data, font_path="", size_ratio=0.022, max_rows=8, draw_bubble=True):
    """data の bubbles を縦書きで img(PIL RGB) に写植する。"""
    img = img.convert("RGB")
    W, H = img.size
    fpath = find_font(font_path)
    dr = ImageDraw.Draw(img)
    base = max(10, int(W * size_ratio))
    for b in data.get("bubbles", []):
        text = (b.get("text") or "").replace("\n", "")
        if not text:
            continue
        kind = b.get("kind", "speech")
        size = int(base * (2.2 if kind == "sfx" else 1.0))
        font = ImageFont.truetype(fpath, size)
        rows = max(2, max_rows if kind != "sfx" else 6)
        cols = [text[i:i + rows] for i in range(0, len(text), rows)]
        cw, lh = int(size * 1.2), int(size * 1.05)
        bw, bh = cw * len(cols), lh * max(len(c) for c in cols)
        cx, cy = b["x"] * W, b["y"] * H
        left, top = cx - bw / 2, cy - bh / 2
        if draw_bubble and kind == "speech":
            # 文字ブロック(bw×bh)の四隅が収まる楕円: 半径 = ブロック半寸 × √2 + 余白
            ax, ay = bw / 2 * 1.42 + size * 0.4, bh / 2 * 1.42 + size * 0.4
            dr.ellipse([cx - ax, cy - ay, cx + ax, cy + ay],
                       fill=(255, 255, 255), outline=(0, 0, 0), width=max(2, size // 12))
        elif draw_bubble and kind == "narration":
            p = size * 0.5
            dr.rectangle([left - p, top - p, left + bw + p, top + bh + p], fill=(255, 255, 255),
                         outline=(0, 0, 0), width=max(2, size // 14))
        sw = max(2, size // 8) if kind == "sfx" else 0
        for ci, col in enumerate(cols):
            x = left + bw - cw * (ci + 0.5)  # 右の列から
            for ri, ch in enumerate(col):
                y = top + lh * (ri + 0.5)
                _draw_char(img, dr, ch, x, y, font, size, (0, 0, 0), sw, (255, 255, 255))
    return img
