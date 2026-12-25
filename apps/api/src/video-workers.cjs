const crypto = require("node:crypto");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const { Readable } = require("node:stream");
const { setTimeout: pause } = require("node:timers/promises");
const { videoWorkerOrigin, videoWorkerOrigins } = require("../../../config/video-workers.cjs");
const { createKeyedQueue } = require("./task-limiter.cjs");
const { PROTOCOL, WORKER_IDLE_MS, JOB_ID, fail, validToken, validRelative, receiveFile } = require("./video-worker-protocol.cjs");

const temporaryNetworkErrors = new Set(["ECONNREFUSED", "ECONNRESET", "ENETUNREACH", "EHOSTUNREACH",
  "ENOTFOUND", "EAI_AGAIN", "EPIPE", "ETIMEDOUT", "UND_ERR_SOCKET", "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT"]);

async function workerRequest(worker, route, options = {}) {
  const headers = { Authorization: "Bearer " + worker.token };
  let body;
  if (options.file) {
    body = options.file;
    headers["Content-Length"] = String(options.size);
    headers["Content-Type"] = "application/octet-stream";
  } else if (options.json) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(options.json);
  }
  const deadline = AbortSignal.timeout(options.timeout || 30000);
  const signal = options.signal ? AbortSignal.any([deadline, options.signal]) : deadline;
  function connectionFailure(error) {
    if (options.signal?.aborted) return options.signal.reason;
    const temporary = deadline.aborted || temporaryNetworkErrors.has(error.cause?.code ?? error.code);
    return Object.assign(fail(502, "处理服务器连接失败，请检查节点、网络与 HTTPS 证书。"), { workerTemporary: temporary });
  }
  let response;
  try {
    response = await fetch(worker.origin + route, { method: options.method || "GET", headers, body,
      redirect: "error", signal, ...(options.file ? { duplex: "half" } : {}) });
  } catch (error) {
    throw connectionFailure(error);
  }
  if (!response.ok) {
    await response.body?.cancel();
    if (response.status === 503 && route === "/v1/jobs" && response.headers.get("x-video-worker-state") === "busy") {
      throw Object.assign(fail(503, "处理服务器正在忙，请稍后再试。"), { workerBusy: true });
    }
    const reason = {
      401: "节点令牌不正确。", 403: "节点拒绝访问。", 404: "节点接口或任务不存在。",
      413: "超过节点的文件大小限制。", 503: "处理服务器正在忙，请稍后再试。", 507: "节点临时磁盘空间不足。"
    }[response.status];
    throw Object.assign(fail(502, reason || `处理服务器返回 HTTP ${response.status}。`),
      { workerTemporary: [408, 429, 500, 502, 503, 504].includes(response.status) });
  }
  if (options.binary) return response;
  const chunks = [];
  let length = 0;
  try {
    for await (const chunk of response.body) {
      length += chunk.length;
      if (length > (options.limit || 65536)) throw fail(502, "节点返回的数据过大。");
      chunks.push(chunk);
    }
  } catch (error) {
    if (error.statusCode) throw error;
    throw connectionFailure(error);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { throw fail(502, "节点未返回有效的处理结果。"); }
}

async function checkWorker(worker) {
  const status = await workerRequest(worker, "/v1/health", { timeout: 7000 });
  if (status?.protocol !== PROTOCOL || status.capabilities?.ffmpeg !== true || status.capabilities.ffprobe !== true ||
      !Number.isSafeInteger(status.maxBytes) || status.maxBytes < 1 || !Number.isSafeInteger(status.capacity) ||
      status.capacity < 1 || !Number.isSafeInteger(status.active) || status.active < 0) {
    throw fail(422, "节点协议不匹配或缺少 FFmpeg / FFprobe，请核对主站与节点版本。");
  }
  return { vulkan: status.capabilities.vulkan === true, libplacebo: status.capabilities.libplacebo === true,
    zscale: status.capabilities.zscale === true, busy: status.active >= status.capacity, maxBytes: status.maxBytes };
}

