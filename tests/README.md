# 测试说明

测试按执行环境和实际行为组织。修复优先复用所属模块的已有测试或浏览器流程；
不为每个修复新建文件、npm 命令或一套测试服务器，也不通过检查源码字符串代替运行行为。
只有现有覆盖无法验证的重要行为，才增加必要断言。

## 常用入口

在仓库根目录使用 Node.js 22.13 或以上的 22.x 和 npm：

| 命令 | 范围与条件 |
| --- | --- |
| `npm test` | 顺序运行下列三组，每组一次；任一失败即停止 |
| `npm run test:web` | `apps/web/src/lib/*.test.ts`，Vitest，前端纯逻辑 |
| `npm --workspace @multi-master-video-blog/web run lint` | `apps/web/src`，ESLint，Next.js 推荐规则与 React Hooks 检查 |
| `npm run test:node` | `tests/*.test.cjs` 与 `scripts/test-manager-*.cjs`，隔离目录、服务和进程 |
| `npm run test:api` | `apps/api/test/*.test.cjs`，包含真实媒体文件处理 |

`test:node` 取代原来名不符实的 `test:resources`，也包含原来的 security、video-upload、
cms-insights 和 manager 子集。external-projects 已包含在 `test:api`。
不再为这些子集重复维护 npm 命令；定位时直接选择文件，例如：

```sh
node --test tests/security.test.cjs tests/security-remediation.test.cjs
node --test tests/deployment.test.cjs
npm --workspace @multi-master-video-blog/web run test -- src/lib/external-projects.test.ts
```

API 定向测试也可从 `apps/api` 执行 `node --test test/<名称>.test.cjs`。
真实媒体测试需要匹配的 `FFMPEG_PATH` / `FFPROBE_PATH`；HDR 转换还需要可用的
libplacebo/Vulkan、对应编解码器及 Dolby RPU 支持。能力不足应报告实际失败，不能
删掉测试或改为无条件跳过。Windows 进程测试在非 Windows 平台明确跳过；Docker
Compose 解析检查需要 Docker CLI，镜像构建另行执行。

## 节点版本兼容性

- 在 `apps/api` 运行 `node --test test/video-workers.test.cjs`，验证协议冲突、未上报能力、旧节点中转前的真实音轨检查、编码器及交付恢复。媒体工具要求同上。
- 在仓库根目录运行 `node --test tests/manager-repo.test.cjs`，使用临时本地 Git 仓库验证节点更新提示，覆盖纯 Web 变更、节点更新、未知提交和工作区修改。
- 依次运行下方的 `node tests/manager-worker-browser.cjs` 和 `node tests/video-worker-browser.cjs`，两者使用相同的本机测试端口。前者检查多节点版本、媒体工具版本和 fMP4 分片检测，后者验证无本地 FFprobe 时的旧节点拦截、升级后的原任务重试、双音轨交付及开放式 GOP 视频的带时间链接、进度条跳转和播完事件。
- 在 `apps/api` 运行 `node --test test/hls-metadata.test.cjs test/video-sdr-lifecycle.test.cjs test/video-workers.test.cjs`，覆盖空依赖表、显示矩阵、拷贝与兼容流、分片时间、音频初始填充和三条处理路径的内容验收。测试会拒绝暴露剪辑前隐藏帧的输出，并断言真实音画偏移仍会被拦截。

## 单元与服务测试归属

