const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { Readable, PassThrough } = require("node:stream");
const { createVideoUploadStore } = require("../apps/api/src/video-upload-store.cjs");
const hash = bytes => crypto.createHash("sha256").update(bytes).digest("hex");
const bytes = Buffer.from("abcdefghij");
const manifest = (name = "video.mp4") => ({ fields: { sourceKind: "embedded", title: "Fixture" },
  files: [{ field: "video", name, size: bytes.length, type: "video/mp4", fingerprint: hash(bytes) }] });

async function fixture(t, options = {}) {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), "resumable-video-"));
  const config = { root: path.join(temp, "private"), mediaRoot: path.join(temp, "media"),
    maxFileBytes: 100, maxCoverBytes: 50, maxTotalBytes: 200, quotaBytes: 1000,
    chunkBytes: 4, canProcess: () => false, processUpload: async () => ({ status: "ok" }), ...options };
  let store = createVideoUploadStore(config);
  await store.init();
  t.after(async () => { await store.close(); await fs.rm(temp, { recursive: true, force: true }); });
  return { temp, config, get store() { return store; }, async restart() {
    await store.close(); store = createVideoUploadStore(config); await store.init(); return store;
  } };
}
function request(body, offset, checksum = hash(body)) {
  const stream = Readable.from([body]);
  stream.headers = { "upload-offset": String(offset), "upload-checksum": checksum,
    "content-type": "application/octet-stream", "content-length": String(body.length) };
  return stream;
}
async function receive(store, id) {
  for (let offset = 0; offset < bytes.length; offset += 4) {
    await store.append(id, 0, request(bytes.subarray(offset, offset + 4), offset));
  }
}

test("a resumed upload cannot switch its chosen storage target", async t => {
  const upload = await fixture(t);
  const id = crypto.randomUUID();
  const input = manifest();
  input.fields.storageTargetId = "nas";
  await upload.store.create(id, input);
  await upload.restart();
  assert.equal(upload.store.status(id).fields.storageTargetId, "nas");
  input.fields.storageTargetId = "oss";
  await assert.rejects(upload.store.create(id, input), { statusCode: 409 });
});

test("manifest IDs are idempotent, reject rebinding, traversal and credential persistence", async t => {
  const { store } = await fixture(t);
  const id = crypto.randomUUID();
  assert.equal((await store.create(id, manifest())).id, id);
  assert.equal((await store.create(id, manifest())).id, id);
  await assert.rejects(store.create(id, manifest("other.mp4")), { statusCode: 409 });
  await assert.rejects(store.create(crypto.randomUUID(), manifest("../video.mp4")), { statusCode: 400 });
  await assert.rejects(store.create(crypto.randomUUID(), { ...manifest(), fields: { token: "secret" } }), { statusCode: 400 });
  await assert.rejects(store.create(crypto.randomUUID(), { ...manifest(), files: [{ ...manifest().files[0], size: 101 }] }), { statusCode: 400 });
});

test("remote packages reject non-portable references before receiving bytes, without renaming loose files", async t => {
  const { store } = await fixture(t);
  const input = manifest("A|B?.mov");
  input.fields.processingServerId = crypto.randomUUID();
  const loose = await store.create(crypto.randomUUID(), input);
  assert.equal(loose.files[0].name, "A|B?.mov");
  input.fields.sourceKind = "master_package";
  input.files[0].field = "masterPackage";
  input.files[0].name = "archive/part?.mxf";
  await assert.rejects(store.create(crypto.randomUUID(), input), { statusCode: 400 });
  assert.equal(store.snapshot().sessions, 1);
  input.fields.processingServerId = "local";
  assert.equal((await store.create(crypto.randomUUID(), input)).state, "receiving");
});

