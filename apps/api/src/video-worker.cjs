const crypto = require("node:crypto");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const http = require("node:http");
const https = require("node:https");
const path = require("node:path");
const { MESSAGING, appendEvent, createTaskFeed } = require("./video-task-events.cjs");
const { lockSpool, saveJournal } = require("./video-spool.cjs");
const { startTunnel, tunnelAddress } = require("./video-worker-tunnel.cjs");
const { openDirectInbox } = require("./video-direct-worker.cjs");
const { runningBuild } = require("./video-worker-build.cjs");
const { PROTOCOL, DELIVERY, DIRECT_CHUNK, WORKER_FEATURES, WORKER_IDLE_MS, JOB_ID, fail, validToken, validRelative,
  BATCH_LIMIT, sendWorkerFiles, receiveFiles } = require("./video-worker-protocol.cjs");

// The worker token never leaves the node during code pairing. Issue a
// separate bearer per primary. Its random identifier and MAC survive a
// restart without another credential store. Rotating the node key revokes all.
function primaryToken(secret, id) {
  const mac = crypto.createHmac("sha256", secret).update("video-blog/primary/" + id).digest("base64url");
  return "vb1_" + id + "_" + mac;
}

function matches(value, expected) {
  const bytes = Buffer.from(value);
  return bytes.length === expected.length && crypto.timingSafeEqual(bytes, expected);
}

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
      outputs.push({ group, name, size, sha256: await sha256File(filename, job.controller.signal) });
      job.paths.push({ tempPath: filename, size });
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

/** Resumable relays are leased. Direct jobs retain their originals in a
 * separate inbox until the primary acknowledges the complete delivery. */
