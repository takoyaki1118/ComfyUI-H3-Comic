# ComfyUI-H3-Comic

MiniMax-H3-Image でマンガ原稿を作るための、**ビジュアル操作つき**カスタムノード集です。
モデル本体のノードには手を入れず、「枠線画像・参照画像・プロンプト」を作ってコアの H3 ノードに渡します。

## インストール
`ComfyUI/custom_nodes/` にこのフォルダ(`ComfyUI-H3-Comic`)を置いて、ComfyUI を再起動し、ブラウザを再読み込みします。追加の依存パッケージはありません(Pillow / numpy は ComfyUI に同梱)。

## ノード

### H3 Comic: Page Editor (コマ割り/セリフ位置)
ノードの中にキャンバスが開きます。

| 操作 | 内容 |
|---|---|
| 移動 | 赤い点(頂点)をドラッグ。辺のドラッグは、同じ直線上の辺をまとめて動かす(段の境界を丸ごと調整)。斜めの辺は辺だけ |
| 縦に分割 / 横に分割 | コマにマウスを乗せると赤い点線が出る。クリックで分割。隣のコマの辺にも頂点が入り、辺が割れない |
| コマ削除 | クリックしたコマを消す |
| 順番を指定 | 読む順にコマをクリック。「順番を自動」で右→左・上→下に戻る |
| 吸着 | 1%グリッドに吸着(OFFで自由配置) |
| プリセット | 3段 2-1-3 / 4コマ縦 / 2x2 / 大ゴマ+下2コマ / 斜め3段 / 1コマ |
| コマをクリック | 下の欄に「このコマの絵」を入力。「＋セリフ/擬音/ナレーション」で吹き出しマーカーが出るので、**話者の口元の近くへドラッグ** |

出力
- `layout_image`: 出力サイズぴったりの枠線画像 → コアの H3 ノードの **image_1(= `<Picture 1>`)** へ
- `prompt`: 用途→参照の役割→キャラ→レイアウト(○段・○列)→各コマ→文字→画風 の順に整形した日本語プロンプト
- `width` / `height`: 32の倍数・約16MPに丸めたサイズ。`data_json`: 写植ノード用
- `text_mode`: 「モデルに文字を描かせる(位置つきで引用)」/「吹き出しは空欄」/「文字なし」

### H3 Comic: Character Region Picker (人物領域)
画像上で人物の領域をドラッグ。`crop` モードは領域だけ切り出して参照にし、`whole_page` モードはマンガページ全体を渡して「ページの右上にいる人物だけを参照、コマ割り・文字・背景はコピーしない」という役割文を作ります。`role_text` を Page Editor の `ref_roles_1〜3` につなぐと、プロンプトの【参照画像の役割】に入ります。`picture_number` は、コアのノードで何番目の画像入力につなぐかに合わせてください。

### H3 Comic: Lettering Overlay (写植)
Page Editor の `data_json` と生成画像を受け取り、置いた位置に縦書きで写植します(吹き出し・擬音・ナレーション)。日本語フォントは自動検出、見つからなければ `font_path` に指定。`text_mode` を「吹き出しは空欄」にして生成し、ここで文字を入れる運用ができます。

### H3 Comic: Load Video Frame (動画から1フレーム / トリミング)
`input` フォルダの動画を選ぶと、ノード内にリアルタイム再生プレビューとトリミング用タイムラインが出ます。
- **リアルタイムプレビュー & コマ送り**: 再生ボタン(または動画クリック/`Space`)で指定範囲をループ再生しながら確認できます。タイムラインのクリック・ドラッグ、「−10/−1/+1/+10」ボタン、フレーム番号入力で正確にフレームを指定できます(**負の値は末尾から**、`最終`ボタン = -1)。
- **高速トリミング**: タイムライン両端のオレンジ色ハンドル(または `[ In` / `Out ]` ボタン、`I` / `O` キー)で開始〜終了位置を素早く指定し、モードを `トリミング` (`output_mode="trim_range"`) に切り替えると、指定範囲(間引き `frame_step` 指定可)をそのまま `IMAGE` バッチとして出力します。
- 取り出しはフレーム番号基準で、キーフレーム(GOP)の途中でも正確にそのフレームを返します(実際の動画で検証済み)。
- 出力: `image`(1枚またはトリミング範囲のバッチ)、`frame_index`、`time_sec`、`total_frames`、`fps`、`filename`
- 読めるのは `input` / `output` / `temp` フォルダ内の動画だけです(任意パスは読みません)。アップロードは標準のアップロードボタン(`video_upload`)を使います。ボタンが出ないフロントエンドでは、動画を `ComfyUI/input/` に置いて再読み込みしてください。