| 目录 | 保留的行为覆盖 |
| --- | --- |
| `apps/web/src/lib` | 首页定位转场与报纸排位、文章/相簿/网站数据解析、作者任务、排序、路由、图片请求、播放器选源/切换、色彩与图形、手势及主题偏好 |
| `apps/api/test` | CMS 客户端与认证、资产缓存/预设、HTTP、网站与排序、相簿、胶片分析/清理、归档/对象存储、HLS/IMF/SDR 与来源格式 |
| `tests/security*.test.cjs` | 权限撤销、上传边界、私有文件隔离、会话及服务故障恢复 |
| `tests/resources.test.cjs`、`review-regressions.test.cjs`、`media-runtime.test.cjs` | 资源限制、恢复/维护流程、真实媒体进程参数 |
| `tests/deployment.test.cjs`、`storage-config.test.cjs`、`web-build-types.test.cjs` | 部署故障恢复、配置隔离、生产 TypeScript 配置 |
| `tests/manager-*.test.cjs`、`scripts/test-manager-*.cjs` | Manager 会话、配置备份、Git 更新、任务展示和进程生命周期 |
| `tests/video-upload.test.cjs`、`directus-insights.test.cjs` | 断点上传/恢复与 Insights 修复工具 |
| `tests/film-resource-state.test.cjs`、`hlg-ramp.test.cjs` | 资源受限状态的实际渲染与生成的 HLG 图片信号 |

## 按需浏览器与集成验证

这些测试成本较高，不放入默认 `npm test`。根据改动选择已有流程，直接运行表中的脚本。
浏览器使用 headless WebKit 或 Firefox，不启动 Chrome，不连接个人浏览器配置。
不同脚本可能共用固定端口，应串行执行。日志、报告和截图保留在 `test-results/`。

| 功能 | 脚本（`node tests/…`） |
| --- | --- |
| 网站创建/编辑/发布与 iframe 生命周期 | `project-browser.cjs` |
| 网站布局/分组/排序、移动端目录及分页 | `project-layouts-browser.cjs` |
| 支持页、静态加载与导航 | `support-browser.cjs`（包含生产构建） |
| 图片浏览器缓存与权限撤销 | `asset-cache-browser.cjs`（包含生产构建；缓存算法由 API 单元测试负责） |
| 首页、列表一致性、路由切换、排序 | `home-browser.cjs`、`list-pages-browser.cjs`、`route-wipe-browser.cjs`、`sort-browser.cjs` |
| 相簿工作区的保存、会话恢复、草稿创建与返回导航 | `album-workspace-browser.cjs`（无头 WebKit、Firefox） |
| 首页策展、作者权限、搜索分页、历史导航与会话过期后的草稿恢复、跨区保存、长简介、双图键盘切换、混合排序、下架、设置故障及旧选片兼容 | `home-curation-browser.cjs`（无头 Firefox、WebKit） |
| 首页五段定位转场、双舞台吸顶、接力图对位、全帧差与近黑带、正反向滚动、导航与吸附、0–4 份报纸的叠放与扇形、键盘与触摸选读、返回恢复、回光与大图、监看器跨域网页与窄屏排版、0–3 项切换与键盘焦点、静帧像素差、WebGL 投影和工作室四角对位、空闲绘制、减少动态效果、模型中断与无 WebGL、滚轮下镜头连续、按滚动方向落定、十种窗口尺寸下文字和按钮不挤到悬浮工具 | `home-exhibition-browser.cjs`（无头 Firefox、WebKit，支持时验证上下文丢失与恢复。截图和报告在 `test-results/home-exhibition/`。用 `HOME_ENGINE=firefox` 与 `HOME_ENGINE=webkit` 各开一个终端可以并行，端口和目录互不影响） |
| 首页选片、头像切换、轮播、撤展、断网恢复、转屏与减少动态效果 | `home-portfolio-browser.cjs`（无头 Firefox、WebKit） |
| 作者登录、任务托盘、创建菜单 | `author-session-browser.cjs`、`author-tray-browser.cjs`、`create-menu-browser.cjs` |
| 旧浏览器详情页、视频页长标签换行与播放器居中、列表卡片、布局说明及 3D 场景全屏 | `browser-compatibility.cjs`（无头 Firefox 和 WebKit，桌面和触屏窄视口；在系统临时目录构建并自动清理，失败日志输出到终端，无截图） |
| 相簿首屏、水合及站内跳转的照片布局一致性 | `album-initial-layout-browser.cjs`（无头 WebKit、Firefox，各测桌面和触屏窄视口，以几何断言验证，不生成截图） |
| 相簿（含管理工作区的拖动即存与撤销）、文章目录、视频上传与播放 | `album-lightbox-browser.cjs`、`article-toc-follow-browser.cjs`、`video-upload-browser.cjs`、`media-player-browser.cjs` |
| 文章行长、宽表格、并排图片、双语段落和页边脚注 | `article-layout-browser.cjs`，使用脚本生成的长文和仓库内的双语样稿，在无头 WebKit 验证三种屏宽 |
| 文章阅读时长与阅读量：信息行顺序、每会话计数一次、失败重试 | `article-views-browser.cjs`；加 `--preview` 验证草稿预览站不计数，加 `--production` 使用生产构建 |
| 页面工具、沉浸播放、HDR/SDR 切换 | `phase6-browser.cjs`（需 FFmpeg） |
| 首页生产缓存、失效重验证与非安全来源剪贴板 | `phase6-cache.cjs`（包含生产构建） |
| Manager 登录、配置、仓库、任务与更新 | `manager-login-browser.cjs`、`manager-config-browser.cjs`、`manager-repo-browser.cjs`、`manager-tasks-browser.cjs`、`manager-update-browser.cjs` |
| Manager 节点与双模式 | `manager-worker-browser.cjs`，默认无头 WebKit，设置 `MANAGER_BROWSER=firefox` 改用无头 Firefox。需要与下方节点测试相同的 FFmpeg、FFprobe、Vulkan 和 P8.4 样片。在 Windows 换行条件下验证快速配置、工具路径补全、令牌隐藏、草稿切换、取消延迟预览，以及保存后读取失败的重试。实际启动节点和 API，经独立回环端口验证配对码、测试连接、直收地址草稿、移除和默认分配。模拟 Windows 任务计划与其余主站服务。报告在 `test-results/manager-worker/` |
| 本地 OSS 协议与内容存储 | `content-storage-integration.cjs`，也可用 `npm run test:content-storage` |

