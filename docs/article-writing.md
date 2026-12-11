# 网站内写文章

网站提供 `/write` 页面，用于直接编写 Markdown 文章、上传封面和正文图片，再由 Node API 将文件和文章写入 Directus。浏览器不会持有 Directus 账号，也不会直接调用 Directus 的写接口。

## 读者看到的信息

文章标题下依次显示预计阅读时长、发布日期、更新日期（与发布日期不同时）和累计阅读量，例如“预计阅读 6 分钟 · 2026 年 11 月 30 日 · 1,248 次阅读”，各种宽度下顺序不变。时长按每分钟 400 个中日韩文字或 200 个英文单词合并估算，代码按英文单词计，网址、图片地址、HTML 标签和 3DGS 配置不计，向上取整，最少 1 分钟。分类以实心标签排在标签行首位，其后是普通标签。

阅读量沿用 Directus 中每篇文章的 `analytics_items.view_count`，尚无记录的文章显示 0。同一标签页会话内刷新或再次访问同一篇文章只上报一次；上报成功即记下本会话已计数，即使 API 回复不带总数；上报失败则下次打开时重试。文章列表、编辑器及开启 `DIRECTUS_SHOW_DRAFTS` 的预览站不会上报文章访问。服务端保留原有的 30 分钟去重规则。

目录沿用作者的标题顺序和级别，跳级标题只缩进一层。章节条目显示读完整章（含其下各小节）的估算时间。如果开篇的 H1 是文章总标题，其下一级条目用于顶部刻度、章名提示和章节估时。超过 12 项时，目录展开当前分支。若正文有至少两处独立、简短的全粗体段落或“一、”“第二章”等序号行，且附近没有正式标题，目录会用较轻字重列出它们，正文仍是段落。没有标题且达到约两分钟的长文按分隔线或自然段提供定位点，以首句命名。

桌面端悬停或用 Tab 聚焦段落旁的链接即可复制该段地址；触屏设备不显示这个图标，以免干扰阅读。顶部刻度可跳章，按 `j` / `k` 可前后跳节。快速滚动时短暂显示章名，开启减少动态效果后隐藏。当前阅读模式的全文估时达到 5 分钟时，浏览器会记住段落及段内进度，下次打开可选择“继续阅读”。带锚点的链接会直接定位到目标，跳章后仍会记录新进度，读到文末后清除记录。

正文按语言控制行长，中日韩文字每行最多约 42 字，拉丁文字约 70ch（当前字体中 70 个数字 0 的宽度）。沿用现有目录断点，960px 及以下为单列，961–1439px 的目录在正文左侧。从 1440px 起，表格、代码、独立公式、图片和视频可使用卡片的额外宽度。连续 2–4 个纯图片段或带图注的 figure，在尺寸已知且比例适合时并排，手机上仍依次显示。窄屏表格可在框内横向滚动，有溢出时显示“可横向滑动”。从 1800px 起，脚注也出现在引用右侧，正文末尾仍保留完整脚注和返回链接。

双语译文可沿用交替段落、引用加译文、列表项内双段、斜线双语标题、单元格内换行或以语言名称标注的双列表格。阅读页在同一语言组合至少有 5 对、覆盖至少 60% 的正文单元且能可靠识别两种语言时，从 1440px 起并排显示。标题只作为补充线索。作者可在宽屏文章页或写作预览中核对两种语言的对应关系；窄屏的对照模式依次显示原文和译文。同文字系统且难以区分的短句可用 HTML 的 `lang` 明示，例如 `<p lang="fr">…</p>`。中日韩段落按阅读单位判断语言（一个英文单词约等于两个汉字），夹带产品名、缩写等英文术语的译文段落仍识别为中文。宽屏卡片最宽约 1480px，正文保持行长并与标题左对齐，右侧空间留给宽内容、对照栏和页边脚注。

### 双语阅读与原样显示

