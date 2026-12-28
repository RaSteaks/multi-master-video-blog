# Linux：少核心、低内存部署

支持 **原生 systemd** 与 **Docker Compose**，面向 1–2 核、2–4GB 内存。两种部署方式使用同一个 `config/resource-profile.cjs`。默认未启用档位时维持原有部署方式；Windows Manager 不管理 Linux 服务。

## 资源档位

设置 `RESOURCE_PROFILE=low-2gb` 或 `low-4gb`。进程环境变量优先于应用 `.env`；服务启动时拒绝非法数字和未知档位。使用 `scripts/run-service.cjs` 才会设置 Node 堆和 CMS 默认资源参数，直接 `node server.cjs` 仍会应用 API 内的限流和图片限制。

| 参数 | low-2gb | low-4gb | 覆盖变量 |
|---|---:|---:|---|
| 重处理并发 | 1 | 1 | `MEDIA_PROCESS_CONCURRENCY` |
| HTTP 等待数 / 超时 | 4 / 60000ms | 4 / 60000ms | `MEDIA_PROCESS_MAX_PENDING` / `MEDIA_PROCESS_QUEUE_TIMEOUT_MS` |
| FFmpeg 线程 | 1 | min(2, 可用 CPU) | `FFMPEG_THREADS` |
| Sharp 并发 / 缓存 | 1 / 16MiB | 1 / 32MiB | `SHARP_CONCURRENCY` / `SHARP_CACHE_MIB` |
| 胶片最大输入像素 | 24,000,000 | 48,000,000 | `FILM_SCAN_MAX_PIXELS` |
| Web / API / CMS 堆 | 256 / 256 / 384MiB | 384 / 512 / 768MiB | `WEB_HEAP_MIB` / `API_HEAP_MIB` / `CMS_HEAP_MIB` |
| 构建堆 / worker | 1024MiB / 1 | 1536MiB / 1 | `BUILD_HEAP_MIB` / `BUILD_WORKERS` |
| Directus 变换并发 | 1 | 1 | `ASSETS_TRANSFORM_MAX_CONCURRENT` |
| Directus 输入 / 中间处理最大边长 | 8192 / 8192px | 8192 / 8192px | `ASSETS_TRANSFORM_IMAGE_MAX_DIMENSION` / `ASSETS_TRANSFORM_IMAGE_MAX_OUTPUT_DIMENSION` |
| CMS 连接池 min / max | 0 / 3 | 0 / 5 | `DB_POOL__MIN` / `DB_POOL__MAX` |
| PostgreSQL shared_buffers / 连接数 | 128MB / 20 | 256MB / 30 | 配置片段或 Compose 变量 |

`low-2gb` 下，首页先读取三个栏目计数，再读取下方的作品时间线。顶部导航和首页栏目在指针停留、按下或键盘聚焦时预取目标页。4 GiB swap 的机器可沿用本档位的堆和线程预算。

Docker 的周期探针和 Manager 面板轮询通过 Web 端口请求 `HEAD /favicon.ico`，避免空闲时反复渲染首页。CMS 和 API 各有健康检查。Docker 更新脚本、原生更新脚本和 Manager 启动检查仍会访问一次首页，验证新版本能提供内容。

线程限制不改变编码预设、CRF、色彩转换和 Dolby RPU 校验。HDR 自动 SDR 转换仍需 FFmpeg 的 libplacebo、zscale、apply_dolbyvision 和可用 Vulkan；没有设备时保持原有明确失败和 HDR 母版保留行为，不自动改用另一套转换算法。

胶片输入像素上限在读取图像头后、完整解码前检查，多页图像累计计算。超限明确拒绝，不降低画质；旧任务的预览、分析、重新发布也检查。提高上限前必须重新测量峰值内存。

相簿缩略图另受 Directus 的边长限制。仓库启动器在所有档位（含 `default`）下
默认允许 8192px 输入及中间步骤，并将图片变换并发设为 1；API 将预设图片
请求排队，避免多个冷缩略图同时挤入 CMS。原图下载与 API 图片缓存命中不占用
变换队列。Directus 12 的默认 6000px 会拒绝 6214px 等扫描图，即使原图已经
上传成功；仅改输入上限仍会被格式转换步骤的输出上限拒绝。已有部署若在
`/etc/video-blog/cms.env` 中写死 6000，应同时将两个边长参数改为 8192，
更新代码后重启 CMS 和 API；无需重建 Web 或重新上传尺寸元数据完整的原图。
命名预设的实际输出大小不变。显式并发覆盖应在两个服务共用的
`/etc/video-blog/resources.env` 中配置。

`PROCESS_MAX_OUTPUT_BYTES` 默认 16MiB，限制 FFprobe 等结构化输出及 Dolby sidecar；超限失败，不解析截断 JSON。`PROCESS_MAX_LOG_BYTES` 默认 64KiB，只保留子进程诊断尾部。启用低资源档位时使用 `MEDIA_PROCESS_*`，原 `VIDEO_PROCESS_*` 队列参数用于未启用档位时的独立视频队列。视频、胶片分析、预览和发布共享槽位；后台任务不因 HTTP 排队超时丢失。维护模式和重启后依赖已有 Directus 任务记录及磁盘 rollback 记录恢复。

