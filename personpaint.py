"""YOLO またはグラフィカルなボックス/ポイント指定 → SAM 2 でセグメント(動画追跡対応) → 単色で塗りつぶす。

機能:
- グラフィカルな SAM 2 指定(prompts_json): 画像上で複数人物にボックスや正(+)・負(-)ポイントを配置
- リアルタイム・マスクプレビュー API (/h3comic/sam2_preview): ブラウザ上で即座に抽出結果を確認
- prompts_json が空の場合は従来の YOLO 自動検出 + person_indices にフォールバック
- color_mode: single(全員同色) / per_person(人物ごとに別色)
- H3 の画像編集に渡す「参照の役割文」を出力
"""
import asyncio
import base64
import contextlib
import io
import json
import os
import shutil
import tempfile
import urllib.request

import numpy as np
import torch
from PIL import Image, ImageDraw, ImageFilter, ImageOps

import folder_paths

CATEGORY = "H3 Comic"

SAM2_BASE_URL = "https://dl.fbaipublicfiles.com/segment_anything_2/092824/"
SAM2_MODELS = {
    "sam2.1_hiera_tiny": ("configs/sam2.1/sam2.1_hiera_t.yaml", "sam2.1_hiera_tiny.pt"),
    "sam2.1_hiera_small": ("configs/sam2.1/sam2.1_hiera_s.yaml", "sam2.1_hiera_small.pt"),
    "sam2.1_hiera_base_plus": ("configs/sam2.1/sam2.1_hiera_b+.yaml", "sam2.1_hiera_base_plus.pt"),
    "sam2.1_hiera_large": ("configs/sam2.1/sam2.1_hiera_l.yaml", "sam2.1_hiera_large.pt"),
}
YOLO_MODELS = ["yolov8n.pt", "yolov8m.pt", "yolov8x.pt", "yolo11n.pt", "yolo11m.pt", "yolo11x.pt"]
PALETTE = ["#00FF00", "#FF00FF", "#00FFFF", "#FFFF00", "#FF8000", "#0080FF"]
_COLOR_NAMES = {"赤": (255, 0, 0), "緑": (0, 255, 0), "青": (0, 0, 255), "黄": (255, 255, 0),
                "マゼンタ": (255, 0, 255), "シアン": (0, 255, 255), "オレンジ": (255, 128, 0),
                "水色": (0, 128, 255), "白": (255, 255, 255), "黒": (0, 0, 0)}
_YOLO_CACHE = {}
_SAM2_CACHE = {}
_LAST_FRAME_CACHE = {}


# ---------------------------------------------------------------- ユーティリティ(純粋関数)
def parse_color(text):
    t = (text or "").strip().lstrip("#")
    if len(t) == 3:
        t = "".join(c * 2 for c in t)
    try:
        return int(t[0:2], 16), int(t[2:4], 16), int(t[4:6], 16)
    except Exception:
        raise ValueError(f"色の指定が不正です: '{text}' (例: #00FF00)")


def color_name(rgb):
    return min(_COLOR_NAMES, key=lambda k: sum((a - b) ** 2 for a, b in zip(_COLOR_NAMES[k], rgb)))


def parse_indices(text, n):
    """'1,3' / '1-3' / '' → 0始まりの添字リスト(空文字=全員)。範囲外は無視。"""
    if not (text or "").strip():
        return list(range(n))
    out = set()
    for tok in text.replace("、", ",").replace(" ", ",").split(","):
        tok = tok.strip()
        if not tok:
            continue
        try:
            if "-" in tok:
                a, b = tok.split("-", 1)
                out.update(range(int(a), int(b) + 1))
            else:
                out.add(int(tok))
        except ValueError:
            print(f"[H3 PersonPaint] 無視した指定: '{tok}'")
    return sorted(i - 1 for i in out if 1 <= i <= n)