### H3 Comic: Pick Frame (バッチから1枚)
他の動画ローダーが出した IMAGE バッチから1枚を取り出します(負の値は末尾から)。

### H3 Comic: Load SAM2 Model / Person Paint (人物を単色に)
YOLO で人物を検出 → SAM 2 でセグメント → 単色で塗りつぶします(元の PersonPaint ノードの組み込み)。H3 の画像編集に渡す「構図参照」を作る用途です。ノード上部のカラースウォッチ・色分け凡例・役割文プレビューから直感的に配色を確認できます。
- 検出した人物は**左から 1, 2, …** と番号づけされ、`detection_preview` に番号つきの枠で出ます。`person_indices`(例: `1,3` / `1-2` / 空欄=全員)で塗る人を選べます。
- `color_mode`: `single`(全員同色)/ `per_person`(人物ごとに別色。2人以上を別々のキャラに置き換えたいとき)。
- `mode`: `single_frame_only`(既定。1フレームだけ)/ `track_whole_video`(指定フレームから前後へ追跡)。
- `role_text`: 「`<Picture 2>`は構図の参照画像。緑(#00FF00)で塗りつぶされた人物の位置・大きさ・ポーズ・向きを維持し、その人物をミオに置き換える。…」という役割文。Page Editor の `ref_roles_1〜3` につなぎます。`picture_number` と `replace_with` で調整。
- 追加で必要なもの: `pip install ultralytics` と `pip install git+https://github.com/facebookresearch/sam2.git`(`requirements.txt`)。未導入でも他のノードは使えます。SAM 2 の重みは初回に `models/sam2/` へ自動ダウンロードされます。
- SAM 2 / YOLO は ComfyUI のメモリ管理の対象外で、実行後もVRAMに残ります。H3 本体(33B)と同じGPUで使うときは、先に人物ペイントまで流して、足りなければ ComfyUI を「Unload Models / Free memory」してから H3 を走らせてください。

## つなぎ方(例)
**A. 基本(キャラ参照 + コマ割り)**
```
Page Editor ─ layout_image ─────────────→ [H3 Image Conditioning] image_1
Region Picker(ミオ) ─ reference_image ──→ image_2   ┐
Region Picker(ハル) ─ reference_image ──→ image_3   ├ role_text → Page Editor.ref_roles_1/2
Page Editor ─ prompt ───────────────────→ H3 テンプレートの指示文(プロンプト)入力
生成画像 + Page Editor.data_json ────────→ Lettering Overlay
```

**B. 動画・写真の構図に、自分のキャラを当てはめる**
```
Load Video Frame ─ image ─→ Person Paint(sam2_model ← Load SAM2 Model)
Person Paint ─ images ────→ [H3 Image Conditioning] image_1(構図参照 = 人物が単色に塗られた1枚)
Region Picker(ミオ) ──────→ image_2
Person Paint.role_text ──→ Page Editor.ref_roles_1 / Region Picker.role_text → ref_roles_2
```
※ Person Paint の `picture_number` は、その画像をつなぐ入力番号に合わせてください(上の例では1)。

※ コア側ノードの入力名・プロンプトの受け口は、お使いの ComfyUI のテンプレート(MiniMax-H3-Image: Image Edit)に合わせて接続してください。このリポジトリでは実機のコアノードは未検証です。

## テスト
`bash tests/run_all.sh`(Node / Python(PyAV) / jsdom)。実際の動画を生成したフレーム精度テスト、偽YOLO/SAM2による人物ペイントの配線テスト、ブラウザ操作シミュレーションを含みます。ブラウザ実機でのUI確認は含みません。

## セキュリティについて
このパッケージが追加する HTTP ルートは `/h3comic/video_info` だけで、`input` / `output` / `temp` フォルダ内の動画のメタデータ(fps・長さ等)しか返しません。任意のファイルパスを受け取って配信したり、クライアント指定のファイル名で書き込んだりするルートはありません。

## 既知の制限
- 読み順の自動判定は「行(段)グルーピング」の簡易ヒューリスティックです。左右で段が揃わない変則割りは「順番を指定」で直してください。
- 縦書き写植は PIL で1文字ずつ配置する簡易実装です(長音・括弧・「…」は回転、句読点は右上寄せ。ルビ・縦中横は未対応)。
- SAM 2 / YOLO の実モデルはこの環境(GPU・重みなし)では動かしておらず、検出→追跡→塗りの配線は偽のYOLO/SAM2で検証しています。
- 人物ペイントの `track_whole_video` は全フレームを一時JPEGに書き出します(長尺はディスクと時間を使います)。
- Page Editor / Region Picker / Video Frame は ComfyUI フロントエンドの `addDOMWidget`(従来型ノード描画)前提です。
