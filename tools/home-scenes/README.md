# 首页展区的 Blender 管线

在仓库根目录运行。使用 Blender 3.6.10、Node.js 22.23.4、仓库的 sharp 0.35.5 和本地 Cycles。默认读取已布光的 `docs/blog.blend`。`docs/*.blend` 和 `assets/` 下的贴图只保存在本地，Git 已忽略，需自行另做备份；网页使用的成品在 `apps/web/public/home/` 中随仓库提交。中间 PNG、未压缩模型和耗时记录放在 Git 已忽略的 `tools/home-scenes/build/`。审阅图放在 `tools/home-scenes/review/`，同样只留本地，不进 Git。

## 生成网站资源

先按仓库说明装好根目录依赖。把模型工具单独装入构建目录，保持前端包和根锁文件不变。下面的命令使用同一个 shell。

```sh
BLENDER=/Applications/Blender.app/Contents/MacOS/Blender
TOOLS=tools/home-scenes
mkdir -p "$TOOLS/build"
npm install --prefix "$TOOLS/build/optimizer" --ignore-scripts --no-audit --no-fund --no-package-lock --save-exact \
  @gltf-transform/core@4.2.1 @gltf-transform/extensions@4.2.1 @gltf-transform/functions@4.2.1 meshoptimizer@1.0.1
```

快速预览会输出 768×432、最多 8 采样的草图。可以只看指定图层。

```sh
"$BLENDER" -b docs/blog.blend --python-exit-code 1 --python "$TOOLS/render.py" -- --room gallery --quality draft
"$BLENDER" -b docs/blog.blend --python-exit-code 1 --python "$TOOLS/render.py" -- --room cinema --quality draft --only beam beam-projector shaft
```

首次正式出片时按房间分别启动 Blender。全量编码前须有五份完整的 `build/final/<room>/scene.json` 和对应底片。

```sh
set -e
for room in gallery cinema journal lab studio
do
  "$BLENDER" -b -t 10 docs/blog.blend --python-exit-code 1 --python "$TOOLS/render.py" -- \
    --room "$room" --quality final > "$TOOLS/build/$room-final.log" 2>&1
done
node "$TOOLS/encode.cjs"
node "$TOOLS/verify.cjs"
"$BLENDER" -b -t 10 docs/blog.blend --python-exit-code 1 --python "$TOOLS/proof.py"
node "$TOOLS/review.cjs"
```

- `render.py` 只在内存中切换曝光和分层。Metal 可用时启用 Metal 与 CPU，其他平台使用 CPU。成片为 2560×1440、16 位 PNG、Filmic Medium High Contrast，固定种子 17，自适应采样 16–256，阈值 0.023，OpenImageDenoise 精确预滤。各房间的 `seconds.json` 记录每次渲染和 PNG 写盘的用时。
- `encode.cjs` 用根目录 sharp 生成 1280、1920、2560 三档 AVIF 和 WebP。全量编码会更新五个同名子目录中的成品，调用 `monitor.cjs` 生成独立的压缩模型，最后写入 `apps/web/public/home/scenes.json`。仅重建实验室可指定 `node tools/home-scenes/encode.cjs lab`，其他房间和清单条目保持原样。
- 只验收已有成品时，可直接从 `verify.cjs` 开始。它会逐张解码，检查字节数、尺寸、通道、蒙版、前景轮廓、曝光顺序、接缝色、锚点和预算，并检查监看器的机身、提手和控制区尺寸。回读后的模型写到 `build/monitor-decoded.glb`，供 Blender 3.6 导入。
- `proof.py` 重新读取保存的五间房，核对机位、灯光组、投影和状态间的物体变换，再导回解码后的监看器核对屏幕四角。`review.cjs` 从实际发布的 AVIF 生成拼图，含相邻状态的 50% 混合、分层、标记和居中 cover 裁切。实验室校样展示 16∶9 底片与透明机身。手机实际围绕屏幕中心重新裁切，网页对位通过 `node tests/home-exhibition-browser.cjs` 验证。

### 只重拍已有图层

