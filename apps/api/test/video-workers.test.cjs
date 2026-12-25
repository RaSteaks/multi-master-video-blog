const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const http = require("node:http");
const crypto = require("node:crypto");
const { once } = require("node:events");
const { createVideoWorkers } = require("../src/video-workers.cjs");
const { PROTOCOL } = require("../src/video-worker-protocol.cjs");
const { startVideoWorker, workerEnvironment } = require("../src/video-worker.cjs");
const { openWorkerControl, workerControl } = require("../src/video-worker-control.cjs");
const { videoWorkerOrigin } = require("../../../config/video-workers.cjs");
const { loadServer } = require("./helpers/imf-server.cjs");

async function directory(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "worker-protocol-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}

test("only complete HTTPS origins or a loopback tunnel can be authorized", () => {
  assert.equal(videoWorkerOrigin(" https://GPU.example.com:443/ "), "https://gpu.example.com");
  assert.equal(videoWorkerOrigin("http://127.0.0.1:18061"), "http://127.0.0.1:18061");
  for (const url of [null, "http://192.0.2.1:8061", "https://example.com/worker", "https://u:p@server",
    "https://server?target=test", "https://server#fragment", "file:///video", "https:/broken", "https://x\\@server"]) {
    assert.throws(() => videoWorkerOrigin(url));
  }
});

test("a worker does not inherit the primary configuration or listen publicly in plaintext", async t => {
  const root = await directory(t);
  const env = workerEnvironment({ VIDEO_WORKER_TOKEN: crypto.randomUUID(), VIDEO_WORKER_ROOT: root,
    VIDEO_WORKER_HOST: "0.0.0.0", CMS_ENV_FILE: "not-readable", MEDIA_ROOT: "/wrong", UPLOAD_API_TOKEN: "not-sent",
    DIRECTUS_PASSWORD: "unused", VIDEO_STORAGE: "oss", VIDEO_OSS_SECRET: "unused" });
  assert.equal(env.MEDIA_ROOT, path.join(root, "jobs"));
  for (const name of ["CMS_ENV_FILE", "UPLOAD_API_TOKEN", "DIRECTUS_PASSWORD", "VIDEO_OSS_SECRET", "VIDEO_STORAGE"]) {
    assert.equal(env[name], undefined);
  }
  assert.throws(() => workerEnvironment({ VIDEO_WORKER_ROOT: root, VIDEO_WORKER_TOKEN: "short" }), /TOKEN/);
  await assert.rejects(startVideoWorker({ env }), /TLS/);
});

test("an abandoned control descriptor cannot target a reused PID or port, but a live lock protects the worker", async t => {
  const root = await directory(t);
  const filename = path.join(root, "logs", "worker-control.json");
  await fs.mkdir(path.dirname(filename));
  let calls = 0;
  const unrelated = http.createServer((req, res) => { calls++; res.writeHead(401).end(); });
  unrelated.listen(0, "127.0.0.1");
  await once(unrelated, "listening");
  t.after(() => unrelated.close());
  await fs.writeFile(filename, JSON.stringify({ pid: process.pid, port: unrelated.address().port, key: "a".repeat(64) }));
  assert.equal(await workerControl(root), null);
  await fs.mkdir(filename + ".lock");
  const past = new Date(Date.now() - 60_000);
  await fs.utimes(filename + ".lock", past, past);
  assert.equal(await workerControl(root, "stop"), null);
  assert.equal(calls, 0);
  const close = await openWorkerControl(root, { status: () => ({ pid: process.pid, ready: true }), stop: () => false });
  try {
    assert.equal((await workerControl(root)).ready, true);
    await assert.rejects(workerControl(root, "stop"), { statusCode: 409 });
    const live = JSON.parse(await fs.readFile(filename, "utf8"));
    await fs.writeFile(filename, JSON.stringify({ ...live, port: 9 }));
    await assert.rejects(workerControl(root), /control is unavailable/);
  } finally { await close(); }
  assert.equal(await workerControl(root), null);
});

// Inject only the HTTP peer so that the real registry, transport and digest
// checks handle truncation, bad receipts, redirects and interrupted jobs.
async function peer(t, timeout) {
  const root = await directory(t);
  const token = crypto.randomUUID();
  const state = { id: crypto.randomUUID(), cleanup: 0, calls: 0, mismatch: false, redirect: false, outputs: [],
    created: 0, uploads: 0, runs: 0, polls: 0, responses: [] };
  const server = http.createServer(async (req, res) => {
    state.calls++;
    const json = data => { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify(data)); };
    if (req.headers.authorization !== "Bearer " + token) { res.writeHead(401); res.end(); return; }
    if (state.redirect) { res.writeHead(302, { Location: "/not-allowed" }); res.end(); return; }
    if (req.url === "/v1/health") return json({ protocol: PROTOCOL, capabilities: { ffmpeg: true, ffprobe: true }, capacity: 1, active: 0, maxBytes: 2000 });
    if (req.method === "DELETE") { state.cleanup++; return json({ removed: true }); }
    if (req.url === "/v1/jobs") {
      let text = ""; for await (const chunk of req) text += chunk;
      state.manifest = JSON.parse(text);
      if (state.admission === "offline") return res.destroy();
      if (state.admission) return res.writeHead(state.admission).end();
      state.created++;
      return json({ id: state.id });
    }
    if (req.method === "PUT") {
      state.uploads++;
      const digest = crypto.createHash("sha256");
      for await (const chunk of req) digest.update(chunk);
      if (state.dropInput) return res.destroy();
      return json({ sha256: state.mismatch ? "wrong" : digest.digest("hex") });
    }
    if (req.url.endsWith("/run")) {
      state.runs++;
      if (state.dropRun) return res.destroy();
      return json({ state: "processing" });
    }
    if (req.url.endsWith("/outputs/0")) { res.end("data"); return; }
    state.polls++;
    const response = state.responses.shift();
    if (response === "disconnect") return res.destroy();
    if (response === "truncated") {
      res.writeHead(200, { "Content-Length": 200 });
      return res.write('{"state":', () => res.destroy());
    }
    if (typeof response === "number") return res.writeHead(response).end();
    if (response) return json(response);
    return json({ state: "ready", result: { outputs: state.outputs } });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const origin = "http://127.0.0.1:" + server.address().port;
  const config = { root, env: { VIDEO_WORKER_ORIGINS: origin, VIDEO_WORKER_MAX_OUTPUT_BYTES: "5000", VIDEO_WORKER_TIMEOUT_MS: timeout } };
  const manager = createVideoWorkers(config);
  await manager.init();
  const input = { name: "Render A", token, origin, setDefault: true };
  const add = () => manager.manage("POST", "", input);
  const tempPath = path.join(root, "source.mp4");
  await fs.writeFile(tempPath, "test");
  const transfer = (id, options) => manager.process(id, {
    files: [{ field: "video", originalName: "source.mp4", size: 4, tempPath }],
    metadata: { title: "private project", sourceKind: "embedded", mode: "copy", masterType: "sdr", notes: "not for worker" },
    clip: "", generateSdr: false, folder: root, checkpoint: async () => {}, ...options
  });
  return { root, config, manager, add, transfer, state, input };
}

test("registration is persistent, follows no redirects and never sends credentials in discovery", async t => {
  const { root, config, manager, add, state, input } = await peer(t);
  await assert.rejects(manager.manage("POST", "", { ...input, origin: "https://not-allowed.example" }), { statusCode: 403 });
  assert.equal(state.calls, 0);
  state.redirect = true;
  await assert.rejects(add(), { statusCode: 502 });
  assert.equal(state.calls, 1);
  state.redirect = false;
  const result = await add();
  assert.ok(!JSON.stringify(result).includes(input.token));
  await assert.rejects(add(), { statusCode: 409 });
  const reboot = createVideoWorkers(config);
  await reboot.init();
  assert.equal(reboot.resolve().id, result.id);
  assert.equal((await reboot.check(reboot.resolve())).busy, false);
  assert.equal(JSON.stringify(reboot.list()).includes(input.token), false);
  const revoked = createVideoWorkers({ root, env: {} });
  await revoked.init();
  assert.equal(revoked.list().servers[0].enabled, false);
  assert.throws(() => revoked.resolve(), { statusCode: 400 });
  assert.throws(() => revoked.resolve(result.id), { statusCode: 400 });
  assert.throws(() => reboot.resolve(input.origin), { statusCode: 400 });
});

test("an unacknowledged run and transient status errors keep polling the same job", { timeout: 30000 }, async t => {
  const { add, transfer, state } = await peer(t);
  const { id } = await add();
  state.dropRun = true;
  state.responses.push("disconnect", { state: "processing" }, 503, { state: "processing" }, "truncated");
  const phases = [];
  await transfer(id, { checkpoint: async phase => phases.push(phase) });
  assert.deepEqual(phases, ["sending", "remote_processing", "retrieving"]);
  assert.equal(state.polls, 6);
  assert.equal(state.created, 1);
  assert.equal(state.uploads, 1);
  assert.equal(state.runs, 1);
  assert.equal(state.cleanup, 1);
});

test("authentication, missing jobs and verification failures stop polling immediately", async t => {
  const { add, transfer, state } = await peer(t);
  const { id } = await add();
  state.responses.push(401, 404, { state: "failed", code: "verification" });
  await assert.rejects(transfer(id), /令牌/);
  await assert.rejects(transfer(id), /不存在/);
  await assert.rejects(transfer(id), /媒体校验/);
  assert.equal(state.polls, 3);
  assert.equal(state.cleanup, 3);
});

test("backoff never extends the configured processing deadline", { timeout: 10000 }, async t => {
  const { add, transfer, state } = await peer(t, "2800");
  const { id } = await add();
  state.responses.push(504);
  await assert.rejects(transfer(id), error => error.name === "AbortError" || error.name === "TimeoutError");
  assert.equal(state.polls, 1);
  assert.equal(state.cleanup, 1);
});

test("only a temporary admission failure permits automatic requeue before any input transfer", async t => {
  const { add, transfer, state } = await peer(t);
  const { id } = await add();
  for (const admission of ["offline", 502, 504]) {
    state.admission = admission;
    await assert.rejects(transfer(id), { workerUnavailable: true });
  }
  state.admission = 401;
  await assert.rejects(transfer(id), error => !error.workerUnavailable && /令牌/.test(error.message));
  assert.equal(state.uploads, 0);
  state.admission = null;
  state.dropInput = true;
  await assert.rejects(transfer(id), error => !error.workerUnavailable && /连接失败/.test(error.message));
  assert.equal(state.cleanup, 1);
});

test("loose videos get portable transport names while package references remain exact", async t => {
  const { root, add, transfer, state } = await peer(t);
  const { id } = await add();
  const input = { field: "video", tempPath: path.join(root, "source.mp4"), size: 4 };
  state.mismatch = true;
  await assert.rejects(transfer(id, { files: [
    { ...input, originalName: 'What is "this"?.mov' },
    { ...input, field: "sdrVideo", originalName: "aux.mp4" }
  ] }), /源文件/);
  assert.deepEqual(state.manifest.files.map(file => file.name), ["input-0.mov", "input-1.mp4"]);
  const originalName = "原片/Film/CPL.xml";
  await assert.rejects(transfer(id, { files: [{ ...input, field: "masterPackage", originalName }] }), /源文件/);
  assert.equal(state.manifest.files[0].name, originalName);
});

test("a failed source digest stops before processing, strips private metadata and releases the job", async t => {
  const { add, transfer, state } = await peer(t);
  const { id } = await add();
  state.mismatch = true;
  await assert.rejects(transfer(id), /源文件/);
  assert.deepEqual(Object.keys(state.manifest).sort(), ["clip", "files", "generateSdr", "masterType", "mode", "protocol", "sourceKind"]);
  assert.deepEqual(state.manifest.files, [{ name: "source.mp4", size: 4, field: "video" }]);
  assert.equal(state.cleanup, 1);
});

test("Manager re-pairing preserves the local identity, validates tokens and rejects remote takeover", async t => {
  const { manager, input, add, root } = await peer(t);
  const first = await add();
  await manager.manage("PUT", "default", { id: "local" });
  await assert.rejects(manager.manage("PUT", "loopback", { ...input, token: crypto.randomUUID() }), { statusCode: 502 });
  assert.equal(manager.list().defaultId, "local");
  const paired = await manager.manage("PUT", "loopback", { ...input, name: "New label" });
  assert.equal(paired.id, first.id);
  assert.equal(paired.defaultId, first.id);
  assert.deepEqual(paired.servers, [{ id: first.id, name: input.name, enabled: true }]);
  const remote = createVideoWorkers({ root, env: { VIDEO_WORKER_ORIGINS: "https://remote.example.test" } });
  await remote.init();
  await assert.rejects(remote.manage("PUT", "loopback", { ...input, origin: "https://remote.example.test" }), { statusCode: 400 });
});

test("worker output must stay inside staging, fit the limit and match the declared digest", async t => {
  const { add, transfer, state, root } = await peer(t);
  const { id } = await add();
  const file = { group: "primary", name: "media.m3u8", size: 4, sha256: "0".repeat(64) };
  state.outputs = [{ ...file, name: "../outside" }];
  await assert.rejects(transfer(id), /清单无效/);
  await assert.rejects(fs.access(path.join(root, "outside")), { code: "ENOENT" });
  state.outputs = [{ ...file, size: 5001 }];
  await assert.rejects(transfer(id), { statusCode: 413 });
  state.outputs = [file];
  await assert.rejects(transfer(id), /校验失败/);
  assert.equal(state.cleanup, 3);
});

test("failed imports roll back only this attempt's package, sources and renditions until publication", async t => {
  const root = await directory(t);
  const media = path.join(root, "media");
  const api = loadServer(media);
  const project = path.join(media, "film");
  const original = path.join(root, "confirmed.bin");
  await fs.mkdir(path.join(project, "source-package", "existing"), { recursive: true });
  await fs.writeFile(path.join(project, "source-package", "existing", "keep"), "previous edition");
  await fs.writeFile(original, "confirmed source");
  api.directusLogin = async () => "fixture";
  api.findProjectBySlug = async () => null;
  let published;
  api.createOrUpdateDirectusRecords = async (_, source, playlist) => {
    published = { source, playlist };
    throw new Error("CMS reply lost");
  };
  const filesOnDisk = async () => (await fs.readdir(project, { recursive: true, withFileTypes: true }))
    .filter(entry => entry.isFile()).map(entry => entry.name).sort();
  async function run(failure, kind) {
    const tempDir = await fs.mkdtemp(path.join(root, "attempt-"));
    const input = async (field, originalName) => {
      const tempPath = path.join(tempDir, crypto.randomUUID());
      await fs.link(original, tempPath);
      return { field, originalName, tempPath };
    };
    const files = { sdrVideo: await input("sdrVideo", "copy.mp4") };
    if (kind === "embedded") files.videos = [await input("video", "film.mov")];
    else {
      files.masterPackage = [await input("masterPackage", "master.m3u8")];
      if (failure === "archive") files.masterPackage.push(await input("masterPackage", "MASTER.m3u8"));
    }
    const fields = { processingServerId: crypto.randomUUID(), title: "Film", slug: "film", masterType: "hlg", sourceKind: kind };
    // Supply a bounded HTTP peer result. Exercise real playlist checks, file
    // moves, reports and publication checkpoints on the primary.
    api.videoWorkers.process = async (_, { folder }) => {
      async function rendition(group, type) {
        const dir = path.join(folder, group);
        await fs.mkdir(dir);
        const master = "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=64\nmedia.m3u8\n";
        await fs.writeFile(path.join(dir, "master.m3u8"), master);
        await fs.writeFile(path.join(dir, "media.m3u8"), "#EXTM3U\n#EXTINF:1,\nframe.ts\n#EXT-X-ENDLIST\n");
        await fs.writeFile(path.join(dir, "frame.ts"), "frame");
        const probe = type === "hlg"
          ? { color_primaries: "bt2020", color_transfer: "arib-std-b67", color_space: "bt2020nc", pix_fmt: "yuv420p10le" }
          : { color_primaries: "bt709", color_transfer: "bt709", color_space: "bt709", pix_fmt: "yuv420p" };
        Object.assign(probe, { color_range: "tv", chroma_location: "left" });
        const contract = api.buildColorContract(probe, { masterType: type });
        return { type, probe, sourceContract: contract, outputContract: contract, outputProbe: probe,
          verification: { status: "ready", errors: [], playlistSha256: crypto.createHash("sha256").update(master).digest("hex") } };
      }
      const primary = await rendition("primary", "hlg");
      const secondary = { ...await rendition("secondary", "sdr"), kind: "companion" };
      if (failure === "companion") secondary.verification.playlistSha256 = "invalid";
      return { primary, secondary };
    };
    return api.handleUploadNow(null, null, { background: true,
      parsedInput: { fields, files, file: files.videos?.[0], tempDir },
      checkpoint: async phase => {
        if (phase === "publishing" && failure === "checkpoint") throw new Error("journal full");
      } });
  }
  for (const [failure, kind, expected] of [
    ["archive", "hls_package", /collide/], ["companion", "hls_package", /校验结果/],
    ["companion", "embedded", /校验结果/], ["checkpoint", "embedded", /journal full/]
  ]) {
    await assert.rejects(run(failure, kind), expected);
    assert.deepEqual(await filesOnDisk(), ["keep"]);
    assert.equal(await fs.readFile(original, "utf8"), "confirmed source");
    assert.equal(published, undefined);
  }
  await assert.rejects(run("publish", "hls_package"), /CMS reply lost/);
  assert.equal(await fs.readFile(published.source, "utf8"), "confirmed source");
  assert.match(await fs.readFile(published.playlist, "utf8"), /#EXTM3U/);
});