def parse_prompts(prompts_json, W, H):
    """正規化座標の prompts_json を SAM 2 用のピクセル座標オブジェクトリストへ変換。"""
    if not isinstance(prompts_json, str) or not prompts_json.strip():
        return []
    try:
        raw = json.loads(prompts_json)
    except Exception:
        return []
    objs = raw.get("objects") if isinstance(raw, dict) else None
    if not isinstance(objs, list):
        return []

    out = []
    for idx, o in enumerate(objs, start=1):
        if not isinstance(o, dict):
            continue
        box_px = None
        b = o.get("box")
        if isinstance(b, (list, tuple)) and len(b) == 4:
            x0, y0, x1, y1 = [float(v) for v in b]
            x0, x1 = sorted((max(0.0, min(1.0, x0)), max(0.0, min(1.0, x1))))
            y0, y1 = sorted((max(0.0, min(1.0, y0)), max(0.0, min(1.0, y1))))
            if (x1 - x0) * W >= 4 and (y1 - y0) * H >= 4:
                box_px = np.array([x0 * W, y0 * H, x1 * W, y1 * H], dtype=np.float32)

        pts_px, lbs = [], []
        for p in (o.get("points") or []):
            if isinstance(p, dict) and "x" in p and "y" in p:
                px = max(0.0, min(1.0, float(p["x"]))) * W
                py = max(0.0, min(1.0, float(p["y"]))) * H
                lb = 1 if int(p.get("label", 1)) > 0 else 0
                pts_px.append([px, py])
                lbs.append(lb)

        if box_px is None and not pts_px:
            continue
        out.append({
            "id": int(o.get("id") or idx),
            "label": str(o.get("label") or "").strip(),
            "color": str(o.get("color") or PALETTE[(idx - 1) % len(PALETTE)]),
            "box": box_px,
            "points": np.array(pts_px, dtype=np.float32) if pts_px else None,
            "labels": np.array(lbs, dtype=np.int32) if lbs else None,
        })
    return out


def dilate_labels(labels, r):
    """ラベルマップ(B,H,W uint8)を各ラベルごとに r px 膨張(既存ラベルは奪わない)。"""
    if r <= 0:
        return labels
    k = 2 * r + 1
    out = labels.copy()
    for f in range(labels.shape[0]):
        lf = labels[f]
        if not lf.any():
            continue
        res = lf.copy()
        for oid in np.unique(lf[lf > 0]):
            m = np.asarray(Image.fromarray(((lf == oid) * 255).astype(np.uint8)).filter(ImageFilter.MaxFilter(k))) > 0
            res[m & (res == 0)] = oid
        out[f] = res
    return out


def paint_images(images, labels, colors, opacity):
    """images: (B,H,W,3) float32 0-1 / labels: (B,H,W) uint8 / colors: ラベル1.. の RGB(0-1)"""
    out = images.copy()
    for f in range(images.shape[0]):
        for oid, col in enumerate(colors, start=1):
            m = labels[f] == oid
            if m.any():
                out[f][m] = out[f][m] * (1.0 - opacity) + np.asarray(col, np.float32) * opacity
    return out


