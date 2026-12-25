const crypto = require("node:crypto");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const http = require("node:http");
const https = require("node:https");
const path = require("node:path");
const { pipeline } = require("node:stream/promises");
const lockfile = require("proper-lockfile");
const { PROTOCOL, WORKER_IDLE_MS, JOB_ID, fail, validToken, validRelative, receiveFile } = require("./video-worker-protocol.cjs");

// This entry point must not inherit API/CMS .env files or start their listeners.
function workerEnvironment(source) {
  if (!source.VIDEO_WORKER_ROOT || !path.isAbsolute(source.VIDEO_WORKER_ROOT)) {
    throw new Error("VIDEO_WORKER_ROOT must be a dedicated absolute directory.");
  }
  if (!validToken(source.VIDEO_WORKER_TOKEN)) throw new Error("Set VIDEO_WORKER_TOKEN to a random 32–256 character base64url token.");
  const env = Object.fromEntries(Object.entries(source).filter(([key]) =>
    /^(?:FFMPEG_PATH|FFPROBE_PATH|FFMPEG_THREADS|VIDEO_(?:SDR_)?PROCESS_TIMEOUT_MS|VIDEO_WORKER_.*)$/.test(key)));
  return { ...env, MEDIA_ROOT: path.join(source.VIDEO_WORKER_ROOT, "jobs"),
    HOST: source.VIDEO_WORKER_HOST || "127.0.0.1", PORT: source.VIDEO_WORKER_PORT || "8061" };
}

function parseManifest(body, maxBytes) {
  if (body?.protocol !== PROTOCOL || !Array.isArray(body.files) || !body.files.length || body.files.length > 500 ||
      !["embedded", "master_package", "hls_package"].includes(body.sourceKind) ||
      !["sdr", "hdr10", "hlg", "dolby_vision", "custom"].includes(body.masterType) ||
      !["copy", "transcode"].includes(body.mode) || typeof body.generateSdr !== "boolean" ||
      typeof body.clip !== "string" || body.clip.length > 1024) throw fail(400, "Invalid video job.");
  let bytes = 0;
  const counts = {};
  const files = body.files.map(item => {
    if (!["video", "sdrVideo", "masterPackage"].includes(item?.field) || !validRelative(item.name) ||
        (item.field !== "masterPackage" && item.name.includes("/")) ||
        !Number.isSafeInteger(item.size) || item.size < 1) throw fail(400, "Invalid video input.");
    bytes += item.size;
    counts[item.field] = (counts[item.field] || 0) + 1;
    return { field: item.field, originalName: item.name, size: item.size };
  });
  const embedded = body.sourceKind === "embedded";
  if (embedded ? (!counts.video || counts.masterPackage || counts.video > 2) : (!counts.masterPackage || counts.video)) {
    throw fail(400, "Invalid video/package combination.");
  }
  if (counts.sdrVideo > 1 || (counts.video === 2 && counts.sdrVideo)) throw fail(400, "Invalid companion.");
  if (bytes > maxBytes) throw fail(413, "Input exceeds the worker limit.");
  return { files, bytes, fields: { sourceKind: body.sourceKind, masterType: body.masterType, mode: body.mode,
    dolbyXmlClipName: body.clip }, generateSdr: body.generateSdr };
}

async function collectOutputs(job, prepared, sha256File, maxBytes) {
  const outputs = [];
  let total = 0;
  async function collect(dir, group, prefix = "") {
    for (const entry of await fsp.readdir(dir, { withFileTypes: true })) {
      const filename = path.join(dir, entry.name);
      const name = prefix + entry.name;
      if (!validRelative(name) || entry.isSymbolicLink()) throw fail(422, "Invalid worker output.");
      if (entry.isDirectory()) {
        await collect(filename, group, name + "/");
        continue;
      }
      // The primary rewrites the verification report with its own media URL and parent ID.
      if (name === "color-verification.json") continue;
      if (!entry.isFile()) throw fail(422, "Invalid worker output.");
      const size = (await fsp.stat(filename)).size;
      total += size;
      if (outputs.length >= 50000 || total > maxBytes) throw fail(413, "Worker output exceeds the configured limit.");
      outputs.push({ group, name, size, sha256: await sha256File(filename) });
      job.paths.push(filename);
    }
  }
  for (const group of ["primary", "secondary"]) {
    const part = prepared[group];
    if (!part?.directory) continue;
    const { directory } = part;
    delete part.directory;
    await collect(directory, group);
  }
  return { ...prepared, outputs };
}

/** The worker only owns disposable media. The primary polls while processing
 * and downloads numbered files. Neither peer accepts paths for remote reads. */
