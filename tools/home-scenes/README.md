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
- `encode.cjs` 用根目录 sharp 生成 1280、1920、2560 三档 AVIF 和 WebP。全量编码会更新五个同名子目录中的成品，调用 `monitor.cjs` 生成独立的压缩模型，最后写入 `apps/web/public/home/scenes.json`。可以传一个或多个完整房间名（如 `cinema journal`），仅替换选中房间的资源、锚点和清单条目。单层重拍仍用 `房间/文件键`，且要求构图、分层和深度不变。旧版 `scene.json` 如缺少深度，需重新生成该房间的记录。
- 只验收已有成品时，可直接从 `verify.cjs` 开始。它会逐张解码，检查字节数、尺寸、通道、蒙版、前景轮廓、曝光顺序、接缝色、锚点和预算，并检查监看器的机身、提手和控制区尺寸。回读后的模型写到 `build/monitor-decoded.glb`，供 Blender 3.6 导入。
- `proof.py` 重新读取保存的五间房，核对机位、灯光组、投影和状态间的物体变换，再导回解码后的监看器核对屏幕四角。`review.cjs` 从实际发布的 AVIF 生成拼图，含相邻状态的 50% 混合、分层、标记和居中 cover 裁切。实验室校样展示 16∶9 底片与透明机身。手机实际围绕屏幕中心重新裁切，网页对位通过 `node tests/home-exhibition-browser.cjs` 验证。

AVIF 保持三档质量和色度抽样，用 `effort: 7` 换取更小的分发文件。2560 档印样台保留 `effort: 5`，避免左右标题区变亮。WebP 的编码参数保持原样。回光蒙版在场景中测量。网页端对作品按线性光、透明度与画幅面积取样。

### 从受力检查版复现当前五间房

当前场景以本地的 `docs/blog.pre-interiors.blend` 为底稿。它是下节物理细节版换入后的主文件。各房间 `dress(scene)` 增加构件、表面与灯光，保留相机、锚点和实验室机身。单房试片直接以底稿为输入。正式建模用 `--interiors`，通过检查后写到 `docs/blog.interiors.blend`。重复生成会覆盖该派生文件，手改前请另存。

```sh
set -e
SOURCE=docs/blog.pre-interiors.blend
MODEL=docs/blog.interiors.blend
"$BLENDER" -b --factory-startup -t 10 "$SOURCE" --python-exit-code 1 --python "$TOOLS/render.py" -- --room gallery --quality draft
"$BLENDER" -b --factory-startup -t 10 "$SOURCE" --python-exit-code 1 --python "$TOOLS/render.py" -- --interiors
"$BLENDER" -b --factory-startup -t 10 "$MODEL" --python-exit-code 1 --python "$TOOLS/physics.py"
```

用下节的暂存流程出片，将渲染、回读与验算命令中的 `docs/blog.blend` 换成 `"$MODEL"`。暂存验收通过并核对新旧构图后再换入主文件与网页资源。已有新版主文件时直接按文首流程渲染，不要重复叠加布景。手工回退时同时恢复五间房的底片和清单。

### 物理细节版（五间房，上一版）

本次基线是含新版调色台的 `docs/blog.pre-physics.blend`。该文件与改动前主文件已逐字节核对，保存时不轮换 `blog.blend1`。从它读取 01、02、03、05 后只替换指定部件，保留原有集合、控制台图像和透镜。04 从原有光学台按 `rooms/lab.py` 建工作台，原场景归档。下文的 `--prepare` 和 `--retake` 面向较早版本，不能用来复现这次主文件。

以下命令在仓库根目录执行，沿用上面的 `BLENDER` 和 `TOOLS`。单房加 `--room` 只在内存改动。单独的 `--physics` 在确认受力和机位后会**覆盖主文件**，以后如有手工改动，先另存新文件。不要覆盖历史备份。