配对置信度达到 0.9 的文章会在标题下和手机的「页面工具」中显示语言选择。1440px 及以上默认「对照」，较窄屏幕默认中文；配对中没有中文时默认译文语言（正文主要配对顺序中的第二种语言）。明确选择的语言或「对照」保存在当前浏览器，对同一语言组合的其他文章也有效。切换时按段内阅读比例定位到对应译段。单语模式同时更新双语标题、目录标签、全文和章阅读时间，只收起已确认的另一半，未配对的正文照常出现。双语表格中若有缺译、合并单元格或与表头不一致的语言，两列及其表头会一起保留。桌面端悬停或聚焦段落、双语标题或表格时，旁边出现「对照」，可直接展开双语视图；触屏设备不逐段显示这个按钮，请用语言选择切换。选择复制和打印均沿用当前语言。

页内链接若指向收起的译文，会自动显示对照。支持 `hidden="until-found"` 和 `beforematch` 的浏览器也可直接搜索收起的文字；在其他浏览器中先选「对照」即可搜索全文。关闭 JavaScript 时，正文显示全部语言和完整辅助内容。

以下辅助内容保留在原位置，可以点摘要一次展开。展开状态在当前标签页会话内保留，打印时显示全文。

- 图片或 figure 之后的完整双语对照表（中间最多隔两行图注式短行，例如“FIG C / 图 C”“图中文字对照 / Text in the figure”；每行不超过 60 字、不以句号等结尾），只有两列都有明确语言表头、每行均已可靠配对时才收起。摘要显示条目数，展开后随阅读语言显示相应列。
- 超过 40 行的普通代码块先显示前 15 行。摘要标明总行数，复制按钮始终复制整段代码。`3dgs` 场景单独渲染。
- 开篇已有作者手写目录且页面另有生成目录时，原目录可展开。识别要求至少两个不同的真实标题目标，至少 80% 的列表项是指向对应标题的页内链接。

阅读页、页面元数据与写作预览会将标题中配对的 Markdown 强调、行内代码等标记渲染为文字。首个正文标题与文章标题整行相同时，页头展示一次，目录和锚点继续有效。已确认配对的双语标题若有一侧与文章标题相同，页头会按当前语言展示相应名称，对照模式显示两种名称。像 `RAW / JPEG` 这样的普通章节标题保留原文。只有空白或不换行空格的段落不占排版空间，指向这些段落的链接仍可定位到原处。这些处理均发生在渲染时，CMS 中的正文保持原文。

在 `/write` 的实时预览栏勾选「原样显示」，编辑器就会在正文首行加入 `<!-- reading: as-is -->`；取消勾选即移除。导入、保存和导出 Markdown 都能携带这个选择。仅含 `as-is` 或 `keep` 排版标记的稿件可以保存为草稿，发布前须填写正文。原样显示保留导航、段落链接和宽屏并排排版，便于按原文结构阅读；同时显示两种语言、所有辅助内容、原始标题和空段。此开关仅供作者使用。预览中的语言选择用于核对稿件，不会改写读者的偏好。

若只想保留某一块，在它前面单独写一行 `<!-- keep -->`。例如：

````markdown
<!-- keep -->
```python
# 这段较长的示例需要始终完整展示
```
````

标记作用于紧接的块及其内容；标记配对段落会保留这一整对。写在代码示例中的标记按普通代码显示。

### 预览中的识别报告

在分栏或预览视图展开「识别报告」，可逐项核对正式标题、推断标题与置信度、虚拟分段、标题跳级、段落语言、双语配对和排版修正。「未配对的原文段落」按稿件主要配对顺序列出可能漏译的位置；「需要核对的语言位置」列出与表头或正文配对顺序不一致的语言。短句缺乏证据时不会判错。点带行号的条目会定位并短暂标出预览中的块，在分栏中也会定位源码。

折叠、正文修正和已启用的配对可点「保持原样」，在对应的顶层块前插入 `<!-- keep -->`；在「已保持原样」中可取消。列表、引用或行内的子块请在源码中调整。原样显示时仍可核对目录、被移除的 HTML 和写作提示。HTML 过滤始终生效。

写作提示会指出欠缺的图片替代文字、表头行、代码围栏语言，以及重复或带标记的标题。按当前屏宽的读者默认模式估算，全文超过 15 分钟且没有正式标题，或某一段连续章节内容超过 8 分钟时，会建议加标题。报告仅供作者预览，提示不会阻止保存。

## 支持的正文写法

