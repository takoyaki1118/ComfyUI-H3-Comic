"""動画から単一フレームまたはトリミング範囲を取り出すノード(PyAV)。

- 読めるのは ComfyUI の input / output / temp フォルダ内のファイルだけ(任意パスは読まない)
- ブラウザ側 <video> でリアルタイム再生・タイムライン操作・視覚的クロップ枠を設定
- 実行時に Python(PyAV) でフレーム抽出・クロップ・リサイズを適用
- 大容量動画向けにチャンクアップロード API (/h3comic/upload_chunk) を提供
"""
import asyncio
import io
import json
import os
import re
import uuid

import numpy as np
import torch
from PIL import Image

import folder_paths

CATEGORY = "H3 Comic"
_VIDEO_EXT = (".mp4", ".webm", ".mkv", ".avi", ".mov", ".m4v", ".flv", ".wmv")
_CHUNK_TMP = {}


# ---------------------------------------------------------------- パス解決(フォルダ外は拒否)
def _allowed_dirs():
    dirs = (folder_paths.get_input_directory(), folder_paths.get_output_directory(), folder_paths.get_temp_directory())
    return [os.path.realpath(d) for d in dirs]


def resolve_video_path(name):
    if not name or name == "none":
        raise FileNotFoundError("動画が選択されていません。")
    real = os.path.realpath(folder_paths.get_annotated_filepath(name))
    if not any(real == d or real.startswith(d + os.sep) for d in _allowed_dirs()):
        raise PermissionError("input / output / temp フォルダ内の動画だけ読み込めます。")
    if not os.path.isfile(real):
        raise FileNotFoundError(f"動画が見つかりません: {name}")
    return real


def sanitize_video_filename(name):
    base = os.path.basename(str(name or "").replace("\\", "/"))
    stem, ext = os.path.splitext(base)
    ext = ext.lower()
    if ext not in _VIDEO_EXT:
        raise ValueError(f"未対応の動画拡張子です: {ext}")
    stem = re.sub(r"[^\w\-.\u3040-\u30ff\u4e00-\u9fff]+", "_", stem).strip("._") or "video"
    return stem + ext


# ---------------------------------------------------------------- デコード & 加工
def _fps(stream):
    r = stream.average_rate or stream.guessed_rate
    return float(r) if r else 24.0


def video_info(path):
    import av
    with av.open(path) as c:
        vs = c.streams.video[0]
        fps = _fps(vs)
        if c.duration:
            dur = float(c.duration) / av.time_base
        elif vs.duration and vs.time_base:
            dur = float(vs.duration * vs.time_base)
        else:
            dur = 0.0
        total = int(vs.frames) if vs.frames else int(round(dur * fps))
        return {"fps": fps, "total_frames": max(total, 1), "duration": dur,
                "width": vs.codec_context.width, "height": vs.codec_context.height}


def _frame_to_rgb(frame, stream):
    """色ズレを避けるため、ストリームの色空間(未指定ならサイズから推定)で RGB 変換する。"""
    try:
        from av.video.reformatter import ColorRange, Colorspace
        cc = stream.codec_context
        cs = getattr(cc, "colorspace", None)
        if not (cs is not None and getattr(cs, "name", "UNSPECIFIED") != "UNSPECIFIED"):
            cs = Colorspace.ITU709 if max(cc.width, cc.height) >= 720 else Colorspace.ITU601
        cr = getattr(cc, "color_range", None)
        if not (cr is not None and getattr(cr, "name", "UNSPECIFIED") != "UNSPECIFIED"):
            cr = ColorRange.MPEG
        return frame.reformat(format="rgb24", src_colorspace=cs, src_color_range=cr,
                              dst_color_range=ColorRange.JPEG).to_ndarray(format="rgb24")
    except Exception:
        return frame.to_ndarray(format="rgb24")


