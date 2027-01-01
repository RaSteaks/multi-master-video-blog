const fs = require("node:fs");
const path = require("node:path");
const { spawn, execFile } = require("node:child_process");
const { promisify } = require("node:util");
const { setTimeout: delay } = require("node:timers/promises");
const { JOB_ID } = require("../apps/api/src/video-worker-protocol.cjs");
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
        resources: live?.resources, tunnel: live?.tunnel,
        lastContact: live?.lastContact, active: live?.active ?? 0, capacity: live?.capacity, tasks: live?.tasks || [],
        build: live?.build, capabilities: live?.capabilities || lastProbe, origin: live ? origin : null };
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
      // A save-only edit may predate an upload to the still-running node.
      // Same-volume restarts can recover the inbox and remain supported.
      if (live?.storageRoot && path.relative(live.storageRoot, config.VIDEO_WORKER_ROOT) &&
          live.tasks.some(task => task.direct)) {
        throw conflict("当前工作目录仍有未释放的直收任务。请恢复原目录或在主站先完成交付核对。");
      }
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

  async function invite() {
    const result = await workerControl(root, "invite");
    if (!result) throw conflict("请先启动本机托管的视频节点。");
    return { code: result.code, expiresAt: result.expiresAt };
  }

  async function localCredentials(expectedOrigin) {
    const current = await status();
    if (!current.healthy || !current.origin?.startsWith("http://")) {
      throw conflict("请先启动同机回环节点。HTTPS 节点请按证书域名配对。");
    }
    const config = await settings();
    if ((expectedOrigin && expectedOrigin !== current.origin) || current.port !== Number(config.VIDEO_WORKER_PORT || 8061)) {
      throw conflict("节点地址已变更，请先重启节点并刷新。");
    }
    return { name: "本机视频节点 " + current.port, origin: current.origin, token: config.VIDEO_WORKER_TOKEN };
  }

  async function connection(apiHealthUrl, input, request = fetch) {
    // Manager only speaks to its own API. The API owns the live allowlist,
    // outbound TLS connection and registry, including any credential exchange.
    let method, route, body;
    const action = input?.action;
    if (action === "monitor") {
      method = "GET";
      route = "monitor";
    } else if (action === "list") {
      method = "GET";
      route = "connections";
    } else if (action === "local") {
      method = "PUT";
      route = "loopback";
      body = { ...await localCredentials(input.origin), setDefault: input.setDefault === true };
    } else if (action === "connect") {
      method = "PUT";
      route = "connect";
      body = { name: input.name, origin: input.origin, code: input.code, token: input.token, setDefault: input.setDefault === true };
    } else if (action === "default" && (input.id === "local" || JOB_ID.test(input.id))) {
      method = "PUT";
      route = "default";
      body = { id: input.id };
    } else if (action === "check" && JOB_ID.test(input.id)) {
      method = "POST";
      route = input.id + "/check";
      body = { diagnose: true };
    } else if (action === "remove" && JOB_ID.test(input.id)) {
      method = "DELETE";
      route = input.id;
    } else throw conflict("请选择有效的节点操作。");

    const url = new URL("/uploads/video-workers/" + route, apiHealthUrl);
    if (url.protocol !== "http:" || url.hostname !== "127.0.0.1") throw conflict("只允许连接本机 Upload API。");
    const api = await files.open("api");
    const upload = (!api.source.systemd && processEnv.UPLOAD_API_TOKEN) || api.parsed?.values.get("UPLOAD_API_TOKEN");
    if (!upload) throw conflict("无法读取本站上传令牌，请核对 Upload API 配置。");
    let response, result;
    try {
      response = await request(url, {
        method, redirect: "error", signal: AbortSignal.timeout(action === "monitor" ? 1800 : 18000),
        headers: { Authorization: "Bearer " + upload, "Content-Type": "application/json" },
        body: body && JSON.stringify(body)
      });
      result = await response.json();
    } catch {
      throw conflict("未收到本站 Upload API 的有效响应，请检查服务状态并刷新连接列表。");
    }
    if (!response.ok) {
      if (response.status === 401) throw conflict("本站上传令牌与运行中的 Upload API 不一致，请检查配置。");
      if (response.status === 403) throw conflict("此地址尚未生效。请先在主站连接设置中加入允许地址，保存并应用后再配对。");
      if (response.status === 404) throw conflict("未找到节点或接口，请刷新列表并确认主站与节点版本。");
      // The API translates worker failures into public diagnostics. Never
      // include a raw HTTP payload or a submitted credential in the journal.
      if ([400, 409, 422, 502].includes(response.status) && typeof result?.error === "string" &&
          ![upload, body?.token, body?.code].some(secret => secret && result.error.includes(secret))) {
        throw conflict(result.error.slice(0, 250));
      }
      throw conflict("节点操作未确认，请检查 Upload API。HTTP " + response.status);
    }
    if (action === "monitor") {
      if (!Array.isArray(result?.tasks)) throw conflict("请升级主站 API 以查看任务。");
      return { resources: result.resources, tasks: result.tasks };
    }
    if (action === "list") {
      if (!Array.isArray(result?.origins) || !Array.isArray(result.servers)) throw conflict("请先升级本站 Upload API。");
      return { origins: result.origins, defaultId: result.defaultId, primaryBuild: result.primaryBuild,
        servers: result.servers.map(({ id, origin, name, enabled, uploadOrigin }) => ({ id, origin, name, enabled, uploadOrigin })) };
    }
    if (action === "default" && result?.defaultId === input.id) return { message: "已切换默认处理服务器。已排队的任务保持原分配。" };
    if (action === "remove" && result?.servers?.every(server => server.id !== input.id)) return { message: "已移除节点，仍保留允许地址。" };
    if (["connect", "local", "check"].includes(action) && JOB_ID.test(result?.id) && result.capabilities &&
        (action !== "check" || result.id === input.id) && (!body.setDefault || result.defaultId === result.id)) {
      const { active, capacity, maxBytes, vulkan, zscale, aac, latencyMs, direct, build, primaryBuild,
        compatibility, features, protocol, delivery, primaryProbe, ffmpegVersion, ffprobeVersion, hlsTiming } = result.capabilities;
      let message = "已验证并配对节点。" + (body.setDefault ? "新上传默认使用此节点。" : "");
      if (action === "check") message = compatibility === "incompatible" ? "节点不兼容，请核对协议和媒体工具。" : "连接正常。";
      return { message, id: result.id, capabilities: { active, capacity, maxBytes, vulkan, zscale, aac, latencyMs, direct,
        build, primaryBuild, compatibility, features, protocol, delivery, primaryProbe, ffmpegVersion, ffprobeVersion, hlsTiming } };
    }
    throw conflict("未确认节点操作结果，请刷新连接列表后再试。");
  }

  return { service, status, start, stop, assertIdle, probe, setStartup, startupStatus, invite, connection };
}

module.exports = { createWorkerManager };