正文按作者原有结构渲染，不要求改写成某一种 Markdown 方言。文章页、关于页和 `/write` 预览共用同一套渲染管线（`MarkdownContent`），预览所见即线上所见。

- **CommonMark + GFM**：表格、任务列表、删除线、自动链接、脚注（标题显示为“脚注”）。
- **公式**：`$…$`、`$$…$$`（KaTeX）。代码块语言为 `3dgs` 时嵌入 3D 场景。
- **提示框**：GitHub 的 `> [!NOTE]`、`[!TIP]`、`[!IMPORTANT]`、`[!WARNING]`、`[!CAUTION]`，以及 Obsidian 的 `[!info]`、`[!faq]` 等类型；同一行可写自定义标题，`[!tip]-` 默认收起、`[!tip]+` 默认展开。未知类型按“备注”样式显示，标题为类型名。
- **Obsidian 行内写法**：`==高亮==` 显示为高亮；`[[页面]]`、`[[页面|别名]]`、`[[页面#小节]]` 显示为文字（暂不生成链接）。Markdown 转义和代码示例中的双括号、等号保留原文。`![[图片]]` 嵌入尚不支持，会原样显示，请改用 `![](路径)`。
- **中文手动换行**：两个中日文字符之间的单个换行会被忽略，不会再出现多余空格；与英文相邻的换行仍显示为空格，韩文按空格分词，也保留。需要真正换行时用行尾两个空格或 `\`。
- **原始 HTML**：按白名单渲染。可用 `details`/`summary`、`kbd`、`sub`/`sup`、`mark`、`u`、`abbr`、`figure`/`figcaption`、`video`/`audio`/`source`/`track`、表格的 `caption`/`colgroup`、`p align` 与 `img width` 等。`class`、`style` 和所有 `on*` 事件属性会被去掉；`script`、`style`、`iframe`、`object`、`embed`、`form` 及表单控件、`svg`、`math` 等会连同内容一起移除，读者看不到，`/write` 预览会在原位置显示“已移除不支持的 HTML”。HTML 中的 `id` 会加上 `user-content-` 前缀，页内 `#锚点` 链接会自动指向加前缀后的目标。

渲染管线的保真测试在 `apps/web/src/lib/markdown-content.test.ts`，样例稿件在 `apps/web/src/lib/__fixtures__/messy-articles/`（Typora 手动换行、Obsidian、GitHub README、Notion 导出、Word/pandoc、大量 HTML、无标题长文、深层嵌套、双语译文、公式与代码）。每份样例都要求原文的每一段文字按顺序出现在页面上、页面不出现被转义的标签或残留的 `[!…]` 标记，且不输出可执行内容。

## 架构与数据流

```text
浏览器 /write
    │
    │ POST /api/articles
    │ multipart/form-data + 文章令牌
    ▼
Nginx /api/
    │
    │ 去掉 /api 前缀
    ▼
Node API 127.0.0.1:8060/articles
    ├── 校验令牌、字段、文件类型和大小
    ├── 将封面与正文图片上传到 Directus Files
    ├── 将 article-image://... 占位符替换为站内图片 URL
    └── 在 Directus posts 集合中创建或更新文章
```

Directus 中使用的文章字段是：

| 字段 | 类型与用途 |
|---|---|
| `title` | 必填标题 |
| `slug` | 必填、唯一的 URL 标识 |
| `content` | 替换完图片占位符后的 Markdown |
| `cover_image` | Directus 文件 UUID |
| `tags` | JSON 字符串数组 |
| `category` | 可选分类 |
| `published` | `false` 为草稿，`true` 为发布 |
| `created_at`、`updated_at` | 文章时间 |

不要使用 README 旧示例中的 `body`、`cover` 或 `status` 作为 Directus 字段名。

## 配置

在 `apps/api/.env` 中设置：

```env
ARTICLE_API_TOKEN=replace-with-a-long-random-token
MAX_ARTICLE_UPLOAD_BYTES=67108864
MAX_ARTICLE_IMAGE_BYTES=12582912
MAX_ARTICLE_MARKDOWN_BYTES=2097152
MAX_ARTICLE_IMAGES=24
```

各项含义如下：

