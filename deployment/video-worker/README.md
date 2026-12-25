# 独立视频处理节点

**已有整个仓库时可以直接使用 Manager。** 在 Windows 选择「主站 + 节点」可同时运行博客和 Worker，也可以只运行「视频处理节点」。完整仓库请先阅读 `docs/manager-video-worker.md`。下文介绍无需 Manager 的独立包。不要在同一工作目录同时启动两种实例。

主站与处理节点使用同一仓库、同一版本，分别部署。一个节点只需要 Node.js 22.13 或以上的 22.x、npm、配套的 FFmpeg 与 FFprobe、驱动和独立的临时磁盘。节点不会启动博客前端、CMS、Manager 或数据库。不要把主站的环境文件、上传令牌、数据库密码或 OSS 密钥复制过去。

## 先选连接方式

- 工作室电脑在家中或公司内网，能主动 SSH 到主站。建议使用下面的反向隧道，GPU 电脑不需要公网 IP。主站使用 `http://127.0.0.1:18061`。
- 有私网域名、可信证书或独立反向代理。主站使用 `https://gpu.example.com` 或带端口的 HTTPS 地址。
- 主站 API 在容器内运行。地址必须从 **API 容器内** 可达。容器内的 127.0.0.1 指向容器自身，优先使用私网 HTTPS 地址。

主站接收原片和封面，节点只收到处理所需的素材、文件名和编码选项。节点运行探测、封装、转码和校验。主站校验回传文件与播放列表，保留原片，写本地磁盘、挂载的 NAS 或 OSS，最后发布到 Directus。访客始终从原来的博客地址观看，处理节点关机不会中断已发布视频的播放。

## 1. 获取部署包

在开发机器的仓库根目录运行 `npm run package:video-worker`，将 `dist/video-blog-worker.tar.gz` 和随包生成的 `.sha256` 校验文件一起复制到处理机。包内包含处理代码、依赖锁文件和部署模板，不包含实际凭据、媒体或 node_modules。先核对传输完整性，再解压到一个新目录。每次升级都先核对主站和节点的代码版本，等待活动任务完成，保留旧目录与节点配置以便回退。

### Linux

以下示例使用安装在 `/usr/bin` 的 Node.js 与 FFmpeg。请先用 `node --version` 和 `command -v node ffmpeg ffprobe` 核对机器上的实际位置。如果节点已有专用账号或目录，沿用现有配置。下列步骤只需在新主机上执行一次。

```sh
sha256sum -c video-blog-worker.tar.gz.sha256 || exit 1
mkdir -p "$HOME/video-worker-stage"
tar -xzf video-blog-worker.tar.gz -C "$HOME/video-worker-stage"
cd "$HOME/video-worker-stage"
npm ci --workspace=@multi-master-video-blog/api --include-workspace-root=false --omit=dev --ignore-scripts --no-audit --no-fund
sudo useradd --system --user-group --home-dir /var/lib/video-blog-worker --shell /usr/sbin/nologin video-worker
sudo install -d -m 0755 /opt/video-blog-worker
sudo cp -R . /opt/video-blog-worker/
sudo install -d -m 0700 /etc/video-blog-worker
sudo install -m 0600 worker.env.example /etc/video-blog-worker/worker.env
sudo install -m 0644 video-blog-worker.service /etc/systemd/system/video-blog-worker.service
```

在处理机的私有终端生成专用令牌。每个节点单独生成，只交给该节点及可信主站的管理员。

```sh
node -p "require('node:crypto').randomBytes(32).toString('hex')"
sudoedit /etc/video-blog-worker/worker.env
```

将输出写入 `VIDEO_WORKER_TOKEN`。按实际路径设置 `FFMPEG_PATH` 与 `FFPROBE_PATH`。如果 Node.js 不在 `/usr/bin/node`，同步调整单元文件中的 `ExecStart`。需要 GPU 时，授予服务账号访问对应渲染设备的权限，例如按实际设备属组加入 `render` 或 `video` 组。查看服务账号实际可用的驱动，避免只在交互式终端可用。

```sh
sudo systemctl daemon-reload
sudo systemctl enable --now video-blog-worker.service
sudo systemctl status video-blog-worker.service
sudo journalctl -u video-blog-worker.service -n 50 --no-pager
```

systemd 会创建私有的 `/var/lib/video-blog-worker`。另选磁盘时，请新建只归节点使用的空目录并保证服务可写，必要时给单元增加对应的 `ReadWritePaths`。升级时替换程序和依赖，保留 `/etc/video-blog-worker/worker.env`，然后执行 `sudo systemctl restart video-blog-worker.service`。