已有完整成品且机位、锚点和分层不变时，可按下例复现 B2。正式重拍使用 `--only` 时会核对该房间的 `scene.json` 并更新 `seconds.json` 中相应条目。局部编码按清单内的 `房间/文件键` 指定图层，保留其余资源及 GLB。选中印样台或实验室时，审阅脚本还会生成接缝对比图 `review/journal-lab-seam.jpg`，中间两块颜色分别取印样台下缘和实验室上缘。

```sh
set -e
"$BLENDER" -b -t 10 docs/blog.blend --python-exit-code 1 --python "$TOOLS/render.py" -- --quality final --room journal
"$BLENDER" -b -t 10 docs/blog.blend --python-exit-code 1 --python "$TOOLS/render.py" -- --quality final --room studio --only morning morning-chair
"$BLENDER" -b -t 10 docs/blog.blend --python-exit-code 1 --python "$TOOLS/render.py" -- --quality final --room cinema --only bounce
node "$TOOLS/encode.cjs" cinema/bounce journal/moon journal/lamp studio/morning studio/morning-chair
node "$TOOLS/verify.cjs"
"$BLENDER" -b -t 10 docs/blog.blend --python-exit-code 1 --python "$TOOLS/proof.py"
node "$TOOLS/review.cjs" cinema journal studio
```

## 改模型或重新布光

`standards.py` 和 `rooms/*.py` 描述如何从原始场景创建机位、道具、灯光组及锚点。已经准备好的场景使用场景中的 `states`、`sky` 和灯具上的 `power`。亮度数组顺序与状态一致。单次试改脚本时把输入换成 `docs/blog.pre-relight.blend` 即可在内存中重新建模。

只有显式使用不带房间参数的 `--prepare` 才会写回主文件。首次用未改动的 `docs/blog.blend` 作为输入时，脚本先复制一份原始备份。本地已有这份备份（`docs/blog.pre-relight.blend`，不进 Git），之后若要从零重建，请先保留主文件里另做的手工调整，再执行下面的命令。它将**覆盖当前主文件**，不轮换 `blog.blend1`，不覆盖原始备份。

```sh
"$BLENDER" -b docs/blog.pre-relight.blend --python-exit-code 1 --python "$TOOLS/render.py" -- --prepare
```