test("checksums, exact chunk boundaries and duplicate offsets cannot corrupt confirmed bytes", async t => {
  const { store, config } = await fixture(t);
  const id = crypto.randomUUID(); await store.create(id, manifest());
  await assert.rejects(store.append(id, 0, request(bytes.subarray(0, 4), 0, "0".repeat(64))), { statusCode: 422 });
  assert.equal(store.status(id).files[0].offset, 0);
  await assert.rejects(store.append(id, 0, request(bytes.subarray(0, 3), 0)), { statusCode: 400 });
  await store.append(id, 0, request(bytes.subarray(0, 4), 0));
  await assert.rejects(store.append(id, 0, request(bytes.subarray(0, 4), 0)), { statusCode: 409 });
  assert.deepEqual(await fs.readFile(path.join(config.root, id, "0.bin")), bytes.subarray(0, 4));
  assert.deepEqual(store.receipts(id, 0).chunks, [hash(bytes.subarray(0, 4))]);
  await assert.rejects(store.complete(id), { statusCode: 409 });
});

test("task summaries expose confirmed upload progress without inventing encoder percentages", async t => {
  const { store } = await fixture(t);
  const id = crypto.randomUUID(); await store.create(id, manifest());
  assert.equal(store.taskSummaries()[0].progress, 0);
  await store.append(id, 0, request(bytes.subarray(0, 4), 0));
  assert.equal(store.taskSummaries()[0].progress, 40);
  await store.append(id, 0, request(bytes.subarray(4, 8), 4));
  await store.append(id, 0, request(bytes.subarray(8), 8));
  await store.complete(id);
  assert.equal(store.taskSummaries()[0].state, "queued");
  assert.equal(store.taskSummaries()[0].progress, null);
  assert.equal("files" in store.taskSummaries()[0], false);
});

test("aborted and concurrent chunks retain the last acknowledged offset", async t => {
  const { store } = await fixture(t);
  const id = crypto.randomUUID(); await store.create(id, manifest());
  const stream = new PassThrough(); stream.headers = request(bytes.subarray(0, 4), 0).headers;
  const pending = store.append(id, 0, stream);
  const rejected = assert.rejects(pending, /interrupted/);
  stream.write(bytes.subarray(0, 2));
  await assert.rejects(store.append(id, 0, request(bytes.subarray(0, 4), 0)), { statusCode: 409 });
  stream.destroy(new Error("interrupted")); await rejected;
  assert.equal(store.status(id).files[0].offset, 0);
  await receive(store, id);
  assert.equal(store.status(id).files[0].offset, bytes.length);
});

test("restart resumes confirmed chunks and removes an uncommitted tail before appending", async t => {
  const f = await fixture(t);
  const id = crypto.randomUUID(); await f.store.create(id, manifest());
  await f.store.append(id, 0, request(bytes.subarray(0, 4), 0));
  await fs.appendFile(path.join(f.config.root, id, "0.bin"), "uncommitted-tail");
  await f.restart();
  assert.equal(f.store.status(id).files[0].offset, 4);
  await f.store.append(id, 0, request(bytes.subarray(4, 8), 4));
  await f.store.append(id, 0, request(bytes.subarray(8), 8));
  assert.deepEqual(await fs.readFile(path.join(f.config.root, id, "0.bin")), bytes);
});

test("queued jobs survive restart; repeated completion does not repeat publishing", async t => {
  let enabled = false, calls = 0, release, entered;
  const gate = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { entered = resolve; });
  const f = await fixture(t, { canProcess: () => enabled, async processUpload(parsed, checkpoint) {
    calls++; assert.deepEqual(await fs.readFile(parsed.file.tempPath), bytes);
    await checkpoint("processing"); entered(); await gate;
    await checkpoint("publishing"); return { status: "ok", project: { id: 9 } };
  } });
  const id = crypto.randomUUID(); await f.store.create(id, manifest()); await receive(f.store, id);
  assert.equal((await f.store.complete(id)).state, "queued");
  await f.restart(); assert.equal(f.store.status(id).state, "queued");
  enabled = true; const running = f.store.drain(); await started;
  assert.equal((await f.store.complete(id)).state, "processing");
  assert.equal((await f.store.create(id, manifest())).state, "processing");
  release(); await running;
  assert.equal((await f.store.complete(id)).state, "completed");
  assert.equal(calls, 1);
  await f.restart();
  assert.equal(f.store.status(id).result.project.id, 9);
});

