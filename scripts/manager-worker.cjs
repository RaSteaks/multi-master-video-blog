const fs = require("node:fs");
const path = require("node:path");
const { spawn, execFile } = require("node:child_process");
const { promisify } = require("node:util");
const { setTimeout: delay } = require("node:timers/promises");
const { workerControl } = require("../apps/api/src/video-worker-control.cjs");
const { catalog, validate } = require("./manager-env-schema.cjs");
const { windowsStartup } = require("./manager-startup.cjs");
const { conflict } = require("./manager-env-store.cjs");

const unitName = "video-blog-worker.service";
const run = promisify(execFile);
const name = "Video Worker";

function createWorkerManager({ root, platform, files, processEnv, readUnit, waitMs, execute = run, launch = spawn }) {
  const systemd = platform === "linux";
  const entry = path.join(root, "apps/api/src/server.cjs");
  const logs = path.join(root, "logs");
  const service = { id: "worker", name, category: "Media", kind: systemd ? "systemd" : "process",
    serviceName: unitName, logName: "worker", port: 8061 };
  let lastProbe, startupCache;

  async function settings() {
    const current = await files.open("worker");
    if (!current.parsed || current.source.blocked) throw conflict(current.source.blocked || "请先配置 Video Worker。");
    const values = new Map(current.parsed.values);
    if (!current.source.systemd) {
      for (const field of catalog.worker) if (Object.hasOwn(processEnv, field.key)) values.set(field.key, processEnv[field.key]);
    }
    validate("worker", values, catalog.worker.map(field => field.key));
    return Object.fromEntries(values);
  }

  // Only operating system, driver and worker settings are useful to media
  // tools. Do not inherit this Manager's credentials, CMS or storage secrets.
  function childEnv() {
    return Object.fromEntries(Object.entries(processEnv).filter(([key]) =>
      /^(PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|SYSTEMDRIVE|PROGRAMDATA|PROGRAMFILES(?:\(X86\))?|USERPROFILE|LOCALAPPDATA|APPDATA|HOME|TEMP|TMP|TMPDIR|LANG|LC_ALL|LD_LIBRARY_PATH|DYLD_FALLBACK_LIBRARY_PATH|VK_\w+|CUDA_\w+|XDG_\w+)$/i.test(key)
      || catalog.worker.some(field => field.key === key)));
  }

  async function workerUnit() {
    const unit = await readUnit(unitName, "LoadState,ActiveState,UnitFileState,User,WorkingDirectory,ExecStart");
    if (unit.LoadState !== "loaded" || !unit.User || ["root", "0"].includes(unit.User)
      || !unit.WorkingDirectory || fs.realpathSync(unit.WorkingDirectory) !== fs.realpathSync(root)
      || !unit.ExecStart?.includes("--video-worker --managed")) {
      throw conflict("请先为当前仓库安装 video-blog-worker.service.example 并重新加载 systemd。");
    }
    return unit;
  }

  async function startup(action = "status") {
    if (systemd) {
      let unit = await workerUnit();
      if (action !== "status") {
        await execute("/usr/bin/sudo", ["-n", "/usr/bin/systemctl", action, unitName], { timeout: 20000 });
        unit = await workerUnit();
      }
      return { enabled: unit.UnitFileState === "enabled", kind: "systemd" };
    }
    if (platform !== "win32") return { enabled: null, error: "仅 Windows 任务计划程序或 Linux systemd 支持开机自启。" };
    return windowsStartup(root, "worker", action, execute);
  }

  async function startupStatus(refresh = false) {
    if (!refresh && startupCache && startupCache.until > Date.now()) return startupCache.result;
    const result = startup().catch(error => ({ enabled: null, error: error.message }));
    startupCache = { until: Date.now() + 30000, result };
    return result;
  }

  async function setStartup(enabled) {
    if (enabled) await settings();
    startupCache = undefined;
    const result = await startup(enabled ? "enable" : "disable");
    if (result.enabled !== enabled) throw conflict("系统未确认自启设置，请刷新后核对。");
    return { message: enabled ? "已开启 Video Worker 开机自启。" : "已关闭 Video Worker 开机自启。" };
  }

  async function status() {
    const startup = await startupStatus();
    try {
      const live = await workerControl(root);
      const unit = systemd ? await workerUnit() : null;
      const running = Boolean(live || (unit && ["active", "activating"].includes(unit.ActiveState)));
      const port = live?.port || service.port;
      const host = live?.host || "127.0.0.1";
      const origin = (live?.tls ? "https://" : "http://") + (host.includes(":") ? "[" + host + "]" : host) + ":" + port;
      return { ...service, running, healthy: Boolean(live?.ready), pids: live ? [live.pid] : [],
        port, healthUrl: live ? origin + "/v1/health" : "等待启动", unitState: unit?.ActiveState,
        error: !live && running ? "未收到节点就绪信号，请检查日志。" : null, startup,
        active: live?.active ?? 0, capacity: live?.capacity, tasks: live?.tasks || [],
        capabilities: live?.capabilities || lastProbe, origin: live ? origin : null };
    } catch (error) {
      return { ...service, running: false, healthy: false, unitState: "unknown", error: error.message, startup, capabilities: lastProbe };
    }
  }

  async function probe() {
    const live = await workerControl(root);
    if (live) {
      // A running service knows the actual service account and its GPU drivers.
      lastProbe = await workerControl(root, "probe");
    } else {
      const config = await settings();
      const env = childEnv();
      delete env.VIDEO_WORKER_TOKEN;
      env.FFMPEG_PATH = config.FFMPEG_PATH;
      env.FFPROBE_PATH = config.FFPROBE_PATH;
      try {
        const { stdout } = await execute(process.execPath, [entry, "--video-worker-probe"],
          { cwd: root, env, windowsHide: true, timeout: 35000 });
        lastProbe = JSON.parse(stdout);
      } catch { throw conflict("节点检测失败，请检查 Node.js、API 依赖和 FFmpeg 路径。"); }
    }
    if (!lastProbe?.ffmpeg || !lastProbe.ffprobe) throw conflict("FFmpeg 或 FFprobe 不可用，请核对可执行文件路径。");
    const gpu = lastProbe.software ? "软件 Vulkan" : lastProbe.device || "设备名称未知";
    return { message: lastProbe.vulkan ? "Vulkan + libplacebo 测试通过 · " + gpu
      : "FFmpeg 和 FFprobe 可用，Vulkan + libplacebo 测试未通过，请检查驱动和滤镜。" };
  }

  async function assertIdle({ restarting = false } = {}) {
    const live = await workerControl(root);
    if (live?.active) throw conflict("Video Worker 仍有未完成的任务，请等待回传结束。");
    // Missing media tools should be caught while the website still serves
    // requests. A stopped worker can be configured without touching the site.
    if (restarting) {
      const config = await settings();
      for (const key of ["FFMPEG_PATH", "FFPROBE_PATH", "VIDEO_WORKER_TLS_KEY", "VIDEO_WORKER_TLS_CERT"]) {
        if (!config[key]) continue;
        try { await fs.promises.access(config[key], key.startsWith("FF") ? fs.constants.X_OK : fs.constants.R_OK); }
        catch { throw conflict("请先检查节点配置和 " + key + " 的文件权限。"); }
      }
    }
    return live;
  }

  async function stop() {
    const live = await assertIdle();
    if (systemd) {
      const unit = await workerUnit();
      if (unit.ActiveState === "active" && !live) throw conflict("无法确认正在运行的节点状态，未停止服务。");
    }
    if (live) await workerControl(root, "stop");
    const deadline = Date.now() + waitMs;
    while (await workerControl(root)) {
      if (Date.now() > deadline) throw conflict("Video Worker 未完成关闭，请检查日志。");
      await delay(200);
    }
    if (systemd) await execute("/usr/bin/sudo", ["-n", "/usr/bin/systemctl", "stop", unitName], { timeout: waitMs });
    lastProbe = undefined;
    return { message: live ? "Video Worker 已停止。" : "Video Worker 已经停止。" };
  }

  async function start() {
    const active = await workerControl(root);
    if (active?.ready) return { message: "Video Worker 正在运行。" };
    await settings();
    let child;
    if (systemd) {
      await workerUnit();
      await execute("/usr/bin/sudo", ["-n", "/usr/bin/systemctl", "start", unitName], { timeout: waitMs });
    } else if (!active) {
      fs.mkdirSync(logs, { recursive: true });
      const out = fs.openSync(path.join(logs, "worker.out.log"), "a", 0o600);
      const err = fs.openSync(path.join(logs, "worker.err.log"), "a", 0o600);
      try {
        child = launch(process.execPath, [entry, "--video-worker", "--managed", "--worker-config"],
          { cwd: root, detached: true, windowsHide: true, env: childEnv(), stdio: ["ignore", out, err] });
        await new Promise((resolve, reject) => { child.once("spawn", resolve); child.once("error", reject); });
        child.unref();
      } finally { fs.closeSync(out); fs.closeSync(err); }
    }
    const deadline = Date.now() + waitMs;
    do {
      const live = await workerControl(root);
      if (live?.ready && (!child || child.pid === live.pid)) {
        return { message: "Video Worker 已就绪，端口 " + live.port + "。" };
      }
      if (child && (child.exitCode !== null || child.signalCode)) break;
      await delay(250);
    } while (Date.now() < deadline);
    throw conflict("Video Worker 启动未通过检查，请查看节点日志与端口配置。");
  }

  async function pair(apiHealthUrl, request = fetch) {
    const current = await status();
    if (!current.healthy || !current.origin?.startsWith("http://")) {
      throw conflict("请先启动同机回环节点。HTTPS 节点请在上传页按证书域名配对。");
    }
    const config = await settings();
    if (current.port !== Number(config.VIDEO_WORKER_PORT || 8061)) throw conflict("端口已更改，请先重启节点。");
    const api = await files.open("api");
    const upload = (!api.source.systemd && processEnv.UPLOAD_API_TOKEN) || api.parsed?.values.get("UPLOAD_API_TOKEN");
    if (!upload) throw conflict("无法读取本站上传令牌，请核对 Upload API 配置。");
    // Both addresses come from server-owned state. No browser-supplied host,
    // redirect or response body can receive either saved credential.
    const url = new URL("/uploads/video-workers/loopback", apiHealthUrl);
    if (url.protocol !== "http:" || url.hostname !== "127.0.0.1") throw conflict("只允许连接本机 Upload API。");
    const response = await request(url, {
      method: "PUT", redirect: "error", signal: AbortSignal.timeout(12000),
      headers: { Authorization: "Bearer " + upload, "Content-Type": "application/json" },
      body: JSON.stringify({ name: "本机视频节点 " + current.port, origin: current.origin,
        token: config.VIDEO_WORKER_TOKEN, setDefault: true })
    }).catch(() => { throw conflict("无法连接本站 Upload API，请检查服务状态。"); });
    if (response.ok) {
      const result = await response.json();
      if (result?.id && result.defaultId === result.id) return { message: "已配对本机节点并设为默认，新上传的视频将交给它处理。" };
    } else await response.body?.cancel();
    if (response.status === 403) throw conflict("请先点「主站连接设置」加入本机地址并保存应用，再配对。");
    throw conflict("配对未确认，请核对 API 版本、上传令牌和正在运行的节点。HTTP " + response.status);
  }

  return { service, status, start, stop, assertIdle, probe, setStartup, startupStatus, pair };
}

module.exports = { createWorkerManager };
