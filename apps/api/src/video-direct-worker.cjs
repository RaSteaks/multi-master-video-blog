const crypto = require("node:crypto");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const { pipeline } = require("node:stream/promises");
const { videoWorkerOrigin } = require("../../../config/video-workers.cjs");
const { createKeyedQueue } = require("./task-limiter.cjs");
const { saveJournal, appendChunk } = require("./video-spool.cjs");
const { DELIVERY, DIRECT_CHUNK, JOB_ID, fail, chunkRoot, sourceDigests, validRelative,
  BATCH_LIMIT, streamFiles } = require("./video-worker-protocol.cjs");

// Originals live outside disposable compute directories. Neither the relay
// janitor nor a worker restart may release a direct upload on behalf of Linux.
async function openDirectInbox({ root, mediaRoot, maxBytes, capacity, timeout, now, parseManifest,
  compute, collect, sha256File, readJsonBody, sendJson, canRun }) {
  const records = new Map();
  const reserve = createKeyedQueue();
  const writing = new Set();
  const running = new Map();
  const grants = new Map();
  const inbox = id => path.join(root, id);
  const journal = id => path.join(inbox(id), "session.json");
  const original = (id, index) => path.join(inbox(id), index + ".bin");
  const work = id => path.join(mediaRoot, id);

  await fsp.mkdir(root, { recursive: true, mode: 0o700 });
  for (const entry of await fsp.readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !JOB_ID.test(entry.name)) continue;
    const saved = await fsp.readFile(journal(entry.name), "utf8").catch(error => {
      if (error.code !== "ENOENT") throw error;
    });
    if (!saved) continue;
    const item = JSON.parse(saved);
    if (item.id !== entry.name || item.version !== DELIVERY) throw new Error("Invalid worker inbox journal.");
    // Processing is replayable from immutable originals, ready deliveries
    // are served verbatim. Browser grants intentionally die with the process.
    if (item.state === "processing") item.state = "sealed";
    records.set(item.id, item);
  }

  async function save(record) {
    await saveJournal(journal(record.id), record);
    records.set(record.id, record);
  }

  async function exclusive(id, task) {
    if (writing.has(id)) throw fail(409, "Transfer in progress.");
    writing.add(id);
    try { return await task(); }
    finally { writing.delete(id); }
  }

  async function grant(id, body) {
    if (body?.version !== DELIVERY) throw fail(400, "Invalid delivery version.");
    let origin;
    try { origin = videoWorkerOrigin(body.origin); }
    catch { throw fail(400, "Invalid upload page origin."); }
    const input = parseManifest(body, maxBytes);
    const signature = crypto.createHash("sha256").update(JSON.stringify(input)).digest("hex");
    const existing = records.get(id);
    if (existing && (existing.signature !== signature || !["receiving", "sealed"].includes(existing.state))) {
      throw fail(409, "A different job owns this reservation.");
    }
    if (!existing) await reserve("inbox", async () => {
      // Different job IDs share one disk and one input budget. Publish
      // this reservation before the next admission reads the totals.
      const disk = await fsp.statfs(root);
      const pending = [...records.values()].reduce((sum, r) => sum + r.files.reduce(
        (n, file) => n + file.size - file.offset, 0), 0);
      if (records.size >= 32 || pending + input.bytes > capacity * maxBytes ||
          disk.bavail * disk.bsize < pending + input.bytes * 2 + 64 * 1024 ** 2) throw fail(507, "Inbox full.");
      await fsp.mkdir(inbox(id), { mode: 0o700 });
      try {
        await save({ version: DELIVERY, id, signature, fields: input.fields, created: now(),
          state: "receiving", files: input.files.map(file => ({ ...file, offset: 0, chunks: [] })) });
      } catch (error) {
        await fsp.rm(inbox(id), { recursive: true, force: true });
        throw error;
      }
    });
    const ticket = crypto.randomUUID();
    const challenge = crypto.randomUUID();
    const token = crypto.randomBytes(32).toString("base64url");
    const expiresAt = now() + 10 * 60_000;
    for (const [key, value] of grants) if (value.id === id || value.expiresAt <= now()) grants.delete(key);
    grants.set(ticket, { id, origin, token, challenge, expiresAt });
    return { ticket, token, challenge, expiresAt, chunkBytes: DIRECT_CHUNK };
  }

  async function ingest(req, res) {
    const match = /^\/v1\/ingest\/([a-f0-9-]+)\/(\d+)$/.exec(req.url);
    const permit = match && grants.get(match[1]);
    if (!permit || req.headers.origin !== permit.origin) return sendJson(res, 403, { error: "Upload grant required." });
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Origin", permit.origin);
    if (req.method === "OPTIONS") {
      res.setHeader("Access-Control-Allow-Methods", "GET, PATCH");
      res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type, Upload-Offset, Upload-Checksum");
      res.setHeader("Access-Control-Max-Age", "300");
      return res.writeHead(204).end();
    }
    const supplied = Buffer.from(req.headers.authorization || "");
    const expected = Buffer.from("Bearer " + permit.token);
    if (permit.expiresAt <= now() || supplied.length !== expected.length || !crypto.timingSafeEqual(supplied, expected)) {
      return sendJson(res, 401, { error: "Upload grant expired." });
    }
    const index = Number(match[2]);
    const record = records.get(permit.id), file = record?.files[index];
    if (!file || !["receiving", "sealed"].includes(record.state)) throw fail(409, "Upload closed.");
    if (req.method === "GET") return sendJson(res, 200, { challenge: permit.challenge,
      offset: file.offset, chunks: file.chunks, chunkBytes: DIRECT_CHUNK });
    if (req.method !== "PATCH" || record.state !== "receiving") throw fail(405, "Chunk upload only.");
    return exclusive(record.id, async () => {
      const next = record.files.slice();
      next[index] = await appendChunk(original(record.id, index), file, req, DIRECT_CHUNK);
      await save({ ...record, files: next });
      sendJson(res, 200, { offset: next[index].offset });
    });
  }

  async function discardWork(id) {
    const dir = work(id);
    const owner = await fsp.readFile(path.join(dir, ".direct-work"), "utf8").catch(error => {
      if (error.code !== "ENOENT") throw error;
    });
    if (owner === id) await fsp.rm(dir, { recursive: true, force: true, maxRetries: 3 });
  }

  async function intact(record, signal) {
    // A pre-upgrade delivery may have valid bytes but no per-track clock
    // evidence. A manual retry must be able to regenerate its report too.
    for (const part of [record.delivery.primary, record.delivery.secondary]) {
      if (part && !part.verification?.content?.audio?.every(track => Number.isFinite(track.maxSkew))) return false;
    }
    for (const [i, output] of record.delivery.outputs.entries()) {
      const name = record.paths[i];
      if (!validRelative(name)) return false;
      const filename = path.join(work(record.id), name);
      try {
        const stat = await fsp.lstat(filename);
        if (!stat.isFile() || stat.size !== output.size || await sha256File(filename, signal) !== output.sha256) return false;
      } catch (error) {
        if (error.code === "ENOENT") return false;
        throw error;
      }
    }
    return true;
  }

  async function execute(previous, attempt, generateSdr) {
    const record = { ...previous, attempt, generateSdr, code: undefined, paths: undefined, delivery: undefined };
    const { id } = record;
    const signal = AbortSignal.timeout(timeout);
    const job = { id, folder: work(id), fields: record.fields, generateSdr: record.generateSdr,
      files: [], paths: [], direct: true, controller: { signal } };
    try {
      // A new manual attempt can repair a broken cached delivery. A
      // network reconnect uses the same attempt and never comes here.
      if (previous.state === "ready" && previous.generateSdr === generateSdr && await intact(previous, signal)) {
        await save({ ...previous, attempt });
        return;
      }
      await save({ ...record, state: "processing" });
      await discardWork(id);
      await fsp.mkdir(job.folder, { mode: 0o700 });
      await fsp.writeFile(path.join(job.folder, ".direct-work"), id, { flag: "wx", mode: 0o600 });
      const sources = [];
      for (const [index, file] of record.files.entries()) {
        const source = original(id, index);
        const hashes = await sourceDigests(source, file.size, signal);
        if (hashes.chunkRoot !== record.roots[index]) throw fail(422, "Source verification failed.");
        sources.push({ field: file.field, name: file.originalName, size: file.size, ...hashes });
        // The existing encoder moves files into its private media tree.
        // Copy-on-write isolates that scratch copy from the only original.
        const tempPath = path.join(job.folder, "input-" + index);
        await fsp.copyFile(source, tempPath, fs.constants.COPYFILE_FICLONE);
        job.files.push({ field: file.field, size: file.size, originalName: file.originalName, tempPath });
      }
      const prepared = await compute(job, signal);
      if (prepared.secondary?.failed) throw fail(422, "Incomplete secondary rendition.");
      const result = await collect(job, prepared);
      const paths = job.paths.map(file => path.relative(job.folder, file.tempPath).split(path.sep).join("/"));
      const delivery = { ...result, version: DELIVERY, id, receipt: crypto.randomUUID(), sources };
      // Persist the exact manifest and the numbered file map before exposing
      // readiness. No browser or primary supplies a path to read from disk.
      await save({ ...record, state: "ready", delivery, paths });
    } catch (error) {
      console.error("[worker] Direct processing failed", id, String(error.message).slice(0, 600));
      const failed = { ...record, state: "failed", code: error.workerIssue || (error.statusCode === 422 ? "verification" : "processing") };
      try { await save(failed); }
      catch (writeError) {
        // If even the failure journal cannot be saved, end the live wait.
        // On reboot an older processing journal recovers from sealed inputs.
        records.set(id, { ...failed, code: "journal" });
        throw writeError;
      }
    } finally { running.delete(id); }
  }

  function progress(record) {
    if (running.has(record.id)) return { state: "processing" };
    if (record.state === "processing") return { state: "failed", code: "journal" };
    return { state: record.state, result: record.delivery, code: record.code };
  }

  async function sendFiles(record, req, res, index, count) {
    const sources = record.delivery.sources;
    const outputs = record.delivery.outputs;
    if (!Number.isSafeInteger(index) || count < 1 || count > BATCH_LIMIT ||
        index + count > sources.length + outputs.length) throw fail(400, "Invalid file range.");
    const files = Array.from({ length: count }, (_, i) => {
      const n = index + i;
      if (n < sources.length) return { tempPath: original(record.id, n), size: sources[n].size };
      const name = record.paths[n - sources.length];
      if (!validRelative(name)) throw fail(422, "Invalid saved path.");
      return { tempPath: path.join(work(record.id), name), size: outputs[n - sources.length].size };
    });
    const size = files.reduce((sum, file) => sum + file.size, 0);
    // A missing segment after restart is a bad cache, not a transient
    // socket reset. Fail before committing a successful HTTP response.
    for (const file of files) {
      const stat = await fsp.lstat(file.tempPath).catch(error => {
        if (error.code !== "ENOENT") throw error;
      });
      if (!stat?.isFile() || stat.size !== file.size) throw fail(410, "Delivery file missing or truncated.");
    }
    const headers = { "Content-Type": "application/octet-stream", "Content-Length": size, "Accept-Ranges": "bytes" };
    if (req.headers.range) {
      const start = Number(/^bytes=(\d+)-$/.exec(req.headers.range)?.[1]);
      if (count !== 1 || !Number.isSafeInteger(start) || start >= size) throw fail(416, "Invalid byte range.");
      res.writeHead(206, { ...headers, "Content-Length": size - start, "Content-Range": "bytes " + start + "-" + (size - 1) + "/" + size });
      await pipeline(fs.createReadStream(files[0].tempPath, { start }), res);
      return;
    }
    res.writeHead(200, headers);
    await pipeline(streamFiles(files, AbortSignal.timeout(timeout)), res);
  }

  async function handle(req, res) {
    const match = /^\/v1\/direct\/([a-f0-9-]+)(?:\/(seal|run|wait|ack|cancel|expire|files)(?:\/(\d+)(?:\/(\d+))?)?)?$/.exec(req.url);
    if (!match || !JOB_ID.test(match[1])) throw fail(404, "Invalid direct job.");
    const [, id, action] = match;
    if (req.method === "GET" && !action) {
      const record = records.get(id);
      return sendJson(res, 200, { offsets: record?.files.map(file => file.offset) ?? [] });
    }
    if (req.method === "GET" && action === "wait") {
      const pending = running.get(id);
      if (pending) await new Promise(resolve => {
        const finish = () => { clearTimeout(timer); pending.delete(finish); res.off("close", finish); resolve(); };
        const timer = setTimeout(finish, 10000);
        pending.add(finish);
        res.once("close", finish);
      });
      if (res.destroyed) return;
      const current = records.get(id);
      if (!current) throw fail(404, "Unknown direct job.");
      return sendJson(res, 200, progress(current));
    }
    const body = ["PUT", "POST"].includes(req.method) ? await readJsonBody(req, 1024 ** 2) : null;
    return exclusive(id, async () => {
      const record = records.get(id);
      if (!action && req.method === "PUT") return sendJson(res, 200, await grant(id, body));
      if (req.method === "POST" && ["cancel", "ack", "expire"].includes(action)) {
        if (running.has(id)) throw fail(409, "Worker job is running.");
        if (record) {
          if (action === "ack" && (!record.delivery || record.delivery.receipt !== body.receipt)) throw fail(409, "Delivery receipt mismatch.");
          // Only the node can tell whether a supposedly abandoned reservation
          // has accepted bytes. Serialize this decision with grants and PATCH.
          if (action === "expire" && (record.state !== "receiving" || record.files.some(file => file.offset) ||
              [...grants.values()].some(permit => permit.id === id && permit.expiresAt > now()))) {
            return sendJson(res, 200, { removed: false });
          }
          await discardWork(id);
          await fsp.rm(inbox(id), { recursive: true, force: true, maxRetries: 3 });
          records.delete(id);
          for (const [key, permit] of grants) if (permit.id === id) grants.delete(key);
        }
        return sendJson(res, 200, { removed: true });
      }
      if (!record) throw fail(404, "Unknown direct job.");
      if (action === "seal" && req.method === "POST") {
        if (!["receiving", "sealed"].includes(record.state) || !Array.isArray(body.roots) ||
            body.roots.length !== record.files.length || record.files.some((file, i) =>
              file.offset !== file.size || chunkRoot(file.chunks) !== body.roots[i])) throw fail(422, "Input receipts do not match.");
        await save({ ...record, roots: body.roots, state: "sealed" });
        return sendJson(res, 200, { sealed: true });
      }
      if (action === "run" && req.method === "POST") {
        if (!JOB_ID.test(body.attempt) || typeof body.generateSdr !== "boolean" || record.state === "receiving") {
          throw fail(409, "Missing sealed sources.");
        }
        if (running.has(id)) return sendJson(res, 202, { state: "processing" });
        if (["ready", "failed"].includes(record.state) && body.attempt === record.attempt) {
          return sendJson(res, 200, progress(record));
        }
        if (!canRun()) throw fail(503, "Worker busy.");
        const waiters = new Set();
        running.set(id, waiters);
        void execute(record, body.attempt, body.generateSdr)
          .catch(error => console.error("[worker] Could not persist direct task:", error.message))
          .finally(() => { for (const wake of waiters) wake(); });
        return sendJson(res, 202, { state: "processing" });
      }
      if (action === "files" && req.method === "GET" && record.state === "ready" && !running.has(id)) {
        return sendFiles(record, req, res, Number(match[3]), Number(match[4] ?? 1));
      }
      throw fail(400, "Invalid direct operation.");
    });
  }

  return { ingest, handle, active: () => running.size, busy: () => running.size > 0 || writing.size > 0,
    tasks: () => [...records.values()].map(({ id, state, created }) => ({ id, state, created, direct: true })) };
}

module.exports = { openDirectInbox };
