import json
import os

import numpy as np
import torch
from PIL import Image, ImageOps

import folder_paths

from . import core


def _to_tensor(img):
    return torch.from_numpy(np.asarray(img.convert("RGB")).astype(np.float32) / 255.0)[None,]


def _to_mask_tensor(mask_imgs):
    arrs = [np.asarray(m.convert("L")).astype(np.float32) / 255.0 for m in mask_imgs]
    return torch.from_numpy(np.stack(arrs, axis=0))


def _to_pil(t):
    a = (t[0].clamp(0, 1).cpu().numpy() * 255.0).round().astype(np.uint8)
    return Image.fromarray(a[..., :3])


class H3ComicPageEditor:
    """v2 ビジュアルエディタ付き: コマ割り・脚本・キャラ設定 → 枠線画像 + プロンプト + 各コマ/吹き出しMASK"""
    CATEGORY = "H3 Comic"
    FUNCTION = "run"
    RETURN_TYPES = ("IMAGE", "STRING", "INT", "INT", "STRING", "MASK", "MASK")
    RETURN_NAMES = ("layout_image", "prompt", "width", "height", "data_json", "panel_masks", "bubble_mask")

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "page_size": (list(core.PAGE_SIZES.keys()), {"default": "B5 (182x257)"}),
                "output_area": (list(core.AREAS.keys()), {"default": "4K"}),
                "gutter_x": ("FLOAT", {"default": 0.014, "min": 0.0, "max": 0.08, "step": 0.001}),
                "gutter_y": ("FLOAT", {"default": 0.020, "min": 0.0, "max": 0.08, "step": 0.001}),
                "frame_line": ("FLOAT", {"default": 0.0025, "min": 0.0005, "max": 0.01, "step": 0.0005}),
                "text_mode": (core.TEXT_MODES, {"default": core.TEXT_MODES[0]}),
                "data_json": ("STRING", {"multiline": False, "default": ""}),
            },
            "optional": {
                "ref_roles_1": ("STRING", {"forceInput": True}),
                "ref_roles_2": ("STRING", {"forceInput": True}),
                "ref_roles_3": ("STRING", {"forceInput": True}),
                "script_text": ("STRING", {"forceInput": True}),
                "style_override": ("STRING", {"forceInput": True}),
                "characters_override": ("STRING", {"forceInput": True}),
                "ref_notes_override": ("STRING", {"forceInput": True}),
            },
        }

    def run(self, page_size, output_area, gutter_x, gutter_y, frame_line, text_mode, data_json,
            ref_roles_1=None, ref_roles_2=None, ref_roles_3=None, script_text=None,
            style_override="", characters_override="", ref_notes_override=""):
        data = core.parse_data(data_json)
        if script_text:
            core.apply_script_text(data, script_text)
        W, H = core.size_for(page_size, output_area)
        img = core.render_frames(data["panels"], W, H, gutter_x, frame_line, gutter_y)
        prompt = core.build_prompt(
            data, text_mode, style_override or "", characters_override or "", ref_notes_override or "",
            [ref_roles_1, ref_roles_2, ref_roles_3]
        )
        p_masks = _to_mask_tensor(core.render_panel_masks(data["panels"], W, H, gutter_x, gutter_y))
        b_mask = _to_mask_tensor([core.render_bubble_mask(data["bubbles"], W, H)])
        return (_to_tensor(img), prompt, W, H, json.dumps(data, ensure_ascii=False), p_masks, b_mask)