function createVideoWorkers({ env, root }) {
  const allowed = videoWorkerOrigins(env.VIDEO_WORKER_ORIGINS);
  const filename = path.join(root, "processing-servers.json");
  const timeout = Number(env.VIDEO_WORKER_TIMEOUT_MS || 6 * 3600_000);
  const outputLimit = Number(env.VIDEO_WORKER_MAX_OUTPUT_BYTES || 24 * 1024 ** 3);
  if (!Number.isSafeInteger(timeout) || timeout < 1000 || timeout > 2147483647 ||
      !Number.isSafeInteger(outputLimit) || outputLimit <= 0) throw new Error("Invalid video worker limits.");
  let registry = { defaultId: "local", servers: [] };
  const serialize = createKeyedQueue();

  async function init() {
    let data;
    try { data = await fsp.readFile(filename, "utf8"); }
    catch (error) { if (error.code === "ENOENT") return; throw error; }
    let stored;
    try { stored = JSON.parse(data); }
    catch { throw new Error("Invalid processing-servers.json. Restore the private worker registry."); }
    if (!Array.isArray(stored?.servers) || stored.servers.some(item => !JOB_ID.test(item.id) ||
        !validToken(item.token) || typeof item.name !== "string" || videoWorkerOrigin(item.origin) !== item.origin) ||
        (stored.defaultId !== "local" && !stored.servers.some(item => item.id === stored.defaultId))) {
      throw new Error("Invalid private video worker registry.");
    }
    registry = stored;
  }

  // The upload store holds the process lock on this private directory.
  async function commit(next) {
    const temp = filename + "." + crypto.randomUUID();
    try {
      await fsp.writeFile(temp, JSON.stringify(next), { flag: "wx", mode: 0o600, flush: true });
      await fsp.rename(temp, filename);
      registry = next;
    } finally { await fsp.rm(temp, { force: true }); }
  }

  function list() {
    return {
      defaultId: registry.defaultId,
      servers: registry.servers.map(worker => ({ id: worker.id, name: worker.name, enabled: allowed.has(worker.origin) })),
      configured: allowed.size > 0
    };
  }

  function resolve(id = registry.defaultId) {
    if (id === "local") return null;
    const worker = registry.servers.find(item => item.id === id);
    if (!worker || !allowed.has(worker.origin)) throw fail(400, "视频处理服务器未登记或已停用，请重新选择。");
    return worker;
  }

  async function manage(method, action, input, inUse) {
    if (method === "GET" && !action) return { ...list(), origins: [...allowed] };
    if (method === "POST" && action?.endsWith("/check")) {
      const worker = resolve(action.slice(0, -6));
      if (!worker) throw fail(400, "请选择远程处理服务器。");
      return { id: worker.id, capabilities: await checkWorker(worker) };
    }
    return serialize("settings", async () => {
      const localPair = method === "PUT" && action === "loopback";
      if ((method === "POST" && !action) || localPair) {
        let origin;
        try { origin = videoWorkerOrigin(input?.origin); }
        catch (error) { throw fail(400, error.message); }
        if (!allowed.has(origin)) throw fail(403, "此地址未获准。请先在 Manager 的 API 环境中配置 VIDEO_WORKER_ORIGINS 并重启 API。");
        // Manager may re-pair its own local service after a token rotation.
        // This does not relax the operator allowlist or replace a remote ID.
        if (localPair && !origin.startsWith("http://")) throw fail(400, "本机配对仅支持回环地址。");
        if (!validToken(input.token)) throw fail(400, "请填写节点专用令牌（32–256 位字母、数字、下划线或短横线）。");
        const previous = localPair && registry.servers.find(item => item.origin === origin);
        const name = previous?.name || (typeof input.name === "string" ? input.name.trim() : "");
        if (!name || name.length > 60 || /[\x00-\x1f]/.test(name)) throw fail(400, "请输入 1–60 个字符的节点名称。");
        if (!previous && registry.servers.some(item => item.origin === origin || item.name === name)) throw fail(409, "该名称或服务器地址已添加。");
        const worker = { id: previous?.id || crypto.randomUUID(), name, origin, token: input.token };
        const capabilities = await checkWorker(worker);
        const servers = previous ? registry.servers.map(item => item.id === previous.id ? worker : item) : [...registry.servers, worker];
        await commit({ servers, defaultId: input.setDefault === true ? worker.id : registry.defaultId });
        return { ...list(), id: worker.id, capabilities };
      }
      if (method === "PUT" && action?.endsWith("/token")) {
        const current = resolve(action.slice(0, -6));
        if (!current || !validToken(input?.token)) throw fail(400, "请填写有效的节点专用令牌。");
        // Keep the ID and origin pinned for queued tasks. A typo must not replace the working credential.
        const updated = { ...current, token: input.token };
        const capabilities = await checkWorker(updated);
        await commit({ ...registry, servers: registry.servers.map(item => item.id === updated.id ? updated : item) });
        return { ...list(), id: updated.id, capabilities };
      }
      if (method === "PUT" && action === "default" && typeof input?.id === "string") {
        const worker = resolve(input.id);
        if (worker) await checkWorker(worker);
        await commit({ ...registry, defaultId: input.id });
        return list();
      }
      if (method === "DELETE" && JOB_ID.test(action)) {
        if (inUse(action)) throw fail(409, "仍有上传或处理任务在使用该节点。");
        if (registry.defaultId === action) throw fail(409, "请先切换默认处理服务器。");
        await commit({ ...registry, servers: registry.servers.filter(worker => worker.id !== action) });
        return list();
      }
      throw fail(404, "处理服务器接口不存在。");
    });
  }

  return { init, list, manage, resolve, check: checkWorker,
    async process(id, options) {
      await options.checkpoint("sending");
      return processRemoteVideo(resolve(id), { ...options, timeout, outputLimit });
    }
  };
}