test("completed OSS jobs release staged bytes and reservations while preserving restartable results", async t => {
  const f = await fixture(t, { canProcess: () => true, quotaBytes: 10, maxSessions: 1,
    processUpload: async () => ({ status: "ok", storage: "oss", project: { id: 7 } }) });
  const id = crypto.randomUUID();
  await f.store.create(id, manifest()); await receive(f.store, id);
  await f.store.complete(id); await f.store.drain();
  assert.equal(f.store.status(id).state, "completed");
  await assert.rejects(fs.access(path.join(f.config.root, id, "0.bin")), { code: "ENOENT" });
  assert.equal(f.store.receipts(id, 0).chunks.length, 3);
  await f.restart();
  assert.equal((await f.store.complete(id)).result.project.id, 7);
  assert.equal((await f.store.create(crypto.randomUUID(), manifest())).state, "receiving");
});

test("restart after OSS publication releases the receive spool without replaying processing", async t => {
  let calls = 0;
  const f = await fixture(t, { processUpload: async () => { calls++; } });
  const id = crypto.randomUUID();
  await f.store.create(id, manifest()); await receive(f.store, id);
  const filename = path.join(f.config.root, id, "session.json");
  const session = JSON.parse(await fs.readFile(filename, "utf8"));
  await fs.writeFile(filename, JSON.stringify({ ...session, state: "processing", phase: "stored",
    result: { status: "ok", storage: "oss", project: { id: 9 } } }));
  await f.restart();
  assert.equal(f.store.status(id).state, "completed");
  assert.equal(f.store.status(id).result.project.id, 9);
  assert.equal(f.store.status(id).result.processingInterrupted, undefined);
  await assert.rejects(fs.access(path.join(f.config.root, id, "0.bin")), { code: "ENOENT" });
  assert.equal(calls, 0);
});

test("partial OSS success retains the receive spool for a failed derivative", async t => {
  const f = await fixture(t, { canProcess: () => true, processUpload: async () => ({
    status: "ok", storage: "oss", sourcesRetained: true, companionSdr: { status: "failed" }
  }) });
  const id = crypto.randomUUID();
  await f.store.create(id, manifest()); await receive(f.store, id);
  await f.store.complete(id); await f.store.drain(); await f.restart();
  assert.equal(f.store.status(id).state, "completed");
  assert.deepEqual(await fs.readFile(path.join(f.config.root, id, "0.bin")), bytes);
});

test("a stored session retries its private cleanup receipt after restart without republishing", async t => {
  let available = false, calls = 0;
  const receipt = [[{ relative: "film/source/file.mp4", size: bytes.length, sha256: hash(bytes) }]];
  const id = crypto.randomUUID();
  const f = await fixture(t, {
    processUpload: async () => { throw new Error("must not replay"); },
    completeStorage: async (publications, sessionId) => {
      calls++; assert.equal(sessionId, id); assert.deepEqual(publications, receipt);
      if (!available) throw new Error("outbox offline");
      return false;
    }
  });
  await f.store.create(id, manifest()); await receive(f.store, id);
  const filename = path.join(f.config.root, id, "session.json");
  const session = JSON.parse(await fs.readFile(filename, "utf8"));
  await fs.writeFile(filename, JSON.stringify({ ...session, state: "processing", phase: "stored",
    cleanupPublications: receipt, result: { status: "ok", storage: "oss", localCleanupPending: true } }));
  await f.restart();
  assert.equal(f.store.status(id).state, "completed");
  assert.deepEqual(JSON.parse(await fs.readFile(filename, "utf8")).cleanupPublications, receipt);
  assert.deepEqual(await fs.readFile(path.join(f.config.root, id, "0.bin")), bytes);
  available = true;
  await f.restart();
  assert.equal(calls, 2);
  assert.equal(f.store.status(id).result.localCleanupPending, false);
  assert.equal(JSON.parse(await fs.readFile(filename, "utf8")).cleanupPublications, undefined);
  await assert.rejects(fs.access(path.join(f.config.root, id, "0.bin")), { code: "ENOENT" });
});