class H3CharacterRegionPicker:
    """画像上で人物の領域をズーム/ドラッグ指定 → クロップ画像 + 参照の役割文(<Picture N>つき)"""
    CATEGORY = "H3 Comic"
    FUNCTION = "run"
    RETURN_TYPES = ("IMAGE", "STRING")
    RETURN_NAMES = ("reference_image", "role_text")

    @classmethod
    def INPUT_TYPES(cls):
        d = folder_paths.get_input_directory()
        files = [f for f in os.listdir(d) if os.path.isfile(os.path.join(d, f))]
        try:
            files = folder_paths.filter_files_content_types(files, ["image"])
        except Exception:
            files = [f for f in files if f.lower().endswith((".png", ".jpg", ".jpeg", ".webp", ".bmp"))]
        return {
            "required": {
                "image": (sorted(files), {"image_upload": True}),
                "mode": (["crop (領域だけ切り出す)", "whole_page (ページ全体+領域を指示)"], {"default": "crop (領域だけ切り出す)"}),
                "picture_number": ("INT", {"default": 2, "min": 1, "max": 16}),
                "character_name": ("STRING", {"default": "キャラクター"}),
                "note": ("STRING", {"multiline": False, "default": ""}),
                "crop_json": ("STRING", {"multiline": False, "default": ""}),
            }
        }

    @staticmethod
    def _region_name(r):
        cx, cy = r["x"] + r["w"] / 2, r["y"] + r["h"] / 2
        h = "左" if cx < 0.34 else "右" if cx > 0.66 else "中央"
        v = "上" if cy < 0.34 else "下" if cy > 0.66 else "中段"
        return "中央" if (h == "中央" and v == "中段") else (h + v if h != "中央" else v + "部中央")

    def run(self, image, mode, picture_number, character_name, note, crop_json):
        path = folder_paths.get_annotated_filepath(image)
        img = ImageOps.exif_transpose(Image.open(path)).convert("RGB")
        W, H = img.size
        try:
            r = json.loads(crop_json)
            r = {k: float(r[k]) for k in ("x", "y", "w", "h")}
            if r["w"] <= 0 or r["h"] <= 0:
                raise ValueError
        except Exception:
            r = None
        name = (character_name or "キャラクター").strip()
        feat = f"特徴:{note.strip()}。" if note.strip() else ""
        n = picture_number
        if mode.startswith("crop"):
            if r:
                box = (round(r["x"] * W), round(r["y"] * H), round((r["x"] + r["w"]) * W), round((r["y"] + r["h"]) * H))
                if box[2] - box[0] >= 8 and box[3] - box[1] >= 8:
                    img = img.crop(box)
            role = (f"<Picture {n}>は{name}の参照画像。{feat}顔立ち・髪型・服装・体型を全コマで維持する。"
                    "参照画像の背景・ポーズ・線の太さはコピーしない。")
        else:
            where = f"ページの{self._region_name(r)}にいる人物" if r else "ページ内の人物"
            role = (f"<Picture {n}>は実際のマンガページ。{where}「{name}」の外見(顔立ち・髪型・服装・体型)だけを"
                    f"同一人物の参照にする。{feat}このページのコマ割り・吹き出し・文字・背景・構図はコピーしない。")
        return (_to_tensor(img), role)


class H3LetteringOverlay:
    """エディタで置いたセリフ位置に縦書きで写植(形状・しっぽ・縦中横・個別倍率対応)"""
    CATEGORY = "H3 Comic"
    FUNCTION = "run"
    RETURN_TYPES = ("IMAGE",)
    RETURN_NAMES = ("image",)

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "image": ("IMAGE",),
                "data_json": ("STRING", {"forceInput": True}),
                "font_path": ("STRING", {"default": ""}),
                "font_size_ratio": ("FLOAT", {"default": 0.022, "min": 0.008, "max": 0.08, "step": 0.001}),
                "max_chars_per_column": ("INT", {"default": 8, "min": 2, "max": 20}),
                "draw_bubble": ("BOOLEAN", {"default": True}),
            }
        }

    def run(self, image, data_json, font_path, font_size_ratio, max_chars_per_column, draw_bubble):
        data = core.parse_data(data_json)
        outs = []
        for i in range(image.shape[0]):
            pil = core.letter_page(_to_pil(image[i:i + 1]), data, font_path, font_size_ratio,
                                   max_chars_per_column, draw_bubble)
            outs.append(_to_tensor(pil))
        return (torch.cat(outs, dim=0),)



