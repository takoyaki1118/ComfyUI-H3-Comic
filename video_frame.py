"""動画から単一フレームを取り出すノード(PyAV)。

- 読めるのは ComfyUI の input / output / temp フォルダ内のファイルだけ(任意パスは読まない)
- フレーム番号で指定(負の値は末尾から: -1 = 最終フレーム)
"""
import asyncio
import os

import numpy as np
import torch

import folder_paths

CATEGORY = "H3 Comic"
_VIDEO_EXT = (".mp4", ".webm", ".mkv", ".avi", ".mov", ".m4v", ".flv", ".wmv")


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


# ---------------------------------------------------------------- デコード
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
        if chosen is None:  # 範囲外 → 最後に読めたフレーム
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
    """動画をスクラブして1フレーム、またはトリミング範囲をバッチで取り出す"""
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
    def IS_CHANGED(cls, video, frame_index, output_mode="single_frame", start_frame=0, end_frame=-1, frame_step=1):
        try:
            p = resolve_video_path(video)
            return f"{os.path.getmtime(p)}-{os.path.getsize(p)}-{frame_index}-{output_mode}-{start_frame}-{end_frame}-{frame_step}"
        except Exception:
            return "missing"

    def run(self, video, frame_index, output_mode="single_frame", start_frame=0, end_frame=-1, frame_step=1):
        path = resolve_video_path(video)
        info = video_info(path)
        if output_mode == "trim_range":
            batch, actual, t, total = read_frame_range(path, start_frame, end_frame, frame_step, info=info)
            img = torch.from_numpy(batch.astype(np.float32) / 255.0)
        else:
            rgb, actual, t, total = read_frame(path, frame_index, info=info)
            img = torch.from_numpy(rgb.astype(np.float32) / 255.0)[None,]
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


# ---------------------------------------------------------------- 動画情報API(フロントのスクラバー用)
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
except Exception:  # ComfyUI 外(テスト等)では登録しない
    pass

NODE_CLASS_MAPPINGS = {"H3LoadVideoFrame": H3LoadVideoFrame, "H3PickFrame": H3PickFrame}
NODE_DISPLAY_NAME_MAPPINGS = {
    "H3LoadVideoFrame": "H3 Comic: Load Video Frame (動画から1フレーム)",
    "H3PickFrame": "H3 Comic: Pick Frame (バッチから1枚)",
}