| 变量 | 默认值 | 说明 |
|---|---:|---|
| `ARTICLE_API_TOKEN` | 回退到 `UPLOAD_API_TOKEN` | 写文章接口的共享令牌；生产环境应单独显式配置 |
| `MAX_ARTICLE_UPLOAD_BYTES` | 64 MiB | 一次文章 multipart 请求的总上传上限 |
| `MAX_ARTICLE_IMAGE_BYTES` | 12 MiB | 每个封面或正文图片的上限 |
| `MAX_ARTICLE_MARKDOWN_BYTES` | 2 MiB | Markdown 正文的 UTF-8 字节上限 |
| `MAX_ARTICLE_IMAGES` | 24 | 一篇文章允许上传的正文图片数量 |

如果 `ARTICLE_API_TOKEN` 和回退用的 `UPLOAD_API_TOKEN` 都为空，文章发布接口会保持禁用并返回 `503`。示例文件中的 `__REPLACE_WITH_RANDOM_ARTICLE_TOKEN__` 是禁用哨兵值，必须替换为随机令牌；API 不会接受该值。修改 `.env` 后需要重启 API 服务。

API 还使用以下仅服务端可见的 Directus 配置：

```env
DIRECTUS_URL=http://127.0.0.1:8055
DIRECTUS_EMAIL=article-service@example.com
DIRECTUS_PASSWORD=replace-with-service-account-password
```

生产环境建议使用权限受限的 Directus 服务账号，并按当前 Node API 启用的文章、视频、分析与资产代理功能授予最小权限；如果需要更严格的隔离，可进一步拆分文章专用凭据。不要将 Directus 密码或 `ARTICLE_API_TOKEN` 写入 `NEXT_PUBLIC_*` 环境变量、前端源码、URL 查询参数或 Git。

## 页面使用

1. 打开 `/write`。
2. 在访问令牌输入框中填写 `ARTICLE_API_TOKEN`。
3. 填写标题和 `slug`。`slug` 只能包含小写英文字母、数字和连字符，例如 `directus-image-workflow`。
4. 可选填写分类和标签，并选择一张封面图。
5. 在编辑器中编写 Markdown，或点击工具栏的“导入文件”并选择“选择 Markdown 文件”，也可以将一个 `.md` 或 `.markdown` 文件拖入正文框。文件须为 UTF-8 文本，最大 2 MiB。已有正文时，确认替换后才会导入。文章标题为空时会采用文件中第一个 `#` 一级标题，找不到时采用文件名。
   带本地配图时，在“导入文件”中点击“选择文件夹”，选择同时包含文章和配图的目录。例如 `notes/article.md` 中的 `![封面](../images/cover.jpg)`，应选择包含 `notes` 和 `images` 的共同上级目录。编辑器按文章所在位置匹配 Markdown 图片和 HTML `<img src="./cover.jpg">` 的相对路径，保留标签里的说明和尺寸。同一文件被两种写法引用也只上传一次。支持 JPEG、PNG、WebP、GIF 和 AVIF。
   同目录的 Markdown 和图片也可以一起选择或拖入正文。如果只选择了文章，编辑器会列出缺少的图片并提供文件夹选择入口。文件夹里有多篇文章时，可以先选目标 Markdown，再选择文件夹补图。
   工具栏支持三级标题、删除线、有序列表、任务列表和代码块。选中多行后点击有序列表或任务列表，可逐行生成列表项。选中文字后点击代码块，可保留原有换行。
   分栏视图会随输入更新预览。上下滚动编辑区或预览区时，另一栏会跟随到相同的阅读进度。匹配的本地图片会立即参与预览，在保存草稿或发布时随正文上传。
   在“正文图片”列表中点击“定位正文”，编辑视图会选中对应的 Markdown，分栏视图会同时定位预览和源码。如果图片在尚未引用的脚注里，从预览定位会切回源码。按 Shift+Tab 可以离开正文并保留选区内容。
   缩略图和原图链接可以共用一个引用定义，例如 `[![海岸][原图]][原图]`。保存时只替换实际图片地址，尖括号、共享定义及引用块中的代码示例都保留原有写法。
6. 滚动到表单底部，选择“保存草稿”或“发布文章”。编辑时也可以按 Ctrl/⌘ S 保存，或按 Ctrl/⌘ Enter 发布。

