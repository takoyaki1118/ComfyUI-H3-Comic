"""YOLO で人物を検出 → SAM 2 でセグメント(動画なら追跡)→ 単色で塗りつぶす。

元の PersonPaint ノードを H3 Comic に組み込んだもの。変更点:
- ノード名を H3 接頭辞に(元パッケージと同時に入れても衝突しない)
- 人物を左→右に番号付けし、person_indices で塗る人を選べる / 検出結果のプレビューを出力
- color_mode: single(全員同色) / per_person(人物ごとに別色)
- H3 の画像編集に渡す「参照の役割文」を出力
- cv2 不要(PIL + numpy)。重い依存(ultralytics / sam2)は実行時に遅延 import
"""
import contextlib
import os
import shutil
import tempfile
import urllib.request

import numpy as np
import torch
from PIL import Image, ImageDraw, ImageFilter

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


def draw_preview(frame, boxes, selected):
    """検出した人物に番号つきの枠を描く(選択=黄、非選択=灰)。frame: (H,W,3) float32 0-1"""
    img = Image.fromarray((frame[..., :3] * 255).clip(0, 255).astype(np.uint8))
    dr = ImageDraw.Draw(img)
    lw = max(2, round(max(img.size) / 250))
    for i, b in enumerate(boxes):
        col = (255, 220, 0) if i in selected else (150, 150, 150)
        dr.rectangle([float(b[0]), float(b[1]), float(b[2]), float(b[3])], outline=col, width=lw)
        s = max(14, lw * 6)
        dr.rectangle([float(b[0]), float(b[1]), float(b[0]) + s * 1.3, float(b[1]) + s * 1.4], fill=col)
        dr.text((float(b[0]) + s * 0.35, float(b[1]) + s * 0.2), str(i + 1), fill=(0, 0, 0))
    return np.asarray(img).astype(np.float32) / 255.0


def make_role_text(n, color_mode, hexes, replace_with):
    who = (replace_with or "キャラクター").strip()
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


def detect_persons(frame, detector, conf):
    """frame: (H,W,3) float32 0-1 → 人物ボックス (N,4) float32 を左→右に並べて返す"""
    rgb = (frame[..., :3] * 255.0).clip(0, 255).astype(np.uint8)
    bgr = np.ascontiguousarray(rgb[..., ::-1])
    res = _get_yolo(detector).predict(bgr, classes=[0], conf=conf, verbose=False)[0]
    boxes = res.boxes.xyxy.cpu().numpy().astype(np.float32)
    return boxes[np.argsort((boxes[:, 0] + boxes[:, 2]) / 2)] if len(boxes) else boxes


def segment_persons(sam2_model, images, idx, boxes, mode):
    """SAM 2 でマスク生成(track_whole_video なら前後へ追跡)。返り値: (B,H,W) uint8 ラベル(1..N、0=背景)"""
    B, H, W, _ = images.shape
    predictor, amp = sam2_model["predictor"], sam2_model["amp"]
    labels = np.zeros((B, H, W), dtype=np.uint8)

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
            for obj_id, box in enumerate(boxes, start=1):
                last = predictor.add_new_points_or_box(state, frame_idx=start, obj_id=obj_id, box=box)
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
        return ({"predictor": predictor, "device": device, "amp": amp},)


class H3PersonPaint:
    """人物を検出して単色で塗る。H3 の画像編集に渡す構図参照(と役割文)を作る。"""
    CATEGORY = CATEGORY
    FUNCTION = "run"
    RETURN_TYPES = ("IMAGE", "MASK", "IMAGE", "INT", "STRING")
    RETURN_NAMES = ("images", "mask", "detection_preview", "person_count", "role_text")

    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {
            "sam2_model": ("SAM2_VIDEO_MODEL",),
            "images": ("IMAGE",),
            "frame_index": ("INT", {"default": 0, "min": 0, "max": 100000, "step": 1}),
            "mode": (["single_frame_only", "track_whole_video"], {"default": "single_frame_only"}),
            "detector": (YOLO_MODELS, {"default": "yolov8x.pt"}),
            "detect_confidence": ("FLOAT", {"default": 0.4, "min": 0.01, "max": 1.0, "step": 0.01}),
            "person_indices": ("STRING", {"default": "", "tooltip": "塗る人物の番号(左から1,2,…)。例: 1,3 / 1-2。空欄=全員。番号は detection_preview で確認"}),
            "color": ("STRING", {"default": "#00FF00"}),
            "color_mode": (["single", "per_person"], {"default": "single"}),
            "opacity": ("FLOAT", {"default": 1.0, "min": 0.0, "max": 1.0, "step": 0.05}),
            "mask_dilate": ("INT", {"default": 3, "min": 0, "max": 100, "step": 1}),
            "picture_number": ("INT", {"default": 2, "min": 1, "max": 16}),
            "replace_with": ("STRING", {"default": "キャラクター"}),
        }}

    def run(self, sam2_model, images, frame_index, mode, detector, detect_confidence, person_indices,
            color, color_mode, opacity, mask_dilate, picture_number, replace_with):
        imgs = images.cpu().numpy()[..., :3].astype(np.float32)
        B, H, W, _ = imgs.shape
        idx = min(max(frame_index, 0), B - 1)
        if idx != frame_index:
            print(f"[H3 PersonPaint] frame_index {frame_index} は範囲外のため {idx} に補正しました (全{B}フレーム)")

        boxes = detect_persons(imgs[idx], detector, detect_confidence)
        print(f"[H3 PersonPaint] frame {idx}: {len(boxes)} 人検出")
        sel = parse_indices(person_indices, len(boxes))
        preview = torch.from_numpy(draw_preview(imgs[idx], boxes, set(sel)))[None,]
        first_hex = "#" + color.strip().lstrip("#") if color.strip() else "#00FF00"
        parse_color(first_hex)  # 不正な色は早めにエラー
        if not sel:
            return (images, torch.zeros((B, H, W), dtype=torch.float32), preview, 0,
                    make_role_text(picture_number, "single", [first_hex], replace_with))

        labels = segment_persons(sam2_model, imgs, idx, boxes[sel], mode)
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


NODE_CLASS_MAPPINGS = {"H3SAM2ModelLoader": H3SAM2ModelLoader, "H3PersonPaint": H3PersonPaint}
NODE_DISPLAY_NAME_MAPPINGS = {
    "H3SAM2ModelLoader": "H3 Comic: Load SAM2 Model",
    "H3PersonPaint": "H3 Comic: Person Paint (YOLO + SAM2 / 人物を単色に)",
}