重新建模后，再按上面的步骤渲染受影响的房间、编码和验收。建模使用原始文件中的物体、集合和材质名称。印样台读取 `assets/` 下的两张 [Walnut Veneer 02](https://polyhaven.com/a/walnut_veneer_02) 4K 贴图（Poly Haven，Jenelle van Heerden，CC0），保存时打包到主文件中。贴图不进 Git，新检出需从该页面下载 4K JPG，以 `walnut_veneer_02_diff_4k.jpg` 和 `walnut_veneer_02_disp_4k.jpg` 为名放入 `assets/`。工作室色卡和色度图还会读取仓库已有的 `theme-color.ts` 和 `color-science-data.ts`。贴图就位后，重建时无需联网。

## 阶段 C 接入

### 图层和颜色

`states` 按暗到亮排列。先由 `scene.layers.back[state]` 取文件键，再由 `scene.files[key][1920].avif.path` 取站点绝对路径，同级 `bytes` 是文件实际长度。另有 `webp` 和另外两档宽度。每个房间的尺寸都按原图 16:9 解释。

1. 底片在渲染时仅关闭前景的相机可见性，接触阴影和反射仍在。将对应状态的 `bench`、`projector`、`monitor` 或 `chair` 透明层以相同尺寸放回去。移动端关闭位移，保留叠层，否则会只剩地面阴影。
2. 放映厅的 `layers.beam` 指向独立的 `shaft`。在 `beam` 和 `house` 各合成一次，位置在底片上方、机身下方。`dark` 不显示光束。银幕封面置于光束后面，轮辐 canvas 置于机身前面。放映机的固定轮辐已从底片和前景中隐藏。
3. 交叉淡化时下层完整状态保持不透明，只让上层完整状态从 0 过渡到 1。单独给两张透明椅子各设 0.5 会在中点透出背景。平移视差时让背景和前景在各状态内使用同样的偏移。长椅、放映机与椅脚靠近底边，限制上移量以免露出裁切边。
4. `masks.bounce` 是白色 RGB 加亮度 alpha。两间房都关闭所有光源，只让指定面发白光，对相机射线把发光面置黑。16 位 Raw 灰度以各自第 99.5 百分位为白点，截去极少数高光。对蒙版使用 alpha 和 screen 叠色，照片和封面本身独立于蒙版。接缝色取最暗态 2560w AVIF 合成后顶部和底部各 29 行的 sRGB 平均值。
5. 放映厅仅在回光测量时用漫反射材质区分台面、监看器、音箱和地毯。地毯按距控制台前缘的距离逐渐恢复受光，银幕背面的光可到达后墙。这样可压低银幕在桌下和音箱内侧的镜面反射。正式底片仍用原材质。

### 坐标和裁切

锚点由场景中名为「锚点 · …」的物体通过 `world_to_camera_view` 投影。左上角为原点，向右和向下为正。矩形为 `[x, y, w, h]`，双轮依次为供片、收片，格式为 `[cx, cy, rx, ry]`，灯池为 `[cx, cy, r]`，其中半径按原图宽度归一化。灯池是灯轴落点和有效照明范围，斜射的实际光斑有透视拉伸。光圈为 `[cx, cy]`。

居中 cover 时，令 `scale = max(W / 2560, H / 1440)`，先将坐标乘以渲染后的宽高，再分别加上 `(W - 2560 * scale) / 2` 和 `(H - 1440 * scale) / 2`。画框和银幕若要完整可见，在窄屏应缩小整个 16:9 舞台或限制舞台高度。印样台可直接 cover，DOM 纸张取 `paper` 与可视裁切框的交集并加内边距。工作室竖屏把简介移到图片下方。

### 单独重建 04 监看工作台

普通渲染从已布光的 `docs/blog.blend` 读取其他房间，在内存中按 `rooms/lab.py` 创建工作台。单独运行 `--prepare --room lab` 时，新场景保存到 `build/lab-monitor.blend`，原光学台归入隐藏集合。主文件和已有备份都保留。需要手工调整时，先把这个生成文件另存，再把下面的输入改成自己的副本，避免重新生成时丢失调整。

```sh
"$BLENDER" -b --factory-startup -t 10 docs/blog.blend --python-exit-code 1 --python "$TOOLS/render.py" -- --prepare --room lab
MODEL="$TOOLS/build/lab-monitor.blend"
"$BLENDER" -b --factory-startup -t 10 "$MODEL" --python-exit-code 1 --python "$TOOLS/render.py" -- --room lab --quality draft
"$BLENDER" -b --factory-startup -t 10 "$MODEL" --python-exit-code 1 --python "$TOOLS/render.py" -- --room lab --quality final
node "$TOOLS/encode.cjs" lab
node "$TOOLS/verify.cjs"
"$BLENDER" -b --factory-startup -t 10 "$MODEL" --python-exit-code 1 --python "$TOOLS/proof.py"
node "$TOOLS/review.cjs" lab
```

主机位为 35 mm，视高 1.55 m，f/4，监看屏中心在底片宽度的 63.9%、高度的 46%。16∶9 底片保留足够的裁切余量。每次曝光包含工作台背景和 RGBA 机身。前景从背景的相机射线中隐藏，脚座、线缆、投影和回光留在背景里。编码时将底片边缘收至印样台的暗部接缝色，避免竖屏文字区上方出现一条直线。

压缩的 `monitor.glb` 包含 `Case`、`Handles`、`Controls` 三组顶点和索引。WebGL2 在向前推进时将亮屏前景投影回模型，页面由 DOM 独立展示。修改玻璃位置、尺寸或机位后，需同步核对 `anchors.screen`、`LabMonitor.module.css` 的构图、`monitor-geometry.ts`、模型尺寸校验和浏览器投影测试。详见[实验室展示](../../docs/home-lab-redesign.md)。