def read_frame(path, index, info=None):
    """index 番目(0始まり、負なら末尾から)のフレームを (rgb uint8, 実際の番号, 秒, total) で返す。"""
    import av
    info = info or video_info(path)
    total = info["total_frames"]
    if index < 0:
        index = max(0, total + index)
    index = int(index)
    with av.open(path) as c:
        vs = c.streams.video[0]
        vs.thread_type = "AUTO"
        fps = _fps(vs)
        tb = float(vs.time_base)
        start_t = float(vs.start_time * vs.time_base) if vs.start_time is not None else 0.0
        target = start_t + index / fps
        c.seek(max(0, int(target / tb)), stream=vs, backward=True)
        chosen, last, chosen_t, last_t = None, None, 0.0, 0.0
        for frame in c.decode(vs):
            t = frame.time if frame.time is not None else (float(frame.pts * vs.time_base) if frame.pts is not None else 0.0)
            last, last_t = frame, t
            if t >= target - 0.5 / fps:
                chosen, chosen_t = frame, t
                break
        if chosen is None:
            if last is None:
                raise RuntimeError("フレームをデコードできませんでした。")
            chosen, chosen_t = last, last_t
        rgb = _frame_to_rgb(chosen, vs)
        actual = max(0, int(round((chosen_t - start_t) * fps)))
    return rgb, actual, chosen_t, total


def read_frame_range(path, start_frame, end_frame, step=1, info=None):
    """start_frame..end_frame を step 刻みでまとめてデコードし、(batch uint8, 開始フレーム番号, 開始秒, total) を返す。"""
    import av
    info = info or video_info(path)
    total = info["total_frames"]

    def _norm(idx):
        i = max(0, total + idx) if idx < 0 else idx
        return min(max(int(i), 0), total - 1)

    start = _norm(start_frame)
    end = max(start, _norm(end_frame))
    step = max(1, int(step))
    wants = list(range(start, end + 1, step))

    with av.open(path) as c:
        vs = c.streams.video[0]
        vs.thread_type = "AUTO"
        fps = _fps(vs)
        tb = float(vs.time_base)
        start_t = float(vs.start_time * vs.time_base) if vs.start_time is not None else 0.0
        c.seek(max(0, int((start_t + start / fps) / tb)), stream=vs, backward=True)
        frames = []
        first_t = None
        last, last_t = None, 0.0
        k = 0
        for frame in c.decode(vs):
            t = frame.time if frame.time is not None else (float(frame.pts * vs.time_base) if frame.pts is not None else 0.0)
            last, last_t = frame, t
            if t >= start_t + wants[k] / fps - 0.5 / fps:
                if first_t is None:
                    first_t = t
                frames.append(_frame_to_rgb(frame, vs))
                k += 1
                while k < len(wants) and t >= start_t + wants[k] / fps + 0.5 / fps:
                    k += 1
                if k >= len(wants):
                    break
        if not frames:
            if last is None:
                raise RuntimeError("フレームをデコードできませんでした。")
            frames.append(_frame_to_rgb(last, vs))
            first_t = last_t
        actual_start = max(0, int(round((first_t - start_t) * fps)))
    return np.stack(frames, axis=0), actual_start, first_t, total


def apply_crop_resize(batch, crop_json="", max_size=0):
    """(B, H, W, 3) uint8 配列に対し、正規化クロップと長辺リサイズを実行時適用する。"""
    B, H, W, _ = batch.shape
    arr = batch
    if isinstance(crop_json, str) and crop_json.strip():
        try:
            r = json.loads(crop_json)
            x0 = max(0, min(W - 1, round(float(r["x"]) * W)))
            y0 = max(0, min(H - 1, round(float(r["y"]) * H)))
            x1 = max(x0 + 1, min(W, round((float(r["x"]) + float(r["w"])) * W)))
            y1 = max(y0 + 1, min(H, round((float(r["y"]) + float(r["h"])) * H)))
            if x1 - x0 >= 8 and y1 - y0 >= 8:
                arr = np.ascontiguousarray(arr[:, y0:y1, x0:x1, :])
        except Exception:
            pass

    max_size = int(max_size or 0)
    if max_size > 0:
        _, ch, cw, _ = arr.shape
        longest = max(cw, ch)
        if longest > max_size:
            scale = max_size / float(longest)
            nw = max(8, round(cw * scale / 2) * 2)
            nh = max(8, round(ch * scale / 2) * 2)
            resized = [
                np.asarray(Image.fromarray(arr[i]).resize((nw, nh), Image.LANCZOS))
                for i in range(arr.shape[0])
            ]
            arr = np.stack(resized, axis=0)
    return arr


