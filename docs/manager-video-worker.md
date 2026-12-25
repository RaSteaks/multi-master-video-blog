# 用 Manager 管理主站与视频处理节点

同一份完整仓库支持三种角色。每台机器的 Manager 只管理本机的进程、配置与 Git 工作目录。主站负责接收原片、保存凭据、校验回传文件和发布。节点只计算，处理机离线时已发布的视频仍可播放。

| 顶部角色 | 管理范围 | Windows 更新操作 |
| --- | --- | --- |
| 主服务器 | PostgreSQL、Directus CMS、Upload API、Web | Update API + Web |
| 视频处理节点 | Video Worker | Update Video Worker |
| 主站 + 节点 | 完整博客及独立 Worker，可同时为其他获准主站处理素材 | Update API + Web + Worker |

默认沿用「主服务器」。角色按钮保存到仓库根目录的 `MANAGER_SERVER_ROLE`，值为 `primary`、`worker` 或 `combined`。进程环境中的同名变量优先，此时页面只读。切换只改变管理范围，现有服务保持原状。若希望从运行中的博客改为纯节点，请先停止不再需要的服务。切回主服务器前，先关闭 Worker 自启并停止节点。未完成的代码更新需要先恢复。

## Windows 上已有完整仓库

1. 等待包含节点功能的提交进入服务器跟踪的分支。打开 Manager 的 **Source repository → Check for updates**，核对提交。当前机器仍承载主站时使用 **Pull and update API + Web**。准备专门做计算、尚未启动主站的机器可用 **Pull only**。选择 **Restart Manager after a successful update**，或更新成功后点击 **Restart Manager**，再登录。旧版没有自重启按钮时在仓库根目录执行 `npm.cmd run manager:restart`。
2. 确认已有 Node.js 22.13 或更高的 22.x、API workspace 依赖、显卡驱动以及匹配的 FFmpeg 和 FFprobe。完整仓库可复用已安装的依赖。全新纯节点在首次启动 Manager 前可运行下方安装命令。单独的压缩包适合[不安装 Manager 的独立节点](../deployment/video-worker/README.md)。
3. 保留现有网站，选择 **主站 + 节点**。仅做计算，选择 **视频处理节点**。已由单独的 PowerShell 脚本启动的旧节点需先在原启动位置停机。Manager 仅操作自己托管的实例，不会按 8061 端口强行结束进程。
4. 进入 **Video Worker → 节点配置**。点 **生成令牌**，需要向另一台主站提供令牌时，保存前点击 **显示新令牌**，复制到可信的密码管理器中。不要复用 Manager 密码、上传令牌或其他机器的节点令牌。填写表中路径，按实际硬件调整。点 **预览改动 → 保存并应用**。首次保存会创建 `deployment/video-worker/worker.env`，该文件已被 Git 忽略。
5. 等卡片显示 **Healthy**，点击 **检测 GPU**。可用状态显示设备、Vulkan + libplacebo、zscale、FFmpeg 和 FFprobe。检测会实际处理一帧，软件 Vulkan 会单独标出。可用的 Vulkan 不代表已启用 NVENC。原视频可按原有策略无损封装，编码仍使用原有 libx264 或 libx265。
6. 同机处理按下一节配对。需要服务其他主机时，使用私网 HTTPS 或回环地址配合 SSH 反向隧道。不要公开 Manager、私有工作目录和 logs。

仅当全新纯节点还没有依赖时，在完整仓库根目录运行以下命令。启动 Manager 前先在根目录 `.env` 设置独立的 `MANAGER_AUTH_PASSWORD`。管理地址默认是 `http://127.0.0.1:8070/manager`。

```powershell
npm.cmd install --workspace=@multi-master-video-blog/api --include-workspace-root=false --ignore-scripts --no-save --no-audit --no-fund
npm.cmd run manager:start
```

| 配置 | Windows 示例 | 用途 |
| --- | --- | --- |
| VIDEO_WORKER_ROOT | D:/VideoWorkerData | 新建的专用临时目录，不与原片、主站媒体目录或另一节点共用 |
| FFMPEG_PATH | D:/ffmpeg/bin/ffmpeg.exe | 绝对路径 |
| FFPROBE_PATH | D:/ffmpeg/bin/ffprobe.exe | 与 FFmpeg 同一发行版 |
| VIDEO_WORKER_HOST | 127.0.0.1 | 本机配对或反向代理 |
| VIDEO_WORKER_PORT | 8061 | 避开 API 的 8060 和 Manager 的 8070 |
| VIDEO_WORKER_CONCURRENCY | 1 | 先以单任务验证，避免主站与视频任务争抢资源 |
| FFMPEG_THREADS | 0 | 0 使用默认线程策略，同机高负载时可降低线程数 |

## 让本机主站使用本机节点

**双模式允许两个服务独立运行。** 上传仍按主站保存的默认处理服务器派发。以 Windows 默认回环配置为例：