test("the worker persists the publication result and cleanup work in the same checkpoint", async t => {
  let signalStored, finish;
  const stored = new Promise(resolve => { signalStored = resolve; });
  const hold = new Promise(resolve => { finish = resolve; });
  const id = crypto.randomUUID();
  const publications = [[{ relative: "film/source/original.mp4", size: bytes.length, sha256: hash(bytes) }]];
  const result = { status: "ok", storage: "oss", localCleanupPending: true };
  const f = await fixture(t, { canProcess: () => true,
    processUpload: async (parsed, checkpoint) => {
      await checkpoint("stored", result, publications);
      signalStored(); await hold; return result;
    },
    completeStorage: async (receipt, sessionId) => {
      assert.deepEqual(receipt, publications); assert.equal(sessionId, id); return false;
    } });
  await f.store.create(id, manifest()); await receive(f.store, id);
  await f.store.complete(id); const running = f.store.drain();
  try {
    await stored;
    const saved = JSON.parse(await fs.readFile(path.join(f.config.root, id, "session.json"), "utf8"));
    assert.equal(saved.state, "completed"); assert.deepEqual(saved.result, result);
    assert.deepEqual(saved.cleanupPublications, publications);
  } finally { finish(); await running; }
  assert.equal(f.store.status(id).result.localCleanupPending, false);
});

test("recovery distinguishes safe processing, uncertain publication and saved primary results", async t => {
  const f = await fixture(t);
  const ids = {};
  for (const phase of ["processing", "publishing", "derivatives"]) {
    const id = ids[phase] = crypto.randomUUID();
    await f.store.create(id, manifest()); await receive(f.store, id);
    const filename = path.join(f.config.root, id, "session.json");
    const journal = JSON.parse(await fs.readFile(filename));
    await fs.writeFile(filename, JSON.stringify({ ...journal, state: "processing", phase,
      ...(phase === "derivatives" ? { result: { status: "ok", project: { id: 9 } } } : {}) }));
  }
  await f.restart();
  assert.equal(f.store.status(ids.processing).state, "queued");
  assert.equal(f.store.status(ids.publishing).state, "interrupted");
  assert.equal(f.store.status(ids.derivatives).state, "completed");
  assert.equal(f.store.status(ids.derivatives).result.processingInterrupted, true);
});

test("queue pressure retains completed bytes and maintenance prevents starting work", async t => {
  let enabled = false, attempts = 0;
  const f = await fixture(t, { canProcess: () => enabled, processUpload: async () => {
    attempts++; throw Object.assign(new Error("busy"), { statusCode: 503 });
  } });
  const id = crypto.randomUUID(); await f.store.create(id, manifest()); await receive(f.store, id);
  await f.store.complete(id); await f.store.drain(); assert.equal(attempts, 0);
  enabled = true; await f.store.drain();
  assert.equal(f.store.status(id).state, "queued");
  assert.equal(f.store.status(id).files[0].offset, bytes.length);
});

test("quota reservations, expiry and cancel are bounded without deleting queued jobs", async t => {
  let time = 0;
  const f = await fixture(t, { quotaBytes: 10, ttlMs: 100, now: () => time });
  const id = crypto.randomUUID(); await f.store.create(id, manifest());
  await assert.rejects(f.store.create(crypto.randomUUID(), manifest()), { statusCode: 503 });
  await f.store.cancel(id); await assert.rejects(f.store.append(id, 0, request(bytes.subarray(0, 4), 0)), { statusCode: 409 });
  time = 101;
  const next = crypto.randomUUID(); await f.store.create(next, manifest());
  assert.throws(() => f.store.status(id), { statusCode: 404 });
  await receive(f.store, next); await f.store.complete(next);
  time = 1000; await f.restart();
  assert.equal(f.store.status(next).state, "queued");
});