def draw_preview(frame, boxes, selected, prompted_objs=None):
    """検出した人物または手動指定のボックス/ポイントを描画する。frame: (H,W,3) float32 0-1"""
    img = Image.fromarray((frame[..., :3] * 255).clip(0, 255).astype(np.uint8))
    dr = ImageDraw.Draw(img)
    lw = max(2, round(max(img.size) / 250))

    if prompted_objs:
        for i, o in enumerate(prompted_objs, start=1):
            col = parse_color(o["color"])
            if o["box"] is not None:
                b = o["box"]
                dr.rectangle([float(b[0]), float(b[1]), float(b[2]), float(b[3])], outline=col, width=lw)
                s = max(14, lw * 6)
                tag = o["label"] or str(i)
                dr.rectangle([float(b[0]), float(b[1]), float(b[0]) + s * max(1.3, len(tag) * 0.7), float(b[1]) + s * 1.4], fill=col)
                dr.text((float(b[0]) + s * 0.25, float(b[1]) + s * 0.2), tag, fill=(0, 0, 0))
            if o["points"] is not None:
                r = max(5, lw * 2)
                for pt, lb in zip(o["points"], o["labels"]):
                    px, py = float(pt[0]), float(pt[1])
                    pcol = (46, 204, 113) if lb > 0 else (231, 76, 60)
                    dr.ellipse([px - r, py - r, px + r, py + r], fill=pcol, outline=(255, 255, 255), width=max(1, lw // 2))
        return np.asarray(img).astype(np.float32) / 255.0

    for i, b in enumerate(boxes):
        col = (255, 220, 0) if i in selected else (150, 150, 150)
        dr.rectangle([float(b[0]), float(b[1]), float(b[2]), float(b[3])], outline=col, width=lw)
        s = max(14, lw * 6)
        dr.rectangle([float(b[0]), float(b[1]), float(b[0]) + s * 1.3, float(b[1]) + s * 1.4], fill=col)
        dr.text((float(b[0]) + s * 0.35, float(b[1]) + s * 0.2), str(i + 1), fill=(0, 0, 0))
    return np.asarray(img).astype(np.float32) / 255.0


def make_role_text(n, color_mode, hexes, replace_with, object_labels=None):
    who = (replace_with or "キャラクター").strip()
    if object_labels and any(object_labels):
        parts = []
        for idx, h in enumerate(hexes):
            lbl = (object_labels[idx] if idx < len(object_labels) else "") or who
            parts.append(f"{color_name(parse_color(h))}({h.upper()})の人物を{lbl}")
        return (f"<Picture {n}>は構図の参照画像。色で塗り分けられた人物の位置・大きさ・ポーズ・向きを維持し、"
                + "、".join(parts) + "に置き換える。塗りつぶし以外の背景・構図・カメラアングルはそのまま維持する。")
    if color_mode == "single" or len(hexes) <= 1:
        h = hexes[0] if hexes else "#00FF00"
        return (f"<Picture {n}>は構図の参照画像。{color_name(parse_color(h))}({h.upper()})で塗りつぶされた人物の"
                f"位置・大きさ・ポーズ・向きを維持し、その人物を{who}に置き換える。"
                "塗りつぶし以外の背景・構図・カメラアングルはそのまま維持する。")
    cols = "、".join(f"{color_name(parse_color(h))}の人物" for h in hexes)
    return (f"<Picture {n}>は構図の参照画像。色で塗り分けられた人物({cols})の位置・大きさ・ポーズ・向きを維持し、"
            f"それぞれを{who}に置き換える。塗りつぶし以外の背景・構図・カメラアングルはそのまま維持する。")


class _NoBar:
    def update(self, n=1):
        pass


def _pbar(total):
    try:
        from comfy.utils import ProgressBar
        return ProgressBar(total)
    except Exception:
        return _NoBar()


# ---------------------------------------------------------------- モデル(遅延ロード)
def _sam2_dir():
    d = os.path.join(folder_paths.models_dir, "sam2")
    os.makedirs(d, exist_ok=True)
    return d


def _download(url, dst):
    if os.path.exists(dst):
        return
    print(f"[H3 PersonPaint] downloading {url}")
    tmp = dst + ".part"
    urllib.request.urlretrieve(url, tmp)
    os.replace(tmp, dst)


def _get_yolo(name):
    if name not in _YOLO_CACHE:
        try:
            from ultralytics import YOLO
        except ImportError as e:
            raise RuntimeError("ultralytics が未インストールです。  pip install ultralytics") from e
        _YOLO_CACHE[name] = YOLO(name)
    return _YOLO_CACHE[name]


def load_sam2_model(model_name, precision="auto"):
    key = (model_name, precision)
    if key in _SAM2_CACHE:
        return _SAM2_CACHE[key]
    import comfy.model_management as mm
    try:
        from hydra import initialize_config_module
        from hydra.core.global_hydra import GlobalHydra
        from sam2.build_sam import build_sam2_video_predictor
    except ImportError as e:
        raise RuntimeError("SAM 2 が未インストールです。  pip install git+https://github.com/facebookresearch/sam2.git") from e

    cfg, ckpt_name = SAM2_MODELS[model_name]
    ckpt = os.path.join(_sam2_dir(), ckpt_name)
    _download(SAM2_BASE_URL + ckpt_name, ckpt)

    device = mm.get_torch_device()
    if precision == "auto":
        precision = ("bf16" if torch.cuda.is_bf16_supported() else "fp16") if device.type == "cuda" else "fp32"
    dtype = {"bf16": torch.bfloat16, "fp16": torch.float16, "fp32": torch.float32}[precision]
    if device.type != "cuda":
        dtype = torch.float32
    if GlobalHydra.instance().is_initialized():
        GlobalHydra.instance().clear()
    initialize_config_module("sam2", version_base="1.2")
    predictor = build_sam2_video_predictor(cfg, ckpt, device=device)
    amp = contextlib.nullcontext if dtype == torch.float32 else (lambda: torch.autocast(device.type, dtype=dtype))
    bundle = {"predictor": predictor, "device": device, "amp": amp, "model_name": model_name}
    _SAM2_CACHE[key] = bundle
    return bundle


def detect_persons(frame, detector, conf):
    """frame: (H,W,3) float32 0-1 → 人物ボックス (N,4) float32 を左→右に並べて返す"""
    rgb = (frame[..., :3] * 255.0).clip(0, 255).astype(np.uint8)
    bgr = np.ascontiguousarray(rgb[..., ::-1])
    res = _get_yolo(detector).predict(bgr, classes=[0], conf=conf, verbose=False)[0]
    boxes = res.boxes.xyxy.cpu().numpy().astype(np.float32)
    return boxes[np.argsort((boxes[:, 0] + boxes[:, 2]) / 2)] if len(boxes) else boxes


def segment_persons(sam2_model, images, idx, boxes=None, mode="single_frame_only", prompted_objs=None):
    """SAM 2 でマスク生成(ボックス / ポイント併用・動画追跡対応)。返り値: (B,H,W) uint8 ラベル(1..N、0=背景)"""
    B, H, W, _ = images.shape
    predictor, amp = sam2_model["predictor"], sam2_model["amp"]
    labels = np.zeros((B, H, W), dtype=np.uint8)

    if prompted_objs is not None:
        items = [(i, o["box"], o["points"], o["labels"]) for i, o in enumerate(prompted_objs, start=1)]
    else:
        items = [(i, box, None, None) for i, box in enumerate(boxes or [], start=1)]
    if not items:
        return labels

    def put(f, obj_ids, logits):
        for k, oid in enumerate(obj_ids):
            m = (logits[k, 0] > 0.0).cpu().numpy()
            labels[f][m & (labels[f] == 0)] = int(oid)

    single = mode == "single_frame_only"
    frame_ids = [idx] if single else list(range(B))
    start = 0 if single else idx
    tmp_dir = tempfile.mkdtemp(prefix="h3_personpaint_")
    try:
        bar = _pbar(len(frame_ids))
        for local_i, fi in enumerate(frame_ids):
            rgb = (images[fi][..., :3] * 255.0).clip(0, 255).astype(np.uint8)
            Image.fromarray(rgb).save(os.path.join(tmp_dir, f"{local_i:05d}.jpg"), quality=95)
            bar.update(1)
        with torch.inference_mode(), amp():
            state = predictor.init_state(video_path=tmp_dir, offload_video_to_cpu=True)
            last = None
            for obj_id, box, pts, lbs in items:
                kwargs = {"frame_idx": start, "obj_id": obj_id}
                if box is not None:
                    kwargs["box"] = box
                if pts is not None and lbs is not None:
                    kwargs["points"] = pts
                    kwargs["labels"] = lbs
                last = predictor.add_new_points_or_box(state, **kwargs)
            if single:
                _, obj_ids, logits = last
                put(idx, obj_ids, logits)
            else:
                bar = _pbar(B)
                for f, obj_ids, logits in predictor.propagate_in_video(state, start_frame_idx=start, reverse=False):
                    put(f, obj_ids, logits)
                    bar.update(1)
                if start > 0:
                    for f, obj_ids, logits in predictor.propagate_in_video(state, start_frame_idx=start, reverse=True):
                        put(f, obj_ids, logits)
            predictor.reset_state(state)
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)
        try:
            import comfy.model_management as mm
            mm.soft_empty_cache()
        except Exception:
            pass
    return labels


# ---------------------------------------------------------------- ノード
class H3SAM2ModelLoader:
    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {
            "model_name": (list(SAM2_MODELS.keys()), {"default": "sam2.1_hiera_small"}),
            "precision": (["auto", "bf16", "fp16", "fp32"], {"default": "auto"}),
        }}

    RETURN_TYPES = ("SAM2_VIDEO_MODEL",)
    RETURN_NAMES = ("sam2_model",)
    FUNCTION = "load"
    CATEGORY = CATEGORY

    def load(self, model_name, precision):
        return (load_sam2_model(model_name, precision),)


