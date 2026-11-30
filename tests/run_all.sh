#!/usr/bin/env bash
# 使い方: bash tests/run_all.sh   (Node 18+, Python 3.10+, Pillow, numpy が必要。UIシミュは jsdom を自動で入れる)
set -e
cd "$(dirname "$0")/.."
node tests/test_geometry.mjs            # JS幾何(分割・辺ドラッグ・読み順)+ Python照合用データ出力
python3 tests/test_core.py              # JS⇔Python一致、枠線・プロンプト・写植
python3 tests/test_nodes.py             # torch/folder_paths をスタブしたノード配線
# ブラウザ操作シミュレーション(jsdom + ComfyUIフロント最小スタブ)
T=$(mktemp -d); mkdir -p $T/site/scripts $T/site/extensions/h3
echo '{"type":"module"}' > $T/site/package.json
echo 'export const app={exts:[],registerExtension(e){this.exts.push(e)}};' > $T/site/scripts/app.js
echo 'export const api={apiURL:p=>"http://x"+p};' > $T/site/scripts/api.js
cp web/*.js $T/site/extensions/h3/; cp tests/ui_sim.mjs $T/site/
(cd $T && npm init -y >/dev/null && npm i jsdom >/dev/null 2>&1 && cd site && node ui_sim.mjs)