### Windows

在 PowerShell 里进入压缩包所在目录。示例使用已安装的 Node.js 22 和 `D:/ffmpeg/bin`。

```powershell
$Expected = ((Get-Content .\video-blog-worker.tar.gz.sha256 -Raw) -split '\s+')[0]
if ((Get-FileHash .\video-blog-worker.tar.gz -Algorithm SHA256).Hash -ne $Expected) { throw "Worker archive checksum mismatch" }
New-Item -ItemType Directory -Force -Path D:\VideoWorker
tar.exe -xzf .\video-blog-worker.tar.gz -C D:\VideoWorker
Set-Location D:\VideoWorker
npm.cmd ci --workspace=@multi-master-video-blog/api --include-workspace-root=false --omit=dev --ignore-scripts --no-audit --no-fund
Copy-Item .\worker.env.example .\worker.env
node.exe -p "require('node:crypto').randomBytes(32).toString('hex')"
notepad.exe .\worker.env
```

替换令牌和以下路径。仅给执行节点的用户及管理员读取配置的权限。工作目录不能与博客媒体、原始档案或另一节点共用。

```dotenv
VIDEO_WORKER_ROOT=D:/VideoWorkerData
VIDEO_WORKER_HOST=127.0.0.1
VIDEO_WORKER_PORT=8061
FFMPEG_PATH=D:/ffmpeg/bin/ffmpeg.exe
FFPROBE_PATH=D:/ffmpeg/bin/ffprobe.exe
```

执行 `npm.cmd start` 或 `.\start-worker.ps1` 前台运行。需要登录后常驻时，可在任务计划程序中新建“登录时”任务，程序选择 `(Get-Command node.exe).Source` 显示的路径，起始目录设为 `D:\VideoWorker`，参数如下。令牌只保存在配置文件。

```text
--env-file=D:\VideoWorker\worker.env D:\VideoWorker\apps\api\src\server.cjs --video-worker
```

### macOS 或已有 Node.js 环境

在解压目录运行同一条 `npm ci` 命令，复制 `worker.env.example` 为 `worker.env`，将工作目录和工具路径改为绝对路径、填写独立令牌，运行 `npm start`。在完整仓库中可由进程管理器注入变量后运行 `npm run start:video-worker`，或使用 `node --env-file=/绝对路径/worker.env apps/api/src/server.cjs --video-worker`。不要通过普通 API 的启动器加载站点配置。

## 2. 将计算机连到主站

### 方案 A · 工作室电脑主动连接

以下命令在 **处理机** 运行。先确认 SSH 服务器身份，使用获准端口转发的受限账号，保持远端端口只绑定主站回环地址。把示例用户名和主机替换成实际值。

```sh
ssh -NT -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 -o ServerAliveCountMax=3 -R 127.0.0.1:18061:127.0.0.1:8061 worker-tunnel@main.example.com
```

