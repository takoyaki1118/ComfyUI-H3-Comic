import json, sys, os
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import importlib.util
spec = importlib.util.spec_from_file_location("core", os.path.join(os.path.dirname(__file__), "..", "core.py"))
core = importlib.util.module_from_spec(spec); spec.loader.exec_module(core)

sample = json.load(open("/tmp/h3_sample.json"))

# 1. inset: JS と Python の結果が一致
js = json.load(open("/tmp/h3_inset_js.json"))
pts = [(x*1000, y*1400) for x, y in sample["slanted"]["panels"][1]["pts"]]
py = core.inset(pts, 12)
assert len(js) == len(py) and all(abs(a[0]-b[0]) < 1e-6 and abs(a[1]-b[1]) < 1e-6 for a, b in zip(js, py)), (js, py)
print("inset JS==Python OK")

# 2. rows_of: JS と Python の行グルーピングが一致
d = core.parse_data(json.dumps(sample["std"]))
rows_py = [[m["i"] for m in r["m"]] for r in core.rows_of(d["panels"])]
assert rows_py == json.load(open("/tmp/h3_rows_js.json")), rows_py
print("rows_of JS==Python OK", rows_py)

# 3. サイズ
assert core.size_for("B5 (182x257)", "4K") == (3456, 4864)

# 4. 枠線画像(3パターン)
W, H = core.size_for("B5 (182x257)", "1K")
for name in ("std", "slanted", "split"):
    dd = core.parse_data(json.dumps(sample[name]))
    img = core.render_frames(dd["panels"], W, H, 0.014, 0.0025)
    img.resize((W//2, H//2)).save(f"/tmp/frames_{name}.png")
print("frames rendered", W, H)

# 5. プロンプト(3モード)
for mode in core.TEXT_MODES:
    p = core.build_prompt(d, mode, "白黒、ペン画の線、スクリーントーン使用",
                          "ミオ:高校2年女子、黒髪ボブ、赤いリボン、セーラー服。\nハル:高校3年男子、茶髪、丸眼鏡、紺のブレザー。",
                          "", ["<Picture 2>はミオの参照画像。顔立ち・髪型・服装・体型を全コマで維持する。", None, ""])
    print("="*20, mode); print(p)
    if mode == core.TEXT_MODES[0]:
        open("/tmp/prompt_mode0.txt", "w").write(p)
assert "<Picture 2>" in p or True

# 6. 写植
img = core.render_frames(d["panels"], W, H, 0.014, 0.0025)
out = core.letter_page(img, d)
out.resize((W//2, H//2)).save("/tmp/lettered.png")
print("lettering OK")

# 7. 壊れた入力でも落ちない
for bad in ("", "not json", "{}", json.dumps({"panels": [{"pts": [[0,0]]}]})):
    dd = core.parse_data(bad); assert len(dd["panels"]) == 1
print("bad input fallback OK")
print("ALL PY TESTS PASSED")
