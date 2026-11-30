"""H3 Comic v2 の純粋ロジック。torch / ComfyUI に依存せず単体テスト可能。"""
import json
import math
import os
import re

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
KIND_LABEL = {
    "speech": "吹き出し",
    "thought": "心の声の吹き出し",
    "shout": "叫びのギザギザ吹き出し",
    "sfx": "擬音",
    "narration": "ナレーション枠",
}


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


def inset_xy(pts_in, dx_in, dy_in=None):
    if dy_in is None:
        dy_in = dx_in
    pts = simplify(pts_in)
    n = len(pts)
    sgn = 1 if _area(pts) > 0 else -1
    lines = []
    for i in range(n):
        a, b = pts[i], pts[(i + 1) % n]
        vx, vy = b[0] - a[0], b[1] - a[1]
        L = math.hypot(vx, vy) or 1.0
        nx, ny = -vy / L * sgn, vx / L * sgn
        lines.append(((a[0] + nx * dx_in, a[1] + ny * dy_in), (vx, vy)))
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


def inset(pts_in, d):
    return inset_xy(pts_in, d, d)


def apply_bleed(pts, bleed, margin=0.05):
    if not bleed:
        return pts
    return [
        (0.0 if x <= margin else 1.0 if x >= 1.0 - margin else x,
         0.0 if y <= margin else 1.0 if y >= 1.0 - margin else y)
        for x, y in pts
    ]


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


# ---------------------------------------------------------------- データ & 脚本パース
def default_meta():
    return {
        "style": "白黒、ペン画の線、スクリーントーン使用",
        "characters": "",
        "ref_notes": "",
        "promptLang": "ja",
        "customHeader": "",
        "play_overall": "",          # ページ全体のプレイ内容（例: フェラのしはじめから口内射精まで）
        "play_intensity": "normal",  # soft / normal / hard
        "use_char_ref": True,        # ONなら登場女性は参照キャラに統一
    }


def default_data():
    m = 0.04
    return {
        "v": 2,
        "panels": [{"pts": [[m, m], [1 - m, m], [1 - m, 1 - m], [m, 1 - m]], "scene": "", "play": "", "order": 1, "bleed": False, "borderless": False}],
        "bubbles": [],
        "manualOrder": False,
        "meta": default_meta(),
    }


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
    meta = default_meta()
    if isinstance(d.get("meta"), dict):
        meta.update(d["meta"])
    d["meta"] = meta
    for p in d["panels"]:
        p["bleed"] = bool(p.get("bleed", False))
        p["borderless"] = bool(p.get("borderless", False))
        if "play" not in p or not isinstance(p.get("play"), str):
            p["play"] = ""
        if "scene" not in p or not isinstance(p.get("scene"), str):
            p["scene"] = ""
    if not all(isinstance(p.get("order"), int) for p in d["panels"]):
        k = 1
        for r in rows_of(d["panels"]):
            for m in r["m"]:
                d["panels"][m["i"]]["order"] = k
                k += 1
    return d


