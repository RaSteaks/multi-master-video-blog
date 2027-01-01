const crypto = require("node:crypto");
const fsp = require("node:fs/promises");
const path = require("node:path");
const { Readable } = require("node:stream");
const { setTimeout: pause } = require("node:timers/promises");
const { videoWorkerOrigin, videoWorkerOrigins, directUploadOrigins } = require("../../../config/video-workers.cjs");
const { workerJobIssue, workerJobRequirements } = require("../../../shared/video-worker-compatibility.cjs");
const { runningBuild, publicBuild } = require("./video-worker-build.cjs");
const { MESSAGING, remoteDelta, resources, transferMeter } = require("./video-task-events.cjs");
const { retrieveDirect } = require("./video-delivery.cjs");
const { createKeyedQueue } = require("./task-limiter.cjs");
const { PROTOCOL, DELIVERY, supportedFeatures, workerFailure, DIRECT_CHUNK, LEGACY_CHUNK, WORKER_IDLE_MS, JOB_ID, fail, validToken, validRelative,
  batches, streamFiles, receiveFiles, sourceDigests } = require("./video-worker-protocol.cjs");

const temporaryNetworkErrors = new Set(["ECONNREFUSED", "ECONNRESET", "ENETUNREACH", "EHOSTUNREACH",
  "ENOTFOUND", "EAI_AGAIN", "EPIPE", "ETIMEDOUT", "UND_ERR_SOCKET", "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT"]);

async function workerRequest(worker, route, options = {}) {
  const headers = { Authorization: "Bearer " + worker.token };
  if (options.start) headers.Range = "bytes=" + options.start + "-";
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
      401: route === "/v1/pair" ? "配对码无效、已使用或已过期，请在节点重新生成。" : "节点令牌不正确。",
      403: "节点拒绝访问。", 404: "节点接口或任务不存在。",
      410: route === "/v1/jobs" ? "节点已无原中转任务，原片仍在主站。请手动重试远程处理。"
        : "节点交付文件已丢失或不完整，请重试处理以检查并重建交付包。",
      409: "节点任务状态已变化，请刷新进度后重试。", 422: "节点核对原片时发现分块不完整或内容不一致。",
      413: "超过节点的文件大小限制。", 503: "处理服务器正在忙，请稍后再试。", 507: "节点临时磁盘空间不足。"
    }[response.status];
    throw Object.assign(fail(502, reason || `处理服务器返回 HTTP ${response.status}。`),
      { workerStatus: response.status, workerTemporary: [408, 429, 500, 502, 503, 504].includes(response.status) });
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

async function inspectWorker(worker, diagnose, canProbeAudio) {
  const started = performance.now();
  const status = await workerRequest(worker, "/v1/health", { timeout: 7000 });
  const latencyMs = Math.round(performance.now() - started);
  const versions = {
    build: publicBuild(status?.build), primaryBuild: runningBuild,
    protocol: typeof status?.protocol === "string" && /^video-blog\/\d{1,5}$/.test(status.protocol) ? status.protocol : null,
    delivery: typeof status?.delivery === "string" && /^video-blog\/delivery\/\d{1,5}$/.test(status.delivery) ? status.delivery : null
  };
  if (status?.protocol !== PROTOCOL || status.capabilities?.ffmpeg !== true || status.capabilities.ffprobe !== true ||
      !Number.isSafeInteger(status.maxBytes) || status.maxBytes < 1 || !Number.isSafeInteger(status.capacity) ||
      status.capacity < 1 || !Number.isSafeInteger(status.active) || status.active < 0) {
    if (diagnose) return { ...versions, compatibility: "incompatible", direct: false, latencyMs };
    throw workerFailure("protocol");
  }
  const features = supportedFeatures(status.features, status.capabilities);
  const direct = status.delivery === DELIVERY && features.directUpload === true && features.contentVerification === true;
  const hlsTiming = typeof status.capabilities.hlsTiming === "boolean" ? status.capabilities.hlsTiming : null;
  const release = value => typeof value === "string" && /^\d{1,3}\.\d{1,3}(?:\.\d{1,3})?$/.test(value) ? value : null;
  const compatibility = direct && Object.values(features).every(Boolean) && status.capabilities.aac === true &&
    hlsTiming !== false ? "full" : "partial";
  // A primary without FFprobe can still use modern workers. Probe locally
  // only for older nodes that cannot attest to preserving every audio track.
  const primaryProbe = !features.multiAudio && Boolean(await canProbeAudio?.());
  return { ...versions, compatibility, features, direct, primaryProbe, latencyMs,
    ffmpegVersion: release(status.capabilities.ffmpegVersion), ffprobeVersion: release(status.capabilities.ffprobeVersion), hlsTiming,
    directChunkBytes: status.directChunkBytes === DIRECT_CHUNK ? DIRECT_CHUNK : LEGACY_CHUNK,
    aac: typeof status.capabilities.aac === "boolean" ? status.capabilities.aac : null,
    vulkan: typeof status.capabilities.vulkan === "boolean" ? status.capabilities.vulkan : null,
    libplacebo: typeof status.capabilities.libplacebo === "boolean" ? status.capabilities.libplacebo : null,
    zscale: typeof status.capabilities.zscale === "boolean" ? status.capabilities.zscale : null,
    busy: status.active >= status.capacity, maxBytes: status.maxBytes,
    messaging: status.messaging === MESSAGING, resources: resources(status.resources),
    active: status.active, capacity: status.capacity };
}

