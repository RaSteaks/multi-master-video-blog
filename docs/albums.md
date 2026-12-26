# 相簿与 HDR 照片

网站提供两个公开路由：

- `/albums` 显示已发布相簿，每页 24 个，使用 `?page=2` 等稳定地址翻页。上传照片和导入胶片时可选择所有已发布相簿，列表翻页不会限制选择范围。
- `/albums/[slug]`：已发布照片网格、无障碍灯箱和作者的管理工作区
  （`/albums/[slug]?manage`）。

顶部导航仅提供“相簿”入口，不包含管理按钮。公开的服务端查询同时过滤
`albums.published=false` 和 `album_photos.published=false`。

## 静帧对比

在管理工作区打开照片的「编辑」，选择「新增独立版本」并上传 JPEG、PNG、WebP 或 AVIF 原图。版本名必填，自由标签可留空。两份同为 SDR 的调色稿可以同时保留。给已有文件补名时，在「管理版本」中选择该文件并保存版本信息即可。

访客在版本栏选中已命名版本后，点「对比」进入当前查看器内的划像。恰有两份已命名版本会直接配对，三份以上先选 B。画面角落的 A / B 标签显示版本名和标签，与工具栏的 A / B 徽标对应；某一侧小于画面约 14% 时它的标签淡出。通过「左右」或「上下」选方向，⇄ 按钮交换 A 与 B（分界线位置不变）。拖动画面或分界线把手调整分界线，双击回到中间；键盘方向键每次 1%，Shift 加方向键每次 10%，Home / End 到两端。「结束对比」或 Esc 返回同一张照片。

版本名和标签分别存放在 `album_photo_renditions.version_name` 和 `tags`。旧数据在作者补名后参与对比。部署包含此功能的版本时，先通过现有 CMS schema 升级流程补齐字段与 `custom` 类型。

## 数据模型

`albums`：

| 字段 | 说明 |
|------|------|
| `title` | 必填标题，最多 200 字符 |
| `slug` | 必填且唯一；创建后不再修改 |
| `description` | 可选说明 |
| `cover_image` | Directus SDR 文件 UUID |
| `published` | 公开或草稿 |
| `photos` | 指向 `album_photos` 的一对多别名 |

`album_photos`：

| 字段 | 说明 |
|------|------|
| `album_id` | 所属相簿；删除相簿时级联删除记录 |
| `sdr_image` | 必选 SDR 文件 |
| `hdr_image` | 可选 HDR AVIF 文件 |
| `caption` / `alt_text` | 画面说明与无障碍替代文本 |
| `hdr_transfer` | `pq` 或 `hlg` |
| `hdr_primaries` / `hdr_bit_depth` | FFprobe 得到的色域与位深 |
| `published` / `sort_order` | 发布状态与相簿内顺序 |

运行 `npm run setup:cms-schema` 会创建或补齐集合、字段、文件关系、
一对多关系及相簿命名资源预设：

- `album-cover`：960×640、cover、WebP。
- `album-thumb`：最长边 1200、inside（保持比例、不补边）、WebP。
- `album-thumb-sm`：最长边 600、inside、WebP，与 `album-thumb` 一起组成相簿
  缩略图的 `srcset`，并用 Directus 文件的 `width`／`height` 预留占位，避免
  图片加载时版面跳动。

预设参数统一维护在 `config/directus-asset-presets.json`，网页的 `srcset`、
API 白名单及 schema setup/检查共同使用这份配置。照片按行排列，保留原始
比例；编号、键盘访问和灯箱均沿用同一顺序。管理 API 也返回 SDR 宽高，
启用管理模式或上传、排序、删除后仍保留尺寸占位与响应式缩略图。

详情页使用等高行：横图较宽、竖图较窄，浏览器按已知宽高比例排版，照片
及图片自带的白边均不裁切，悬停也不缩放或改变饱和度。桌面目标行高
260px、最大 360px，900px 以下目标 210px；最后一行靠左，不强行放大
单张照片。640px 及以下保持单列原比例展示。编号与说明置于紧凑的 32px
说明栏，普通 SDR 不重复标记，HDR 可用性仍可见。管理模式用图片上的 HDR
徽标标明可用性，说明栏保留编号、标题和操作菜单；菜单与照片等宽，窄竖图中的
菜单文字可换行。
旧记录缺少尺寸时先保留占位，再从已加载的缩略图补齐比例，不额外请求原图。

