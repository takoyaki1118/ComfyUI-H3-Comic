"""torch / folder_paths をスタブして nodes.py の配線(INPUT_TYPES・run)を検証する。"""
import sys, types, os, json, importlib.util
import numpy as np
from PIL import Image

class T(np.ndarray):
    def clamp(self, a, b): return np.clip(self, a, b).view(T)
    def cpu(self): return self
    def numpy(self): return np.asarray(self)
torch = types.ModuleType("torch")
torch.from_numpy = lambda a: np.asarray(a).view(T)
torch.cat = lambda xs, dim=0: np.concatenate([np.asarray(x) for x in xs], axis=dim).view(T)
sys.modules["torch"] = torch

tmp = "/tmp/fake_input"; os.makedirs(tmp, exist_ok=True)
Image.new("RGB", (400, 600), (200, 120, 120)).save(f"{tmp}/page.png")
fp = types.ModuleType("folder_paths")
fp.get_input_directory = lambda: tmp
fp.filter_files_content_types = lambda files, t: [f for f in files if f.endswith(".png")]
fp.get_annotated_filepath = lambda n: f"{tmp}/{n}"
sys.modules["folder_paths"] = fp

root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
spec = importlib.util.spec_from_file_location("h3comic", os.path.join(root, "__init__.py"), submodule_search_locations=[root])
pkg = importlib.util.module_from_spec(spec); sys.modules["h3comic"] = pkg; spec.loader.exec_module(pkg)

N = pkg.NODE_CLASS_MAPPINGS
assert set(N) == {"H3ComicPageEditor", "H3CharacterRegionPicker", "H3LetteringOverlay"}
assert pkg.WEB_DIRECTORY == "./web"
for k, c in N.items():
    it = c.INPUT_TYPES(); assert "required" in it, k
    assert len(c.RETURN_TYPES) == len(c.RETURN_NAMES), k

sample = json.load(open("/tmp/h3_sample.json"))["std"]
ed = N["H3ComicPageEditor"]()
img, prompt, W, H, dj = ed.run("B5 (182x257)", "1K", 0.014, 0.0025, "吹き出しは空欄", "白黒", "", "", json.dumps(sample), ref_roles_1="<Picture 2>は…")
assert img.shape == (1, H, W, 3) and 0 <= img.min() and img.max() <= 1
assert "<Picture 2>は…" in prompt and "空欄" in prompt
print("PageEditor OK", img.shape, W, H)

pk = N["H3CharacterRegionPicker"]()
crop, role = pk.run("page.png", "crop (領域だけ切り出す)", 2, "ミオ", "黒髪ボブ、赤いリボン", json.dumps({"x":0.25,"y":0.25,"w":0.5,"h":0.5}))
assert crop.shape == (1, 300, 200, 3), crop.shape
assert role.startswith("<Picture 2>はミオの参照画像") and "黒髪ボブ" in role
print("Picker crop OK:", role)
full, role2 = pk.run("page.png", "whole_page (ページ全体+領域を指示)", 3, "ハル", "", json.dumps({"x":0.0,"y":0.0,"w":0.3,"h":0.3}))
assert full.shape == (1, 600, 400, 3) and "ページの左上にいる人物「ハル」" in role2, role2
print("Picker whole_page OK:", role2)
crop3, _ = pk.run("page.png", "crop (領域だけ切り出す)", 2, "x", "", "")   # 未指定 → 全体
assert crop3.shape == (1, 600, 400, 3)

lt = N["H3LetteringOverlay"]()
(out,) = lt.run(img, dj, "", 0.022, 8, True)
assert out.shape == img.shape
print("Lettering OK")
print("ALL NODE TESTS PASSED")