test("private storage rejects public paths and simultaneous API processes", async t => {
  const f = await fixture(t);
  const second = createVideoUploadStore(f.config);
  await assert.rejects(second.init(), error => error.code === "ELOCKED" && /still locked after waiting 35 seconds/.test(error.message));
  // The live owner's heartbeat must survive the contender's entire retry window.
  assert.equal((await f.store.create(crypto.randomUUID(), manifest())).state, "receiving");
  await assert.rejects(createVideoUploadStore({ ...f.config, root: path.join(f.config.mediaRoot, "uploads") }).init(), /separate/);
});

test("startup waits for an abandoned storage lease to expire and recovers the spool", async t => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), "abandoned-upload-lock-"));
  const root = path.join(temp, "private");
  await fs.mkdir(root);
  // Disk state after a forced termination: lock directory remains, heartbeat stops.
  // Age it near the lease boundary to exercise real retries without a 30s sleep.
  await fs.mkdir(root + ".lock");
  const lastHeartbeat = new Date(Date.now() - 29000);
  await fs.utimes(root + ".lock", lastHeartbeat, lastHeartbeat);
  const store = createVideoUploadStore({ root, mediaRoot: path.join(temp, "media"),
    maxFileBytes: 100, maxCoverBytes: 50, processUpload: async () => ({ status: "ok" }) });
  t.after(async () => { await store.close(); await fs.rm(temp, { recursive: true, force: true }); });
  await store.init();
  const id = crypto.randomUUID();
  assert.equal((await store.create(id, manifest())).state, "receiving");
  assert.equal(store.status(id).id, id);
});

test("paired same-name sources retain separate bytes and multipart roles", async t => {
  let enabled = false, received;
  const f = await fixture(t, { canProcess: () => enabled, async processUpload(parsed, checkpoint) {
    await checkpoint("processing");
    received = await Promise.all(parsed.files.videos.map(file => fs.readFile(file.tempPath, "utf8")));
    assert.equal(parsed.file, parsed.files.videos[0]);
    assert.equal(parsed.files.videos[0].originalName, parsed.files.videos[1].originalName);
    return { status: "ok" };
  } });
  const input = manifest();
  input.files = ["HDR", "SDR"].map(value => ({ ...input.files[0], size: 3, fingerprint: hash(value) }));
  const id = crypto.randomUUID(); await f.store.create(id, input);
  await f.store.append(id, 0, request(Buffer.from("HDR"), 0));
  await f.store.append(id, 1, request(Buffer.from("SDR"), 0));
  await f.store.complete(id); enabled = true; await f.store.drain();
  assert.deepEqual(received, ["HDR", "SDR"]);
});

test("cross-volume staging move preserves contents and never replaces an existing destination", async t => {
  const f = await fixture(t);
  const source = path.join(f.temp, "staging"), destination = path.join(f.temp, "saved");
  await fs.writeFile(source, bytes);
  // Inject EXDEV while exercising the real copy/sync/unlink fallback.
  t.mock.method(fs, "rename", async () => { throw Object.assign(new Error("Cross-device link"), { code: "EXDEV" }); });
  const { moveUploadFile } = require("../apps/api/src/resource-io.cjs");
  await moveUploadFile(source, destination);
  assert.deepEqual(await fs.readFile(destination), bytes);
  await assert.rejects(fs.access(source), { code: "ENOENT" });
  await fs.writeFile(source, "other");
  await assert.rejects(moveUploadFile(source, destination), { code: "EEXIST" });
  assert.deepEqual(await fs.readFile(destination), bytes);
  assert.equal(await fs.readFile(source, "utf8"), "other");
});

