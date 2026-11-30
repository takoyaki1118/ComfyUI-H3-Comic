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

tmp = "/tmp/fake_input_v2"; os.makedirs(tmp, exist_ok=True)
Image.new("RGB", (400, 600), (200, 120, 120)).save(f"{tmp}/page.png")
fp = types.ModuleType("folder_paths")
fp.get_input_directory = lambda: tmp
fp.filter_files_content_types = lambda files, t: [f for f in files if f.endswith(".png")]
fp.get_annotated_filepath = lambda n: f"{tmp}/{n}"
sys.modules["folder_paths"] = fp

root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
spec = importlib.util.spec_from_file_location("h3comic", os.path.join(root, "__init__.py"), submodule_search_locations=[root])
pkg = importlib.util.module_from_spec(spec); sys.modules["h3comic"] = pkg; spec.loader.exec_module(pkg)

ed = pkg.NODE_CLASS_MAPPINGS["H3ComicPageEditor"]()
img, prompt, W, H, dj, pmasks, bmask = ed.run(
    "B5 (182x257)", "1K", 0.014, 0.020, 0.0025, "モデルに文字を描かせる", "",
    script_text="#1 教室。\nミオ「おはよう！」"
)
assert pmasks.shape[1:] == (H, W) and bmask.shape == (1, H, W)
print("ALL V2 NODE TESTS PASSED")