正文和写作预览都支持 LaTeX 公式。行内公式使用单个美元符号，例如 `黑位为 $L_B$。`。独立公式可写成单独一段 `$$ V=(L/100)^{1/2.4} $$`，也可以分行书写：

```markdown
$$
V = \frac{L^{1/2.4}-L_B^{1/2.4}}{L_W^{1/2.4}-L_B^{1/2.4}}
$$
```

需要原样展示公式源码时使用反引号或普通代码块。正文中的字面美元符号可写作 `\$`。

页面向外部地址 `POST /api/articles` 发送 `multipart/form-data`。认证可使用以下任一请求头：

```http
X-Article-Token: <token>
```

```http
Authorization: Bearer <token>
```

表单契约如下：

| 字段 | 形式 | 说明 |
|---|---|---|
| `title` | 文本 | 文章标题 |
| `slug` | 文本 | 唯一 URL 标识 |
| `content` | 文本 | Markdown，可包含正文图片占位符 |
| `category` | 文本 | 可选 |
| `tags` | JSON 文本 | 字符串数组，例如 `["Directus","Markdown"]` |
| `published` | 文本布尔值 | `false` 保存草稿，`true` 发布 |
| `cover` | 单个文件 | 可选封面图 |
| `inlineImages` | 重复文件字段 | 正文图片，顺序必须与清单一致 |
| `inlineImageManifest` | JSON 文本 | 正文图片的 `key`、`name`、`alt` 清单 |
| `articleId` | 正整数文本 | 首次创建后由页面自动带回；存在时更新该文章 |
| `removeCover` | 文本布尔值 | 更新时是否清除已有封面 |

字段级限制：`title` 和 `slug` 最长 200 字符，`category` 最长 100 字符；最多 30 个标签，每项最长 64 字符；图片清单中的 `name` 最长 255 字符、`alt` 最长 300 字符。发布文章时正文不能为空；草稿可保留空正文，但当前 `/write` 页面仍要求先填写正文再提交。

首次提交不带 `articleId`，API 创建文章并返回 ID；页面会保留这个 ID，之后可继续保存同一草稿、将草稿发布或更新已发布文章。未带自身 `articleId` 却重复使用已有 `slug`，或把 slug 改成其他文章正在使用的值，都会返回 `409`。

## 正文图片占位符

浏览器无法在 Directus 文件上传完成前知道图片 UUID，因此编辑阶段使用临时占位符：

```markdown
![系统架构](article-image://architecture-1)
```

与它对应的清单是：

```json
[
  {
    "key": "architecture-1",
    "name": "architecture.png",
    "alt": "系统架构"
  }
]
```

同一个请求中，第一个 `inlineImages` 文件对应清单第一项，第二个文件对应第二项，以此类推。`key` 必须唯一，并与 Markdown 中 `article-image://<key>` 的值完全一致。

Node API 会依次执行：

1. 校验正文中的占位符、图片清单和上传文件能够一一对应。
2. 将图片上传到 Directus Files，取得文件 UUID。
3. 在实际图片地址或图片使用的引用定义中，把 `article-image://<key>` 替换为 `/api/assets/<文件 UUID>`。共用同一定义的链接随之指向原图。
4. 将替换后的 Markdown 写入 `posts.content`。

Directus 正文中的图片使用最终的站内地址，代码示例则保留原文。封面的上传结果 UUID 写入 `posts.cover_image`。

支持的图片格式为 JPEG、PNG、WebP、GIF 和 AVIF。文件扩展名、浏览器提交的 MIME 类型和文件内容应保持一致。普通链接不需要清单，例如：

```markdown
[Directus 文档](https://directus.io/docs/)
```

## 草稿与发布

“保存草稿”提交 `published=false`；“发布”提交 `published=true`。第一次保存后，当前页面会在后续请求中携带返回的 `articleId`，所以可以继续更新草稿并直接发布。已发布文章继续保存时会保持发布状态。网站读取文章时默认附加 `published=true` 过滤条件，所以草稿写入 Directus 后不会出现在公开文章列表或详情页。

`articleId` 目前保存在当前编辑器会话中；刷新或关闭页面后，仍可在 Directus 中管理已保存草稿，但 `/write` 暂不提供按 ID 重新载入旧草稿的界面。