```sh
set -e
SOURCE=docs/blog.pre-physics.blend
"$BLENDER" -b --factory-startup -t 10 "$SOURCE" --python-exit-code 1 --python "$TOOLS/render.py" -- --room gallery --quality draft
"$BLENDER" -b --factory-startup -t 10 "$SOURCE" --python-exit-code 1 --python "$TOOLS/render.py" -- --physics
"$BLENDER" -b --factory-startup -t 10 docs/blog.blend --python-exit-code 1 --python "$TOOLS/physics.py"
```

`physics.py` 只读检查保存的网格与曲线。单房可在末尾加 `-- cinema` 等房间名。它用求值后表面相交或 0.5 mm 内的邻近关系查找支撑，检查画框共面、印刷和显示层、线径与弯曲半径、相纸穿插、64 个真孔、太阳遮挡及按设定质量计算的静态倾角。画外窗棂和遮光件仅免检支撑，仍参与遮挡。空气、浮尘和测量锚点不承重。网页动态轮辐按同轴轮缘和轴心连通。把输入换成 `docs/blog.pre-physics.blend` 可复现失败；该文件没有监看工作台，基线检查还需保留改动前的 `build/lab-monitor.blend`。两次日志在 `build/physics/blog.pre-physics-physics.log` 与 `build/physics/blog-physics.log`。

暂存目录是从当前 `apps/web/public/home` 复制的完整副本，旧目录保留为 `build/staging/home.before-physics`。从头复现时先单独保存已有暂存目录，确保 `build/staging/home` 不存在，再运行 `cp -Rp apps/web/public/home "$TOOLS/build/staging/home"`。以下命令假定暂存副本已经就位，只重拍和验收，不交换目录。

```sh
set -e
export HOME_SCENES_STAGE=1
for room in gallery cinema journal lab studio
do
  "$BLENDER" -b --factory-startup -t 10 docs/blog.blend --python-exit-code 1 --python "$TOOLS/render.py" -- \
    --room "$room" --quality final > "$TOOLS/build/$room-final.log" 2>&1
done
node "$TOOLS/encode.cjs"
node "$TOOLS/verify.cjs" --physics
"$BLENDER" -b --factory-startup -t 10 docs/blog.blend --python-exit-code 1 --python "$TOOLS/proof.py"
"$BLENDER" -b --factory-startup -t 10 docs/blog.blend --python-exit-code 1 --python "$TOOLS/physics.py"
node "$TOOLS/review.cjs" --physics
unset HOME_SCENES_STAGE
```

`verify.cjs --physics` 额外与发布目录比较清单、接缝色、监看器二进制及印样台两侧页眉亮度。请在交换前运行。`review.cjs --physics` 用两边的 2560 WebP 合成同曝光整图及标号的 2 倍局部对照，放在 `review/physics/`。若保留 `build/physics/insert/{bare,paper}.png` 这两张同曝光试片，还会输出 P3 的无衬、窄纸衬对照。常规校样仍来自 AVIF。物理假设、实测数值和取舍见[场景物理细节优化](../../docs/home-scene-physics.md)。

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

整套从零重建用不带房间参数的 `--prepare`，只从本次备份重建 02、03 则用下节的 `--retake`。两条命令都会写回主文件。首次用未改动的 `docs/blog.blend` 作为输入时，脚本先复制一份原始备份。本地已有这份备份（`docs/blog.pre-relight.blend`，不进 Git），之后若要从零重建，请先保留主文件里另做的手工调整，再执行下面的命令。它将**覆盖当前主文件**，不轮换 `blog.blend1`，不覆盖原始备份。

```sh
"$BLENDER" -b docs/blog.pre-relight.blend --python-exit-code 1 --python "$TOOLS/render.py" -- --prepare
```