同一组受管资源预设还包含 `content-card`、`post-card`、`content-hero`、
`site-background` 与 `site-background-thumb`，分别避免列表、详情页和站点
背景下载超出其显示尺寸的原图。`post-card` 按 inside 缩放不裁切，文章列表
封面连同其中的文字完整显示在 16:9 画框内。
首页胶片条使用 `contact-frame`、`contact-frame-2x`、`contact-frame-3x`，
为 93×62 像素的画面提供与屏幕像素密度相应的 WebP 封面。

相簿页面请求 `?key=album-cover`、`?key=album-thumb` 或
`?key=album-thumb-sm`；灯箱原图不带转换参数。Directus 的命名预设和 `key`
访问方式见 [Directus 文件接口](https://docs.directus.io/reference/files)。

访客在相簿照片或视频画面上右键、长按，或在查看器内按 ⌘S / Ctrl+S，会看到“前面的区域以后再来探索吧”。点“知道了”或按 Esc 即可继续浏览当前作品。提示作用于页面内的保存操作，直接访问公开媒体地址仍可读取原文件。

## 新建相簿

在 `/albums` 点击“新建相簿”，输入 `UPLOAD_API_TOKEN`、标题、可选
slug、说明和发布状态。相簿默认立即发布。

- 显式 slug 只允许小写英文字母、数字和连字符。
- 未填写 slug 时，会先从英文标题生成。
- 中文等无法生成 ASCII slug 的标题使用
  `album-YYYYMMDD-短ID`。
- slug 创建后不能通过网页或 API 修改。
- 草稿不会出现在公开页面，访客打开它的地址得到 404。已登录的作者在同一
  地址看到它的管理工作区；`/albums` 顶部的“草稿相簿”列出全部草稿。
- 使用手动令牌创建相簿时，表单会先用该令牌建立作者会话。创建成功后直接进入相簿工作区，草稿也能立即上传照片。

## 上传与配对

上传弹窗有 SDR 与 HDR 两个拖放区。配对键是“去掉最后一个扩展名、
忽略大小写并 Unicode NFC 规范化”的文件名。例如：

```text
Night.Walk.JPG  ↔  night.walk.avif
portrait.webp   ↔  （无 HDR，合法）
```

以下情况会阻止整批提交：

- SDR 或 HDR 内出现重复配对键。
- HDR 没有同名 SDR。
- manifest 包含未知照片，或 SDR 照片没有 manifest 条目。
- 超过 24 张、单文件超过 256 MiB（默认值，包含 HDR 补传）；不设整批容量上限。
- 扩展名、声明 MIME 与文件签名不一致。
- SDR AVIF 使用 PQ / HLG，或 HDR AVIF 不满足 HDR 合同。

上传字节上限与 CMS 生成缩略图的像素上限相互独立。仓库启动器将 Directus
输入和中间处理尺寸上限均设为每边 8192 像素；相簿缩略图仍为既有的
600/1200 像素，原图不会被缩小。Directus 默认的 6000 像素限制会让部分
扫描图上传成功后仍无法显示缩略图。旧部署的调整与重启步骤见
[CMS 大图说明](../apps/cms/directus/README.md#high-resolution-album-thumbnails)。

服务端先接收到临时目录，再对整批执行 FFprobe：

- SDR：JPEG、PNG、WebP 或非 HDR AVIF。
- HDR：静态 AV1 AVIF，PQ (`smpte2084`) 或 HLG
  (`arib-std-b67`)，10 或 12 bit。
- SDR 与 HDR 的宽高比相对误差不得超过 0.5%。

所有文件完成验证后才开始写 Directus。每个文件带有本批唯一的对账
标记；Directus 响应中断时，API 会按标记及 SDR 文件关系重新发现已经
提交的文件和照片，再先逆序删除 `album_photos`、后逆序删除上传文件。
服务端不执行转码、色调映射或自动生成另一个动态范围版本。

## 管理工作区

作者只在相簿页管理相簿，入口有三个：标题区的“管理”按钮、作者菜单的
“管理此相簿 / 上传到此相簿”，以及地址 `?manage`。

- 已登录直接进入，并载入草稿照片；未登录先弹出作者登录，登录后自动进入。
  不再需要第二次输入令牌。
- 工作区状态写在地址里：刷新后仍在管理，按浏览器返回键或点“完成”退出。
- 进入失败时留在公开页，“管理”按钮下方用中文说明原因。例如 API 未重启
  导致接口不存在，会提示重启 `npm run dev:api`。

### 一种保存方式

每一步都立即保存，不需要找保存按钮：

| 操作 | 何时保存 |
|------|----------|
| 拖动排序（含方向键、Home、End） | 松手后；连续按方向键时停顿 0.5 秒后合并为一次 |
| 首页展示勾选 | 停顿 0.4 秒后，连续勾选合并为一次 |
| 设为封面 | 立即 |
| 标题、说明 | 离开输入框或在标题里按回车；标题清空时恢复原标题 |
| 相簿公开开关 | 立即；转为草稿后留在原页面 |
| 照片说明、替代文本、发布状态 | 在编辑窗口点“保存照片”后 |
| 删除照片 | 确认后，不能撤销 |

- 页面先显示改动结果，再按发生顺序逐个提交。服务器刷新或重新读取相簿
  不会冲掉还没提交的改动。
- 顶部工具条的状态行是唯一的反馈位置：显示“正在保存…”、保存结果和
  “撤销”（撤销最近一次）。被拒绝的改动只回退这一项，并附“重试”。
- 断网或登录过期时，待保存的改动保留在当前标签页。按返回键离开后，在同一标签页重新进入相簿工作区可继续保存。登录过期时点“继续保存”会打开登录框。有改动未提交时关闭或刷新标签页会先提示。
- 点“完成”会先提交剩余改动，再退出；相簿已转为草稿时回到 `/albums`。

### 封面、顺序与发布

- 没有封面时，本批第一张已发布 SDR 自动成为封面。
- “设为封面”只接受当前相簿的已发布照片，并写入其 SDR 文件。
- 当前封面照片被删除或取消发布时，API 自动选择排序最前的下一张
  已发布照片；没有候选时清空封面。
- 排序请求只改写位置变化的照片，并与同一相簿的其他写操作串行执行。
- 管理模式的行高更低（目标 180px，900px 以下 160px），一屏可见更多照片；
  “设为封面 / 编辑 / 删除”收在每张照片说明行右侧的“⋯”菜单里，当前封面在
  照片左上角标注“封面”。
- 照片可编辑说明、替代文本和发布状态；文件本身不能直接替换。
- 删除照片需要确认，并删除记录及其专属 SDR/HDR 文件。若记录已删除但
  文件清理失败，API 返回 `202` 和待清理文件 ID，状态行明确显示部分失败。
- 网页不提供整本相簿删除；需要隐藏时把相簿切换为草稿。

退出工作区时刷新服务端内容。

### 选择首页作品

公开相簿的每张照片左下角有“首页”开关，勾选即保存。

- “整本展示，以后新公开的照片也自动加入”对应 `null`。在整本展示时取消
  某一张，其余照片会变成固定名单，以后新公开的照片不再自动加入。
- “全部移出首页”保存空名单，首页不再从这本相簿取片。
- 草稿照片的开关不可用；草稿相簿会提示先公开。选片只更新当前相簿。
- CMS 缺少 `site_settings.home_portfolio` 字段时，其余管理照常可用，只有
  这一项显示需要运行 `npm run setup:cms-schema`。

## 上传弹窗

`/albums` 的“上传照片”只负责选相簿和上传。弹窗不再嵌入管理工作区，
也不再提供相簿设置；所选相簿下方有一个链接，指向它的管理工作区。

## HDR 显示与回退

封面和网格固定加载 SDR 命名预设。灯箱使用：

```html
<picture>
  <source
    media="(dynamic-range: high)"
    type="image/avif"
    srcset="/api/assets/HDR_FILE_ID"
  />
  <img src="/api/assets/SDR_FILE_ID" alt="..." />
</picture>
```

`dynamic-range: high` 表示浏览器和输出设备具备高峰值亮度、高对比度
和超过每通道 8 bit 的色深；规范也说明能力存在不代表 HDR 模式始终
处于启用状态。详见
[Media Queries Level 5](https://www.w3.org/TR/mediaqueries-5/#dynamic-range)。

AVIF 能承载 SDR、HDR 与 WCG，见
[AOM AVIF 规范](https://aomediacodec.github.io/av1-avif/)。
当 HDR source 加载或解码失败，灯箱移除 HDR 候选并立即重新加载 SDR。
支持的浏览器还会渐进应用 `dynamic-range-limit: no-limit`；Safari 26
的 HDR 图片与该属性说明见
[WebKit 发布说明](https://webkit.org/blog/17333/webkit-features-in-safari-26-0/)。

灯箱支持左右方向键、Esc、关闭后的焦点恢复，以及移动端上一张/下一张
按钮。

## API

以下路由全部使用 `UPLOAD_API_TOKEN`：

| 方法 | 路由 | 用途 |
|------|------|------|
| `GET` | `/api/albums/manage` | 分页列出公开/草稿相簿摘要；带 `?slug=` 时返回该相簿的工作区数据 |
| `GET` | `/api/albums/:id/manage` | 工作区数据：相簿、全部照片（含草稿）和首页选片 `home`（`null`、ID 列表或 `[]`）；CMS 无法保存首页选片时 `homeError` 说明原因 |
| `POST` | `/api/albums` | 新建相簿 |
| `PATCH` | `/api/albums/:id` | 编辑标题、说明、发布状态 |
| `POST` | `/api/albums/:id/photos` | 批量上传 SDR/HDR |
| `PATCH` | `/api/albums/:id/photos/:photoId` | 编辑照片元数据和发布状态 |
| `DELETE` | `/api/albums/:id/photos/:photoId` | 删除照片及专属文件 |
| `POST` | `/api/albums/:id/photos/reorder` | 保存完整照片 ID 顺序 |
| `PUT` | `/api/albums/:id/cover` | 设置封面照片 |
| `GET` / `PUT` | `/api/albums/:id/home-portfolio` | 读取或保存该簿的首页选片。请求和响应的 `photoIds` 为照片 ID 列表；空列表表示不展示，`null` 表示整本展示。支持既有管理令牌和作者会话鉴权。 |

Directus 对缺失字段和无权字段都返回 403。相簿接口把前者报告为 `503`、
`code: "cms_schema"`，并给出修复命令；其余 401/403 报告为 `502`、
`code: "cms_auth"`。公开的 `/api/home-portfolio` 出错时只返回“作品暂时
无法加载。”，CMS 细节只写入 API 日志。

浏览器通过作者会话或 `Authorization: Bearer <token>` 鉴权。组件不会调用
`localStorage`、`sessionStorage` 或 IndexedDB 保存令牌。

## 上线验证

升级已有实例时，必须先在目标 CMS 执行下面的 setup 与 schema 检查，
再部署新的 API 和网页。旧 `album-thumb` 的 720×720 contain 预设需要更新，
`album-thumb-sm` 也必须存在；仅重新构建网页不会更新这些设置。检查会拒绝
缺失的 key 或参数仍旧的预设。

```powershell
npm run setup:cms-schema
npm run test:cms-schema
npm run test:cms-crud
npm run test:api
npm run test:album-api
npm run test:web
npm run build:web
npm run api:restart
npm run web:restart
npm run health
```

测试至少应包含 SDR-only、SDR/HDR 成对、草稿过滤、无效令牌、重复或
孤立 HDR、8-bit HDR、错误传递函数、宽高比不符、超限、回滚、封面
切换、排序、键盘灯箱和移动端导航。

首版明确不支持 HEIC、JPEG XL、Ultra HDR JPEG、自动 SDR/HDR 转换、
EXIF/地点/标签筛选、私密访客鉴权或原位替换图片文件。