class H3ComicImageBundle:
    """H3向け画像スロット整理ノード。
    layout + キャラ参照を Picture1/2/3 の固定順で出力する。
    参照未接続スロットは 8x8 極小ダミーにし、プロンプトも未使用 Picture に触れないよう調整する。
    """
    CATEGORY = "H3 Comic"
    FUNCTION = "run"
    RETURN_TYPES = ("IMAGE", "IMAGE", "IMAGE", "STRING")
    RETURN_NAMES = ("picture_1_layout", "picture_2_female", "picture_3_male", "prompt")

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "layout_image": ("IMAGE",),
                "prompt": ("STRING", {"forceInput": True}),
            },
            "optional": {
                "ref_female": ("IMAGE",),
                "ref_male": ("IMAGE",),
                "female_name": ("STRING", {"default": "女性キャラ"}),
                "male_name": ("STRING", {"default": "男性キャラ"}),
                "append_role_text": ("BOOLEAN", {"default": True}),
            },
        }

    @staticmethod
    def _tiny_dummy():
        return Image.new("RGB", (8, 8), (128, 128, 128))

    @staticmethod
    def _first_pil(t):
        if t is None:
            return None
        a = (t[0].clamp(0, 1).cpu().numpy() * 255.0).round().astype(np.uint8)
        return Image.fromarray(a[..., :3])

    @staticmethod
    def _strip_picture_mentions(prompt, numbers):
        import re
        p = prompt
        for n in numbers:
            lines = p.split("\n")
            p = "\n".join([line for line in lines if not re.search(rf"<Picture\s*{n}>", line, re.I)])
        p = re.sub(r"【参照画像の役割】\s*\n\s*\n", "", p)
        p = re.sub(r"\[Reference Roles\]\s*\n\s*\n", "", p)
        return p

    def run(self, layout_image, prompt, ref_female=None, ref_male=None,
            female_name="女性キャラ", male_name="男性キャラ", append_role_text=True):
        layout = self._first_pil(layout_image)
        has_female = ref_female is not None
        has_male = ref_male is not None
        female = self._first_pil(ref_female) if has_female else self._tiny_dummy()
        male = self._first_pil(ref_male) if has_male else self._tiny_dummy()
        p = prompt or ""

        unused = []
        if not has_female:
            unused.append(2)
        if not has_male:
            unused.append(3)
        if unused:
            p = self._strip_picture_mentions(p, unused)
            if not has_female:
                p = p.replace(
                    "登場する女性キャラクターはすべて女性参照画像（通常 <Picture 2>）の外見（顔立ち・髪型・服装・体型）に統一する。",
                    "（女性参照未接続のため外見固定指示はスキップ）",
                )
            if not has_male:
                p = p.replace("男性が登場する場合は男性参照（通常 <Picture 3>）に合わせる。", "")

        if append_role_text:
            extras = []
            if has_female and "<Picture 2>" not in p:
                extras.append(
                    f"<Picture 2>は{female_name or '女性キャラ'}の参照画像。"
                    "顔立ち・髪型・服装・体型を全コマの女性に維持する。参照のポーズ・背景・線の太さはコピーしない。"
                )
            if has_male and "<Picture 3>" not in p:
                extras.append(
                    f"<Picture 3>は{male_name or '男性キャラ'}の参照画像。"
                    "顔立ち・髪型・服装・体型を全コマの男性に維持する。参照のポーズ・背景・線の太さはコピーしない。"
                )
            if extras and "【参照画像の役割】" not in p and "[Reference Roles]" not in p:
                block = "【参照画像の役割】\n" + "\n".join(extras)
                marker = "【用途】"
                idx = p.find(marker)
                if idx >= 0:
                    end = p.find("\n\n", idx)
                    end = len(p) if end < 0 else end + 2
                    p = p[:end] + block + "\n\n" + p[end:]
                else:
                    p = block + "\n\n" + p

        return (_to_tensor(layout), _to_tensor(female), _to_tensor(male), p)