1. 先启动节点，再点节点卡片上的 **主站连接设置**。Manager 会把正在运行的节点地址 `http://127.0.0.1:8061` 填入 API 的 `VIDEO_WORKER_ORIGINS` 草稿，并保留其他已允许的地址。已经允许且已应用时可跳过保存。
2. 确认没有上传任务，点 **预览改动 → 保存并应用**，等待 API 重启并通过健康检查。**仅保存**需要随后手动重启 API。
3. 回到节点卡片，点击 **配对并设为本站默认** 并确认。Manager 在服务器内部读取节点令牌，仅发送给本机 API。API 验证地址与凭据后才登记。重复配对同一地址会更新令牌并保留原节点编号。更换端口会形成新地址，需要重新允许并配对。
4. 打开 `/upload` 选择一个短片。视频存储目标仍可选主站本地磁盘、NAS 或 OSS，视频处理服务器选择本机视频节点。选择「主服务器（本机）」会走 API 自身的原有处理流程。已上传的任务不会因默认值改变而换节点。Bilibili 外链不参与转码。

同机处理时 API 和 Worker 共享硬件，原片仍经过回环传输并在节点暂存。默认单文件 2 GiB、单任务 8 GiB、主站暂存 20 GiB。大型 IMF 和长片需要同时核对主站限制、节点输入输出上限与两端超时，详见[容量与恢复](../deployment/video-worker/README.md#4-容量格式和恢复)。

### 接入另一台主站

在计算机配置可信的 HTTPS 反向代理，或从处理机主动建立[SSH 反向隧道](../deployment/video-worker/README.md#2-将计算机连到主站)。在远程主站 Manager 的 **Upload API → 处理服务器地址** 或 **Configuration → Upload API** 添加该主站能访问的地址。保存并应用后在主站 `/upload` 点「添加其他服务器地址」，输入节点名称、地址和独立令牌，再测试连接。另一台机器的 127.0.0.1 指向它自己，必须使用对应的隧道端口或 HTTPS 地址。直接绑定非回环接口需配置 `VIDEO_WORKER_TLS_CERT` 和 `VIDEO_WORKER_TLS_KEY`。

## 自启、运行状态和更新

- **Windows 开机自启**。在 **Service Manager → Windows 开机自启** 中单独切换 Manager 和主站任务。节点卡片的 **开启开机自启** 只影响节点。默认不改动系统。每个任务按仓库路径区分。若已有其他开机脚本，请选择一个启动来源，避免重复启动。启用与关闭只影响未来启动，不改变当前进程。移动仓库或替换 Node.js 安装路径前先在旧位置关闭任务。
- 使用当前账户、受限权限和任务计划程序的开机触发器。Windows 要求管理员权限创建开机触发任务。S4U 不保存账户密码，不提供网络凭据或加密文件访问能力。请使用本地磁盘和服务账户可读的工具，并让 PostgreSQL 服务按需自动启动。重启后核对各服务健康状态和设备检测结果。参见 [Microsoft 开机触发器说明](https://learn.microsoft.com/en-us/windows/win32/taskschd/boottrigger) 和 [S4U 登录类型](https://learn.microsoft.com/en-us/windows/win32/taskschd/principal-logontype)。
- **服务操作**。节点卡片可单独 Start、Stop、Restart 和查看日志。活动任务会显示接收、处理、等待回传等阶段。未回传完成时会拒绝停止或重启节点。已上传的任务在节点接单前离线时自动等待，转码中短时断线会继续查询原任务。若任务明确失败，可从上传任务页重试。节点日志位于 `logs/worker.out.log` 和 `logs/worker.err.log`。本地控制文件 `logs/worker-control.json` 含进程专用凭据，不可复制、发布或加入 Git。异常退出后，控制锁约 30 秒到期，Manager 随后会忽略旧记录，无需手动删锁。
- **代码更新**。每台机器分别在本机 Manager 里检查提交。Windows 纯节点可选择 **Pull and update Video Worker**，只安装 API workspace 的依赖并重启 Worker，不接触数据库和 Web。双模式可选择 **Pull and update API + Web + Worker**，先确认节点空闲，再依次停止 Web、API 和节点，执行更新、必要迁移与生产 Web 构建。启动顺序为节点、API、Web。主站更新会短暂停止上传和网站访问。**Pull only** 只更新磁盘代码。若依赖没有变化，在双模式中也可在拉取后单独重启节点。Manager 自身代码有更新时按面板提示重启并重新登录。
- **恢复**。配置应用失败会尝试恢复旧文件和之前运行的服务。Git 更新失败则在 **Source repository** 中检查失败步骤和日志，点 **Retry update**。不要删除更新记录来绕过迁移检查。切回主站时仍需完成此前跳过的 CMS 结构升级。
- **Linux** 使用 [systemd 托管节点](linux-deployment.md#托管视频处理节点)。Manager 可对本仓库的节点单元启停、检测、启用自启和拉取更新。独立安装包、Docker 和外部发布目录需按各自的部署流程升级。
