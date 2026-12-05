# ComfyUI-H3-Comic (v0.3.0)

MiniMax-H3-Image でマンガ原稿・構図参照を作るための、**モダンUI & フルスクリーンモーダル対応**カスタムノード集です。

## 主な進化点 (v0.3.0)
- **ノード内コンパクト表示 + フルスクリーンモーダルUI**: ComfyUI のズーム縮小やノード幅の制約から解放され、Figma / Photoshop ライクな広い画面で編集可能。
- **グラフィカル SAM 2 エディタ (`H3PersonPaint`)**:
  - 上流の `Load Video` / `Load Image` から元フレームを自動取得し、画像上で直接 **ボックス選択**・**前景(+) / 除外(−)ポイント指定** が可能。
  - 複数人物を色とキャラ名で管理でき、`SAM2プレビュー` ボタンで1フレームの抽出マスクをリアルタイム確認可能（`POST /h3comic/sam2_preview`）。
  - 未指定時は従来の YOLO 自動検出に自動フォールバック。
- **改善版 Load Video (`H3LoadVideoFrame`)**:
  - ブラウザー標準 `<video>` プレーヤーによる軽快なリアルタイム再生・ループ再生・タイムライン In/Out トリミング。
  - `<video>` プレビュー上に直接 **クロップ枠** を重ねてドラッグ＆8ハンドル調整（実行時に Python/PyAV 側でクロップ＆長辺リサイズ `max_size` を適用）。
  - ステージへのドラッグ＆ドロップおよび **大容量チャンクアップロード**（`POST /h3comic/upload_chunk`、保存先は `input` フォルダ固定で安全）に対応。

## インストール
1. `ComfyUI/custom_nodes/` に `ComfyUI-H3-Comic` フォルダを配置します。
2. 必要に応じて依存パッケージをインストールします:
   ```bash
   pip install Pillow numpy av
   # Person Paint (YOLO + SAM 2) を使う場合
   pip install ultralytics
   pip install git+https://github.com/facebookresearch/sam2.git
   ```
3. ComfyUI を再起動し、ブラウザをスーパーリロード（`Ctrl+Shift+R`）します。

## 収録ノード
1. **H3 Comic: Page Editor (コマ割り/セリフ位置)** — ノード内ミニプレビュー + フルスクリーンモーダル編集
2. **H3 Comic: Character Region Picker (人物領域)** — ドラッグ領域指定 + モーダル拡大編集
3. **H3 Comic: Lettering Overlay (写植)** — 縦書き写植オーバーレイ
4. **H3 Comic: Load Video Frame (動画トリミング/クロップ)** — `<video>` 再生・In/Outトリミング・クロップ枠・リサイズ・チャンクUP
5. **H3 Comic: Pick Frame (バッチから1枚)** — IMAGE バッチから指定フレームを抽出
6. **H3 Comic: Load SAM2 Model / Person Paint (グラフィカル SAM2 / YOLO)** — ボックス＆ポイント指定・リアルタイムマスクプレビュー・動画追跡塗りつぶし

## セキュリティについて
追加される HTTP API は以下の4ルートのみで、すべて ComfyUI の `input` / `output` / `temp` フォルダ内に制限されています（任意パスの配信・書き込みは不可）:
- `GET /h3comic/video_info`
- `GET /h3comic/video_frame_jpg`
- `POST /h3comic/upload_chunk` (`input` フォルダ固定・拡張子検証)
- `POST /h3comic/sam2_preview` / `GET /h3comic/personpaint_last_frame`