class H3ComicCharacterReplace:
    """既存のマンガ1ページ画像のキャラを、参照画像の外見に差し替えるための
    H3-Image 編集プロンプトを生成する。

    Picture 1 = 元ページ（構図・ポーズ・コマ割りを維持）
    Picture 2 = 女性参照（任意）
    Picture 3 = 男性参照（任意）

    Image Bundle と同様に、未接続参照は 8x8 ダミー + プロンプトから除外。
    """
    CATEGORY = "H3 Comic"
    FUNCTION = "run"
    RETURN_TYPES = ("IMAGE", "IMAGE", "IMAGE", "STRING")
    RETURN_NAMES = ("picture_1_page", "picture_2_female", "picture_3_male", "prompt")

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "source_page": ("IMAGE",),
                "keep_bubbles": ("BOOLEAN", {"default": True}),
                "keep_poses": ("BOOLEAN", {"default": True}),
                "style_hint": ("STRING", {
                    "default": "白黒、ペン画の線、スクリーントーン使用",
                    "multiline": False,
                }),
            },
            "optional": {
                "ref_female": ("IMAGE",),
                "ref_male": ("IMAGE",),
                "female_name": ("STRING", {"default": "女性キャラ"}),
                "male_name": ("STRING", {"default": "男性キャラ"}),
                "female_note": ("STRING", {"default": "", "multiline": False}),
                "male_note": ("STRING", {"default": "", "multiline": False}),
                "extra_instruction": ("STRING", {
                    "default": "",
                    "multiline": True,
                }),
            },
        }

    @staticmethod
    def _tiny_dummy():
        return Image.new("RGB", (8, 8), (128, 128, 128))

    @staticmethod
    def _first_pil(t):
        if t is None:
            return None
        a = (t[0].clamp(0, 1).cpu().numpy() * 255.0).round().astype(np.uint8)
        return Image.fromarray(a[..., :3])

    def run(self, source_page, keep_bubbles=True, keep_poses=True, style_hint="",
            ref_female=None, ref_male=None,
            female_name="女性キャラ", male_name="男性キャラ",
            female_note="", male_note="", extra_instruction=""):
        page = self._first_pil(source_page)
        has_female = ref_female is not None
        has_male = ref_male is not None
        female = self._first_pil(ref_female) if has_female else self._tiny_dummy()
        male = self._first_pil(ref_male) if has_male else self._tiny_dummy()

        parts = []
        parts.append(
            "【用途】既存の日本の白黒漫画ページのキャラクター差し替え編集。"
            "<Picture 1>は元のマンガページ。"
            "コマ割り・枠線・各コマの構図・カメラアングル・背景は完全に維持する。"
        )

        # 参照役割
        role_lines = []
        role_lines.append("<Picture 1>は差し替え元のマンガページ。レイアウトと構図の基準にする。")
        if has_female:
            feat = f"特徴:{female_note.strip()}。" if (female_note or "").strip() else ""
            role_lines.append(
                f"<Picture 2>は「{female_name or '女性キャラ'}」の外見参照。{feat}"
                "顔立ち・髪型・服装・体型のみを、ページ内の女性キャラクター全員に適用する。"
                "参照のポーズ・背景・線の太さ・表情はそのままコピーしない。"
            )
        if has_male:
            feat = f"特徴:{male_note.strip()}。" if (male_note or "").strip() else ""
            role_lines.append(
                f"<Picture 3>は「{male_name or '男性キャラ'}」の外見参照。{feat}"
                "顔立ち・髪型・服装・体型のみを、ページ内の男性キャラクター全員に適用する。"
                "参照のポーズ・背景・線の太さ・表情はそのままコピーしない。"
            )
        parts.append("【参照画像の役割】\n" + "\n".join(role_lines))

        # 変更内容
        change = [
            "ページ内の人物の外見（顔・髪・体型・服装のデザイン）だけを参照に合わせて差し替える。",
        ]
        if keep_poses:
            change.append(
                "各人物のポーズ・手足の位置・視線方向・体の向き・接触関係・衣服の乱れ方・"
                "液体や小物の状態は元ページのまま残す。"
            )
        else:
            change.append("ポーズは自然に調整してよいが、コマの構図と読み順は崩さない。")
        if keep_bubbles:
            change.append(
                "吹き出しの形・位置・しっぽの向きは維持する。中の文字も変えない。"
                "擬音やナレーション枠も元のまま残す。"
            )
        else:
            change.append("吹き出しと文字は描かなくてよい。")
        if not has_female and not has_male:
            change.append("（参照画像が未接続のため、外見の差し替え指示は最小限にする）")
        elif has_female and not has_male:
            change.append(f"女性はすべて「{female_name or '女性キャラ'}」の外見に統一する。男性がいる場合は元ページの男性外見を維持する。")
        elif has_male and not has_female:
            change.append(f"男性はすべて「{male_name or '男性キャラ'}」の外見に統一する。女性がいる場合は元ページの女性外見を維持する。")
        else:
            change.append(
                f"女性は「{female_name or '女性キャラ'}」、男性は「{male_name or '男性キャラ'}」の外見にそれぞれ統一する。"
            )
        parts.append("【変更内容】\n" + "\n".join(change))

        if (extra_instruction or "").strip():
            parts.append("【追加指示】\n" + extra_instruction.strip())

        style = (style_hint or "").strip() or "白黒、ペン画の線、スクリーントーン使用"
        parts.append("【画風】" + style + "。元ページの線の太さ・トーンの使い方に近づける。")

        prompt = "\n\n".join(parts)
        return (_to_tensor(page), _to_tensor(female), _to_tensor(male), prompt)


NODE_CLASS_MAPPINGS = {
    "H3ComicPageEditor": H3ComicPageEditor,
    "H3CharacterRegionPicker": H3CharacterRegionPicker,
    "H3LetteringOverlay": H3LetteringOverlay,
    "H3ComicImageBundle": H3ComicImageBundle,
    "H3ComicCharacterReplace": H3ComicCharacterReplace,
}
NODE_DISPLAY_NAME_MAPPINGS = {
    "H3ComicPageEditor": "H3 Comic: Page Editor v2 (コマ割り/セリフ/マスク)",
    "H3CharacterRegionPicker": "H3 Comic: Character Region Picker v2 (人物領域)",
    "H3LetteringOverlay": "H3 Comic: Lettering Overlay v2 (写植)",
    "H3ComicImageBundle": "H3 Comic: Image Bundle (H3用 画像整理 Picture1/2/3)",
    "H3ComicCharacterReplace": "H3 Comic: Character Replace (既存ページのキャラ差し替え)",
}