def apply_script_text(data, script_text):
    """外部LLM等からの脚本テキストを data に反映する。"""
    if not script_text or not script_text.strip():
        return data
    blocks, cur = [], None
    for raw in script_text.splitlines():
        line = raw.strip()
        if not line:
            continue
        mh = re.match(r"^(?:#|コマ)(\d+)[:：\s]*(.*)$", line)
        if mh:
            cur = {"order": int(mh.group(1)), "scene": mh.group(2).strip(), "bubbles": []}
            blocks.append(cur)
            continue
        if cur is None:
            cur = {"order": len(blocks) + 1, "scene": "", "bubbles": []}
            blocks.append(cur)
        mt = re.match(r"^\[(ナレーション|擬音|心の声|叫び|セリフ)\]\s*(.+)$", line)
        if mt:
            kmap = {"ナレーション": "narration", "擬音": "sfx", "心の声": "thought", "叫び": "shout", "セリフ": "speech"}
            cur["bubbles"].append({"kind": kmap[mt.group(1)], "speaker": "", "text": mt.group(2).strip("「」『』")})
            continue
        ms = re.match(r"^([^「『:\[\]]+?)[:：]?[「『](.+)[」』]$", line)
        if ms:
            txt = ms.group(2).strip()
            kind = "shout" if txt.endswith(("！", "!")) else "speech"
            cur["bubbles"].append({"kind": kind, "speaker": ms.group(1).strip(), "text": txt})
            continue
        cur["scene"] = (cur["scene"] + " " + line).strip()

    by_order = {p["order"]: i for i, p in enumerate(data["panels"])}
    for blk in blocks:
        idx = by_order.get(blk["order"], blk["order"] - 1)
        if idx < 0 or idx >= len(data["panels"]):
            continue
        p = data["panels"][idx]
        if blk["scene"]:
            p["scene"] = blk["scene"]
        bb = _bbox(p["pts"])
        w, h = bb[2] - bb[0], bb[3] - bb[1]
        for bi, b in enumerate(blk["bubbles"]):
            bx = min(1.0, max(0.0, bb[2] - w * (0.24 + 0.22 * (bi % 3))))
            by = min(1.0, max(0.0, bb[1] + h * (0.24 + 0.22 * (bi // 3))))
            data["bubbles"].append({
                "kind": b["kind"], "speaker": b["speaker"], "text": b["text"],
                "x": bx, "y": by, "scale": 1.0,
            })
    return data


# ---------------------------------------------------------------- 枠線画像 & マスク生成
def _panel_poly_px(p, W, H, gx, gy):
    pts = [(x * W, y * H) for x, y in apply_bleed(p["pts"], p.get("bleed", False))]
    return pts if p.get("bleed", False) else inset_xy(pts, gx, gy)


def render_frames(panels, W, H, gutter_x, line_frac, gutter_y=None):
    if gutter_y is None:
        gutter_y = gutter_x
    img = Image.new("RGB", (W, H), (255, 255, 255))
    dr = ImageDraw.Draw(img)
    lw = max(2, round(line_frac * W))
    gx, gy = gutter_x * W / 2, gutter_y * W / 2
    for p in panels:
        poly = _panel_poly_px(p, W, H, gx, gy)
        dr.polygon(poly, fill=(255, 255, 255))
        if not p.get("borderless", False):
            dr.line(poly + [poly[0]], fill=(0, 0, 0), width=lw, joint="curve")
    return img


def render_panel_masks(panels, W, H, gutter_x, gutter_y=None):
    """各コマの領域を示すグレースケール(L)画像リストを読み順で返す。"""
    if gutter_y is None:
        gutter_y = gutter_x
    gx, gy = gutter_x * W / 2, gutter_y * W / 2
    ordered = sorted(panels, key=lambda p: p.get("order", 0))
    masks = []
    for p in ordered:
        m = Image.new("L", (W, H), 0)
        poly = _panel_poly_px(p, W, H, gx, gy)
        ImageDraw.Draw(m).polygon(poly, fill=255)
        masks.append(m)
    return masks


def render_bubble_mask(bubbles, W, H, size_ratio=0.022):
    """全吹き出し領域のグレースケール(L)マスクを返す。"""
    m = Image.new("L", (W, H), 0)
    dr = ImageDraw.Draw(m)
    base = max(12, int(W * size_ratio))
    for b in bubbles:
        sc = float(b.get("scale", 1.0))
        rx, ry = base * 2.8 * sc, base * 3.6 * sc
        cx, cy = b["x"] * W, b["y"] * H
        dr.ellipse([cx - rx, cy - ry, cx + rx, cy + ry], fill=255)
    return m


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


def describe_layout(panels, lang="ja"):
    rows = rows_of(panels)
    total_h = sum(r["y1"] - r["y0"] for r in rows) or 1
    lines = [f"Total {len(panels)} panels in {len(rows)} rows." if lang == "en" else f"全{len(panels)}コマ。{len(rows)}段(rows)構成。"]
    where = {}
    for ri, r in enumerate(rows):
        widths = [m["x1"] - m["x0"] for m in r["m"]]
        sw = sum(widths) or 1
        names = (", " if lang == "en" else "、").join(
            f"Panel {panels[m['i']]['order']}" if lang == "en" else f"コマ{panels[m['i']]['order']}" for m in r["m"]
        )
        wp = "・".join(f"{round(w / sw * 100)}%" for w in widths)
        hp = round((r["y1"] - r["y0"]) / total_h * 100)
        if lang == "en":
            lines.append(f"Row {ri + 1}: {len(r['m'])} cols, height ~{hp}%, right-to-left: {names} (width {wp}).")
        else:
            lines.append(f"{ri + 1}段目:{len(r['m'])}列(columns)、高さ約{hp}%、右から{names}(幅 {wp})。")
        for ci, m in enumerate(r["m"]):
            where[m["i"]] = f"Row {ri + 1}, #{ci + 1} from right" if lang == "en" else f"{ri + 1}段目・右から{ci + 1}番目"
    return "\n".join(lines), where


def build_prompt(data, text_mode, style="", characters="", ref_notes="", ref_roles=None):
    meta = data.get("meta") or default_meta()
    lang = meta.get("promptLang", "ja")
    style = style.strip() if style and style.strip() else (meta.get("style") or "")
    characters = characters.strip() if characters and characters.strip() else (meta.get("characters") or "")
    ref_notes = ref_notes.strip() if ref_notes and ref_notes.strip() else (meta.get("ref_notes") or "")
    custom_header = (meta.get("customHeader") or "").strip()
    play_overall = (meta.get("play_overall") or "").strip()
    play_intensity = (meta.get("play_intensity") or "normal").strip().lower()

    panels, bubbles = data["panels"], data["bubbles"]
    layout, where = describe_layout(panels, lang)
    order = sorted(range(len(panels)), key=lambda i: panels[i]["order"])
    num = {i: panels[i]["order"] for i in range(len(panels))}

    if custom_header:
        out = [custom_header]
    elif lang == "en":
        out = ["[Purpose] Japanese black-and-white manga page. <Picture 1> is the panel frame layout. "
               "Keep panel positions, sizes, and borders strictly as given. Reading order is right-to-left, top-to-bottom."]
    else:
        out = ["【用途】日本の白黒漫画の原稿1ページ。<Picture 1>はコマ割りの枠線画像で、"
               "枠の位置・大きさ・数・枠線は変更せず、枠の内側にだけ絵を描く。枠からはみ出さない。"
               "読み順は右から左、上から下。"]

    refs = [r.strip() for r in (ref_roles or []) if r and r.strip()]
    if ref_notes.strip():
        refs.append(ref_notes.strip())
    if refs:
        out.append(("[Reference Roles]\n" if lang == "en" else "【参照画像の役割】\n") + "\n".join(refs))
    if characters.strip():
        out.append(("[Characters]\n" if lang == "en" else "【キャラクター】\n") + characters.strip())

    # キャラリファレンス強制スイッチ
    use_char_ref = bool(meta.get("use_char_ref", True))
    if use_char_ref:
        if lang == "en":
            out.append(
                "[Character Reference Lock]\n"
                "All female characters that appear must match the appearance (face, hair, outfit, body type) "
                "of the female reference image (<Picture 2> if provided). "
                "All male characters must match the male reference (<Picture 3> if provided). "
                "Do not invent a different face or hairstyle. Keep poses and actions as specified per panel."
            )
        else:
            out.append(
                "【キャラリファレンス固定】\n"
                "登場する女性キャラクターはすべて女性参照画像（通常 <Picture 2>）の外見"
                "（顔立ち・髪型・服装・体型）に統一する。"
                "男性が登場する場合は男性参照（通常 <Picture 3>）に合わせる。"
                "参照と違う顔・髪型を作らない。ポーズや行動は各コマの指定に従う。"
            )

    # ページ全体のプレイ内容（エロ漫画の連続アクション向け）
    if play_overall:
        if lang == "en":
            intensity_note = {
                "soft": "Keep the depiction relatively restrained.",
                "hard": "Depict the sexual acts and fluids explicitly and clearly.",
                "normal": "Depict the sexual acts clearly with visible contact and body state.",
            }.get(play_intensity, "Depict the sexual acts clearly with visible contact and body state.")
            out.append(f"[Overall Play Sequence]\n{play_overall}\n{intensity_note} "
                       "Each panel shows a distinct frozen moment of the continuous action. "
                       "Keep character appearance consistent across all panels using the reference images.")
        else:
            intensity_note = {
                "soft": "描写は比較的控えめに。",
                "hard": "性行為と液体を明確かつ露骨に描写する。",
                "normal": "接触点・体の向き・液体の状態をはっきり描く。",
            }.get(play_intensity, "接触点・体の向き・液体の状態をはっきり描く。")
            out.append(f"【ページ全体のプレイ】\n{play_overall}\n"
                       f"{intensity_note} 各コマはその連続動作の中の明確な一瞬を描く。"
                       "キャラクターの外見は参照画像に合わせて全コマで一貫させる。")

    out.append(("[Layout]\n" if lang == "en" else "【レイアウト】\n") + layout)

    # 各コマの内容：play があれば優先し、scene を補足として使う
    scenes = []
    for i in order:
        p = panels[i]
        flags = []
        if p.get("bleed"):
            flags.append("bleed to page edge" if lang == "en" else "断ち切り")
        if p.get("borderless"):
            flags.append("borderless" if lang == "en" else "枠線なし")
        fstr = f"[{'/'.join(flags)}] " if flags else ""

        play = (p.get("play") or "").strip()
        scene = (p.get("scene") or "").strip()

        if play and scene:
            content = f"{play}。{scene}" if lang != "en" else f"{play}. {scene}"
        elif play:
            content = play
        elif scene:
            content = scene
        else:
            if play_overall:
                content = ("(Continue the overall play sequence naturally)" if lang == "en"
                           else "(全体のプレイの流れに合わせて自然に描く)")
            else:
                content = ("(Draw naturally following the story)" if lang == "en"
                           else "(状況の指定なし。物語の流れに合わせて描く)")

        # エロ向けの物理的な描写を促す短いヒント
        if play or play_overall:
            if lang == "en":
                content += " Show clear body orientation, contact points, hands, and visible fluids or clothing state."
            else:
                content += " 体の向き・接触点・手の位置・衣服の状態・液体があれば明確に描く。"

        scenes.append(f"Panel {num[i]} ({where[i]}): {fstr}{content}" if lang == "en"
                      else f"コマ{num[i]}({where[i]}):{fstr}{content}")
    out.append(("[Panel Scenes]\n" if lang == "en" else "【各コマの絵】\n") + "\n".join(scenes))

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
                attr = "描き文字" if kind == "sfx" else "縦書き"
                if who and kind in ("speech", "shout", "thought"):
                    attr += f"、{who}のセリフ、口元の近く"
                tlines.append(f"・コマ{num[i]}の{label}({attr}、コマ内の{pos}):「{text}」")
            elif text_mode == TEXT_MODES[1] and kind != "sfx":
                tlines.append(f"・コマ{num[i]}の{label}(空欄、コマ内の{pos})")
    if text_mode == TEXT_MODES[0]:
        out.append("【文字】表示する文字は次の引用のみ。それ以外の文字は一切入れない。\n" + ("\n".join(tlines) or "(なし)"))
    elif text_mode == TEXT_MODES[1]:
        out.append("【文字】吹き出しは描くが中身は空欄にする。文字・擬音・数字は一切入れない。吹き出しの位置:\n" + ("\n".join(tlines) or "(吹き出しなし)"))
    else:
        out.append("【文字】no text, letters or numbers in the image. 吹き出しも描かない。")
    if style.strip():
        out.append(("[Style] " if lang == "en" else "【画風】") + style.strip())
    return "\n\n".join(out)


# ---------------------------------------------------------------- 写植 v2 (縦書き・縦中横・吹き出し形状・しっぽ)
_VERT_ROT = set("ー—―…~〜()（）「」『』[]【】〈〉《》-")
_VERT_SHIFT = set("。、，．")
_SMALL_KANA = set("ぁぃぅぇぉっゃゅょゎァィゥェォッャュョヮ")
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


def _tokenize_vertical(text):
    """縦中横(!?, !!, 2桁半角数字)を1トークンにまとめる。"""
    tokens, i, n = [], 0, len(text)
    while i < n:
        pair = text[i:i + 2]
        if len(pair) == 2 and (pair in ("!?", "?!", "!!", "！？", "？！", "！！") or (pair.isdigit() and pair.isascii())):
            tokens.append(pair)
            i += 2
        else:
            tokens.append(text[i])
            i += 1
    return tokens


def _draw_token(img, dr, tok, cx, cy, font, tcy_font, size, fill, stroke_w, stroke_fill):
    if len(tok) == 2:
        dr.text((cx, cy), tok, font=tcy_font, fill=fill, anchor="mm", stroke_width=stroke_w, stroke_fill=stroke_fill)
        return
    ch = tok
    if ch in _VERT_ROT:
        tmp = Image.new("RGBA", (size * 2, size * 2), (0, 0, 0, 0))
        ImageDraw.Draw(tmp).text((size, size), ch, font=font, fill=fill, anchor="mm", stroke_width=stroke_w, stroke_fill=stroke_fill)
        tmp = tmp.rotate(-90)
        img.paste(tmp, (int(cx - size), int(cy - size)), tmp)
        return
    if ch in _VERT_SHIFT:
        cx, cy = cx + size * 0.45, cy - size * 0.45
    elif ch in _SMALL_KANA:
        cx, cy = cx + size * 0.12, cy - size * 0.08
    dr.text((cx, cy), ch, font=font, fill=fill, anchor="mm", stroke_width=stroke_w, stroke_fill=stroke_fill)


def _draw_bubble_bg(dr, kind, cx, cy, ax, ay, left, top, bw, bh, size, tail_px=None):
    w_line = max(2, size // 12)
    if tail_px and kind in ("speech", "shout"):
        tx, ty = tail_px
        ang = math.atan2(ty - cy, tx - cx)
        px, py = -math.sin(ang) * size * 0.45, math.cos(ang) * size * 0.45
        tri = [(cx + px, cy + py), (tx, ty), (cx - px, cy - py)]
        dr.polygon(tri, fill=(255, 255, 255), outline=(0, 0, 0))
    if kind == "speech":
        dr.ellipse([cx - ax, cy - ay, cx + ax, cy + ay], fill=(255, 255, 255), outline=(0, 0, 0), width=w_line)
    elif kind == "thought":
        n_bumps = 12
        for i in range(n_bumps):
            a = 2 * math.pi * i / n_bumps
            bx, by = cx + math.cos(a) * ax * 0.82, cy + math.sin(a) * ay * 0.82
            r = max(ax, ay) * 0.34
            dr.ellipse([bx - r, by - r, bx + r, by + r], fill=(255, 255, 255), outline=(0, 0, 0), width=w_line)
        dr.ellipse([cx - ax * 0.86, cy - ay * 0.86, cx + ax * 0.86, cy + ay * 0.86], fill=(255, 255, 255))
    elif kind == "shout":
        spikes, pts = 18, []
        for i in range(spikes * 2):
            a = math.pi * i / spikes
            mult = 1.25 if i % 2 == 0 else 0.90
            pts.append((cx + math.cos(a) * ax * mult, cy + math.sin(a) * ay * mult))
        dr.polygon(pts, fill=(255, 255, 255), outline=(0, 0, 0))
        dr.line(pts + [pts[0]], fill=(0, 0, 0), width=w_line, joint="curve")
    elif kind == "narration":
        p = size * 0.5
        dr.rectangle([left - p, top - p, left + bw + p, top + bh + p], fill=(255, 255, 255), outline=(0, 0, 0), width=max(2, size // 14))


def letter_page(img, data, font_path="", size_ratio=0.022, max_rows=8, draw_bubble=True):
    img = img.convert("RGB")
    W, H = img.size
    fpath = find_font(font_path)
    dr = ImageDraw.Draw(img)
    base = max(10, int(W * size_ratio))
    for b in data.get("bubbles", []):
        raw_text = (b.get("text") or "").replace("\\n", "\n")
        if not raw_text.strip():
            continue
        kind = b.get("kind", "speech")
        sc = float(b.get("scale", 1.0))
        size = max(8, int(base * (2.2 if kind == "sfx" else 1.0) * sc))
        font = ImageFont.truetype(fpath, size)
        tcy_font = ImageFont.truetype(fpath, max(8, int(size * 0.68)))
        rows = max(2, max_rows if kind != "sfx" else 6)

        # 改行は強制改列として分割
        cols = []
        for seg in raw_text.split("\n"):
            toks = _tokenize_vertical(seg)
            if not toks:
                continue
            for i in range(0, len(toks), rows):
                cols.append(toks[i:i + rows])
        if not cols:
            continue

        cw, lh = int(size * 1.2), int(size * 1.05)
        bw, bh = cw * len(cols), lh * max(len(c) for c in cols)
        cx, cy = b["x"] * W, b["y"] * H
        left, top = cx - bw / 2, cy - bh / 2

        if draw_bubble and kind != "sfx":
            ax, ay = bw / 2 * 1.42 + size * 0.4, bh / 2 * 1.42 + size * 0.4
            tail_px = (b["tail"][0] * W, b["tail"][1] * H) if isinstance(b.get("tail"), list) and len(b["tail"]) == 2 else None
            _draw_bubble_bg(dr, kind, cx, cy, ax, ay, left, top, bw, bh, size, tail_px)

        sw = max(2, size // 8) if kind == "sfx" else 0
        for ci, col in enumerate(cols):
            x = left + bw - cw * (ci + 0.5)
            for ri, tok in enumerate(col):
                y = top + lh * (ri + 0.5)
                _draw_token(img, dr, tok, x, y, font, tcy_font, size, (0, 0, 0), sw, (255, 255, 255))
    return img
