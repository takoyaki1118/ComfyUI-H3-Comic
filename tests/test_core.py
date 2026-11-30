import json, os, sys, importlib.util
spec = importlib.util.spec_from_file_location("core", os.path.join(os.path.dirname(__file__), "..", "core.py"))
core = importlib.util.module_from_spec(spec); spec.loader.exec_module(core)

sample = json.load(open("/tmp/h3_v2_sample.json"))
d = core.parse_data(json.dumps(sample["std"]))
W, H = core.size_for("B5 (182x257)", "1K")
img = core.render_frames(d["panels"], W, H, 0.014, 0.0025, 0.022)
masks = core.render_panel_masks(d["panels"], W, H, 0.014, 0.022)
bmask = core.render_bubble_mask(d["bubbles"], W, H)
assert len(masks) == len(d["panels"]) and bmask.size == (W, H)

p_ja = core.build_prompt(d, core.TEXT_MODES[0])
d["meta"]["promptLang"] = "en"
p_en = core.build_prompt(d, core.TEXT_MODES[0])
assert "[Purpose]" in p_en and "【用途】" in p_ja
print("ALL V2 PY CORE TESTS PASSED")