class H3PersonPaint:
    """人物をグラフィカル(ボックス/ポイント)またはYOLOで指定してSAM 2でセグメント→単色で塗る。"""
    CATEGORY = CATEGORY
    FUNCTION = "run"
    RETURN_TYPES = ("IMAGE", "MASK", "IMAGE", "INT", "STRING")
    RETURN_NAMES = ("images", "mask", "detection_preview", "person_count", "role_text")

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "sam2_model": ("SAM2_VIDEO_MODEL",),
                "images": ("IMAGE",),
                "frame_index": ("INT", {"default": 0, "min": 0, "max": 100000, "step": 1}),
                "mode": (["single_frame_only", "track_whole_video"], {"default": "single_frame_only"}),
                "detector": (YOLO_MODELS, {"default": "yolov8x.pt"}),
                "detect_confidence": ("FLOAT", {"default": 0.4, "min": 0.01, "max": 1.0, "step": 0.01}),
                "person_indices": ("STRING", {"default": "", "tooltip": "YOLO自動検出時に塗る人物番号(左から1,2,…)。prompts_json 指定時は無視"}),
                "color": ("STRING", {"default": "#00FF00"}),
                "color_mode": (["single", "per_person"], {"default": "single"}),
                "opacity": ("FLOAT", {"default": 1.0, "min": 0.0, "max": 1.0, "step": 0.05}),
                "mask_dilate": ("INT", {"default": 3, "min": 0, "max": 100, "step": 1}),
                "picture_number": ("INT", {"default": 2, "min": 1, "max": 16}),
                "replace_with": ("STRING", {"default": "キャラクター"}),
            },
            "optional": {
                "prompts_json": ("STRING", {"multiline": False, "default": "",
                                            "tooltip": "グラフィカルSAMエディタで指定したボックス/ポイントJSON"}),
            },
            "hidden": {"unique_id": "UNIQUE_ID"},
        }

    def run(self, sam2_model, images, frame_index, mode, detector, detect_confidence, person_indices,
            color, color_mode, opacity, mask_dilate, picture_number, replace_with,
            prompts_json="", unique_id=None):
        imgs = images.cpu().numpy()[..., :3].astype(np.float32)
        B, H, W, _ = imgs.shape
        idx = min(max(frame_index, 0), B - 1)
        if idx != frame_index:
            print(f"[H3 PersonPaint] frame_index {frame_index} は範囲外のため {idx} に補正しました (全{B}フレーム)")

        # エディタ用フォールバックキャッシュ保存
        if unique_id is not None:
            _LAST_FRAME_CACHE[str(unique_id)] = (imgs[idx] * 255.0).clip(0, 255).astype(np.uint8)

        first_hex = "#" + color.strip().lstrip("#") if color.strip() else "#00FF00"
        parse_color(first_hex)

        prompted = parse_prompts(prompts_json, W, H)
        if prompted:
            print(f"[H3 PersonPaint] frame {idx}: グラフィカル指定 {len(prompted)} オブジェクト")
            preview = torch.from_numpy(draw_preview(imgs[idx], [], set(), prompted_objs=prompted))[None,]
            labels = segment_persons(sam2_model, imgs, idx, mode=mode, prompted_objs=prompted)
            labels = dilate_labels(labels, mask_dilate)
            if color_mode == "single":
                hexes = [first_hex] * len(prompted)
            else:
                hexes = [("#" + o["color"].strip().lstrip("#")) for o in prompted]
            obj_labels = [o["label"] for o in prompted]
            colors = [np.array(parse_color(h), np.float32) / 255.0 for h in hexes]
            out = paint_images(imgs, labels, colors, opacity)
            role = make_role_text(picture_number, color_mode,
                                  hexes if (color_mode == "per_person" or any(obj_labels)) else hexes[:1],
                                  replace_with, object_labels=obj_labels)
            return (torch.from_numpy(out), torch.from_numpy((labels > 0).astype(np.float32)), preview, len(prompted), role)

        # prompts_json が空なら従来の YOLO 自動検出へフォールバック
        boxes = detect_persons(imgs[idx], detector, detect_confidence)
        print(f"[H3 PersonPaint] frame {idx}: YOLO {len(boxes)} 人検出")
        sel = parse_indices(person_indices, len(boxes))
        preview = torch.from_numpy(draw_preview(imgs[idx], boxes, set(sel)))[None,]
        if not sel:
            return (images, torch.zeros((B, H, W), dtype=torch.float32), preview, 0,
                    make_role_text(picture_number, "single", [first_hex], replace_with))

        labels = segment_persons(sam2_model, imgs, idx, boxes=boxes[sel], mode=mode)
        labels = dilate_labels(labels, mask_dilate)

        if color_mode == "per_person":
            hexes = [first_hex] + [h for h in PALETTE if h.upper() != first_hex.upper()]
            hexes = hexes[:len(sel)]
        else:
            hexes = [first_hex] * len(sel)
        colors = [np.array(parse_color(h), np.float32) / 255.0 for h in hexes]
        out = paint_images(imgs, labels, colors, opacity)
        role = make_role_text(picture_number, color_mode, hexes if color_mode == "per_person" else hexes[:1], replace_with)
        return (torch.from_numpy(out), torch.from_numpy((labels > 0).astype(np.float32)), preview, len(sel), role)