function workerInput(file, index) {
  const name = file.originalName.replaceAll("\\", "/");
  const member = file.field === "masterPackage";
  if (validRelative(name) && (member || !name.includes("/"))) return { field: file.field, name, size: file.size };
  // Package references are significant. Loose inputs are identified by index,
  // so their transport name can be independent of the saved name.
  if (member) throw fail(400, "素材包包含处理节点不支持的文件路径。");
  const extension = path.extname(name).replace(/[^a-zA-Z0-9]/g, "").slice(0, 16) || "bin";
  return { field: file.field, name: `input-${index}.${extension}`, size: file.size };
}

async function runWorkerJob(request, job, signal) {
  try { await request(job + "/run", { method: "POST" }); }
  catch (error) {
    // The node may already be encoding. Query the existing job instead of
    // repeating the command or discarding work on a lost acknowledgement.
    if (!error.workerTemporary) throw error;
  }
  let lastContact = Date.now(), delay = 1200;
  while (true) {
    await pause(delay, undefined, { signal });
    try {
      const progress = await request(job, { limit: 24 * 1024 ** 2 });
      if (progress?.state !== "processing") return progress;
      lastContact = Date.now();
      delay = 1200;
    } catch (error) {
      if (!error.workerTemporary || Date.now() - lastContact >= WORKER_IDLE_MS) throw error;
      delay = Math.min(delay * 2, 15000);
    }
  }
}

async function processRemoteVideo(worker, { files, metadata, clip, generateSdr, folder, checkpoint, signal, timeout, outputLimit }) {
  const deadline = AbortSignal.timeout(timeout);
  const jobSignal = signal ? AbortSignal.any([deadline, signal]) : deadline;
  const request = (route, options) => workerRequest(worker, route, { signal: jobSignal, ...options });
  const created = await request("/v1/jobs", { method: "POST", json: {
    protocol: PROTOCOL, sourceKind: metadata.sourceKind, masterType: metadata.masterType,
    mode: metadata.mode, clip: clip || "", generateSdr,
    files: files.map(workerInput)
  } }).catch(error => {
    // A lost admission response can leave an empty reservation. No source
    // can have been sent, so requeue only this stage of a resumable upload.
    if (error.workerTemporary) error.workerUnavailable = true;
    throw error;
  });
  if (!JOB_ID.test(created?.id)) throw fail(502, "节点没有返回有效的任务编号。");
  const job = "/v1/jobs/" + created.id;
  try {
    for (const [index, file] of files.entries()) {
      const hash = crypto.createHash("sha256");
      // Stream each source once. Only the transfer digest crosses back, never another copy of the original.
      async function* body() {
        for await (const chunk of fs.createReadStream(file.tempPath, { signal: jobSignal })) {
          hash.update(chunk);
          yield chunk;
        }
      }
      const receipt = await request(job + "/inputs/" + index, { method: "PUT", file: body(), size: file.size, timeout });
      if (receipt?.sha256 !== hash.digest("hex")) throw fail(502, "处理节点收到的源文件与主站不一致。");
    }
    await checkpoint("remote_processing");
    const progress = await runWorkerJob(request, job, jobSignal);
    if (progress?.state !== "ready" || !Array.isArray(progress.result?.outputs)) {
      const reason = progress?.code === "verification" ? "素材未通过媒体校验，请核对母版类型和色彩信息。" : "节点处理未完成，请检查该服务器上的 FFmpeg 和素材。";
      throw fail(502, `${reason} 任务 ${created.id}`);
    }
    await checkpoint("retrieving");
    const result = progress.result;
    const names = new Set();
    let total = 0;
    for (const output of result.outputs) {
      const group = output?.group;
      if (!["primary", "secondary"].includes(group) || !validRelative(output.name) ||
          !Number.isSafeInteger(output.size) || output.size < 0 || !/^[a-f0-9]{64}$/.test(output.sha256)) {
        throw fail(502, "处理节点返回的文件清单无效。");
      }
      const key = group + "/" + output.name.toLowerCase().normalize("NFC");
      if (names.has(key)) throw fail(502, "处理节点返回了重复文件。");
      names.add(key);
      total += output.size;
      if (total > outputLimit || names.size > 50000) throw fail(413, "处理结果超出主站接收上限。");
    }
    const disk = await fsp.statfs(folder);
    if (disk.bavail * disk.bsize < total + 64 * 1024 ** 2) throw fail(507, "主站磁盘空间不足，无法接收处理结果。");
    for (const [index, output] of result.outputs.entries()) {
      const target = path.join(folder, output.group, output.name);
      await fsp.mkdir(path.dirname(target), { recursive: true });
      const response = await request(job + "/outputs/" + index, { binary: true, timeout });
      const digest = await receiveFile(Readable.fromWeb(response.body), target, output.size, jobSignal);
      if (digest !== output.sha256) throw fail(502, "处理结果校验失败，未发布视频。");
    }
    return result;
  } finally {
    // The worker also expires orphaned jobs if the primary loses power or connectivity.
    await workerRequest(worker, job, { method: "DELETE", timeout: 5000 })
      .catch(() => console.warn(`[video-worker] Remote cleanup deferred: ${created.id}`));
  }
}

module.exports = { createVideoWorkers };