开发环境可以用 `DIRECTUS_SHOW_DRAFTS=true` 查看草稿，并显式设置
`DIRECTUS_REVALIDATE=0` 关闭缓存。生产环境应保持草稿读取为 `false`，并建议
使用 `DIRECTUS_REVALIDATE=30`；未设置时生产构建也默认短缓存 30 秒，以减少
Next.js 与 Directus 之间的重复传输。新发布内容最多等待对应缓存周期后可见。

## Nginx 路由

生产环境的外部接口是 `/api/articles`，Node API 内部端点是 `/articles`。`proxy_pass` 末尾的 `/` 负责去掉 `/api/` 前缀：

```nginx
location /api/ {
    proxy_pass http://127.0.0.1:8060/;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_read_timeout 3600s;
    proxy_send_timeout 3600s;
}
```

同时确保 `client_max_body_size` 不小于 `MAX_ARTICLE_UPLOAD_BYTES`。`127.0.0.1:8060` 和 Directus 的 `127.0.0.1:8055` 应只在本机监听，公网只开放 HTTPS 的 443 端口。站内正文图片使用 `/api/assets/<uuid>`，该地址也会通过同一 `/api/` 代理交给 Node API。

## 安全要点

- 生产环境必须使用 HTTPS，否则文章令牌和正文会以明文传输。
- 使用足够长的随机 `ARTICLE_API_TOKEN`，并定期轮换；不要与 Directus 管理员密码相同。
- `/write` 页面可被访问不等于获得写权限，真正的写入保护由 API 令牌完成。若网站面向不可信公网，建议再增加账号登录、IP 限制或反向代理访问控制。
- 不要直接从浏览器调用 Directus `/files` 或 `/items/posts`，也不要把 Directus 管理员令牌返回给浏览器。
- 保持上传数量、单文件、正文和总请求限制；Nginx 与 Node API 两层都应有限制。
- 对外部链接和图片替代文本进行人工检查。不要在 Markdown 中粘贴未知脚本、敏感信息或内部管理地址。
- 数据库与 Directus 上传目录需要一起备份；文章正文仅保存正文图片 URL，不能替代文件备份。

## 故障排查

| 现象 | 检查项 |
|---|---|
| `401 Missing or invalid article API token` | 令牌是否与 `apps/api/.env` 一致；请求是否使用 `X-Article-Token` 或 Bearer；修改后是否重启 API |
| `503 Article publishing is disabled` | `ARTICLE_API_TOKEN` 和 `UPLOAD_API_TOKEN` 是否都为空 |
| 外部 `/api/articles` 返回 `404` | Nginx `/api/` 是否带尾部斜杠代理到 `127.0.0.1:8060/`；不要把外部路径直接代理成内部 `/api/articles` |
| `413` 或请求在 Nginx 被拒绝 | 检查 `client_max_body_size`、总请求上限、单图片上限、Markdown 上限和图片数量 |
| `400` 字段校验失败 | 检查必填字段、slug 格式、`tags` JSON，以及占位符、清单、文件顺序是否一一对应 |
| `415` 图片被拒绝 | 检查图片扩展名、请求 MIME 与真实文件签名是否一致；不支持 SVG |
| slug 冲突 | 在 Directus `posts` 中检查同名 slug，并为新文章使用唯一值 |
| 取消或断网后状态不确定 | 请求可能已到达服务端；先在文章库或 Directus 中确认是否已保存，再决定是否重试 |
| Directus 登录或写入失败 | 检查 `DIRECTUS_URL`、服务账号密码和 `posts`/Files 权限；确认 Directus 仅在本机可达 |
| 文章已保存但网站不可见 | 检查 `published` 是否为 `true`，以及 `DIRECTUS_SHOW_DRAFTS` 和 `DIRECTUS_REVALIDATE` |
| 封面或正文图片损坏 | 检查 Directus Files 中是否存在对应 UUID，并确认 `/api/assets/<uuid>` 能通过 Nginx 到达 Node API |

出现失败时先查看 Node API 和 Directus 日志。日志中不要打印请求令牌、Directus 密码或完整的敏感正文。
