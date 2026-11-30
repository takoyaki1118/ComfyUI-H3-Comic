#!/usr/bin/env bash
set -e
cd "$(dirname "$0")/.."
node tests/test_geometry.mjs
python3 tests/test_core.py
python3 tests/test_nodes.py
echo "ALL TESTS PASSED"