**这些是初始预算，不是 2GB 上的性能或无 OOM 保证。** Node 堆不包含 Buffer、Sharp/libvips、FFmpeg、Vulkan、数据库、文件缓存和容器运行时。2GB 上超大视频解码仍可能超过预算，应以实际输入验证。Directus 参数见[官方配置](https://docs.directus.io/self-hosted/config-options)，数据库并发内存见 [PostgreSQL 资源说明](https://www.postgresql.org/docs/current/runtime-config-resource.html)。

## 原生 systemd 首次安装

以下命令是管理员显式部署步骤，不会由开发测试自动执行。需要 systemd、Node.js 22.13 或以上的 22.x（`/usr/bin/node`）、npm、PostgreSQL 17、Nginx、curl、Git、tar、util-linux。示例路径固定为 `/opt/video-blog/current` 和 `/var/lib/video-blog`；改变路径时同步修改单元和 Nginx alias。

1. 创建专用服务用户和持久目录：

   ```bash
   sudo useradd --system --create-home --shell /usr/sbin/nologin video-blog
   sudo install -d -o video-blog -g video-blog /opt/video-blog/releases
   sudo install -d -o video-blog -g video-blog /var/lib/video-blog/{media,uploads,extensions,tmp,content,.private-media/film-scans}
   sudo install -d -m 0750 -g video-blog /etc/video-blog
   ```

2. 将一个已提交版本展开到 `/opt/video-blog/releases/<版本>`，归属 `video-blog`，建立 `/opt/video-blog/current` 符号链接。将 `deployment/linux/{api,web,cms}.env.example` 复制为 `/etc/video-blog/{api,web,cms}.env`，将选定 `profiles/low-*.env.example` 复制为 `/etc/video-blog/resources.env`。填入真实值，文件权限设为 `root:video-blog 0640`。不要把真实凭据写入 Git。

3. PostgreSQL 创建专用数据库和账号。按档位将 `deployment/linux/profiles/postgresql-*.conf` 作为配置 include，审阅后再重启数据库。已有数据库先备份；不更换数据库类型，不自动降低数据库版本。

4. 安装 FFmpeg/FFprobe 并设置 API 环境文件中的绝对路径。验证编译能力：

   ```bash
   cd /opt/video-blog/current
   FFMPEG_PATH=/usr/bin/ffmpeg FFPROBE_PATH=/usr/bin/ffprobe node scripts/check-media-tools.cjs
   ```

   此检查不代表 Vulkan 设备已可用。有 GPU 时，还需给 `video-blog` 添加设备对应组权限，并实际验证 HDR 转换。

5. 安装依赖并在维护窗口构建。2GB 配置至少 2GiB swap；脚本只检查，不自动创建或修改 swap。

   ```bash
   cd /opt/video-blog/current
   sudo -u video-blog env NODE_OPTIONS=--max-old-space-size=768 npm_config_jobs=1 npm ci --no-audit --no-fund
   sudo -u video-blog env CMS_RUNTIME_ONLY=true node --env-file=/etc/video-blog/resources.env --env-file=/etc/video-blog/web.env scripts/run-service.cjs build
   sudo -u video-blog ln -s /var/lib/video-blog/tmp apps/api/tmp
   sudo -u video-blog ln -s /var/lib/video-blog/content/about.md apps/web/content/about.md
   ```

6. 显式 bootstrap，安装服务单元，然后初始化项目模型：

   ```bash
   sudo -u video-blog node --env-file=/etc/video-blog/resources.env --env-file=/etc/video-blog/cms.env scripts/run-service.cjs bootstrap
   sudo cp deployment/linux/systemd/*.service /etc/systemd/system/
   sudo systemctl daemon-reload
   sudo systemctl enable --now video-blog-cms
   sudo -u video-blog node --env-file=/etc/video-blog/resources.env --env-file=/etc/video-blog/cms.env scripts/run-service.cjs schema
   ```

   服务启动器会等待 CMS readiness，避免 API 在 CMS 尚未就绪时漏掉启动队列恢复。首次登录可通过 SSH 转发 `8055` 到本机，创建有限权限的服务账号后填写 API/Web 配置；沿用项目的 CMS 权限说明。

7. `systemctl enable --now video-blog-api video-blog-web`。将 `deployment/nginx/blog-routes.conf` 安装为 `/etc/nginx/blog/routes.conf`，将 `linux-nginx.example.conf` 放到 Nginx 的 http-context 配置目录，替换域名和证书路径。在主配置使用 `worker_processes 1`，执行 `nginx -t` 后 reload。

服务只监听回环地址。Nginx 将媒体请求转发到 API 的规范路径与私有目录检查，保留 HEAD/Range；清单重新验证，分片缓存。上传 body 流式转发，不缓存完整大文件到 Nginx 临时目录。不要为媒体添加绕过 API 检查的静态 alias。

### 原生更新与回滚

从管理员审核并控制的源码目录执行更新脚本。不要以 root 身份运行 `current`、`releases` 或 Manager 可写目录里的脚本。保持 `/opt/video-blog` 及其父目录由 root 控制，只有 `releases` 子目录和应用数据目录交给 `video-blog`。升级旧部署时先按上文第 1 步核对并补齐持久目录。更新脚本以服务账号解包、构建和创建数据链接，root 负责切换 `current` 和控制服务。

```bash
sudo bash deployment/linux/update-native.sh /path/to/repository COMMIT_OR_TAG
```

脚本用 flock 防并行更新，要求现有 `current` 版本包含维护接口；从指定提交创建独立 release，以专用用户顺序安装和构建。它先开启维护模式并确认无在途 API 写请求和活跃任务，再停止原来运行的应用服务。构建或就绪检查失败时恢复旧链接和原服务状态，保留失败目录供排查。两参数命令默认只读核验本版本所需的视频字段与关系。发布脚本先启动 CMS，核验通过才恢复 API 和 Web。数据库需要迁移时，先备份，再在上述命令末尾加 `--upgrade-schema`，以服务账号执行 `--upgrade-only` 并复核。核验失败会恢复旧 release 和原服务运行状态，数据库备份单独管理。构建会依次加载 `/etc/video-blog/resources.env` 与 `/etc/video-blog/web.env`，后者覆盖前者，保留 `BUILD_HEAP_MIB`、`BUILD_WORKERS` 和服务端地址等配置。

首次从旧版本迁入时，按首次安装步骤在人工维护窗口切换，不能对不支持 `drain` 动作及 `activeWrites` 诊断的旧版本使用更新脚本。

需要稍后主动回滚时：先开启维护并确认空闲，停止应用服务，将 `current` 指向脚本输出的旧 release，然后启动并检查健康状态。不要删除共享媒体、uploads、数据库和旧 release。旧应用必须兼容当前 schema；数据库回退是独立恢复操作。

## Docker Compose 首次安装

要求 Docker Engine、支持 `env_file.required` 的 Compose v2.24+（也支持 v5）。更新脚本另外需要 Linux bash、flock、awk；不依赖宿主机 Node。推荐在目标 Linux 架构原生构建；跨架构仿真不作为低内存验收。

```bash
cd deployment/docker
cp .env.example .env
printf 'RELEASE_TAG=local\n' > .release.env
# 编辑 .env，填写所有必需值；不要把密码作为 shell 命令参数。
chmod 600 .env
```

`RESOURCE_PROFILE` 与所选 override 保持一致。可创建可选的 `runtime.env` 放非秘密资源覆盖项，例如 `FILM_SCAN_MAX_PIXELS=12000000`、`CMS_HEAP_MIB=384`；环境文件不进 Git。Compose `.env` 用于插值，`runtime.env` 用于应用进程，二者作用不同。

```bash
# 在当前 shell 定义便捷命令；4GB 改用 compose.low-4gb.yaml。
dc() { docker compose --env-file .env --env-file .release.env -f compose.yaml -f compose.low-2gb.yaml "$@"; }
dc --profile setup config --quiet
# 串行构建；不要在 2GB 机器上并行 build 所有服务。
dc build cms
dc build api
dc build web
dc up -d --wait db
dc --profile setup run --rm bootstrap
dc up -d --wait cms
dc --profile setup run --rm schema
```

镜像构建只接收非秘密的网络地址、公开站点 origin、档位；不读取真实 `.env` 或连接 CMS。Web 使用 standalone；动态 CMS 数据首次访问时读取，继续按现有 TTL 缓存。API 镜像构建会验证 FFmpeg 编译能力，如果发行版软件包不满足 libplacebo/Dolby 条件则明确失败，不生成声称完整支持 HDR 的镜像。

先临时通过回环端口创建有限权限服务账号：

```bash
docker compose --env-file .env --env-file .release.env -f compose.yaml -f compose.low-2gb.yaml -f compose.admin-local.yaml up -d --no-deps cms
# 在本机访问 http://127.0.0.1:8055/admin；远程机器请使用 SSH 端口转发。
# 创建服务账号，填写 .env 的 SERVICE_EMAIL / SERVICE_PASSWORD。
dc up -d --force-recreate cms
# 上一步去掉临时端口映射；生产只通过 Nginx 对外提供服务。
dc up -d --wait api web nginx
```

默认入口 `http://localhost:8080`，仅 Nginx 发布端口。PostgreSQL、CMS、API 和 Web 使用服务 DNS，不把容器内地址交给浏览器。

### HTTPS 与 Vulkan

将 `.env` 的 `PUBLIC_URL` 设置为浏览器可访问的 HTTPS 完整 origin（含非标准端口），设置 `TLS_CERT_DIR`，目录内提供已有的 `fullchain.pem` 和 `privkey.pem`，再追加 `-f compose.https.yaml`。HTTP 重定向使用这个 origin；证书只读挂载，不会写入镜像，不自动申请。

有兼容 Mesa Vulkan 设备时，设置 `VULKAN_DEVICE` 和对应的数字 `RENDER_GID`，追加 `-f compose.vulkan.yaml`。只传入指定 render 设备，不使用 privileged。NVIDIA 驱动需单独准备匹配的容器运行时，不假定 Mesa override 对所有 GPU 有效。没有 GPU 的普通浏览、SDR/HLS copy 和胶片功能仍保留；HDR 自动 SDR 不保证可运行。

### 持久化、迁移和备份

命名卷分别保存 PostgreSQL、CMS uploads/extensions、公开媒体、私有胶片、API 临时文件和 About 内容。只有 API 挂载公开/私有媒体卷，Nginx 通过 API 读取公开媒体；大文件临时目录是磁盘卷，不是 tmpfs。About 卷首次从镜像复制默认示例，已有卷不会被新镜像覆盖。日志每个容器最多 3 个 10MB 文件。

从现有部署迁移时：停止写入，使用 `pg_dump -Fc` 导出数据库；新数据库使用 `pg_restore` 恢复，并复制 uploads、extensions、media、私有胶片原档和 About 自定义内容到对应卷，保留正确 UID/GID。不要直接把不同 PostgreSQL 大版本的数据目录挂到新容器。恢复数据库后沿用原 KEY/SECRET，确认服务账号、文件路径和 schema 版本；先在隔离环境验证再切入口。

日常数据库备份示例：

```bash
mkdir -p /secure/backup
dc exec -T db sh -c 'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc' > /secure/backup/video-blog.dump
```

同时备份媒体及 CMS 文件卷，保证记录和文件是同一时间点。普通 `dc down` 保留卷；**更新、停止和应用回滚均不使用 `down -v`**。恢复操作由管理员显式执行。

### Docker 更新与回滚

第一次启动成功后，为后续版本使用唯一标签：

```bash
# 必须在 Linux 上运行；使用同一 .env 和同一 Compose project name。
bash update.sh low-2gb release-2026-10-19-01
# 启用了可选配置时：
ENABLE_HTTPS=true ENABLE_VULKAN=true bash update.sh low-4gb release-2026-10-19-02
```

更新脚本要求当前 CMS/API/Web/Nginx 都运行，开启维护模式后检查媒体工作，再停应用，按 CMS→API→Web 串行构建。禁止复用已有镜像标签。失败时用原镜像 ID 恢复服务；成功后更新 `.release.env` 中的活动标签，并留下 `rollback-<新标签>.json` 和 `rollback-<新标签>.env`；这些本地状态文件不要提交。数据库继续运行，不自动执行 bootstrap/schema，不删除镜像或卷。

稍后回滚：开启维护并确认无活跃任务，使用与当前部署相同的 Compose 文件列表，最后追加 `-f rollback-<标签>.json`，执行 `up -d --no-build --pull never --wait cms api web nginx`，健康后将 `rollback-<标签>.env` 复制回 `.release.env`，再关闭维护，保证之后的普通 Compose 命令仍使用旧版本。镜像回滚不恢复外部 `.env`、Nginx 配置、证书或数据库；配置改变时也要恢复其配套备份。升级 Directus/schema 必须预先备份并单独执行迁移，不能仅靠旧镜像降级数据库。

Compose 资源上限默认总和约为 2GB 档 1632MiB、4GB 档 3264MiB，余量供系统和 Docker 使用。每个服务可通过 `<SERVICE>_MEM_LIMIT`、`<SERVICE>_CPUS` 覆盖；这些是运行限制，不限制 BuildKit 总内存。构建依赖单 worker、堆限制、串行执行和维护窗口，仍须测量。

## 维护与验证

`POST /maintenance` 使用上传 token，body 为 `{"enabled":true|false}`。开启后拒绝新写入，保留读取和任务取消；已经运行的任务继续收尾。`scripts/maintenance.cjs on`（更新脚本使用 `drain` 动作以拒绝旧版检查器）若发现仍有在途 API 写请求或媒体任务会返回非零，保持维护状态；稍后 `check`，或使用 `off` 恢复。更新脚本遇到这种失败会退出并关闭维护，需等待任务结束后重试。

```bash
# 原生：
API_ENV_FILE=/etc/video-blog/api.env node scripts/maintenance.cjs on
API_ENV_FILE=/etc/video-blog/api.env node scripts/maintenance.cjs check
API_ENV_FILE=/etc/video-blog/api.env node scripts/maintenance.cjs off
# Docker：
dc exec -T api node /app/scripts/maintenance.cjs check
```

`GET /health` 返回档位、有效限制、共享队列、视频队列、胶片工作状态、`activeWrites` 在途写请求计数和维护状态，不返回凭据。原生日志用 `journalctl -u video-blog-api` 等命令，容器用 `dc logs`。观察内存请使用 `systemd-cgtop` / `docker stats`、`free -m`、`vmstat` 和 OOM 日志，不能只看 V8 heap。

实现验证：

```bash
npm run test:node
npm run test:api
npm run test:web
RESOURCE_PROFILE=low-2gb CMS_RUNTIME_ONLY=true STANDALONE_BUILD=true npm run build:low-memory
```

Linux 上补充 `systemd-analyze verify`、`nginx -t`、两档 Compose config/build/up、初始化、重启恢复、持久化、CMS 登录、Range/HLS、HTTP→HTTPS，以及有设备时的真实 HDR 转换。每档使用至少 20 分钟浏览/媒体读取并发（例如 5 个浏览客户端）加一个代表性媒体任务，记录峰值 RSS、整机可用内存、CPU、任务时长、健康响应和 OOM 事件。测试负载下无 OOM、队列有界、任务结束资源释放、健康检查响应、原有媒体验证通过后才能认定该输入集适用。换成更大素材需重新验收。

### 本次实现的验证记录（2026-10-19）

- macOS / Node v24.13.0：`test:resources` 18/18 通过，包含实际 FFmpeg 线程参数、像素边界、共享队列、流式清理、两档 Compose 解析和 Docker 更新故障注入。
- 性能与胶片 mask 定向测试 20/20 通过；生产构建通过，日志显示 1 个 worker。构建使用不可达的 CMS 地址，CMS 页面仍正确产出为运行时路由。
- API 全量测试 108/137 通过，与原始版本对照的 29 个失败项一致：缺失的 IMF/video-source-format 模块及不可用的测试 FFmpeg 二进制等。前端 131 项测试通过，另一个测试文件因缺失 `video-format` 模块无法加载。
- JavaScript/shell 语法及 `git diff --check` 通过。官方镜像摘要和 Directus 的用户/入口已通过只读 registry 查询核对。
- Docker daemon 未启动，未执行镜像构建、容器初始化或持久化集成测试；本机缺少 systemd/Nginx 及具备 libplacebo 的 FFmpeg，未完成其运行验证、Vulkan 转换或 1核/2GB、2核/4GB 整机负载验收。上面的故障注入测试使用隔离 stub，不等同于容器实测。

### 资源受限的旧胶片任务

调整档位或 `FILM_SCAN_MAX_PIXELS` 后，旧任务可能超过新上限。这类任务保存为 `resource_blocked`，保留原档、来源记录和既有帧，不执行失败清理；即使保存状态暂时失败也保留原档。API 重启会重新检查一次，限制仍不足时保持阻塞，不循环重试。调高限制或迁移到有足够资源的机器后重启 API，即可继续分析；界面的“刷新状态”读取当前结果。只有显式取消或其他真正的处理失败沿用原来的清理行为。

该状态使用现有字符串字段，无数据库类型迁移。显式运行 `setup:cms-schema` / Compose `schema` 会为现有 Directus 状态选择器补充该选项并保留自定义选项。API 与 Web 应一起更新，避免旧界面无法显示这个新状态。

### 审查修复验证（2026-10-20）

- `test:resources` 28/28 通过，包括原档跨重启保留、CMS 状态写入失败时保留、放宽限制后的恢复、显式取消清理、文章上传及断开连接后的回滚计数、拒绝旧版维护检查器，以及原生构建读取真实环境文件覆盖值。
- 性能、胶片生命周期与 mask 定向测试 26/26 通过，低内存单 worker 生产构建通过。API 全量仍为 108/137；前端仍有 131 项通过和一个缺失模块的测试文件，未新增失败。
- 实际 FilmReview 组件的隔离浏览器页面验证了刷新成功/失败、等待时按钮禁用、键盘触发和 375px 窄屏排版；该页面使用模拟状态，不连接真实 CMS。临时页面及服务已清理。
- UI 静态审计仍报告 15 条既有表单/滚动条等问题，本次未扩大到无关界面整改。Docker、systemd 与真实低内存 Linux/Vulkan 验收限制仍同上。

### 与远端私有媒体更新兼容

Linux 和 Docker 的 `/media/` 统一经过 API 的规范路径、私有目录和符号链接检查，不再使用静态 alias。Docker API 的 `private-media` 卷保存 `/app/.private-media/film-scans`，需要随公开媒体和数据库一起备份。已有 Docker 安装若仍将扫描任务放在公开卷的 `film-scans/<任务编号>` 中，应先停写并备份，再将这些任务目录迁移到私有卷并确认文件完整；两个独立卷之间不能依赖自动 rename，跨卷迁移会让 API 启动失败。具体迁移边界见 [安全更新说明](deployment.md#security-update-rollout)，不要搬走同名视频项目的 source/SDR/HDR 目录。

### 合并远端更新验证（2026-10-20）

整合远端私有媒体保护和 IMF 功能后，Linux/Docker 保留 API 媒体权限检查、私有扫描存储迁移和有时效的健康探测缓存；镜像包含共享格式模块，IMF 的 x265 线程池也遵守低资源限制。资源与安全回归合计 47 项通过，前端 136 项通过，单 worker 生产构建通过。远端测试依赖 proper-lockfile 在本机隔离临时目录中补齐后运行，未修改锁文件。

本机旧 API 测试集合为 127/153 通过；余下失败包含缺失的 FFmpeg 测试二进制及旧 VM 测试夹具未注入新增运行上下文，不能据此宣称完整转码验收通过。此前的缺失视频格式模块已由远端更新补齐。Docker/Linux/Vulkan 实机验收仍未执行。

### 统一的阿里云 OSS 内容存储

直接在现有 `/etc/video-blog/cms.env` 中统一配置存储，示例见
`deployment/linux/cms.env.example`，无需新增环境文件。沿用已部署的 `STORAGE_LOCATIONS=oss,local`，复用一套 `STORAGE_OSS_BUCKET`、`STORAGE_OSS_REGION`、`STORAGE_OSS_ENDPOINT`、`STORAGE_OSS_ROOT`、`STORAGE_OSS_KEY`
和 `STORAGE_OSS_SECRET`；`STORAGE_OSS_ROOT=blog_all` 下自动使用 `album/`、`article/`
和 `videos/`。Docker 在 Compose 的 `.env` 中填写同名变量；本地开发使用
`apps/cms/directus/.env`。内网 endpoint 必须与服务器可访问的 OSS 地域匹配。

首次部署或从本地存储切换到 OSS 时，需要修改服务器**实际加载的**
`/etc/video-blog/cms.env`：把 `STORAGE_LOCATIONS` 设为 `oss,local`，填写
`STORAGE_OSS_*` 的 bucket、地域、endpoint、根目录与 RAM 凭据。只修改仓库里的
`.env` 或 `.env.example` 不会覆盖 systemd 已注入的同名生产配置。若这组参数在
`/etc/video-blog/cms.env` 中已经正确，则无需重复改值。

`api.env` 中的 `MEDIA_ROOT`、`FILM_SCAN_ROOT`、FFmpeg 路径与续传目录仍是本地
处理参数，采用 OSS 后继续保留。API 单元若已设置下面的 `CMS_ENV_FILE`，无需
在 `api.env` 重复；定制单元没有设置时，可在 `/etc/video-blog/api.env` 增加
`CMS_ENV_FILE=/etc/video-blog/cms.env`。Bucket 和 AccessKey 只维护在 `cms.env`。

更新 API 单元时保留服务器定制，确认它设置
`Environment=CMS_ENV_FILE=/etc/video-blog/cms.env`；API 仅导入该文件的存储字段，
不导入 CMS 的端口、数据库或管理员凭据。保持文件为 `root:video-blog 0640`，
执行 daemon-reload 后重启 CMS 与 API。Docker 沿用当前 Compose 文件和 profile 参数重新创建两项服务。
新图片明确写入对应分类的 assets 子目录；文章正文保存 Markdown 副本，文章、相簿和
视频保存含文件引用的 JSON 快照。数据库继续供编辑、查询和关系管理使用。归档队列
失败后保留并重试，可在携带上传凭据的 API health 响应中检查
`resources.contentArchive.pending`。手动通过 CMS 修改正文的内容会在下一次 API
启动时补齐快照。

视频在服务器完成处理和校验后上传 OSS，确认发布成功再清理本地视频及续传副本。
现有 `/media/...` 和 `/api/assets/...` 保留访问权限检查。直接复用已部署的
`STORAGE_OSS_*`；原有 local/oss 文件记录可读，单独的视频旧配置仅保留兼容，
已有本地二进制文件不会自动迁移。不能在本地副本已清理后直接关闭 OSS 读取。
只上传、读取和归档不需要 `oss:DeleteObject`；Directus 主动删除图片或回滚需要其
资产范围内的列表与删除权限。详见 [统一配置、目录、权限与清理策略](upload-api.md#unified-oss-content-storage)。

### Ubuntu 上通过 Manager 控制 systemd

Linux 上 Manager 从 systemd 读取单元状态和 MainPID，同时检查数据库连接或 HTTP 健康状态。Web 返回 500 时会显示 Degraded。面板和整套启停使用同一组 systemd 单元。Frontend Web 的 Development / Production 按钮需要下面的一次性配置。

默认控制 PostgreSQL 集群 `postgresql@17-main.service` 及 `video-blog-{cms,api,web}.service`。用 `pg_lsclusters` 和 `systemctl status postgresql@17-main.service` 核对实例；如果不同，在仓库根目录的 `.env` 设置 `MANAGER_POSTGRES_UNIT` 并同步替换下方 sudoers 文件中的集群单元名。请勿选择管理所有数据库集群的 `postgresql.service`。

**首次托管 Manager**。已有 Manager 单元的主机可以直接核对下方权限。手动启动的 Manager 需要先交给 systemd 托管，之后才能在页面上重启自己。仓库提供了 [独立单元模板](../deployment/linux/systemd/video-blog-manager.service.example)，默认用户为 `admin`，工作目录为 `/home/admin/multi-master-video-blog`。安装前检查模板和实际的 Node 路径，在根目录 `.env` 或 `/etc/video-blog/manager.env` 设置 `MANAGER_AUTH_PASSWORD`。按主机情况修改 `CMS_ENV_FILE`，确保 Manager 账号可以读取对应文件。如果使用仓库内的 Directus 配置，去掉该行。保留现有单元使用的环境变量和代理地址。

```bash
# 仅首次安装。先从原启动位置停止旧 Manager，避免占用同一端口。
sudo install -o root -g root -m 0644 deployment/linux/systemd/video-blog-manager.service.example /etc/systemd/system/video-blog-manager.service
sudo systemctl daemon-reload
sudo systemctl enable --now video-blog-manager.service
systemctl status video-blog-manager.service
```

对于当前以 admin 运行的 Manager，从仓库根目录安装权限配置：

```bash
sudo visudo -cf deployment/linux/manager.sudoers &&
sudo install -o root -g root -m 0440 deployment/linux/manager.sudoers /etc/sudoers.d/video-blog-manager &&
sudo visudo -c
sudo -u admin sudo -n -l /usr/bin/systemctl restart video-blog-web.service
sudo -u admin sudo -n -l /usr/bin/systemctl --no-block restart video-blog-manager.service
# 仅当当前 Manager 由此单元托管时使用；手动启动的 Manager 在原进程管理器中重启。
sudo systemctl restart video-blog-manager
```

若 Manager 使用其他账号，先把模板中的 admin 改为该服务账号并校验。受控单元文件及其根权限启动脚本必须只允许可信管理员修改；CMS/API/Web 单元使用非 root 用户运行。Manager 单元需允许 sudo 提权；不要为它启用 `NoNewPrivileges=true`。sudoers 授权四个主站服务的启停、可选视频节点的启停和自启、固定 Web 构建单元的 start，以及 Manager 单元自身的 `--no-block restart`。Manager 账号需要能写仓库 logs 目录。CMS/API/Web 单元把输出写入 journald，面板的 **Live output** 通过 `journalctl -u <单元>` 读取；这些单元以其他系统账号运行时，Manager 账号需加入 `systemd-journal` 组（`sudo usermod -aG systemd-journal admin`，再重启 Manager 单元），否则只能看到 journalctl 的权限提示。数据库和 CMS 健康检查使用相同的 Directus 配置。部署在 /etc 时，可用 CMS_ENV_FILE 指向 Manager 账号可读的配置，也可通过 Manager 单元的 EnvironmentFile 注入对应凭据。

#### 托管视频处理节点

[Manager 服务器角色](manager-video-worker.md)可选纯计算或主站加节点。已有独立 `video-blog-worker.service` 时先等待其任务结束，备份单元与配置并停止旧服务，确认切换路径后再安装新单元。下列步骤仅用于完整仓库，独立压缩包仍使用原来的部署方法。

1. 核对 [Worker 单元模板](../deployment/linux/systemd/video-blog-worker.service.example) 中的用户、工作目录和 Node.js 路径，保证与 Manager 使用同一个普通用户及当前检出的仓库，且该用户可以写入仓库的 `logs/`。该进程通过私有文件与 Manager 建立本机控制通道。仅向可信账户授予目录权限和所需的 GPU 设备权限。
2. 按下方说明安装新版环境助手以及 sudoers。主机需要已创建的 `/etc/video-blog` 目录。新主机没有该目录时由管理员先创建。不要覆盖已有的 `worker.env`。

```bash
# 仅首次创建。替换为运行 Manager 的账户和实际工作盘位置。
sudo install -d -o admin -g admin -m 0700 /var/lib/video-blog-worker
sudo test -d /etc/video-blog || sudo install -d -o root -g root -m 0750 /etc/video-blog
sudo test -e /etc/video-blog/worker.env || sudo install -o root -g root -m 0600 deployment/video-worker/worker.env.example /etc/video-blog/worker.env
sudo install -o root -g root -m 0644 deployment/linux/systemd/video-blog-worker.service.example /etc/systemd/system/video-blog-worker.service
sudo systemctl daemon-reload
sudo systemctl show video-blog-worker.service -p User -p WorkingDirectory -p EnvironmentFiles
```

3. 在 Manager 选择节点角色，打开 **Video Worker → 快速配置**，生成独立令牌并检查工作目录、FFmpeg 和 FFprobe 路径。点击 **预览改动 → 保存并应用** 后运行 GPU 检测，再按需开启开机自启。日志由 journald 提供。停止与重启会检查节点活动，仍在处理或回传时会拒绝停机。单元必须保留 `--video-worker --managed` 参数及 `Restart=on-failure`。同一台机器不能同时运行两个使用相同工作目录的节点。

Linux 只负责主站、Windows 负责处理时，无需在 Linux 上安装 Worker 服务。更新主站的 API、Web、Manager 和下方的环境写入助手，按[浏览器直传处理节点](manager-video-worker.md#浏览器直传处理节点)分别配置 `VIDEO_WORKER_ORIGINS` 和 `VIDEO_WORKER_DIRECT_ORIGINS`。允许主站向 Windows 发起控制请求和拉取交付文件。作者的浏览器直接访问处理机的 HTTPS 入口，保留 Linux 上的 OSS 和 CMS 凭据。

#### 通过 Manager 管理环境配置

Manager 只监听本机（默认 `127.0.0.1:8070/manager`）。从本机或受信任的 SSH 隧道登录，禁止直接开放到公网。**Configuration / 配置** 按服务显示文件来源和加载顺序。先选文件，搜索变量名或中英文说明，再点 **预览改动**。每次处理一个文件。空白输入框中的默认值只是提示，未编辑的项目不会写入文件。

**直接从项目目录启动**。如果 systemd 没有为服务指定独立的 `EnvironmentFile`，或只加载共享的 `resources.env`，Manager 会从自身脚本所在的项目根目录查找配置。项目可以安装在任意位置，无需将文件复制到 `/etc/video-blog`。更新后重启 Manager，在「环境变量」中点击「重新读取」即可核对相对路径。

| 服务 | 项目内的配置文件 |
| --- | --- |
| Upload API | `apps/api/.env`，处理节点连接也从这里读取主站上传令牌 |
| Directus CMS | `apps/cms/directus/.env` |
| Frontend Web | 优先 `apps/web/.env.local`，缺少时读取已有的 `apps/web/.env` |
| Video Worker | `deployment/video-worker/worker.env`，单元需使用 `--worker-config` 或明确加载该文件 |
| Manager | 根目录 `.env`，只用于 Manager 自身设置 |

项目文件沿用服务启动器的 dotenv 规则，systemd 已注入的共享资源变量优先。若单元明确将项目文件列为最后一个 `EnvironmentFile`，则按 systemd 语法解析。Manager 会核对单元是否以非 root 账号在当前项目或对应服务目录运行。无法确认时，环境变量页仍可查看已脱敏的项目文件，但会禁止保存和应用。项目文件不经过下方的特权写入助手。

**外置配置**。单元明确加载 `/etc/video-blog/<服务名>.env` 时，仍以该文件为准。其他未识别的外置路径不会自动改写项目副本。可用 `systemctl show video-blog-api.service -p User -p WorkingDirectory -p EnvironmentFiles` 核对实际配置。

| 配置 | 生效范围 |
| --- | --- |
| `worker.env` | 仅重启已配置的 Video Worker，使用配对令牌和独立处理目录 |
| `api.env` | 重启 API。发布令牌变更还会检查文章令牌是否共享 |
| `cms.env` | 重启 CMS。API 通过 `CMS_ENV_FILE` 读取 `STORAGE_*`，这些改动还需要重启 API |
| `web.env` | 重启 Web。`NEXT_PUBLIC_*`、`SITE_*`、`API_INTERNAL_URL`、构建设置等需要重新构建生产版 |
| `resources.env` | 依照 systemd 实际加载关系依次重启 CMS、API、Web。服务专用文件中的同名设置优先 |
| Manager 根目录 `.env` | 保存后可点 **Restart Manager**。修改地址、端口或访问前缀时需要从原启动位置重启。进程中已经注入的设置显示为只读 |

**安装可选的受限助手**。默认 `/etc/video-blog` 为 `root:video-blog 0750`，四个配置文件为 `root:video-blog 0640`。保持这些权限。助手使用系统 Python 3 标准库，独立安装在 root 控制的目录。先审阅受信任版本的助手和 sudoers，并同步更新 `update-native.sh`。不得让 sudo 执行工作区、release 或任何普通用户能改动的脚本，不要授权通用 Python、shell、文件复制命令或通配路径。

```bash
# 从已审阅的版本安装。确认 /usr/local 和 libexec 均由 root 控制。
sudo install -d -o root -g root -m 0755 /usr/local/libexec
sudo install -o root -g root -m 0755 deployment/linux/video-blog-env-writer /usr/local/libexec/video-blog-env-writer
sudo install -o root -g root -m 0755 scripts/verify-upload-spool.cjs /usr/local/libexec/video-blog-verify-upload-spool
sudo visudo -cf deployment/linux/manager.sudoers &&
sudo install -o root -g root -m 0440 deployment/linux/manager.sudoers /etc/sudoers.d/video-blog-manager &&
sudo visudo -c
for name in api cms web resources worker; do
  sudo -u admin sudo -n -l /usr/local/libexec/video-blog-env-writer "$name"
done
systemctl show video-blog-{api,cms,web}.service -p User -p EnvironmentFiles
```

授权只涵盖助手后接 `api`、`cms`、`web`、`resources`、`worker` 五种确切参数。请求和内容由标准输入传递，关闭这些命令的 sudo 输入输出记录。助手可为 Manager 读取相应的文件和历史版本，因此 **admin 是受信任的配置管理员**。该账号可以接触服务密钥并影响服务账号执行的程序。不要在终端或日志中打印助手返回的数据。不要让 root 进程加载这些可编辑的环境变量，包括构建与维护任务。助手按文件独立限制可新增的键，已删除的未托管键只能随完整历史版本恢复。更新 release 不会自动更新助手，变量清单或助手变更后需单独审阅并重新安装。未安装助手且没有直接写权限、单元由 root 运行、加载顺序无法确认或使用自定义路径时，面板会解释只读原因。

**预览与应用**。容量按二进制单位换算，例如 8 GiB 写成 `8589934592`。时间按各变量的毫秒、秒或小时原始单位写回。原文只读，隐藏注释内容、密钥及未托管变量的原值。未托管项只能替换已有键或移除，不能任意新增。密钥留空表示不更换，可清除的项目有单独按钮。清除 `ARTICLE_API_TOKEN` 会恢复继承上传令牌。只支持 UTF-8 单行赋值，每个文件最多 1 MiB，单次编辑请求最多 256 KiB。重复键、跨行或不支持的引号需先在受控环境修正。

- **切换主站续传目录** 时先停止 Upload API，将旧目录完整复制到新位置。父目录变更时一并复制旁边的 `video-oss` 与 `content-archive`。Manager 核对已有任务、分块和节点登记后才接受新配置。Manager 和 API 分账户运行时，上方的只读助手以 `video-blog` 身份比较私有数据，只返回核验结果。启动 API 后用原任务 ID 和节点 ID 确认可以恢复。
- **仅保存** 会先备份旧版，再同目录原子替换，不重启服务。若文件或加载来源已经变化，重新读取并核对差异。监听地址和端口变更还要同步调整代理、探针和 Manager 的固定服务端口，需手动重启。
- **保存并应用** 与其他服务操作共用互斥锁。重启 API 前用原上传令牌查询本机健康接口的写入、处理、胶片与续传队列。若要先重启 CMS，在 CMS 就绪后再次检查 API。繁忙或计数不可用时默认阻止应用，优先等待任务结束。只有明确勾选 **仍要应用** 才继续，可能中断上传或处理。此检查不会自动开启维护模式，正式维护窗口可先使用上文的维护流程阻止新写入。
- 生产 Web 构建沿用下文的构建单元、同账号同工作目录及 swap 检查，开发模式直接重启。等待各服务 HTTP 健康检查，进度见 **当前任务**。若失败，自动恢复写入前的文件，再次启动已尝试的服务，必要时重建旧配置的 Web。恢复失败或期间文件又被改动时，查看任务提示，核对当前配置和服务状态。回滚只涉及配置，不会恢复数据库、媒体文件或外部账号。
- **历史 → 预览恢复** 显示修改前的版本、时间与变更键名。恢复经过相同校验、预览、保存与应用流程。Linux 助手在 `/etc/video-blog/.history/`（0700）保留含原始配置的 0600 记录。每个文件在写入时只保留最近 30 个版本，本地开发也采用这个上限。历史不包含在面板的加密配置导出和 Docker 构建上下文中。

本地开发直接管理 `apps/api/.env`、`apps/cms/directus/.env`、`apps/web/.env.local` 和根目录 `.env`，历史放在 Git 忽略的 `.manager-env-history/`。Windows 请用 NTFS 权限保护该目录，macOS 只保存并提示手动重启。Next.js 的模式专用 `.env.*.local` 和已有进程环境仍可覆盖文件内容。面板输入按字面值保存，会为本地 Next.js 文件转义美元符号。Manager 根配置和 systemd 文件请用独立行写注释，行内 `#` 属于值。由 Node 和 systemd 共同读取的字段若解析不一致，需先手动修正引号或转义。检测到 Docker 容器或当前工作区的 Compose 环境文件时只显示提示，容器仍由 Compose 管理。

具体键名、默认值、类型和影响范围见 `scripts/manager-env-schema.cjs`。例如 `FFMPEG_THREADS` 经 `resolveResourceProfile` 限制为可用 CPU 数，再由 API 传给媒体进程。Docker 专用的 `SERVICE_EMAIL`、`SERVICE_PASSWORD`、`DIRECTUS_KEY`、`DIRECTUS_SECRET` 等由 Compose 映射，不作为原生服务变量。

#### Manager 的发布令牌

从当前项目启动且未指定外置文件时，发布凭据页自动使用 `apps/api/.env`。标准 systemd 部署从 `/etc/video-blog/api.env` 加载令牌。自定义外置路径时，将 Manager 的 `API_ENV_FILE` 设为 API 单元最后一个 `EnvironmentFile` 的绝对路径。面板在保存前重新核对单元，文件无法确认或权限不足时会禁用令牌编辑。默认由 root 管理的配置可继续通过受控的运维流程修改，无需给 Manager 提升权限。

保存操作在同目录原子替换文件，保留属主和属组，并限制权限。请同时更新 API 与 Manager。只有重启后 API 验证了两个令牌及文章共享设置，面板才会报告已生效。若提示未确认，文件已经写入，应核对实际服务版本和环境覆盖，避免把文件指纹当作运行时状态。

#### 在 Linux Manager 启用 Web 模式切换

先把包含此功能的代码部署到 **Manager 的工作目录和 Web 的工作目录**。标准 release 安装使用仓库中的 `video-blog-web.service` 和 `video-blog-web-build.service`，二者使用同一工作目录、Web 账号和环境文件。按上一节安装最新 sudoers，并创建模式目录（以下以 Manager 账号 `admin` 为例）：

```bash
sudo install -d -m 0755 -o admin -g admin /var/lib/video-blog/manager
sudo -u admin sudo -n -l /usr/bin/systemctl start video-blog-web-build.service
```

标准安装在没有模式文件时使用 Production。**现有自定义安装**若以 `admin` 在 `/github/multi-master-video-blog` 运行 `npm run dev:web`，按以下步骤保留现有 Development 模式。命令从已更新的仓库根目录执行。

1. 安装构建单元。它只在切换到 Production 时按需运行，不需要 enable。用 drop-in 匹配现有 Web 的用户、组、工作目录和影响构建的环境文件。

   ```bash
   sudo install -m 0644 deployment/linux/systemd/video-blog-web-build.service /etc/systemd/system/
   sudo systemctl edit video-blog-web-build.service
   ```

   ```ini
   [Service]
   User=admin
   Group=admin
   WorkingDirectory=/github/multi-master-video-blog
   ```

2. 首次接入且当前确实在运行 dev 时，写入当前模式。然后用 `sudo systemctl edit video-blog-web.service` 增加下面的配置，保留原有用户、工作目录和环境文件。

   ```bash
   sudo -u admin sh -c 'printf "%s\n" development > /var/lib/video-blog/manager/web-mode'
   ```

   ```ini
   [Service]
   ExecStart=
   ExecStart=/usr/bin/node scripts/run-service.cjs managed-web
   ```

3. 核对 Web 和构建单元加载同一份生产 Web 配置，包含站点使用的 Directus 服务账号、API 地址及 Next 构建变量。执行 `sudo systemctl daemon-reload` 后，在维护窗口执行 `sudo systemctl restart video-blog-web.service`。用原启动方式重启 Manager 以加载新代码。若页面提示 Manager 本身不由 systemd 托管，就在原进程管理器中重启它。

在 **Frontend Web** 卡片点 **Production** 并确认后，Manager 只停止 Web，等待生产构建完成，再启动 Web 并检查首页 HTTP。**Build** 日志来自 `journalctl -u video-blog-web-build.service`。返回 **Development** 时直接启动 `next dev`。构建或新模式启动失败会尝试恢复此前的模式和运行状态，结果显示在当前任务。2 GiB 及以下主机需要至少 2 GiB swap 才能开始切生产。普通 **Restart** 和服务器重启沿用已选择的模式，均不会触发重新构建。

#### Manager 自身的监控与重启

**只需重载 Manager** 时，直接点 **Service Manager → Restart Manager**。**Restart all** 只重启 PostgreSQL、CMS、API 和 Web。如果只是重建生产前端，可以在 Frontend Web 点 **Build + Restart**。Manager 先检查运行模式和构建单元，检查通过后才停止 Web、构建、启动并检查健康状态。构建失败会保持 Web 停止，修复后可再次点击该按钮。

**Service Manager** 面板显示 Manager 的 PID、运行时长、内存、事件循环 p99 延迟、状态接口响应时间，以及 `video-blog-manager.service` 的单元状态和 systemd 自动重启次数。磁盘上的 Manager 代码与运行中的副本不一致时（例如 Pull 之后），面板提示需要重启。单元名不同时，在仓库根目录 `.env` 设置 `MANAGER_SYSTEMD_UNIT`，并同步修改 sudoers 中的单元名。

出现 **Restart needed** 时，可执行的 **Restart Manager** 按钮会高亮。按钮灰显时，面板会说明原因。Manager 必须由配置的 systemd 单元托管，直接运行 Node 和通过 npm 或 shell 启动子进程都支持。要核对归属，在服务器执行 `systemctl status <面板显示的 PID>`。如果该 PID 属于其他单元或终端会话，应从原启动位置重启。

**Restart Manager** 执行 `sudo -n /usr/bin/systemctl --no-block restart <单元>`。systemd 先接收重启任务，再停止当前进程。有任务正在执行、无法确认进程归属、sudoers 未授权或磁盘上的 Manager 代码无法加载时，Manager 会拒绝重启。其他服务继续运行。会话只保存在内存中，重启后需要重新登录。单元未把输出写入 `logs/manager.*.log` 时，**Logs** 读取 `journalctl -u <单元>`。

重启前还会检查新代码在当前环境下能否保持登录入口和访问地址。若修改了 systemd 注入的环境，需另外核对单元启动时的实际值。页面会等待最多 90 秒，通过独立的 Manager 状态请求确认启动标识已变化。连接中断时只查询状态，不重复提交重启。若未确认，先检查 `systemctl status video-blog-manager.service` 和 `journalctl -u video-blog-manager.service -n 80`。

#### 通过 Manager 更新 Git 仓库

**Check for updates** 列出待拉取提交及其影响范围。**Pull** 只快进到确认的提交。Manager 会解析 CMS、API 和 Web 单元的 `WorkingDirectory`，在面板列出使用当前 Git 仓库或对应工作区的服务。

更新涉及 Manager 已加载的文件且支持页面重启时，可在拉取确认框勾选 **Restart Manager after a successful update**，默认不勾选。即使关闭页面，服务端也会按确认的计划执行。只有更新步骤全部成功且新版 Manager 通过预检，才会保存更新结果并请求重启。若只有 Manager 重启预检失败，任务仍显示成功，保留应用更新结果，并提示 `Applications updated. Manager restart failed: <reason>`。页面保持连接，修复后单独点击 **Restart Manager** 即可。

- **直接从 Git clone 目录运行**：拉取成功后，Manager 只更新受影响且原先运行的服务。多个模块受影响时，先按 Web → API → CMS 停止，再按 CMS → API → Web 启动，跳过未受影响的模块。每一步启动必须通过应用 HTTP 健康检查才进入下一步，systemd 的 `active` 状态本身不代表健康。只有 API 改动时只重启 API。Web 为 Development 时直接重启；Production 时先检查构建单元，轮到 Web 更新时构建再启动。按上一节配置与 Web 同账号、同工作目录的 `video-blog-web-build.service`。健康检查或构建失败会显示失败步骤并中止后续启动。原先已停止的服务不会被自动启动。
- **依赖改动**：Manager 比较更新前后的 npm 工作区依赖图，覆盖直接、间接、构建和 peer 依赖；只属于 Web 的依赖或 lint 工具变化不会重启 CMS/API，共享依赖变化会更新实际引用它的模块。根安装依赖、脚本、overrides 或工作区配置变化仍按全部服务处理；旧版、缺失或不完整的锁文件无法可靠判断时也按全部服务处理。受影响工作区会在启动前安装依赖。请以有权写入 checkout 及其 `node_modules` 的非 root 账号运行 Manager。
- **自动 schema 升级**：CMS、API、Web 都使用当前 checkout 时，Pull 会检查 schema 定义的内容指纹。首次启用、定义变化或上次升级未完成时，在 CMS 就绪后运行新代码的 `setup-directus-schema.cjs --upgrade-only`，成功后才启动 API、构建并启动 Production Web。该模式补齐集合、字段、关系和应用管理的图片预设，执行已明确的字段兼容修复；不修改站点内容、自定义校验、匿名访问策略、编辑器默认值或 Insights 面板。迁移需要 CMS 管理员凭据，沿用项目 CMS `.env` 和 Manager 已注入的环境；外置配置可在 Manager 环境设置 `CMS_ENV_FILE=/etc/video-blog/cms.env`。
- **升级状态与重试**：`logs/schema-update.json` 保存已完成的 schema 指纹，以及所有未完成 checkout 更新的影响范围和原先运行的服务，不保存凭据。普通依赖安装、构建、健康检查失败也会保留重试状态，Manager 重启后仍可读取。任务面板显示失败阶段，Schema 输出可在日志查看器的 **Schema** 标签查看。修正问题后点击 **Retry update**，即使 Git 已是最新也会按原影响范围重新执行更新，并恢复此前运行的服务；后续服务不会越过失败步骤启动。定义未变化且迁移已完成时不重复迁移。首次加载新版 Manager 后，若代码已更新但 schema 尚未确认，面板会提供 **Apply schema**，无需终端迁移命令。
- **核对指纹**。Manager 按磁盘上 `scripts/manager-repo.cjs` 的 `SCHEMA_FILES` 顺序计算文件名和内容的指纹。拉取后即使用新清单，已移除的输入不再参与计算。若清单中的文件缺失，状态会提示指纹不可用，保留恢复记录，且不会将迁移记为成功。修复对应文件后重试。Schema 日志会显示脱敏后的 Directus 错误码和简短说明。CMS 地址中不能包含登录凭据。
- **CMS 健康检查认证**：健康检查与 schema 升级都读取 `CMS_ENV_FILE` 指定的外置 CMS 配置，未指定时读取项目 CMS `.env`，进程环境优先。健康检查优先使用 `DIRECTUS_HEALTH_EMAIL` / `DIRECTUS_HEALTH_PASSWORD`，其次 `DIRECTUS_EMAIL` / `DIRECTUS_PASSWORD`，再其次管理员凭据。缓存 token 收到 401/403 后会清除，下次轮询重新登录；401/403、503 和非 `ok` 健康状态都不会被当作启动成功。持续 403 时应核对账号与 CMS 的认证配置。
- **独立 release**：运行在 `/opt/video-blog/current` 等其他目录的单元仍使用原 release。即使只有 schema 变化，确认框和执行结果也会列出 **Deploy release units** 和指向已审核提交的 `update-native.sh` 命令。含 schema 变更的命令带 `--upgrade-schema`，在新 CMS 就绪后执行迁移和核验。重启 Manager 不会切换这些单元的 release。

systemd 的重试沿用原服务列表和健康检查顺序。若需用新提交修复旧版本，先 **Check for updates**，再确认新目标。不要删除恢复记录，删除文件属于不受支持的最后手段。Windows 本地模式另有 [替换失败提交的操作与 CLI](deployment.md#recovering-a-windows-update)，包括 `stack pull-update NEW --supersede PENDING` 和混合升级用的 `repo pull NEW --supersede PENDING`。迁移前阻止 API/Web 启动、重试时识别并重启不健康的本地进程也仅适用于 Windows。

四个服务卡片出现错误时会显示 **Copy error**。按钮复制服务名称、定位信息和当前错误详情，使用已有提示条反馈结果；普通 HTTP 页面会使用选择复制回退。错误恢复后按钮隐藏，更新进行中仍可复制诊断信息。

- 预检会拒绝分叉、进行中的 merge/rebase，以及可能覆盖本地修改的更新。未跟踪文件也受保护，包括被 Git 忽略的本机配置。远端发布分支已删除，或预检后切换了本地分支时，Manager 会停止拉取。不冲突的本地修改（例如服务器上定制的部署文件）会保留。
- 本项目是公开仓库，用 HTTPS 地址克隆时可以匿名拉取，无需任何凭据。只有私有 fork 或 SSH 地址需要凭据（GitHub 通过 SSH 访问时，即使是公开仓库也要求密钥）。Manager 在后台运行，Git 无法弹出输入提示，因此这类凭据必须能免交互使用：为 Manager 账号配置只读部署密钥（预先写入 `known_hosts`）或 credential helper。SSH 默认以 `BatchMode=yes` 运行；已设置的 `core.sshCommand`、`GIT_SSH_COMMAND` 或 `GIT_SSH` 会保留。fetch 超过 120 秒会被终止，不会一直等待输入。可以用 Manager 账号执行 `git remote -v` 和 `GIT_TERMINAL_PROMPT=0 git -c credential.helper= ls-remote origin` 自检：地址是 `https://` 且能列出分支，就无需配置。
- 仓库归属其他账号时，Git 会报告 dubious ownership；以 Manager 账号执行 `git config --global --add safe.directory <仓库>`。Manager 账号需要对 `.git` 有写权限。
- 可选：用 `MANAGER_GIT_PATH` 指定 git 可执行文件，用 `MANAGER_RELEASE_LINK` 指定 release 链接（默认 `/opt/video-blog/current`）。
- 命令行：`node scripts/service-control.cjs repo status|fetch|pull [COMMIT]`，与页面共用同一把操作锁。输出写入 `logs/git.out.log` 与 `logs/git.err.log`，也可以在页面 **Git** 日志中查看。

**Fetch 报 `insufficient permission for adding an object to repository database`** 表示 Git 无法把收到的对象写入服务器上的仓库。先用 `systemctl show video-blog-manager.service -p User -p WorkingDirectory` 核对服务账号，在面板 **Source repository → Checkout** 显示的仓库目录中检查。下面以 `admin` 为例，账号不同时替换它：

```bash
objects=$(sudo -u admin -- git rev-parse --path-format=absolute --git-path objects) &&
sudo -u admin -- find "$objects" -type d \( ! -writable -o ! -executable \) -printf '%M %u:%g %p\n'
```

检查列出的目录，包括 `objects` 下的两位前缀目录。若这是由 Manager 账号独占维护的 checkout，且列出的目录误属 root，对这些目录执行 `sudo chown admin -- <目录>` 和 `sudo chmod u+rwx -- <目录>`。共享仓库则按原有组或 ACL 授予 Manager 账号目录写入和遍历权限。回到面板重试 **Check for updates** 即可，以后在该 checkout 中也用相同账号执行 Fetch 或 Pull。

**创建锁时报 `Permission denied`** 时，按错误路径检查锁所在目录。Fetch 创建 `refs/remotes/origin/main.lock` 需要写入 `refs/remotes/origin`；Pull 预检创建 `index.lock` 需要写入索引所在的 Git 目录（普通 checkout 为 `.git`）。给 Manager 账号补上相应目录的写入和遍历权限后，以该账号执行 `git status --short --branch` 核对工作区，再从面板重试。只有报 `File exists` 时才按已有锁排查。

**Pull 预检报 `Entry '…' not uptodate. Cannot merge.`** 时，以 Manager 账号在 checkout 中执行 `git update-index --refresh`，再执行 `git status --short --branch`。刷新会重新核对文件元数据，保留暂存内容和工作区文件。调整 ACL 后，如果只显示分支落后，直接重试 Pull。若上次更新中断且仍列出改动，用 `git diff -- <路径>` 和 `git diff --cached -- <路径>` 分别查看工作区和暂存区，再决定如何处理。