# ---------------------------------------------------------------- SAM 2 プレビュー & キャッシュAPI
def _load_preview_frame(src):
    kind = (src or {}).get("type", "")
    if kind == "video":
        from . import video_frame as vf
        p = vf.resolve_video_path(src.get("filename", ""))
        rgb, _, _, _ = vf.read_frame(p, int(src.get("frame_index", 0)))
        batch = vf.apply_crop_resize(rgb[None, ...], crop_json=src.get("crop_json", ""), max_size=int(src.get("max_size", 0) or 0))
        return batch[0]
    if kind == "image":
        name = src.get("filename", "")
        sub = src.get("subfolder", "")
        rel = os.path.join(sub, name) if sub else name
        p = folder_paths.get_annotated_filepath(rel)
        real = os.path.realpath(p)
        allowed = [os.path.realpath(d) for d in (folder_paths.get_input_directory(), folder_paths.get_output_directory(), folder_paths.get_temp_directory())]
        if not any(real == d or real.startswith(d + os.sep) for d in allowed):
            raise PermissionError("許可されたフォルダ外の画像は読み込めません。")
        return np.asarray(ImageOps.exif_transpose(Image.open(real)).convert("RGB"))
    if kind == "cache":
        nid = str(src.get("node_id", ""))
        if nid in _LAST_FRAME_CACHE:
            return _LAST_FRAME_CACHE[nid]
        raise FileNotFoundError("キャッシュされたフレームがありません。一度ノードを実行してください。")
    if kind == "data_url":
        raw = str(src.get("data_url", ""))
        if "," in raw:
            raw = raw.split(",", 1)[1]
        img = Image.open(io.BytesIO(base64.b64decode(raw))).convert("RGB")
        return np.asarray(img)
    raise ValueError("画像ソースが指定されていません。")