test("resumable uploads pin the processor and retry failed transfers without receiving the source again", async t => {
  let enabled = false, attempts = 0;
  const processor = crypto.randomUUID();
  const f = await fixture(t, { canProcess: () => enabled, async processUpload(parsed, checkpoint) {
    assert.equal(parsed.fields.processingServerId, processor);
    assert.deepEqual(await fs.readFile(parsed.file.tempPath), bytes);
    await checkpoint("remote_processing");
    if (!attempts++) throw new Error("worker disconnected");
    await checkpoint("publishing");
    return { status: "ok", storage: "local" };
  } });
  const id = crypto.randomUUID();
  const input = manifest();
  input.fields.processingServerId = processor;
  await f.store.create(id, input);
  await receive(f.store, id);
  await f.store.complete(id);
  await f.restart();
  assert.equal(f.store.previousProcessor(id), processor);
  assert.ok(f.store.workerInUse(processor));
  const mismatch = { ...input, fields: { ...input.fields, processingServerId: "local" } };
  await assert.rejects(f.store.create(id, mismatch), { statusCode: 409 });
  enabled = true;
  await f.store.drain();
  assert.equal(f.store.status(id).state, "failed");
  assert.equal(f.store.status(id).canRetryProcessing, true);
  assert.equal(f.store.receipts(id, 0).offset, bytes.length);
  await f.store.retryProcessing(id);
  await f.store.drain();
  assert.equal(f.store.status(id).state, "completed");
  assert.equal(attempts, 2);
  assert.equal(f.store.workerInUse(processor), false);
  await assert.rejects(f.store.retryProcessing(id), { statusCode: 409 });
});

test("remote startup recovery only requeues work before the publication boundary", async t => {
  const f = await fixture(t);
  const ids = {};
  for (const phase of ["sending", "remote_processing", "retrieving", "publishing"]) {
    const id = ids[phase] = crypto.randomUUID();
    await f.store.create(id, manifest());
    await receive(f.store, id);
    const file = path.join(f.config.root, id, "session.json");
    const journal = JSON.parse(await fs.readFile(file, "utf8"));
    await fs.writeFile(file, JSON.stringify({ ...journal, state: "processing", phase }));
  }
  await f.restart();
  for (const phase of ["sending", "remote_processing", "retrieving"]) assert.equal(f.store.status(ids[phase]).state, "queued");
  assert.equal(f.store.status(ids.publishing).state, "interrupted");
  await assert.rejects(f.store.retryProcessing(ids.publishing), { statusCode: 409 });
});

test("offline admission keeps the queue and its sources across expiry and restart without blocking another node", async t => {
  let enabled = false, online = false, time = 1000;
  const first = crypto.randomUUID(), second = crypto.randomUUID();
  const attempts = [];
  const f = await fixture(t, { remoteConcurrency: 1, ttlMs: 1000, now: () => time,
    async checkWorker(id) {
      assert.equal(id, first);
      if (!online) throw Object.assign(new Error("offline"), { workerTemporary: true });
      return { busy: false };
    },
    canProcess: () => enabled, async processUpload(parsed, checkpoint) {
      const fields = parsed.fields;
      attempts.push(fields.title);
      await checkpoint("sending");
      if (fields.processingServerId === first && !online) throw Object.assign(new Error("offline"), { workerUnavailable: true });
      assert.deepEqual(await fs.readFile(parsed.file.tempPath), bytes);
      await checkpoint("publishing");
      return { status: "ok" };
    } });
  const ids = [];
  for (const [title, processingServerId] of [["first", first], ["next", first], ["other", second]]) {
    const id = crypto.randomUUID(), input = manifest();
    Object.assign(input.fields, { title, processingServerId });
    await f.store.create(id, input);
    await receive(f.store, id);
    await f.store.complete(id);
    ids.push(id);
  }
  await new Promise(resolve => setImmediate(resolve));
  enabled = true;
  await f.store.drain();
  assert.deepEqual(attempts, ["first", "other"]);
  assert.equal(f.store.status(ids[0]).phase, "waiting_worker");
  assert.equal(f.store.status(ids[1]).state, "queued");
  assert.equal(f.store.status(ids[2]).state, "completed");
  time += 2000;
  await f.restart();
  assert.equal(f.store.status(ids[0]).state, "queued");
  assert.equal(f.store.receipts(ids[0], 0).offset, bytes.length);
  assert.equal((await f.store.cancel(ids[1])).state, "canceled");
  await f.store.drain();
  assert.equal(f.store.status(ids[0]).phase, "waiting_worker");
  assert.deepEqual(attempts, ["first", "other"]);
  online = true;
  await f.store.drain();
  assert.equal(f.store.status(ids[0]).state, "completed");
  assert.deepEqual(attempts, ["first", "other", "first"]);
});