`phase6-browser.cjs` 从 P8.4 样片生成真实 HLS，通过 `/media/` 解码完整播放清单和分片，并核对清单、初始化段和 Range 响应。
浏览器的网络或清单错误会使测试失败。只有出现解码或格式支持错误，且浏览器未声明支持这份样片的 HEVC 基础层或 Dolby 编码时，报告才记录设备解码限制。
同一测试目录内的 `report.json`、`p84-color-verification.json`、`p84-signal-check.json` 分别记录播放器、颜色和视频包/代表帧的哈希与时码。
报告区分实际 CSS 计算结果和仅模拟控件可用性的播放连续性测试。测试截图只能说明界面状态。

用 `HDR_P84_CAMERA_FILE` 指定一份本地 P8.4 原始 MOV，可将同一流程用于真实相机素材。一个可复核的例子是
[Immich 公共领域 iPhone 12 Pro 测试片](https://github.com/immich-app/test-assets/blob/4eec414c98bb65781b63160dc11b56044b2c6c40/videos/train.mov)，
SHA-256 为 `41cc5f00b7318627f83a67ef8be08aca65a26e6d39d265a6079717e520d6e096`。
使用 `node tests/phase6-browser.cjs --hdr-preview` 可以在本机保留实际播放器和同源原片地址供屏前检查。Ctrl+C 关闭预览和临时服务。

上述流程自行创建隔离 fixture。以下检查需要额外准备：

- 通过 `pwsh -NoProfile -NonInteractive -File tests/manager-startup.ps1` 检查 Windows 自启脚本。使用模拟的系统任务与身份，不注册本机任务。实际开机和服务账户对设备的访问仍需在目标主机确认。

- `node tests/article-reading-modes-browser.cjs` 使用隔离 CMS 和生产构建，在无头 WebKit 与 Firefox 验证阅读语言、导航位置、折叠、打印和作者预览。截图与报告保存在 `test-results/article-reading-modes/`。
- `article-editor-browser.cjs`：已有测试用 Web 服务时，可由 `ARTICLE_EDITOR_BASE_URL` 指定地址。加 `--fixture` 会构建生产版并启动隔离的 Web、API 和临时 CMS，验证文件夹配图、共享原图链接和代码示例的草稿回读，以及脚注定位和长文编辑的后台附件索引。图库用例覆盖游标翻页、改名原图跨页置顶、服务端撤销令牌时清除预览，以及只改文字后保留页码。
- `motion-panels-browser.cjs`：使用测试用 Web 服务，地址可由 `MOTION_TEST_URL` 指定。
- `npm run test:cms-security` 使用临时 SQLite 和真实 Directus，覆盖新旧 CMS 的 Bilibili 保存、首个版本被拒时的回滚、换源、默认版本、封面图库和权限。
  运行 `HOLD_FIXTURE=1 npm run test:cms-security`，等测试站点就绪后在另一终端运行 `node tests/security-browser.cjs`，
  可用无头 WebKit 检查长文件名布局、换图、图库翻页、鉴权失败后清除预览、保存后匹配封面和相簿管理。浏览器测试会在临时库写入草稿，每次使用新建的测试库。
- `node tests/video-worker-browser.cjs` 使用单独的主站和处理服务，主站没有可用的 FFmpeg。覆盖登记和移除、离线排队、取消被拒后继续查询、特殊文件名、断线免重传、NAS、HLS、HLG、Dolby Vision P8.4 以及 RGB IMF。需要配置匹配的 `FFMPEG_PATH` 与 `FFPROBE_PATH`、可运行的 Vulkan/libplacebo 以及 `apps/api/test/fixtures/README.md` 中的 P8.4 样片。使用无头 WebKit 和 Firefox，通过 18068 访问处理服务，18069 单独模拟浏览器直收入口。直收覆盖丢失分块回执、页面与节点重启、离线进度、主站不接收媒体 PATCH、多层加密 HLS 路径与文件复用、双音轨、RGB IMF、反序双母版、部分发布后的双重确认和回执丢失。令牌更新应保留手选的素材路径。另设 `VIDEO_TEST_OSS=true` 可运行本地模拟 OSS。报告与截图保存在 `test-results/video-worker/`。
- `tests/video-upload.test.cjs` 验证主站接收日志、空任务回收、发布中断、人工核对、OSS 收据与节点回执分别重试。`apps/api/test/video-workers.test.cjs` 通过真实 FFmpeg 和本机服务验证替换分片、丢失旋转、中途音频时码跳变、音轨交换、可变帧率、并发预留、日志故障、缓存重建及字节区间续传。`apps/api/test/video-sdr-lifecycle.test.cjs` 验证带外置音轨的 HLS。`scripts/test-manager-env.cjs` 核对工作目录切换时运行中和停机状态的未交付任务保护。以上用例由 `npm test` 运行。
- `node tests/video-upload-browser.cjs` 使用 1 MiB 的测试封面上限，验证超限拦截、创建任务被拒后保留表单、弱网恢复、反向关联为空时的版本读取、资料编辑、Bilibili 换源、指定文件替换和默认版本切换。
- `node scripts/test-liquid-fluid-webgl.cjs`：隔离 Firefox WebGL 检查，对照工作区与 HEAD；
  结果保存在命令输出标明的临时目录。

网站流程可通过 `PROJECT_BROWSER=firefox` 切换引擎；排序通过 `SORT_ENGINE=firefox`。
不再提供 Chromium/CDP 专用触摸测试；触摸设备上的拖动仍需按平台单独验收。

## 连接已有服务的操作检查

以下命令独立保留，不纳入默认测试。它们读取部署环境，部分会创建、修改或清理 CMS
测试数据，必须针对明确指定的测试安装执行：

| 命令 | 用途 |
| --- | --- |
| `npm run test:db` | 数据库连接和结构 |
| `npm run test:cms-schema` | CMS 表、字段、关系、权限及预设 |
| `npm run test:cms-crud` | CMS 写入、关联读取及清理 |
| `npm run test:album-api` | 运行中的 API/Directus 相簿流程；支持 `ALBUM_API_ENV_FILE` |
| `npm run test:film-scan-cleanup` | 运行中的胶片扫描清理流程 |

前端构建使用 `npm run build:web`。浏览器测试自带构建时，不必再为同一份代码重复构建。