async function startVideoWorker({ env, compute, probe, readJsonBody, sendJson, sha256File, managerRoot, now = Date.now }) {
  const root = env.MEDIA_ROOT;
  const address = tunnelAddress(env);
  let tunnel;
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
  const unlock = await lockSpool(root, "VIDEO_WORKER_ROOT");
  let capabilities, direct;
  const jobs = new Map();
  const feed = createTaskFeed();
  let closing = false;
  let invitation, lastContact;
  const active = () => jobs.size + direct.active();
  // A Manager re-probe can change the available codecs without a restart.
  const processJob = (job, signal) => compute(job, signal, capabilities);
  function attach(input, id, durable) {
    return { ...input, id, durable, folder: path.join(root, id), controller: new AbortController(),
      paths: [], state: "receiving", touched: now(), created: now(), waiters: new Set() };
  }
  async function persist(job, type, state = job.state) {
    const events = type ? appendEvent(job, type, now(), job.code) : job.events;
    if (job.durable) {
      const { id, signature, fields, generateSdr, bytes, created, touched, code, result } = job;
      const files = job.files.map(({ field, originalName, size, sha256 }) => ({ field, originalName, size, sha256 }));
      const paths = job.paths.map(file => path.relative(job.folder, file.tempPath).split(path.sep).join("/"));
      await saveJournal(path.join(job.folder, "relay.json"),
        { id, signature, fields, generateSdr, bytes, state, created, touched, code, result, files, paths, events });
    }
    job.state = state;
    job.events = events;
    if (type) feed.wake(job.id, type);
  }
  try {
    // Legacy jobs are disposable. Negotiated relay jobs keep their inputs
    // outside the encoder's scratch directory until DELETE or lease expiry.
    for (const name of await fsp.readdir(root)) {
      if (!JOB_ID.test(name)) continue;
      const folder = path.join(root, name);
      const stat = await fsp.lstat(folder);
      if (!stat.isDirectory() || !fs.existsSync(path.join(folder, ".video-worker"))) continue;
      const filename = path.join(folder, "relay.json");
      const saved = fs.existsSync(filename) ? JSON.parse(await fsp.readFile(filename, "utf8")) : null;
      if (saved) saved.touched = Math.max(saved.touched, Math.min(now(), (await fsp.stat(path.join(folder, ".video-worker"))).mtimeMs));
      if (!saved || now() - saved.created > timeout || now() - saved.touched > WORKER_IDLE_MS) {
        await fsp.rm(folder, { recursive: true, force: true });
        continue;
      }
      if (saved.id !== name || !saved.paths.every(validRelative)) throw new Error("Invalid worker relay journal.");
      const job = { ...attach({}, name, true), ...saved, restored: true };
      job.paths = saved.paths.map((file, i) => ({ tempPath: path.join(folder, file), size: saved.result.outputs[i].size }));
      for (const [i, file] of job.files.entries()) {
        const input = path.join(folder, "input-" + i);
        if (file.sha256) file.tempPath = input;
        else await fsp.rm(input, { force: true });
      }
      if (job.state === "processing") {
        job.state = "receiving";
        await persist(job, "recovered");
      }
      jobs.set(name, job);
    }
    capabilities = await probe();
    if (!capabilities.ffmpeg || !capabilities.ffprobe) throw new Error("Worker requires FFmpeg and FFprobe.");
    direct = await openDirectInbox({
      root: path.join(env.VIDEO_WORKER_ROOT, "direct"), mediaRoot: root, maxBytes, capacity, timeout, now,
      parseManifest, feed, compute: processJob, sha256File, readJsonBody, sendJson, canRun: () => !closing && active() < capacity,
      collect: (job, prepared) => collectOutputs(job, prepared, sha256File, maxOutput)
    });
  } catch (error) {
    await unlock();
    throw error;
  }

  async function dispose(job) {
    job.controller.abort();
    if (job.busy) return;
    jobs.delete(job.id);
    feed.clear(job.id);
    await fsp.rm(job.folder, { recursive: true, force: true, maxRetries: 3 });
  }

  async function execute(job) {
    job.busy = true;
    job.state = "processing";
    try {
      await persist(job, "processing");
      job.reporter = feed.reporter(job.id, stage => persist(job, stage));
      let input = job;
      if (job.durable) {
        const folder = path.join(job.folder, "work");
        await fsp.rm(folder, { recursive: true, force: true });
        await fsp.mkdir(folder, { mode: 0o700 });
        input = { ...job, folder, files: [] };
        for (const [i, file] of job.files.entries()) {
          const tempPath = path.join(folder, "input-" + i);
          // Remuxing may move or normalize a package member. A hard link
          // could modify the only verified relay copy across a restart.
          await fsp.copyFile(file.tempPath, tempPath, fs.constants.COPYFILE_FICLONE);
          if (job.restored && await sha256File(tempPath, job.controller.signal) !== file.sha256) {
            throw fail(422, "Recovered input failed its digest check.");
          }
          input.files.push({ ...file, tempPath });
        }
      }
      const prepared = await processJob(input, job.controller.signal);
      job.result = await collectOutputs(job, prepared, sha256File, maxOutput);
      job.touched = now();
      await persist(job, "ready", "ready");
    } catch (error) {
      // Raw FFmpeg stderr, server paths and credentials stay on the worker.
      console.error(`[worker] ${job.id}: ${error.message.slice(0, 1500)}`);
      job.paths = [];
      job.result = undefined;
      job.code = error.workerIssue || (error.statusCode === 422 && error.verificationErrors?.length ? "verification" : "processing");
      try { await persist(job, "failed", "failed"); }
      catch (journalError) {
        job.state = "failed";
        job.code = "journal";
        throw journalError;
      }
    } finally {
      feed.clear(job.id);
      job.busy = false;
      for (const wake of job.waiters) wake();
      if (job.controller.signal.aborted) await dispose(job);
    }
  }

  const server = (tls ? https : http).createServer({ ...serverOptions, requestTimeout: timeout, headersTimeout: Math.min(60000, timeout) }, async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    if (req.url.startsWith("/v1/ingest/")) {
      try { return await direct.ingest(req, res); }
      catch (error) {
        if (!res.destroyed && !res.headersSent) sendJson(res, error.statusCode || 500,
          { error: error.statusCode ? error.message : "Worker upload failed." });
        return;
      }
    }
    const value = req.headers.authorization || "";
    const supplied = value.startsWith("Bearer ") ? value.slice(7) : "";
    if (req.url === "/v1/pair" && req.method === "POST") {
      if (!invitation || closing || now() >= invitation.expiresAt || !matches(supplied, Buffer.from(invitation.code))) {
        return sendJson(res, 401, { error: "Invalid or expired pairing code." });
      }
      // Consume synchronously, before any concurrent exchange can succeed.
      invitation = undefined;
      return sendJson(res, 200, { token: primaryToken(secret, crypto.randomUUID()) });
    }
    const id = /^vb1_([a-f0-9-]{36})_[a-zA-Z0-9_-]{43}$/.exec(supplied)?.[1];
    if (!matches(supplied, secret) && !(id && matches(supplied, Buffer.from(primaryToken(secret, id))))) {
      return sendJson(res, 401, { error: "Worker authentication required." });
    }
    lastContact = now();
    try {
      if (req.url === "/v1/health" && req.method === "GET") {
        return sendJson(res, 200, { protocol: PROTOCOL, delivery: DELIVERY, directChunkBytes: DIRECT_CHUNK, build: runningBuild, features: WORKER_FEATURES,
          capabilities, active: active(), capacity, maxBytes, messaging: MESSAGING, resources: feed.sampleHost() });
      }
      if (req.url.startsWith("/v1/direct/")) return await direct.handle(req, res);
      if (req.url === "/v1/jobs" && req.method === "POST") {
        const body = await readJsonBody(req, 1024 * 1024);
        const input = parseManifest(body, maxBytes);
        const durable = body.messageId !== undefined;
        if (durable && (typeof body.messageId !== "string" || !JOB_ID.test(body.messageId))) throw fail(400, "Invalid relay attempt.");
        const id = durable ? body.messageId : crypto.randomUUID();
        const signature = crypto.createHash("sha256").update(JSON.stringify(input)).digest("hex");
        const space = await fsp.statfs(root);
        const existing = jobs.get(id);
        if (existing) {
          if (!existing.durable || existing.signature !== signature) throw fail(409, "Relay manifest changed.");
          if (existing.busy && existing.state !== "processing") throw fail(503, "Relay transfer in progress.");
          existing.touched = now();
          return sendJson(res, 200, { id, batch: true, wait: true, state: existing.state,
            received: existing.files.map(file => file.sha256 || null) });
        }
        // Reconnects must never silently create a second encode once an
        // admission has been confirmed, even after a lease expired on disk.
        if (body.resumeOnly === true) throw fail(410, "Relay reservation no longer exists.");
        if (space.bavail * space.bsize < input.bytes * 2 + 64 * 1024 ** 2) throw fail(507, "Worker disk is full.");
        if (closing || active() >= capacity) {
          // Distinguish a full worker from a proxy outage. Neither receives
          // input bytes until the primary has a confirmed job ID.
          res.setHeader("X-Video-Worker-State", "busy");
          throw fail(503, "Worker busy.");
        }
        const job = attach(input, id, durable);
        const folder = job.folder;
        job.signature = signature;
        job.busy = true;
        jobs.set(id, job);
        try {
          await fsp.mkdir(folder, { mode: 0o700 });
          await fsp.writeFile(path.join(folder, ".video-worker"), "", { flag: "wx" });
          await persist(job, "receiving");
          job.busy = false;
        } catch (error) { jobs.delete(id); throw error; }
        // Negotiate extensions at admission, never by retrying a transfer.
        return sendJson(res, 201, { id, batch: true, wait: true });
      }
      const url = new URL(req.url, "http://localhost");
      const match = /^\/v1\/jobs\/([a-f0-9-]+)(?:\/(run|wait|events|inputs|outputs)(?:\/(\d+)(?:\/(\d+))?)?)?$/.exec(url.pathname);
      const job = match && jobs.get(match[1]);
      if (!job) throw fail(404, "Worker job not found.");
      const action = match[2], index = Number(match[3]);
      job.touched = now();
      if (job.durable && job.touched - (job.renewed || job.created) >= 60000) {
        // A long encode has no stage transitions for minutes. Renew the lease
        // on real contact without rewriting a large delivery manifest.
        job.renewed = job.touched;
        const date = new Date(job.touched);
        await fsp.utimes(path.join(job.folder, ".video-worker"), date, date);
      }
      if (action === "events" && req.method === "GET") {
        const delta = await feed.read(job.id, () => jobs.get(job.id), url.searchParams, res);
        if (!res.destroyed) sendJson(res, 200, delta);
        return;
      }
      if (job.durable && action === "run" && req.method === "POST" && job.state !== "receiving") {
        return sendJson(res, 200, { state: job.state });
      }
      if (!action && req.method === "DELETE") {
        await dispose(job);
        return sendJson(res, 200, { removed: true });
      }
      if ((!action || (action === "wait" && !match[3])) && req.method === "GET") {
        if (action && job.state === "processing") {
          // One bounded wait per status request. Dropping the connection
          // releases the listener, never the encode or its reservation.
          await new Promise(resolve => {
            const timer = setTimeout(wake, 10000);
            function wake() {
              clearTimeout(timer);
              job.waiters.delete(wake);
              res.off("close", wake);
              resolve();
            }
            job.waiters.add(wake);
            res.once("close", wake);
          });
          if (res.destroyed) return;
        }
        return sendJson(res, 200, { state: job.state, result: job.state === "ready" ? job.result : undefined, code: job.code });
      }
      if (job.busy) throw fail(409, "Worker job busy.");
      if (action === "run" && !match[3] && req.method === "POST") {
        if (job.state !== "receiving" || job.files.some(file => !file.tempPath)) throw fail(409, "Incomplete worker inputs.");
        void execute(job).catch(error => console.error("[worker] Cleanup:", error.message));
        return sendJson(res, 202, { state: job.state });
      }
      const count = Number(match[4] ?? 1);
      if (!Number.isSafeInteger(index) || count < 1 || count > BATCH_LIMIT) throw fail(400, "Invalid file range.");
      if (action === "inputs" && req.method === "PUT" && job.state === "receiving") {
        const inputs = job.files.slice(index, index + count);
        if (inputs.length !== count || inputs.some(input => input.tempPath)) throw fail(400, "Invalid worker inputs.");
        const size = inputs.reduce((sum, file) => sum + file.size, 0);
        if (Number(req.headers["content-length"]) !== size) throw fail(400, "Incorrect file size.");
        job.busy = true;
        try {
          const files = inputs.map((file, i) => ({ size: file.size, target: path.join(job.folder, "input-" + (index + i)) }));
          let digests;
          try {
            digests = await receiveFiles(req, files, job.controller.signal, job.durable);
            inputs.forEach((file, i) => { file.tempPath = files[i].target; file.sha256 = digests[i]; });
            job.touched = now();
            await persist(job);
          } catch (error) {
            // An uncommitted input batch cannot satisfy /run or be reported
            // as received when admission is retried on this same process.
            for (const file of inputs) { delete file.tempPath; delete file.sha256; }
            await Promise.all(files.map(file => fsp.rm(file.target, { force: true })));
            throw error;
          }
          return sendJson(res, 200, { sha256: count === 1 ? digests[0] : digests });
        } finally {
          job.busy = false;
          if (job.controller.signal.aborted) await dispose(job);
        }
      }
      if (action === "outputs" && req.method === "GET" && job.state === "ready" && index + count <= job.paths.length) {
        const files = job.paths.slice(index, index + count);
        job.busy = true;
        try {
          const signal = job.controller.signal;
          await sendWorkerFiles(files, req, res, signal);
        }
        finally {
          job.busy = false;
          job.touched = now();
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
    const time = now();
    for (const job of jobs.values()) {
      if (time - job.created > timeout || ((!job.busy || job.state === "processing") && time - job.touched > WORKER_IDLE_MS)) {
        void dispose(job).catch(error => console.error("[worker] Cleanup:", error.message));
      }
    }
  }, 30000);
  clean.unref();
  let closeControl;
  server.on("close", async () => {
    tunnel?.stop();
    clearInterval(clean);
    try {
      await unlock();
      await closeControl?.();
    } catch (error) { console.error("[worker] Shutdown:", error.message); }
  });
  try {
    if (managerRoot) {
      const { openWorkerControl } = require("./video-worker-control.cjs");
      closeControl = await openWorkerControl(managerRoot, {
        status: () => ({ pid: process.pid, ready: server.listening && !closing, active: active(), capacity,
          storageRoot: env.VIDEO_WORKER_ROOT, build: runningBuild,
          host: env.HOST, port: server.address()?.port ?? Number(env.PORT), tls, capabilities, maxBytes, lastContact,
          resources: feed.sampleHost(), tunnel: tunnel?.status,
          tasks: [...jobs.values()].map(job => ({ id: job.id, state: job.state, created: job.created,
            activity: feed.sample(job.id), events: job.events })).concat(direct.tasks()) }),
        invite: () => {
          invitation = { code: "join_" + crypto.randomBytes(24).toString("base64url"), expiresAt: now() + 300000 };
          return invitation;
        },
        probe: async () => { capabilities = await probe(); return capabilities; },
        stop: () => {
          // Test and close admission together. A pending manifest must not be
          // accepted in the gap between the dashboard check and shutdown.
          if (jobs.size || direct.busy() || !server.listening) return false;
          closing = true;
          server.close();
          return true;
        }
      });
    }
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(Number(env.PORT), env.HOST, resolve);
    });
  } catch (error) {
    clearInterval(clean);
    await unlock();
    await closeControl?.();
    throw error;
  }
  if (address) tunnel = startTunnel(address, server.address().port);
  console.log(`Video worker listening on ${env.HOST}:${server.address().port}`);
  return server;
}

module.exports = { workerEnvironment, startVideoWorker };