# ---------------------------------------------------------------- ノード
def _list_videos():
    d = folder_paths.get_input_directory()
    files = [f for f in os.listdir(d) if os.path.isfile(os.path.join(d, f))] if os.path.isdir(d) else []
    try:
        files = folder_paths.filter_files_content_types(files, ["video"])
    except Exception:
        files = [f for f in files if f.lower().endswith(_VIDEO_EXT)]
    return sorted(files) or ["none"]


class H3LoadVideoFrame:
    """動画をスクラブして1フレーム、またはトリミング範囲をクロップ/リサイズ付きで取り出す"""
    CATEGORY = CATEGORY
    FUNCTION = "run"
    RETURN_TYPES = ("IMAGE", "INT", "FLOAT", "INT", "FLOAT", "STRING")
    RETURN_NAMES = ("image", "frame_index", "time_sec", "total_frames", "fps", "filename")

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "video": (_list_videos(), {"video_upload": True}),
                "frame_index": ("INT", {"default": 0, "min": -10000000, "max": 10000000, "step": 1,
                                        "tooltip": "0始まりのフレーム番号。負の値は末尾から(-1=最終フレーム)"}),
            },
            "optional": {
                "output_mode": (["single_frame", "trim_range"], {
                    "default": "single_frame",
                    "tooltip": "single_frame=現在フレーム1枚 / trim_range=開始〜終了フレームをバッチ出力",
                }),
                "start_frame": ("INT", {"default": 0, "min": 0, "max": 10000000, "step": 1,
                                        "tooltip": "トリミング開始フレーム (In)"}),
                "end_frame": ("INT", {"default": -1, "min": -10000000, "max": 10000000, "step": 1,
                                      "tooltip": "トリミング終了フレーム (Out)。-1=最終フレーム"}),
                "frame_step": ("INT", {"default": 1, "min": 1, "max": 120, "step": 1,
                                       "tooltip": "トリミング出力時の間引き間隔 (1=全フレーム)"}),
                "crop_json": ("STRING", {"default": "", "multiline": False,
                                         "tooltip": "プレビュー上で指定したクロップ領域 JSON (x,y,w,h)"}),
                "max_size": ("INT", {"default": 0, "min": 0, "max": 8192, "step": 16,
                                     "tooltip": "出力長辺の最大ピクセル数 (0=リサイズなし)"}),
            },
        }

    @classmethod
    def VALIDATE_INPUTS(cls, video, **kw):
        try:
            resolve_video_path(video)
        except Exception as e:
            return str(e)
        return True

    @classmethod
    def IS_CHANGED(cls, video, frame_index, output_mode="single_frame", start_frame=0, end_frame=-1,
                   frame_step=1, crop_json="", max_size=0):
        try:
            p = resolve_video_path(video)
            return (f"{os.path.getmtime(p)}-{os.path.getsize(p)}-{frame_index}-{output_mode}"
                    f"-{start_frame}-{end_frame}-{frame_step}-{crop_json}-{max_size}")
        except Exception:
            return "missing"

    def run(self, video, frame_index, output_mode="single_frame", start_frame=0, end_frame=-1,
            frame_step=1, crop_json="", max_size=0):
        path = resolve_video_path(video)
        info = video_info(path)
        if output_mode == "trim_range":
            batch, actual, t, total = read_frame_range(path, start_frame, end_frame, frame_step, info=info)
        else:
            rgb, actual, t, total = read_frame(path, frame_index, info=info)
            batch = rgb[None, ...]
        batch = apply_crop_resize(batch, crop_json=crop_json, max_size=max_size)
        img = torch.from_numpy(batch.astype(np.float32) / 255.0)
        return (img, actual, float(t), total, info["fps"], os.path.basename(video))


class H3PickFrame:
    """IMAGE バッチ(他の動画ローダーの出力など)から1枚を取り出す。負の値は末尾から。"""
    CATEGORY = CATEGORY
    FUNCTION = "run"
    RETURN_TYPES = ("IMAGE", "INT", "INT")
    RETURN_NAMES = ("image", "frame_index", "batch_size")

    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {"images": ("IMAGE",),
                             "index": ("INT", {"default": 0, "min": -10000000, "max": 10000000, "step": 1})}}

    def run(self, images, index):
        n = int(images.shape[0])
        i = n + index if index < 0 else index
        i = min(max(i, 0), n - 1)
        return (images[i:i + 1], i, n)