async function startVideoWorker({ env, compute, probe, readJsonBody, sendJson, sha256File, managerRoot }) {
  const root = env.MEDIA_ROOT;
  const tls = Boolean(env.VIDEO_WORKER_TLS_CERT || env.VIDEO_WORKER_TLS_KEY);
  if (!tls && !["127.0.0.1", "::1", "localhost"].includes(env.HOST)) {
    throw new Error("A non-loopback worker requires VIDEO_WORKER_TLS_CERT and VIDEO_WORKER_TLS_KEY.");
  }
  if (tls && !(env.VIDEO_WORKER_TLS_CERT && env.VIDEO_WORKER_TLS_KEY)) {
    throw new Error("Set both VIDEO_WORKER_TLS_CERT and VIDEO_WORKER_TLS_KEY for HTTPS.");
  }
  const serverOptions = tls ? { cert: await fsp.readFile(env.VIDEO_WORKER_TLS_CERT), key: await fsp.readFile(env.VIDEO_WORKER_TLS_KEY) } : {};
  const secret = Buffer.from(env.VIDEO_WORKER_TOKEN);
  const capacity = Number(env.VIDEO_WORKER_CONCURRENCY || 1);
  const maxBytes = Number(env.VIDEO_WORKER_MAX_BYTES || 8 * 1024 ** 3);
  const maxOutput = Number(env.VIDEO_WORKER_MAX_OUTPUT_BYTES || maxBytes * 3);
  const timeout = Number(env.VIDEO_WORKER_TIMEOUT_MS || 6 * 3600_000);
  if (![capacity, maxBytes, maxOutput, timeout].every(value => Number.isSafeInteger(value) && value > 0) ||
      timeout > 2147483647 || capacity > 32) throw new Error("Invalid video worker limits.");
  await fsp.mkdir(root, { recursive: true, mode: 0o700 });
  const unlock = await lockfile.lock(root, { realpath: true, retries: 0, stale: 30000 });
  // Only reap directories we marked ourselves, while exclusively owning this spool.
  for (const name of await fsp.readdir(root)) {
    if (!JOB_ID.test(name)) continue;
    const folder = path.join(root, name);
    const stat = await fsp.lstat(folder);
    if (stat.isDirectory() && fs.existsSync(path.join(folder, ".video-worker"))) {
      await fsp.rm(folder, { recursive: true, force: true });
    }
  }
  let capabilities = await probe();
  if (!capabilities.ffmpeg || !capabilities.ffprobe) throw new Error("Worker requires FFmpeg and FFprobe.");
  const jobs = new Map();
  let closing = false;

  async function dispose(job) {
    job.controller.abort();
    if (job.busy) return;
    jobs.delete(job.id);
    await fsp.rm(job.folder, { recursive: true, force: true, maxRetries: 3 });
  }

  async function execute(job) {
    job.busy = true;
    job.state = "processing";
    try {
      const prepared = await compute(job, job.controller.signal);
      job.result = await collectOutputs(job, prepared, sha256File, maxOutput);
      job.state = "ready";
    } catch (error) {
      // Raw FFmpeg stderr, server paths and credentials stay on the worker.
      console.error(`[worker] ${job.id}: ${error.message.slice(0, 1500)}`);
      job.state = "failed";
      job.code = error.statusCode === 422 && error.verificationErrors?.length ? "verification" : "processing";
    } finally {
      job.busy = false;
      if (job.controller.signal.aborted) await dispose(job);
    }
  }

  const server = (tls ? https : http).createServer({ ...serverOptions, requestTimeout: timeout, headersTimeout: Math.min(60000, timeout) }, async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    const value = req.headers.authorization || "";
    const supplied = Buffer.from(value.startsWith("Bearer ") ? value.slice(7) : "");
    if (supplied.length !== secret.length || !crypto.timingSafeEqual(supplied, secret)) {
      return sendJson(res, 401, { error: "Worker authentication required." });
    }
    try {
      if (req.url === "/v1/health" && req.method === "GET") {
        return sendJson(res, 200, { protocol: PROTOCOL, capabilities, active: jobs.size, capacity, maxBytes });
      }
      if (req.url === "/v1/jobs" && req.method === "POST") {
        const input = parseManifest(await readJsonBody(req, 1024 * 1024), maxBytes);
        const space = await fsp.statfs(root);
        if (space.bavail * space.bsize < input.bytes * 2 + 64 * 1024 ** 2) throw fail(507, "Worker disk is full.");
        if (closing || jobs.size >= capacity) {
          // Distinguish a full worker from a proxy outage. Neither receives
          // input bytes until the primary has a confirmed job ID.
          res.setHeader("X-Video-Worker-State", "busy");
          throw fail(503, "Worker busy.");
        }
        const id = crypto.randomUUID();
        const folder = path.join(root, id);
        const job = { ...input, id, folder, controller: new AbortController(), paths: [],
          state: "receiving", touched: Date.now(), created: Date.now() };
        jobs.set(id, job);
        try {
          await fsp.mkdir(folder, { mode: 0o700 });
          await fsp.writeFile(path.join(folder, ".video-worker"), "", { flag: "wx" });
        } catch (error) { jobs.delete(id); throw error; }
        return sendJson(res, 201, { id });
      }
      const match = /^\/v1\/jobs\/([a-f0-9-]+)(?:\/(run|inputs|outputs)(?:\/(\d+))?)?$/.exec(req.url);
      const job = match && jobs.get(match[1]);
      if (!job) throw fail(404, "Worker job not found.");
      const action = match[2], index = Number(match[3]);
      job.touched = Date.now();
      if (!action && req.method === "DELETE") {
        await dispose(job);
        return sendJson(res, 200, { removed: true });
      }
      if (!action && req.method === "GET") {
        return sendJson(res, 200, { state: job.state, result: job.result, code: job.code });
      }
      if (job.busy) throw fail(409, "Worker job busy.");
      if (action === "run" && !match[3] && req.method === "POST") {
        if (job.state !== "receiving" || job.files.some(file => !file.tempPath)) throw fail(409, "Incomplete worker inputs.");
        void execute(job).catch(error => console.error("[worker] Cleanup:", error.message));
        return sendJson(res, 202, { state: job.state });
      }
      const input = job.files[index];
      if (action === "inputs" && req.method === "PUT" && input && !input.tempPath && job.state === "receiving") {
        if (Number(req.headers["content-length"]) !== input.size) throw fail(400, "Incorrect file size.");
        job.busy = true;
        try {
          const target = path.join(job.folder, "input-" + index);
          const sha256 = await receiveFile(req, target, input.size, job.controller.signal);
          input.tempPath = target;
          job.touched = Date.now();
          return sendJson(res, 200, { sha256 });
        } finally {
          job.busy = false;
          if (job.controller.signal.aborted) await dispose(job);
        }
      }
      if (action === "outputs" && req.method === "GET" && job.state === "ready" && job.paths[index]) {
        res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": job.result.outputs[index].size });
        job.busy = true;
        try { await pipeline(fs.createReadStream(job.paths[index]), res, { signal: job.controller.signal }); }
        finally {
          job.busy = false;
          job.touched = Date.now();
          if (job.controller.signal.aborted) await dispose(job);
        }
        return;
      }
      throw fail(400, "Invalid worker operation.");
    } catch (error) {
      if (res.destroyed || res.headersSent) return;
      sendJson(res, error.statusCode || 500, { error: error.statusCode ? error.message : "Worker operation failed." });
    }
  });
  const clean = setInterval(() => {
    const now = Date.now();
    for (const job of jobs.values()) {
      if (now - job.created > timeout || ((!job.busy || job.state === "processing") && now - job.touched > WORKER_IDLE_MS)) {
        void dispose(job).catch(error => console.error("[worker] Cleanup:", error.message));
      }
    }
  }, 30000);
  clean.unref();
  let closeControl;
  server.on("close", async () => {
    clearInterval(clean);
    try {
      await unlock();
      await closeControl?.();
    } catch (error) { console.error("[worker] Shutdown:", error.message); }
  });
  if (managerRoot) {
    const { openWorkerControl } = require("./video-worker-control.cjs");
    closeControl = await openWorkerControl(managerRoot, {
      status: () => ({ pid: process.pid, ready: server.listening && !closing, active: jobs.size, capacity,
        host: env.HOST, port: Number(env.PORT), tls, capabilities, maxBytes,
        tasks: [...jobs.values()].map(job => ({ id: job.id, state: job.state, created: job.created })) }),
      probe: async () => { capabilities = await probe(); return capabilities; },
      stop: () => {
        // Test and close admission together. A pending manifest must not be
        // accepted in the gap between the dashboard check and shutdown.
        if (jobs.size || !server.listening) return false;
        closing = true;
        server.close();
        return true;
      }
    });
  }
  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(Number(env.PORT), env.HOST, resolve);
    });
  } catch (error) {
    await closeControl?.();
    await unlock();
    throw error;
  }
  console.log(`Video worker listening on ${env.HOST}:${server.address().port}`);
  return server;
}

module.exports = { workerEnvironment, startVideoWorker };