function createVideoWorkers({ env, root, canProbeAudio, probeAudio }) {
  const allowed = videoWorkerOrigins(env.VIDEO_WORKER_ORIGINS);
  const ingress = directUploadOrigins(env.VIDEO_WORKER_DIRECT_ORIGINS);
  const filename = path.join(root, "processing-servers.json");
  const timeout = Number(env.VIDEO_WORKER_TIMEOUT_MS || 6 * 3600_000);
  const outputLimit = Number(env.VIDEO_WORKER_MAX_OUTPUT_BYTES || 24 * 1024 ** 3);
  if (!Number.isSafeInteger(timeout) || timeout < 1000 || timeout > 2147483647 ||
      !Number.isSafeInteger(outputLimit) || outputLimit <= 0) throw new Error("Invalid video worker limits.");
  let registry = { defaultId: "local", servers: [] };
  const serialize = createKeyedQueue();
  const checkWorker = (worker, diagnose = false) => inspectWorker(worker, diagnose, canProbeAudio);

  function remainingTime(admittedAt) {
    const elapsed = admittedAt === undefined ? 0 : Math.max(0, Date.now() - admittedAt);
    if (elapsed >= timeout) throw fail(504, "本次中转处理已超时，原片已保留。");
    return timeout - elapsed;
  }

  async function preflight(worker, fields, files, generateSdr, probes) {
    if (probes && !probes.has(worker.id)) probes.set(worker.id, checkWorker(worker));
    const status = await (probes?.get(worker.id) || checkWorker(worker));
    if (fields.uploadPath === "direct" && !ingress.has(worker.origin)) throw workerFailure("direct");
    const issue = workerJobIssue(status, fields, files, generateSdr);
    if (issue) throw workerFailure(issue);
    return status;
  }

  async function checkExistingDelivery(worker) {
    // A direct session may already hold the only server-side original or
    // a ready result. Keep delivery/1 recoverable across an upgrade even if
    // the original peer predates feature flags. Never bypass report checks.
    const status = await checkWorker(worker);
    if (status.delivery !== DELIVERY || status.features.directUpload === false || status.features.contentVerification === false) {
      throw workerFailure("resumeDirect");
    }
    return status;
  }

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
      servers: registry.servers.map(worker => ({ id: worker.id, name: worker.name, enabled: allowed.has(worker.origin),
        ...(ingress.has(worker.origin) ? { direct: true } : {}) })),
      configured: allowed.size > 0, automatic: true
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
    if (method === "GET" && action === "connections") {
      // Only the authenticated service endpoint requests origin mappings.
      // Keep the ordinary author picker and public target list unchanged.
      return { defaultId: registry.defaultId, origins: [...allowed], primaryBuild: runningBuild,
        servers: registry.servers.map(({ id, name, origin }) => ({ id, name, origin, enabled: allowed.has(origin),
          uploadOrigin: ingress.get(origin) })) };
    }
    if (method === "POST" && action?.endsWith("/check")) {
      const worker = resolve(action.slice(0, -6));
      if (!worker) throw fail(400, "请选择远程处理服务器。");
      return { id: worker.id, capabilities: await checkWorker(worker, input?.diagnose === true) };
    }
    return serialize("settings", async () => {
      const localPair = method === "PUT" && action === "loopback";
      const connect = method === "PUT" && action === "connect";
      if ((method === "POST" && !action) || localPair || connect) {
        let origin;
        try { origin = videoWorkerOrigin(input?.origin); }
        catch (error) { throw fail(400, error.message); }
        if (!allowed.has(origin)) throw fail(403, "此地址未获准。请先在 Manager 的 API 环境中配置 VIDEO_WORKER_ORIGINS 并重启 API。");
        // A re-pair can only update the credential at the exact same
        // operator-approved origin. Already queued jobs keep their IDs.
        if (localPair && !origin.startsWith("http://")) throw fail(400, "本机配对仅支持回环地址。");
        const previous = (localPair || connect) && registry.servers.find(item => item.origin === origin);
        const name = previous?.name || (typeof input.name === "string" ? input.name.trim() : "");
        if (!name || name.length > 60 || /[\x00-\x1f]/.test(name)) throw fail(400, "请输入 1–60 个字符的节点名称。");
        if (!previous && registry.servers.some(item => item.origin === origin || item.name === name)) throw fail(409, "该名称或服务器地址已添加。");
        let token = input.token;
        if (connect && input.code !== undefined) {
          if (token !== undefined || typeof input.code !== "string" || !/^join_[a-zA-Z0-9_-]{32}$/.test(input.code)) {
            throw fail(400, "请粘贴节点生成的完整配对码。");
          }
          // Check the allowlist, name and potential conflicts before
          // consuming a one-use code. The exchanged token stays on the API.
          const result = await workerRequest({ origin, token: input.code }, "/v1/pair", { method: "POST", timeout: 7000 });
          if (!validToken(result?.token)) throw fail(502, "节点未返回有效的配对凭据，请检查节点版本。");
          token = result.token;
        }
        if (!validToken(token)) throw fail(400, "请填写节点专用令牌（32–256 位字母、数字、下划线或短横线）。");
        const worker = { id: previous?.id || crypto.randomUUID(), name, origin, token };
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

  function directRequest(session, action, json) {
    return workerRequest(resolve(session.fields.processingServerId), "/v1/direct/" + session.direct.id + "/" + action,
      { method: "POST", json, timeout: 10000 });
  }

  const directUploads = {
    async offsets(session) {
      const response = await workerRequest(resolve(session.fields.processingServerId), "/v1/direct/" + session.direct.id,
        { timeout: 3500 });
      const media = session.files.filter(file => file.field !== "cover");
      if (!Array.isArray(response?.offsets) || (response.offsets.length && response.offsets.length !== media.length) ||
          response.offsets.some((offset, i) => !Number.isSafeInteger(offset) || offset < 0 || offset > media[i].size)) {
        throw fail(502, "节点进度记录不完整。");
      }
      return response.offsets;
    },
    async grant(session, page) {
      const worker = resolve(session.fields.processingServerId);
      const uploadOrigin = ingress.get(worker.origin);
      if (!uploadOrigin) throw fail(409, "该节点尚未配置直收地址，请检查主站 Manager。");
      let origin;
      try { origin = videoWorkerOrigin(page); }
      catch { throw fail(400, "请从 HTTPS 或本机回环地址打开上传页面。"); }
      await checkExistingDelivery(worker);
      const fields = session.fields;
      const files = session.files.filter(file => file.field !== "cover").map((file, i) =>
        workerInput({ ...file, originalName: file.name }, i));
      const result = await workerRequest(worker, "/v1/direct/" + session.direct.id, {
        method: "PUT", timeout: 10000, json: { protocol: PROTOCOL, version: DELIVERY, origin, files, chunkBytes: session.chunkBytes,
          sourceKind: fields.sourceKind, masterType: fields.masterType || "sdr", mode: fields.mode || "copy",
          clip: fields.dolbyXmlClipName || "", generateSdr: false }
      });
      if (!JOB_ID.test(result?.ticket) || !JOB_ID.test(result.challenge) || !validToken(result.token) ||
          result.token === worker.token || result.chunkBytes !== session.chunkBytes ||
          !Number.isSafeInteger(result.expiresAt)) throw fail(502, "节点未签发有效的直收许可。");
      return { url: uploadOrigin + "/v1/ingest/" + result.ticket, token: result.token,
        challenge: result.challenge, expiresAt: result.expiresAt };
    },
    async seal(session, roots) {
      const result = await directRequest(session, "seal", { roots });
      if (!result?.sealed) throw fail(502, "节点未确认原片。");
    },
    async release(session) {
      const result = await directRequest(session, "ack", { receipt: session.direct.receipt });
      if (!result?.removed) throw fail(502, "节点未确认交付。");
    },
    async expireEmpty(session) {
      const result = await directRequest(session, "expire", {});
      return result?.removed === true;
    },
    async cancel(session) {
      try {
        const result = await directRequest(session, "cancel", {});
        if (!result?.removed) throw fail(502, "节点未确认取消。");
      } catch (error) {
        // If only the reply was lost, a successful lookup of an absent
        // inbox confirms cancellation. An unreachable worker proves nothing.
        if (!error.workerTemporary || (await directUploads.offsets(session)).length) throw error;
      }
    }
  };

  // Only explicitly automatic relay uploads can move, and only before admission.
  // A failed probe must not block dispatch to the other compatible machines.
  async function candidates(fields, files, probes) {
    const enabled = registry.servers.filter(item => allowed.has(item.origin));
    if (!enabled.length) throw fail(422, "没有可用的处理节点，请选择主服务器或先配置节点。");
    const checks = await Promise.allSettled(enabled.map(worker => preflight(worker, fields, files, undefined, probes)));
    const { needsSdr, paired } = workerJobRequirements(fields, files);
    const packagesAudio = fields.sourceKind !== "hls_package" || needsSdr || paired;
    const available = [];
    let offline = false;
    for (const [i, result] of checks.entries()) {
      if (result.status === "rejected") {
        if (result.reason.workerTemporary) offline = true;
        continue;
      }
      const status = result.value;
      if (status.busy) continue;
      const load = status.active / status.capacity;
      // A relay can publish just the original or probe a legacy single track.
      // Prefer a peer which can deliver the requested versions and all tracks.
      const fallback = (needsSdr && !status.features.hdrToSdr) ||
        (packagesAudio && (!status.features.multiAudio || status.aac === false));
      const sampled = [status.resources.cpu, status.resources.gpu].filter(Number.isFinite);
      // Sort unknown utilization after every measured percentage.
      const utilization = sampled.length ? Math.max(...sampled) : 101;
      available.push({ id: enabled[i].id, fallback, load, utilization, latency: status.latencyMs });
    }
    if (!available.length && !offline && checks.every(r => r.status === "rejected")) {
      throw checks[0].reason;
    }
    return available.sort((a, b) => Number(a.fallback) - Number(b.fallback) ||
      a.load - b.load || a.utilization - b.utilization || a.latency - b.latency);
  }

  return { init, list, manage, resolve, candidates, check: checkWorker, preflight, directUploads,
    async checkWaiting(id, admittedAt) {
      remainingTime(admittedAt);
      return checkWorker(resolve(id));
    },
    async discardRelay(id, relayId) {
      try {
        const result = await workerRequest(resolve(id), "/v1/jobs/" + relayId, { method: "DELETE", timeout: 5000 });
        if (result?.removed !== true) throw fail(502, "节点未确认释放中转任务。");
      } catch (error) {
        if (error.workerStatus !== 404) throw error;
      }
    },
    async process(id, options) {
      if (options.direct) {
        const worker = resolve(id);
        await options.checkpoint("remote_processing");
        const status = await checkExistingDelivery(worker);
        return retrieveDirect({ ...options, events: status.messaging && options.messages ? pollEvents : undefined, inputs: options.files.map(workerInput), timeout, outputLimit,
          request: (route, config) => workerRequest(worker, route, config) });
      }
      await options.checkpoint("sending");
      const worker = resolve(id);
      // A queued job can outlive a deployment. Recheck at dispatch, before
      // reserving a worker or transferring any source bytes. A failed check
      // remains in the retryable pre-publication phase.
      const status = await preflight(worker, options.metadata, options.files, options.generateSdr).catch(error => {
        if (error.workerTemporary) error.workerUnavailable = true;
        if (error.workerIssue === "audioUnknown") throw workerFailure("retryAudio");
        throw error;
      });
      if (!status.features.multiAudio) {
        for (const file of options.files) {
          if (file.field === "masterPackage") continue;
          if (await probeAudio(file.tempPath) > 1) throw workerFailure("multiAudio");
        }
      }
      if (options.messages?.admitted && !status.messaging) throw workerFailure("protocol");
      return processRemoteVideo(worker, { ...options, messages: status.messaging ? options.messages : undefined,
        timeout: remainingTime(options.messages?.admittedAt), outputLimit });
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

async function pollEvents(request, job, messages, signal, previous) {
  const delta = await request(job + "/events?after=" + messages.cursor + "&wait=2000", { signal });
  await messages.accept(remoteDelta(delta, messages.cursor));
  if (delta.state === "processing") return { state: "processing" };
  if (previous && previous.state === delta.state) return previous;
  // Completion payloads can be large. Fetch one authoritative final snapshot.
  return request(job + "/wait", { signal, limit: 24 * 1024 ** 2 });
}

async function runWorkerJob(request, job, signal, wait, messages, started) {
  try { if (!started) await request(job + "/run", { method: "POST" }); }
  catch (error) {
    // The node may already be encoding. Query the existing job instead of
    // repeating the command or discarding work on a lost acknowledgement.
    if (!error.workerTemporary) throw error;
  }
  const interval = wait ? 0 : 1200;
  let lastContact = Date.now(), delay = interval;
  while (true) {
    if (delay) await pause(delay, undefined, { signal });
    try {
      const startedAt = performance.now();
      const cursor = messages?.cursor;
      const progress = messages ? await pollEvents(request, job, messages, signal)
        : await request(wait ? job + "/wait" : job, { limit: 24 * 1024 ** 2 });
      if (messages && progress?.state === "receiving") {
        // A restart kept durable input files but stopped the encoder.
        throw Object.assign(fail(503, "节点正在恢复中转任务。"), { workerResume: true });
      }
      if (progress?.state !== "processing") return progress;
      lastContact = Date.now();
      // A proxy may drop the query string or a peer may ignore /wait.
      // Throttle unchanged replies without delaying genuine stage changes.
      delay = cursor === messages?.cursor ? Math.max(interval, 1000 - (performance.now() - startedAt)) : interval;
    } catch (error) {
      if (!error.workerTemporary || Date.now() - lastContact >= WORKER_IDLE_MS) throw error;
      delay = Math.min(delay ? delay * 2 : 1200, 15000);
    }
  }
}

async function processRemoteVideo(worker, { files, metadata, clip, generateSdr, folder, checkpoint, signal, timeout, outputLimit, messages, reporter }) {
  const deadline = AbortSignal.timeout(timeout);
  const jobSignal = signal ? AbortSignal.any([deadline, signal]) : deadline;
  const request = (route, options) => workerRequest(worker, route, { signal: jobSignal, ...options });
  const created = await request("/v1/jobs", { method: "POST", json: {
    protocol: PROTOCOL, sourceKind: metadata.sourceKind, masterType: metadata.masterType,
    mode: metadata.mode, clip: clip || "", generateSdr,
    files: files.map(workerInput), ...(messages && { messageId: messages.attempt, resumeOnly: messages.admitted })
  } }).catch(error => {
    // The node may already be reserving the only slot for this attempt.
    // Replay the same admission instead of waiting for our own lease to expire.
    if (error.workerTemporary) {
      error.workerUnavailable = true;
      error.admissionUncertain = Boolean(messages);
    }
    throw error;
  });
  if (!JOB_ID.test(created?.id)) throw fail(502, "节点没有返回有效的任务编号。");
  if (messages && created.id !== messages.attempt) throw fail(502, "中转任务编号不匹配。");
  const job = "/v1/jobs/" + created.id;
  const batch = created.batch === true;
  let release = true;
  try {
    // Earlier event-capable workers ignore resumeOnly. A new reservation
    // from such a peer has no receipts. Release it before sending any bytes.
    if (messages?.admitted && !created.received) throw fail(410, "原中转任务已过期，请手动重试处理。");
    if (messages) {
      await messages.admit(created.id);
      // Resumable uploads take ownership only after recording the admission.
      // They release once the primary has its own durable checkpoint.
      if (messages.managedRelease) release = false;
    }
    let first = 0;
    if (messages && created.received) {
      if (!Array.isArray(created.received) || created.received.length !== files.length) throw fail(502, "中转文件回执不完整。");
      // Admission is replayable. Verify the confirmed prefix before skipping
      // its uploads, even if a host was restarted during an earlier batch.
      for (const digest of created.received) {
        if (digest === null) break;
        const file = files[first++];
        if ((await sourceDigests(file.tempPath, file.size, jobSignal)).sha256 !== digest) {
          throw fail(502, "中转任务的原片摘要不一致。");
        }
      }
    }
    const sending = transferMeter(reporter, "sending", files.slice(first).reduce((n, f) => n + f.size, 0));
    for (const part of batches(files, batch, first)) {
      const digests = [];
      const body = streamFiles(part.files, jobSignal, digests, sending);
      const receipt = await request(job + "/inputs/" + part.suffix, { method: "PUT", file: body, size: part.size, timeout });
      const received = part.files.length === 1 ? [receipt?.sha256] : receipt?.sha256;
      if (!Array.isArray(received) || received.length !== part.files.length || digests.length !== received.length ||
          digests.some((digest, i) => digest !== received[i])) throw fail(502, "处理节点收到的源文件与主站不一致。");
    }
    await checkpoint("remote_processing");
    const progress = await runWorkerJob(request, job, jobSignal, created.wait === true,
      messages, messages && ["processing", "ready", "failed"].includes(created.state));
    if (progress?.state !== "ready" || !Array.isArray(progress.result?.outputs)) {
      if (["encoder", "rotation"].includes(progress?.code)) throw workerFailure(progress.code);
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
    const directories = new Set();
    const receiving = transferMeter(reporter, "retrieving", total);
    for (const part of batches(result.outputs, batch)) {
      const destinations = part.files.map(output => ({
        target: path.join(folder, output.group, output.name), size: output.size, sha256: output.sha256
      }));
      for (const file of destinations) {
        const directory = path.dirname(file.target);
        if (directories.has(directory)) continue;
        await fsp.mkdir(directory, { recursive: true });
        directories.add(directory);
      }
      const response = await request(job + "/outputs/" + part.suffix, { binary: true, timeout });
      await receiveFiles(Readable.fromWeb(response.body), destinations, jobSignal, false, receiving);
    }
    return result;
  } catch (error) {
    if (messages && !jobSignal.aborted && (error.workerTemporary || error.workerResume ||
        ["UND_ERR_SOCKET", "ECONNRESET", "ERR_STREAM_PREMATURE_CLOSE", "UND_ERR_BODY_TIMEOUT"].includes(error.cause?.code ?? error.code))) {
      release = false;
      error.workerResume = true;
    }
    throw error;
  } finally {
    // Legacy transfers and failed admission writes have no journal owner.
    if (release) await workerRequest(worker, job, { method: "DELETE", timeout: 5000 })
      .catch(() => console.warn(`[video-worker] Remote cleanup deferred: ${created.id}`));
  }
}

module.exports = { createVideoWorkers };