try:
    from aiohttp import web
    from server import PromptServer

    @PromptServer.instance.routes.get("/h3comic/personpaint_last_frame")
    async def _last_frame_route(request):
        nid = str(request.query.get("node_id", ""))
        arr = _LAST_FRAME_CACHE.get(nid)
        if arr is None:
            return web.json_response({"error": "no cached frame"}, status=404)
        buf = io.BytesIO()
        Image.fromarray(arr).save(buf, format="JPEG", quality=90)
        return web.Response(body=buf.getvalue(), content_type="image/jpeg")

    @PromptServer.instance.routes.post("/h3comic/sam2_preview")
    async def _sam2_preview_route(request):
        """グラフィカルSAMエディタからの1フレーム即時マスクプレビュー要求を処理する。"""
        try:
            body = await request.json()
            src = body.get("image_source") or {}
            prompts_str = json.dumps(body.get("prompts") or {})
            model_name = body.get("model_name") or "sam2.1_hiera_small"
            if model_name not in SAM2_MODELS:
                model_name = "sam2.1_hiera_small"
            dilate = max(0, min(50, int(body.get("mask_dilate", 3) or 0)))

            def _infer():
                rgb = _load_preview_frame(src)
                H, W, _ = rgb.shape
                objs = parse_prompts(prompts_str, W, H)
                if not objs:
                    return None
                sam2 = next(iter(_SAM2_CACHE.values()), None)
                if sam2 is None or sam2.get("model_name") != model_name:
                    sam2 = load_sam2_model(model_name, "auto")
                imgs = (rgb.astype(np.float32) / 255.0)[None, ...]
                labels = segment_persons(sam2, imgs, 0, mode="single_frame_only", prompted_objs=objs)
                labels = dilate_labels(labels, dilate)
                rgba = np.zeros((H, W, 4), dtype=np.uint8)
                for oid, o in enumerate(objs, start=1):
                    m = labels[0] == oid
                    if m.any():
                        r, g, b = parse_color(o["color"])
                        rgba[m] = [r, g, b, 150]
                buf = io.BytesIO()
                Image.fromarray(rgba, mode="RGBA").save(buf, format="PNG")
                return base64.b64encode(buf.getvalue()).decode("ascii")

            b64 = await asyncio.get_running_loop().run_in_executor(None, _infer)
            return web.json_response({"mask_png": f"data:image/png;base64,{b64}" if b64 else ""})
        except Exception as e:
            return web.json_response({"error": str(e)}, status=400)

except Exception:
    pass


NODE_CLASS_MAPPINGS = {"H3SAM2ModelLoader": H3SAM2ModelLoader, "H3PersonPaint": H3PersonPaint}
NODE_DISPLAY_NAME_MAPPINGS = {
    "H3SAM2ModelLoader": "H3 Comic: Load SAM2 Model",
    "H3PersonPaint": "H3 Comic: Person Paint (グラフィカル SAM2 / YOLO)",
}