主站进程访问 `http://127.0.0.1:18061`，SSH 将请求转给工作室电脑的 `127.0.0.1:8061`。保持隧道进程在线，长期使用时通过该机器的服务管理器在断线后重启。第二台处理机可以使用主站端口 18062，节点本地端口仍可用 8061。确认主站 SSH 服务允许该转发并保留回环绑定。详见 [OpenSSH 远程端口转发](https://man.openbsd.org/ssh#R)。

### 方案 B · 私网 HTTPS

在处理机启用私网 HTTPS 反向代理。将 `nginx.conf.example` 放入已有的 TLS server 块，替换允许访问的主站 IP，按素材大小调整 `client_max_body_size`。上游需保留 `/v1/` 路径和 Authorization 头。样例关闭 [Nginx 请求缓冲](https://nginx.org/en/docs/http/ngx_http_proxy_module.html#proxy_request_buffering)，避免整份素材先写入代理临时目录。

也可以让节点直接使用 TLS。将 `VIDEO_WORKER_HOST` 设为实际私网接口 IP，配置 `VIDEO_WORKER_TLS_CERT`、`VIDEO_WORKER_TLS_KEY`，只允许主站访问节点端口。非回环监听必须配置证书和私钥。主站须信任证书且地址匹配证书名称，使用私有 CA 时通过 API 进程的 `NODE_EXTRA_CA_CERTS` 指向受信 CA 文件。不要关闭证书验证。主站接入地址只填协议、主机和端口。

## 3. 在博客添加节点

1. 将本次代码部署到主站，更新 API、Web 和 Manager。使用 Linux 特权环境写入器的旧部署，需要管理员先安装仓库内更新后的 `deployment/linux/video-blog-env-writer`。此后可以通过浏览器管理。
2. 在 Manager 的 API 环境配置中找到「视频处理服务器」，设置 `VIDEO_WORKER_ORIGINS`，多个地址以英文逗号分隔。只授权由你管理的节点。保存并重启 API。Docker 部署通过 Compose 的环境文件配置后重建 API 容器。
3. 主站使用作者会话或上传令牌进入 `/upload`，选择文件、母版包或 HLS 包。打开「添加其他服务器地址」，填写名称、已允许的地址和独立节点令牌，点击「测试连接并添加」。可勾选「设为默认处理服务器」。已配对的节点可以重新检测或更新令牌。
4. 分别选择「视频存储目标」和「视频处理服务器」。先用小样片验证再提交大文件。Bilibili 外链无需视频处理，不会发送到节点。

主站 API 环境示例：

```dotenv
VIDEO_WORKER_ORIGINS=http://127.0.0.1:18061,https://gpu.example.com
VIDEO_REMOTE_CONCURRENCY=2
VIDEO_WORKER_TIMEOUT_MS=21600000
VIDEO_WORKER_MAX_OUTPUT_BYTES=25769803776
```

主站将配对信息存入 `VIDEO_UPLOAD_ROOT/processing-servers.json`，仅服务账号应能读取。请保护该目录及其备份。任务只保存节点 ID，不保存节点令牌。无法连接时不会把高负载任务转回主机。节点令牌轮换时，先在处理机更换并重启，再在上传页更新令牌。不要把真实令牌写入 Git、URL、截图或共享日志。

## 4. 容量、格式和恢复

- 本机和远程队列独立。主站默认允许两个不同远程节点并行，单个主站按节点逐个处理，同一作品的续传任务避免并发发布。每台处理机的 `VIDEO_WORKER_CONCURRENCY` 默认 1，限制同时保留的任务。主站和节点的任务时限默认都是 6 小时。
- 主站原有上限仍生效。默认单文件 2 GiB、单任务 8 GiB、暂存总配额 20 GiB。更大的 IMF 或高码率作品需在主站调整 `MAX_UPLOAD_BYTES`、`VIDEO_UPLOAD_MAX_BYTES`、`VIDEO_UPLOAD_QUOTA_BYTES`，同步调整节点 `VIDEO_WORKER_MAX_BYTES`、双方的 `VIDEO_WORKER_MAX_OUTPUT_BYTES` 和代理限制。节点还需为中间文件、HDR 及 SDR 成片预留空间。主站会传送一次源素材并接收处理结果，链路和两边的磁盘都影响总耗时。
- 节点必须安装匹配的 FFmpeg / FFprobe。HDR 转 SDR 使用 [libplacebo](https://ffmpeg.org/ffmpeg-filters.html#libplacebo) 与 Vulkan，IMF 需要 JPEG 2000、zscale 和 libx265。启动自检会运行一帧 Vulkan 滤镜。Vulkan 可用也可能来自软件驱动，请同时检查系统 GPU 利用率。保留原有色彩策略，拷贝模式保留视频流，编码使用原有 libx264 / libx265，未强制 NVENC。
- 新建上传时会先检查节点连接。主站收齐素材后，节点满载或暂时离线时自动排队，确认取得任务编号后才传送素材。排队期间不会按保留期删除原片，可以取消。若取消未获确认，上传页会重新读取服务器状态。转码过程中遇到短时断线，主站会在节点的 15 分钟空闲期限和任务总时限内继续查询同一任务。
- 令牌失效、任务丢失或传输失败时，可在任务页检查连接、更新原节点令牌，点「重试远程处理」。浏览器无需重传，主站会重新向原节点传送素材。回传导入失败时主站清理本次导入的文件。主站重启时，未进入发布的任务可安全重算。发布阶段结果不明确时先核对已有版本。若主版本成功、SDR 失败，仍会报告部分成功，避免重复创建作品。
- 单独上传的视频允许使用节点文件系统不支持的字符，传输时会换成可用的文件名。IMF 和 HLS 文件夹要保留包内引用，请使用跨平台可用的相对路径。AES-128 HLS 的密钥和分片都要随包提供，节点不访问外部密钥地址。
- 主站在收完结果后清理远端副本。丢失联系的任务在停止活动后约 15 分钟清理，节点重启也会回收带有节点标记的临时目录。移除节点前先切换默认值并完成待处理任务。节点只负责计算，若要把成片也放在该机器，可将专用共享目录挂载到主站，再用 `VIDEO_NAS_ROOT` 选择存储位置。