test("waiting for an offline node remains cancelable during a health probe and never resurrects a canceled upload", async t => {
  const probing = Promise.withResolvers(), health = Promise.withResolvers();
  let enabled = false, attempts = 0;
  const f = await fixture(t, {
    canProcess: () => enabled,
    checkWorker: async () => { probing.resolve(); return health.promise; },
    async processUpload(parsed, checkpoint) {
      attempts++;
      await checkpoint("sending");
      throw Object.assign(new Error("busy"), { workerBusy: true });
    }
  });
  const id = crypto.randomUUID(), input = manifest();
  input.fields.processingServerId = crypto.randomUUID();
  await f.store.create(id, input);
  await receive(f.store, id);
  await f.store.complete(id);
  await new Promise(resolve => setImmediate(resolve));
  enabled = true;
  await f.store.drain();
  assert.equal(f.store.status(id).phase, "waiting_worker");
  const pending = f.store.drain();
  try {
    await probing.promise;
    await f.store.cancel(id);
  } finally {
    health.resolve({ busy: false });
    await pending;
  }
  assert.equal(f.store.status(id).state, "canceled");
  assert.equal(attempts, 1);
});

test("a credential refusal during a queued health check preserves the IMF summary for manual recovery", async t => {
  let enabled = false;
  const sourceFormat = { version: 1, container: "imf", colorModel: "rgb" };
  const f = await fixture(t, {
    canProcess: () => enabled,
    checkWorker: async () => { throw new Error("credential rejected"); },
    async processUpload(parsed, checkpoint) {
      await checkpoint("sending");
      throw Object.assign(new Error("offline"), { workerUnavailable: true, uploadResult: { sourceFormat } });
    }
  });
  const id = crypto.randomUUID(), input = manifest("CPL.xml");
  input.fields.processingServerId = crypto.randomUUID();
  input.fields.sourceKind = "master_package";
  input.files[0].field = "masterPackage";
  await f.store.create(id, input);
  await receive(f.store, id);
  await f.store.complete(id);
  await f.restart();
  enabled = true;
  await f.store.drain();
  assert.equal(f.store.status(id).state, "queued");
  await f.restart();
  await f.store.drain();
  const failed = f.store.status(id);
  assert.equal(failed.canRetryProcessing, true);
  assert.equal(failed.error, "credential rejected");
  assert.deepEqual(failed.result.sourceFormat, sourceFormat);
});

test("separate worker queues overlap but keep each project and each processor serialized", async t => {
  const a = crypto.randomUUID(), b = crypto.randomUUID();
  let enabled = false;
  const entered = [], open = Promise.withResolvers(), gate = Promise.withResolvers();
  const f = await fixture(t, { canProcess: () => enabled, async processUpload(parsed, checkpoint) {
    await checkpoint("processing");
    entered.push(parsed.fields.title);
    if (entered.length === 3) open.resolve();
    await gate.promise;
    return { status: "ok" };
  } });
  for (const [title, slug, id] of [["a1","alpha",a],["a2","beta",a],["b1","alpha",b],["b2","gamma",b],["home","local","local"]]) {
    const input = manifest(), task = crypto.randomUUID();
    Object.assign(input.fields, { title, slug, processingServerId: id });
    await f.store.create(task, input); await receive(f.store, task); await f.store.complete(task);
  }
  enabled = true;
  const running = f.store.drain();
  const timeout = setTimeout(() => open.reject(new Error("Workers did not start in parallel")), 3000);
  try {
    await open.promise;
    assert.deepEqual(entered.slice().sort(), ["a1", "b2", "home"]);
  } finally { clearTimeout(timeout); gate.resolve(); await running; }
  await f.store.drain();
  assert.deepEqual(entered.slice().sort(), ["a1", "a2", "b1", "b2", "home"]);
});