# ---------------------------------------------------------------- APIルート
try:
    from aiohttp import web
    from server import PromptServer

    @PromptServer.instance.routes.get("/h3comic/video_info")
    async def _video_info_route(request):
        try:
            p = resolve_video_path(request.query.get("video", ""))
            info = await asyncio.get_running_loop().run_in_executor(None, video_info, p)
            return web.json_response(info)
        except Exception as e:
            return web.json_response({"error": str(e)}, status=400)

    @PromptServer.instance.routes.get("/h3comic/video_frame_jpg")
    async def _video_frame_jpg_route(request):
        """指定フレームを1枚JPEGで返す(SAM 2 エディタ等のプレビュー用)。"""
        try:
            p = resolve_video_path(request.query.get("video", ""))
            idx = int(request.query.get("frame", "0"))
            crop_json = request.query.get("crop_json", "")
            max_size = int(request.query.get("max_size", "0") or 0)

            def _extract():
                rgb, actual, _, _ = read_frame(p, idx)
                batch = apply_crop_resize(rgb[None, ...], crop_json=crop_json, max_size=max_size)
                buf = io.BytesIO()
                Image.fromarray(batch[0]).save(buf, format="JPEG", quality=92)
                return buf.getvalue()

            data = await asyncio.get_running_loop().run_in_executor(None, _extract)
            return web.Response(body=data, content_type="image/jpeg")
        except Exception as e:
            return web.json_response({"error": str(e)}, status=400)

    @PromptServer.instance.routes.post("/h3comic/upload_chunk")
    async def _upload_chunk_route(request):
        """大容量動画のチャンクアップロード。保存先は input フォルダ固定。"""
        try:
            reader = await request.multipart()
            meta = {}
            chunk_bytes = b""
            async for field in reader:
                if field.name == "chunk":
                    chunk_bytes = await field.read(decode=False)
                else:
                    meta[field.name] = (await field.read(decode=True)).decode("utf-8", errors="replace")

            filename = sanitize_video_filename(meta.get("filename", ""))
            upload_id = re.sub(r"[^a-zA-Z0-9_-]", "", meta.get("upload_id", "")) or uuid.uuid4().hex
            chunk_index = int(meta.get("chunk_index", "0"))
            total_chunks = max(1, int(meta.get("total_chunks", "1")))

            in_dir = os.path.realpath(folder_paths.get_input_directory())
            os.makedirs(in_dir, exist_ok=True)
            tmp_path = os.path.join(in_dir, f".h3upload_{upload_id}.part")
            if not os.path.realpath(tmp_path).startswith(in_dir + os.sep):
                raise PermissionError("不正な保存パスです。")

            mode = "wb" if chunk_index == 0 else "ab"
            with open(tmp_path, mode) as f:
                f.write(chunk_bytes)

            if chunk_index + 1 >= total_chunks:
                dst = os.path.join(in_dir, filename)
                if os.path.exists(dst):
                    stem, ext = os.path.splitext(filename)
                    k = 1
                    while os.path.exists(os.path.join(in_dir, f"{stem}_{k}{ext}")):
                        k += 1
                    filename = f"{stem}_{k}{ext}"
                    dst = os.path.join(in_dir, filename)
                os.replace(tmp_path, dst)
                return web.json_response({"done": True, "name": filename})

            return web.json_response({"done": False, "chunk_index": chunk_index})
        except Exception as e:
            return web.json_response({"error": str(e)}, status=400)

except Exception:
    pass

NODE_CLASS_MAPPINGS = {"H3LoadVideoFrame": H3LoadVideoFrame, "H3PickFrame": H3PickFrame}
NODE_DISPLAY_NAME_MAPPINGS = {
    "H3LoadVideoFrame": "H3 Comic: Load Video Frame (動画トリミング/クロップ)",
    "H3PickFrame": "H3 Comic: Pick Frame (バッチから1枚)",
}