重新建模后，再按上面的步骤渲染受影响的房间、编码和验收。建模使用原始文件中的物体、集合和材质名称。印样台读取 `assets/` 下的两张 [Walnut Veneer 02](https://polyhaven.com/a/walnut_veneer_02) 4K 贴图（Poly Haven，Jenelle van Heerden，CC0），保存时打包到主文件中。贴图不进 Git，新检出需从该页面下载 4K JPG，以 `walnut_veneer_02_diff_4k.jpg` 和 `walnut_veneer_02_disp_4k.jpg` 为名放入 `assets/`。工作室色卡和色度图还会读取仓库已有的 `theme-color.ts` 和 `color-science-data.ts`。贴图就位后，重建时无需联网。

### 从重建前的备份重拍 02、03

`docs/blog.pre-cinema-rebuild.blend` 为重建前的主文件，已另存并核对一致。保留它、`blog.blend1` 和其他已有备份。用这份输入加 `--room cinema` 或 `--room journal` 会在内存重建指定房间，可先检查草图。单独的 `--retake` 会将 02、03 的旧布景移入隐藏集合，重新建模并**覆盖主文件**。请先另存重建后手工调整的内容。以下命令不需要下载贴图。

```sh
set -e
SOURCE=docs/blog.pre-cinema-rebuild.blend
"$BLENDER" -b --factory-startup -t 10 "$SOURCE" --python-exit-code 1 --python "$TOOLS/render.py" -- --room cinema --quality draft
"$BLENDER" -b --factory-startup -t 10 "$SOURCE" --python-exit-code 1 --python "$TOOLS/render.py" -- --retake
for room in cinema journal
do
  "$BLENDER" -b --factory-startup -t 10 docs/blog.blend --python-exit-code 1 --python "$TOOLS/render.py" -- \
    --room "$room" --quality final > "$TOOLS/build/$room-final.log" 2>&1
done
```

放映厅的 35 mm 主机位不变。`rooms/cinema.py` 从同一块 16∶9 银幕的四个顶点构造封闭的体散射四棱锥。`projector.py` 用同一条轴线定位灯箱、片门和物镜，胶片沿导轮外切线行进，每个片孔间距 4.75 mm。`console.py` 参考 DaVinci Resolve Advanced Panel 的三段布局，为原机位将操作面抬至 24°，两翼各内收 10°，五块参数屏所在的显控面板倾角为 68°。控制区的中心射线检查覆盖四颗轨迹球、划像 T 杆、搜索轮和七块屏幕。`scopes.py` 用 Blender 自带的 NumPy 合成黄昏画面，从该画面计算 RGB 波形密度与色差分布，另绘节点图。图像打包进主文件。机身、调色台、织物和其余放映厅材质均为程序化生成。印样台沿用备份中的胡桃木和山海小样，灯池对准底片中心，中央 70% 宽度内只允许平铺的低矮道具。

#### 同组替换

网站可能在重拍时继续读取原文件。在同一卷内将完整的 `home` 复制到暂存目录，先编码和校验，再交换目录。以下用于 macOS。已存在的暂存目录请先另存，防止覆盖上次交换后留存的素材。交换完成后，旧版仍保存在 `build/staging/home`。

```sh
set -e
mkdir -p "$TOOLS/build/staging"
test ! -e "$TOOLS/build/staging/home"
cp -Rp apps/web/public/home "$TOOLS/build/staging/home"
export HOME_SCENES_STAGE=1
node "$TOOLS/encode.cjs" cinema journal
node "$TOOLS/verify.cjs"
"$BLENDER" -b --factory-startup -t 10 docs/blog.blend --python-exit-code 1 --python "$TOOLS/proof.py"
node "$TOOLS/review.cjs" cinema journal
unset HOME_SCENES_STAGE
python3 - <<'PYTHON'
import ctypes
import os

libc = ctypes.CDLL(None, use_errno=True)
if libc.renamex_np(b"tools/home-scenes/build/staging/home", b"apps/web/public/home", 2):  # RENAME_SWAP
    code = ctypes.get_errno()
    raise OSError(code, os.strerror(code))
PYTHON
node "$TOOLS/verify.cjs"
```

`verify.cjs` 在全部尺寸和两种格式上检查光束由近及远衰减，同时校验幕幅、两轮间距及页眉留白。`proof.py` 从实际网格回读光轴、四个落点、桌高、控制区和各房间深度。`review.cjs` 另存放映厅和印样台每个状态的合成 PNG，另有 `review/cinema-console.png`、`review/cinema-projector.png` 和对应的 `-2x.png`。静帧保留空银幕与无轮辐片盘，供网页叠加影片和动态轮辐。

## 阶段 C 接入

### 图层和颜色

`states` 按暗到亮排列。先由 `scene.layers.back[state]` 取文件键，再由 `scene.files[key][1920].avif.path` 取站点绝对路径，同级 `bytes` 是文件实际长度。另有 `webp` 和另外两档宽度。每个房间的尺寸都按原图 16:9 解释。

1. 底片在渲染时仅关闭前景的相机可见性，接触阴影和反射仍在。将对应状态的 `bench`、`projector`、`monitor` 或 `chair` 透明层以相同尺寸放回去。在关闭位移的布局中同样保留叠层，否则会只剩地面阴影。
2. 放映厅的 `layers.beam` 指向独立的 `shaft`。在 `beam` 和 `house` 各合成一次，位置在底片上方、机身下方。`dark` 不显示光束。银幕封面置于光束后面，轮辐 canvas 置于机身前面。片盘只烘焙卷边、冲孔、片卷和轴心，六根轮辐由网页绘制。
3. 交叉淡化时下层完整状态保持不透明，只让上层完整状态从 0 过渡到 1。单独给两张透明椅子各设 0.5 会在中点透出背景。推进时按 `depth` 分别计算作品和前景的位置，各曝光中的同一个物体应使用相同变换。长椅、放映机与椅脚靠近底边，前景到达机位前淡出。
4. `masks.bounce` 是白色 RGB 加亮度 alpha。两间房都关闭所有光源，只让指定面发白光，对相机射线把发光面置黑。16 位 Raw 灰度以各自第 99.5 百分位为白点，截去极少数高光。对蒙版使用 alpha 和 screen 叠色，照片和封面本身独立于蒙版。接缝色取最暗态 2560w AVIF 合成后顶部和底部各 29 行的 sRGB 平均值。
5. 放映厅只在测量回光时用漫反射材质区分操作台、地毯和围场，并允许银幕背光到达后墙。这样可压低轨迹球和监听音箱的镜面反射。正式底片仍用原材质。为保留刻度和细彩线，放映厅 `beam` 与 `house` 的底片和机身使用 4∶4∶4 AVIF。

### 坐标和裁切

`depth.stage` 和 `depth.foreground` 分别是作品平面和代表性前景到相机的轴向距离，单位米。观景廊取中央画框和长椅坐板，放映厅取银幕和放映机总成原点，工作室取光圈锚点和椅垫。印样台使用正交投影，实验室机身必须贴合屏幕，这两间房的两项取值相同。

锚点由场景中名为「锚点 · …」的物体通过 `world_to_camera_view` 投影。左上角为原点，向右和向下为正。矩形为 `[x, y, w, h]`，双轮依次为供片、收片，格式为 `[cx, cy, rx, ry]`，灯池为 `[cx, cy, r]`，其中半径按原图宽度归一化。灯池是灯轴落点和有效照明范围，斜射的实际光斑有透视拉伸。光圈为 `[cx, cy]`。

居中 cover 时，令 `scale = max(W / 2560, H / 1440)`，先将坐标乘以渲染后的宽高，再分别加上 `(W - 2560 * scale) / 2` 和 `(H - 1440 * scale) / 2`。画框和银幕若要完整可见，在窄屏应缩小整个 16:9 舞台或限制舞台高度。印样台可直接 cover，DOM 纸张取 `paper` 与可视裁切框的交集并加内边距。工作室竖屏把简介移到图片下方。

### 单独重建 04 监看工作台

新版主文件已保存工作台。旧版主文件缺少工作台时，普通渲染在内存中按 `rooms/lab.py` 创建它。单独运行 `--prepare --room lab` 时，新场景保存到 `build/lab-monitor.blend`，原光学台归入隐藏集合。主文件和已有备份都保留。需要手工调整时，先把这个生成文件另存，再把下面的输入改成自己的副本，避免重新生成时丢失调整。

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
