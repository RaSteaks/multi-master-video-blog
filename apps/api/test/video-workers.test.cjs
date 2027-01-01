const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const http = require("node:http");
const crypto = require("node:crypto");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const { once } = require("node:events");
const { Readable } = require("node:stream");
const { createVideoWorkers } = require("../src/video-workers.cjs");
const { PROTOCOL, DELIVERY, receiveFiles } = require("../src/video-worker-protocol.cjs");
const { retrieveDirect } = require("../src/video-delivery.cjs");
const { startVideoWorker, workerEnvironment } = require("../src/video-worker.cjs");
const { openWorkerControl, workerControl } = require("../src/video-worker-control.cjs");
const { videoWorkerOrigin, directUploadOrigins } = require("../../../config/video-workers.cjs");
const { loadServer } = require("./helpers/imf-server.cjs");
const { checkMediaContent, checkCopiedDisplay } = require("../src/video-content-check.cjs");
const ffmpeg = process.env.FFMPEG_PATH || require("ffmpeg-static");
const ffprobe = process.env.FFPROBE_PATH || require("ffprobe-static").path;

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

test("direct upload addresses map an approved tunnel to a distinct browser origin without ambiguous duplicates", () => {
  const tunnel = "http://127.0.0.1:18061";
  const studio = "https://studio.example.com";
  const origins = directUploadOrigins(tunnel + "=" + studio + ",https://edit.example.com/");
  assert.equal(origins.get(tunnel), studio);
  assert.equal(origins.get("https://edit.example.com"), "https://edit.example.com");
  for (const invalid of [tunnel + "=", tunnel + "=http://192.0.2.1", studio + "," + studio + "/=" + tunnel,
    studio + "/ingest", tunnel + "=" + studio + "=" + studio]) assert.throws(() => directUploadOrigins(invalid));
});

test("content checks catch a replaced middle segment with unchanged timestamps and incorrect audio", async t => {
  const root = await directory(t);
  const api = loadServer(root, ffmpeg, ffprobe);
  const meta = { sourceKind: "embedded", masterType: "sdr", mode: "copy" };
  const signal = AbortSignal.timeout(60000);
  async function pack(name, filter, frequency) {
    const file = path.join(root, name + ".mp4"), dir = path.join(root, name);
    await fs.mkdir(dir);
    await promisify(execFile)(ffmpeg, ["-v", "error", "-nostdin", "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=24:duration=12",
      "-f", "lavfi", "-i", "sine=frequency=" + frequency + ":sample_rate=48000:duration=12",
      "-vf", filter, "-c:a", "aac", "-c:v", "libx264", "-x264-params", "colorprim=bt709:transfer=bt709:colormatrix=bt709",
      "-preset", "veryfast", "-g", "96", "-sc_threshold", "0", "-pix_fmt", "yuv420p", "-color_primaries", "bt709",
      "-color_trc", "bt709", "-colorspace", "bt709", "-color_range", "tv", "-chroma_sample_location", "left", file]);
    const probe = await api.probeVideo(file);
    const packageInfo = await api.generateHls(file, dir, meta, probe);
    return { file, dir, probe, packageInfo };
  }
  const source = await pack("original", "null", 440);
  const altered = await pack("altered", "hflip", 440);
  const wrongAudio = await pack("audio", "null", 880);
  const check = async output => checkMediaContent({ ffmpeg, signal, source: source.file, output,
    before: source.probe, after: await api.probeVideo(output) });
  const result = await check(source.packageInfo.mediaPlaylistPath);
  assert.equal(result.video.frames, 288);
  assert.equal(result.audio[0].channels, 1);
  assert.equal(result.audio[0].discontinuities, 0);
  const delayed = path.join(root, "delayed.m3u8");
  await promisify(execFile)(ffmpeg, ["-v", "error", "-i", source.file, "-c:v", "copy", "-af",
    "asetpts='PTS+if(gte(T,3),1/TB,0)'", "-c:a", "aac", "-b:a", "192k", "-hls_segment_type", "fmp4",
    "-hls_playlist_type", "vod", "-hls_time", "4", delayed], { cwd: root });
  await assert.rejects(check(delayed), /audio timeline/);
  const rotated = path.join(root, "rotated.mp4");
  await promisify(execFile)(ffmpeg, ["-v", "error", "-display_rotation:v:0", "90", "-i", source.file, "-c", "copy", rotated]);
  const portrait = await api.probeVideo(rotated);
  assert.ok(portrait.side_data_list.some(item => Math.abs(item.rotation) === 90));
  assert.doesNotThrow(() => checkCopiedDisplay(portrait, portrait));
  await assert.rejects(check(rotated), /display matrix/);
  assert.throws(() => checkCopiedDisplay(source.probe, { ...source.probe, sample_aspect_ratio: "2:1" }), /aspect ratio/);
  await assert.rejects(check(wrongAudio.file), /audio content/);
  const contract = api.buildColorContract(source.probe, meta);
  const good = await api.finalizeHlsOutput(source.packageInfo, meta, contract, {}, source.probe);
  const part = { ...good, probe: source.probe, sourceContract: contract };
  assert.equal(good.verification.content.video[0].frames, 288);
  const incomplete = { ...part, verification: { ...part.verification, content: undefined } };
  await assert.rejects(api.importWorkerRendition(source.dir, incomplete, meta, []), /校验报告/);
  const recorded = good.verification.hlsVariants[0];
  const count = recorded.segmentCount;
  recorded.segmentCount = count + 1;
  await assert.rejects(api.importWorkerRendition(source.dir, part, meta, []), /分片数量/);
  recorded.segmentCount = count;
  recorded.uri = "other.m3u8";
  await assert.rejects(api.importWorkerRendition(source.dir, part, meta, []), /播放列表路径/);
  const middle = "segment_001.m4s";
  await fs.copyFile(path.join(altered.dir, middle), path.join(source.dir, middle));
  await assert.rejects(api.mediaContext.run({ workerRoot: root, signal }, () =>
    api.finalizeHlsOutput(source.packageInfo, meta, contract, {}, source.probe)), /frame 96/);
});

test("a repeated GPU reference needs two clean observations at the original PTS and cannot excuse a changed output", async t => {
  const root = await directory(t);
  const source = path.join(root, "cut.mp4");
  const still = path.join(root, "still.mp4");
  for (const file of [source, still]) {
    await promisify(execFile)(ffmpeg, ["-v", "error", "-f", "lavfi", "-i", "color=black:size=160x96:rate=2:duration=1",
      "-vf", file === source ? "drawbox=color=white:t=fill:enable='gte(n,1)'" : "null", "-c:v", "libx264", file]);
  }
  const check = (input, conversion) => checkMediaContent({ ffmpeg, signal: AbortSignal.timeout(30000), source: input,
    output: source, before: {}, after: {}, conversion });
  // Model a stale GPU readback with an actual FFmpeg filter. The second
  // PTS is unchanged, only the reference pixels repeat on selected passes.
  const repeated = "select='eq(n,0)',loop=loop=1:size=1:start=0,settb=1/2,setpts=N";
  for (const faulty of [[1], [1, 2], [1, 3]]) {
    let pass = 0;
    const conversion = { engine: "libplacebo", get filter() { return faulty.includes(++pass) ? repeated : "null"; } };
    if (faulty.length === 1) {
      const report = await check(source, conversion);
      assert.equal(report.video.recheckedFrames, 1);
      assert.equal(pass, 3);
    } else {
      await assert.rejects(check(source, conversion), /reference image at frame 1/);
      assert.equal(pass, faulty[1]);
    }
  }
  await assert.rejects(check(still, { engine: "libplacebo", filter: "null" }), /reference image at frame 1/);
});

test("AAC comparisons cross second boundaries, a silent opening and a periodic tone without re-aligning later edits", async t => {
  const root = await directory(t);
  const api = loadServer(root, ffmpeg, ffprobe);
  const signal = AbortSignal.timeout(60000);
  async function material(name, seconds, audio) {
    const folder = path.join(root, name);
    await fs.mkdir(folder);
    const source = path.join(folder, "source.mov");
    await promisify(execFile)(ffmpeg, ["-v", "error", "-f", "lavfi", "-i", "testsrc2=size=160x96:rate=24",
      "-f", "lavfi", "-i", audio, "-t", seconds, "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "pcm_s16le", source]);
    const before = await api.probeVideo(source);
    const hls = await api.generateHls(source, folder, { mode: "copy", masterType: "sdr" }, before);
    const output = hls.mediaPlaylistPath;
    const after = await api.probeVideo(output);
    const checked = await checkMediaContent({ ffmpeg, signal, source, output, before, after });
    assert.equal(checked.audio.length, 1);
    return { source, output, before, after };
  }
  await material("tail", "1.003", "sine=frequency=661:sample_rate=44100");
  await material("onset", "3.62", "anoisesrc=seed=163:color=pink:r=48000,adelay=1040:all=1");
  const tone = "sine=frequency=661:sample_rate=48000:duration=1.21[s];";
  const track = seed => tone + "anoisesrc=color=pink:r=48000:seed=" + seed + "[n];[s][n]concat=n=2:v=0:a=1";
  const first = await material("original", "3.1", track(197));
  const second = await material("edited", "3.1", track(123));
  await assert.rejects(checkMediaContent({ ffmpeg, signal, source: first.source, before: first.before,
    output: second.output, after: second.after }), /audio content at second 1/);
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

test("a failed worker startup releases the inbox lock for the next attempt", async t => {
  const root = await directory(t);
  const env = workerEnvironment({ VIDEO_WORKER_TOKEN: crypto.randomUUID(), VIDEO_WORKER_ROOT: root });
  await assert.rejects(startVideoWorker({ env, probe: async () => ({ ffmpeg: false }) }), /FFmpeg/);
  await assert.rejects(fs.stat(env.MEDIA_ROOT + ".lock"), { code: "ENOENT" });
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
    health: { protocol: PROTOCOL, features: { multiAudio: true }, capabilities: { ffmpeg: true, ffprobe: true },
      capacity: 1, active: 0, maxBytes: 2000 },
    created: 0, uploads: 0, runs: 0, polls: 0, responses: [] };
  const server = http.createServer(async (req, res) => {
    state.calls++;
    const json = data => { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify(data)); };
    if (req.headers.authorization !== "Bearer " + token) { res.writeHead(401); res.end(); return; }
    if (state.redirect) { res.writeHead(302, { Location: "/not-allowed" }); res.end(); return; }
    if (req.url === "/v1/health") return json(state.health);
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

test("diagnostics separate runtime revisions, code features, delivery and actual media tools", async t => {
  const { state, config, input } = await peer(t);
  const manager = createVideoWorkers({ ...config, env: { ...config.env, VIDEO_WORKER_DIRECT_ORIGINS: input.origin } });
  const health = state.health;
  health.build = { commit: "a".repeat(40), version: "1.2.3", modified: false, path: "/private" };
  health.delivery = DELIVERY;
  health.features = { multiAudio: true, directUpload: true, contentVerification: true, imf: true,
    sdrTranscode: true, dolbyVision: true, hdrToSdr: true, batchTransfer: true, longPolling: true, secret: input.token };
  Object.assign(health.capabilities, { jpeg2000: true, zscale: true, vulkan: true, libplacebo: true,
    libx264: true, libx265: true, hevc: true, aac: true, ffmpegVersion: "9.0.2", ffprobeVersion: "9.0.2", hlsTiming: true });
  const { id, capabilities } = await manager.manage("POST", "", input);
  assert.equal(capabilities.compatibility, "full");
  assert.equal(capabilities.ffmpegVersion, "9.0.2");
  assert.equal(capabilities.ffprobeVersion, "9.0.2");
  assert.equal(capabilities.hlsTiming, true);
  assert.deepEqual(capabilities.build, { commit: health.build.commit, version: "1.2.3", modified: false });
  assert.ok(!JSON.stringify(capabilities).includes(input.token));
  const worker = manager.resolve(id);
  health.capabilities.ffprobeVersion = input.token;
  health.capabilities.hlsTiming = false;
  const timing = await manager.check(worker);
  assert.equal(timing.compatibility, "partial");
  assert.equal(timing.ffprobeVersion, null);
  assert.equal(timing.hlsTiming, false);
  health.capabilities.hlsTiming = true;
  const fields = { uploadPath: "direct", sourceKind: "embedded", masterType: "hdr10" };
  const files = [{ field: "video", name: "source.mp4", size: 2000 }, { field: "cover", size: 1 }];
  assert.equal((await manager.preflight(worker, fields, files)).directChunkBytes, 1024 ** 2);
  await assert.rejects(manager.preflight(worker, fields, [{ ...files[0], size: 2001 }]), { statusCode: 413 });
  health.capabilities.vulkan = false;
  await assert.rejects(manager.preflight(worker, fields, files), /SDR/);
  await manager.preflight(worker, { ...fields, projectId: "5" }, files);
  health.capabilities.libx265 = false;
  await assert.rejects(manager.preflight(worker, { sourceKind: "master_package" },
    [{ field: "masterPackage", name: "film/ASSETMAP.xml", size: 12 }]), /IMF/);
  health.features.contentVerification = "true";
  health.build.commit = input.token;
  const limited = await manager.check(worker);
  assert.equal(limited.compatibility, "partial");
  assert.equal(limited.direct, false);
  assert.equal(limited.build.commit, null);
  assert.equal(limited.features.contentVerification, null);
  await assert.rejects(manager.preflight(worker, fields, files), /直收/);
  health.features.contentVerification = true;
  health.delivery = "video-blog/delivery/2";
  await assert.rejects(manager.preflight(worker, fields, files), /直收/);
  const direct = { id: crypto.randomUUID() };
  await assert.rejects(manager.directUploads.grant({ fields: { ...fields, processingServerId: id }, files, direct },
    "https://primary.example.com"), { workerIssue: "resumeDirect" });
  await assert.rejects(manager.process(id, { direct, checkpoint: async () => {} }), { workerIssue: "resumeDirect" });
  assert.deepEqual([state.runs, state.uploads], [0, 0]);
  await manager.preflight(worker, { sourceKind: "embedded" }, files);
  health.protocol = "video-blog/2";
  const report = await manager.manage("POST", id + "/check", { diagnose: true });
  assert.equal(report.capabilities.compatibility, "incompatible");
  await assert.rejects(manager.manage("PUT", "default", { id }), /协议/);
  await assert.rejects(manager.check(worker), /协议/);
  assert.equal(state.created, 0);
});

test("an old relay must prove single-track input locally before admission, then upgrade without re-pairing", async t => {
  const { state, config, root, input, manager, add } = await peer(t);
  const { id } = await add();
  const api = loadServer(root, ffmpeg, ffprobe);
  const mixed = createVideoWorkers({ ...config, canProbeAudio: () => api.commandAvailable(ffprobe), probeAudio: api.countRelayAudioTracks });
  await mixed.init();
  const metadata = { sourceKind: "embedded", masterType: "sdr", mode: "copy" };
  const files = [];
  for (const count of [1, 2]) {
    const tempPath = path.join(root, count + ".mp4");
    await promisify(execFile)(ffmpeg, ["-v", "error", "-f", "lavfi", "-i", "testsrc2=size=64x64:duration=0.25",
      "-f", "lavfi", "-i", "sine=duration=0.25", "-map", "0:v", "-map", "1:a", ...(count === 2 ? ["-map", "1:a"] : []),
      "-c:v", "libx264", "-c:a", "aac", tempPath]);
    files.push({ field: "video", originalName: "movie.mp4", tempPath, size: (await fs.stat(tempPath)).size });
  }
  state.health.maxBytes = 1024 ** 2;
  await manager.preflight(manager.resolve(id), metadata, files);
  delete state.health.features;
  const legacy = await manager.check(manager.resolve(id));
  assert.equal(legacy.features.multiAudio, null);
  assert.equal(legacy.primaryProbe, false);
  await assert.rejects(manager.preflight(manager.resolve(id), metadata, files), /音轨/);
  const playlist = [{ field: "masterPackage", name: "folder/master.m3u8", size: 96 }];
  const hls = { sourceKind: "hls_package", mode: "copy", masterType: "hdr10" };
  await assert.rejects(mixed.preflight(mixed.resolve(id), hls, playlist), { workerIssue: "audioUnknown" });
  await mixed.preflight(mixed.resolve(id), { ...hls, projectId: "10" }, playlist);
  await manager.preflight(manager.resolve(id), { ...hls, masterType: "sdr" }, playlist);
  const submit = inputs => mixed.process(id, { files: inputs, metadata, generateSdr: false, folder: root, checkpoint: async () => {} });
  await assert.rejects(submit([files[1]]), /多条音轨/);
  await assert.rejects(submit([files[0], { ...files[1], field: "sdrVideo" }]), /多条音轨/);
  await assert.rejects(submit([{ ...files[0], tempPath: path.join(root, "missing.mp4") }]), /FFprobe/);
  assert.deepEqual([state.created, state.uploads, state.runs], [0, 0, 0]);
  await submit([files[0]]);
  state.health.features = { multiAudio: true };
  await submit([files[1]]);
  assert.deepEqual([state.created, state.uploads, state.runs], [2, 2, 2]);
  assert.equal(mixed.resolve(id).origin, input.origin);
});

test("one-time pairing expires, preserves the node ID and keeps both credentials private", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "worker-invite-"));
  let time = 1000000;
  const token = crypto.randomUUID();
  const env = workerEnvironment({ VIDEO_WORKER_ROOT: root, VIDEO_WORKER_PORT: "0", VIDEO_WORKER_TOKEN: token });
  const server = await startVideoWorker({ env, managerRoot: root, now: () => time,
    sendJson: (res, status, data) => res.writeHead(status).end(JSON.stringify(data)),
    probe: async () => ({ ffmpeg: true, ffprobe: true, zscale: true }) });
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    for (let i = 0; i < 100 && await workerControl(root); i++) await new Promise(resolve => setTimeout(resolve, 10));
    await fs.rm(root, { recursive: true, force: true });
  });
  const origin = "http://127.0.0.1:" + server.address().port;
  const manager = createVideoWorkers({ env: { VIDEO_WORKER_ORIGINS: origin }, root });
  const issue = () => workerControl(root, "invite");
  const join = (code, options) => manager.manage("PUT", "connect", { name: "Workstation", origin, code, ...options });
  const expired = await issue();
  assert.equal(expired.expiresAt, time + 300000);
  time = expired.expiresAt;
  await assert.rejects(join(expired.code), /配对码/);
  const replaced = await issue();
  const current = await issue();
  await assert.rejects(join(replaced.code), /配对码/);
  await assert.rejects(join(current.code, { origin: "https://unregistered.example.test" }), { statusCode: 403 });
  const health = value => fetch(origin + "/v1/health", { headers: { Authorization: "Bearer " + value } });
  assert.equal((await health(current.code)).status, 401);
  const paired = await join(current.code);
  assert.equal(paired.defaultId, "local");
  assert.equal(paired.capabilities.capacity, 1);
  assert.ok(paired.capabilities.latencyMs >= 0);
  const delegated = manager.resolve(paired.id).token;
  assert.ok(delegated !== token && delegated !== current.code);
  assert.equal((await health(delegated)).status, 200);
  const changed = delegated.slice(0, -1) + (delegated.endsWith("a") ? "b" : "a");
  assert.equal((await health(changed)).status, 401);
  await assert.rejects(join(current.code), /配对码/);
  const next = await issue();
  const updated = await join(next.code, { setDefault: true });
  assert.equal(updated.defaultId, paired.id);
  assert.ok(manager.resolve(paired.id).token !== delegated);
  const status = await workerControl(root);
  assert.equal(status.lastContact, time);
  const list = await manager.manage("GET", "connections");
  assert.equal(list.servers.length, 1);
  assert.equal(list.servers[0].origin, origin);
  for (const secret of [token, current.code, next.code, delegated, manager.resolve(paired.id).token]) {
    assert.ok(!JSON.stringify([status, paired, list, updated]).includes(secret));
  }
  assert.ok(!(await fs.readFile(path.join(root, "processing-servers.json"), "utf8")).includes(next.code));
});

test("batch framing verifies boundaries and refuses damaged, truncated and oversized returns", async t => {
  const root = await directory(t);
  const signal = new AbortController().signal;
  async function receive(name, data) {
    const files = ["a", "", "bcd"].map((s, i) => ({ target: path.join(root, name + i), size: s.length,
      sha256: crypto.createHash("sha256").update(s).digest("hex") }));
    return receiveFiles(Readable.from(data.map(s => Buffer.from(s))), files, signal);
  }
  await receive("ok", ["abc", "d"]);
  assert.equal(await fs.readFile(path.join(root, "ok2"), "utf8"), "bcd");
  assert.equal((await fs.stat(path.join(root, "ok1"))).size, 0);
  await assert.rejects(receive("short", ["ab"]), /不完整/);
  await assert.rejects(receive("long", ["abcd", "e"]), /超过/);
  await assert.rejects(receive("wrong", ["z", "bcd"]), /校验失败/);
  await assert.rejects(fs.stat(path.join(root, "wrong2")), { code: "ENOENT" });
  await assert.rejects(receive("ok", ["abcd"]), { code: "EEXIST" });
});

test("a real worker batches small files and survives a dropped wait without restarting the job", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "worker-batch-"));
  const token = crypto.randomUUID();
  const env = workerEnvironment({ VIDEO_WORKER_ROOT: root, VIDEO_WORKER_TOKEN: token, VIDEO_WORKER_PORT: "0" });
  const api = loadServer(root);
  const release = Promise.withResolvers();
  let runs = 0;
  const server = await startVideoWorker({ env, readJsonBody: api.readJsonBody, sha256File: api.sha256File,
    sendJson: (res, status, value) => res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(value)),
    probe: async () => ({ ffmpeg: true, ffprobe: true }),
    compute: async job => {
      runs++;
      await release.promise;
      const directory = path.join(job.folder, "output");
      await fs.mkdir(directory);
      for (const file of job.files) await fs.copyFile(file.tempPath, path.join(directory, file.originalName));
      return { primary: { directory } };
    }
  });
  t.after(async () => {
    release.resolve();
    await new Promise(resolve => server.close(resolve));
    await fs.rm(root, { recursive: true, force: true, maxRetries: 3 });
  });
  const routes = [];
  let waits = 0;
  server.on("request", (req, res) => {
    routes.push(req.method + " " + req.url);
    if (!req.url.endsWith("/wait")) return;
    // The first status connection drops while computation is still blocked.
    // Only a new waiter for this job may release it.
    if (++waits === 1) res.destroy();
    else release.resolve();
  });
  const origin = "http://127.0.0.1:" + server.address().port;
  const manager = createVideoWorkers({ env: { VIDEO_WORKER_ORIGINS: origin, VIDEO_WORKER_TIMEOUT_MS: "8000" }, root });
  const { id } = await manager.manage("POST", "", { token, origin, name: "Batch" });
  const files = [];
  for (let i = 0; i < 65; i++) {
    const tempPath = path.join(root, "source-" + i);
    const size = i === 1 ? 300001 : i + 1;
    await fs.writeFile(tempPath, Buffer.alloc(size, i));
    files.push({ tempPath, field: "masterPackage", originalName: "video-" + i + ".ts", size });
  }
  await manager.process(id, { files, metadata: { sourceKind: "hls_package", masterType: "sdr", mode: "copy" },
    generateSdr: false, folder: root, checkpoint: async () => {} });
  assert.equal(runs, 1);
  for (const file of files) assert.deepEqual(await fs.readFile(path.join(root, "primary", file.originalName)), await fs.readFile(file.tempPath));
  assert.equal(routes.filter(r => r.includes("/inputs/")).length, 2);
  assert.equal(routes.filter(r => r.includes("/outputs/")).length, 2);
  assert.equal(waits, 2);
  assert.equal(routes.filter(r => r.endsWith("/run")).length, 1);
  assert.equal(routes.filter(r => r === "POST /v1/jobs").length, 1);
  assert.deepEqual(await fs.readdir(env.MEDIA_ROOT), []);
});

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
  api.createOrUpdateDirectusRecords = async (_, source, playlist, _probe, _files, _sidecar, evidence) => {
    await evidence.beforeWrite();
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
        const video = { uri: "media.m3u8", method: "decoded-sha256", frames: 1, maxSkew: 0,
          sequenceSha256: crypto.createHash("sha256").update("frame").digest("hex") };
        return { type, probe, sourceContract: contract, outputContract: contract, outputProbe: probe,
          verification: { status: "ready", errors: [], playlistSha256: crypto.createHash("sha256").update(master).digest("hex"),
            hlsVariants: [{ uri: "media.m3u8", audioTracks: 0, segmentCount: 1 }],
            content: { status: "passed", video: [video], audio: [] } } };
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

async function directCompute(t, kind, type, mode, source, tools) {
  const root = await directory(t);
  const api = loadServer(root, ffmpeg, ffprobe);
  const id = crypto.randomUUID();
  const folder = path.join(root, id);
  await fs.mkdir(folder);
  const files = [];
  const sources = await source(folder);
  for (const [index, item] of sources.entries()) {
    const tempPath = path.join(folder, "input-" + index);
    await fs.copyFile(item.path, tempPath);
    files.push({ field: item.field, tempPath, originalName: item.name, size: (await fs.stat(tempPath)).size });
  }
  return api.mediaContext.run({ workerRoot: folder, signal: AbortSignal.timeout(90000) },
    () => api.computeVideoJob({ id, folder, files, direct: true, generateSdr: true,
      fields: { sourceKind: kind, masterType: type, mode } }, tools));
}

test("local, relay and direct copies keep VFR packets and verify the closed-GOP playback alternative", async t => {
  const root = await directory(t);
  const api = loadServer(root, ffmpeg, ffprobe);
  const source = path.join(root, "vfr.mp4");
  await promisify(execFile)(ffmpeg, ["-v", "error", "-f", "lavfi", "-i", "testsrc2=size=160x96:rate=24:duration=9",
    "-f", "lavfi", "-i", "sine=sample_rate=48000:duration=9", "-f", "lavfi", "-i", "sine=frequency=720:sample_rate=44100:duration=9",
    "-map", "0:v", "-map", "1:a", "-map", "2:a", "-vf", "select='lt(n,60)+not(mod(n,2))'", "-fps_mode", "passthrough",
    "-video_track_timescale", "600", "-c:a", "aac", "-c:v", "libx265", "-preset", "ultrafast", "-x265-params",
    "log-level=error:pools=1:keyint=24:min-keyint=24:scenecut=0:open-gop=1:bframes=3:b-adapt=0:colorprim=bt709:transfer=bt709:colormatrix=bt709",
    "-tag:v", "hvc1", source]);
  const fields = { mode: "copy", masterType: "sdr", sourceKind: "embedded" };
  for (const route of ["local", "relay", "direct"]) {
    const id = crypto.randomUUID();
    const folder = path.join(root, id);
    await fs.mkdir(folder);
    const tempPath = path.join(folder, "input");
    await fs.copyFile(source, tempPath);
    const file = { field: "video", filename: "take.mp4", originalName: "take.mp4", tempPath, size: (await fs.stat(source)).size };
    const metadata = { ...fields, slug: id, storageTargetId: "local" };
    const result = await api.mediaContext.run({ signal: AbortSignal.timeout(30000), workerRoot: route === "local" ? undefined : folder }, async () => {
      if (route === "local") {
        const prepared = await api.prepareVideoPrimary({ fields, files: { videos: [file] }, file }, metadata);
        return prepared.finalized;
      }
      const job = await api.computeVideoJob({ id, folder, files: [file], fields, direct: route === "direct", generateSdr: false });
      return api.importWorkerRendition(job.primary.directory, job.primary, { ...metadata, slug: "import-" + id }, []);
    });
    const report = result.verification.content;
    assert.equal(report.status, "passed");
    assert.deepEqual(Array.from(report.video, track => [track.method, track.frames]), [["decoded-sha256", 138], ["reference", 138]]);
    assert.equal(report.audio.length, 2);
    const targets = new Set();
    for (const uri of ["media_0.m3u8", "media_1.m3u8", "media_2.m3u8", "avc/media.m3u8"]) {
      const text = await fs.readFile(path.join(path.dirname(result.playlistPath), uri), "utf8");
      targets.add(text.match(/#EXT-X-TARGETDURATION:(\d+)/)[1]);
    }
    assert.equal(targets.size, 1);
  }
});

test("a low-rate track keeps its sync after AAC priming but a real audio shift fails", async t => {
  const root = await directory(t);
  const api = loadServer(root, ffmpeg, ffprobe);
  for (const rate of [8000, 16000, 22050, 44100]) {
    const folder = path.join(root, String(rate));
    await fs.mkdir(folder);
    const source = path.join(folder, "markers.mov");
    await promisify(execFile)(ffmpeg, ["-v", "error", "-f", "lavfi", "-i", "testsrc2=size=128x72:rate=24:duration=3",
      "-f", "lavfi", "-i", `aevalsrc='if(eq(mod(n,${2 * rate}),${rate / 2}),0.8,0)':s=${rate}:d=3`,
      "-c:v", "libx264", "-c:a", "pcm_s16le", source]);
    const before = await api.probeVideo(source);
    const hls = await api.generateHls(source, folder, { mode: "copy", masterType: "sdr" }, before);
    const after = await api.probeVideo(hls.mediaPlaylistPath);
    assert.equal(Number(after.audio_streams[0].sample_rate), rate === 44100 ? rate : 48000);
    const options = { ffmpeg, before, source, signal: AbortSignal.timeout(30000) };
    const result = await checkMediaContent({ ...options, after, output: hls.mediaPlaylistPath });
    assert.equal(result.audio[0].discontinuities, 0);
    if (rate !== 16000) continue;
    // Also exercise a pre-existing HLS rendition without the new resampler.
    // The audio clock starts 64 ms early but the markers are exactly in sync.
    const legacy = path.join(folder, "legacy.m3u8");
    await promisify(execFile)(ffmpeg, ["-v", "error", "-i", source, "-c:v", "copy", "-c:a", "aac",
      "-hls_segment_type", "fmp4", "-hls_fmp4_init_filename", "legacy-init.mp4", "-hls_playlist_type", "vod", legacy],
    { cwd: folder });
    const primed = await api.probeVideo(legacy);
    assert.ok(primed.start_time - primed.audio_streams[0].start_time > 0.06);
    const aligned = await checkMediaContent({ ...options, output: legacy, after: primed });
    assert.ok(Math.abs(aligned.audio[0].offsetSamples - 512) <= 1);
    const delayed = path.join(folder, "delayed.mov");
    await promisify(execFile)(ffmpeg, ["-v", "error", "-i", source, "-itsoffset", "0.2", "-i", source,
      "-map", "0:v", "-map", "1:a", "-c", "copy", delayed]);
    await assert.rejects(checkMediaContent({ ...options, output: delayed, after: await api.probeVideo(delayed) }), /audio\/video sync/);
  }
});

test("a direct job stops before packaging if the actual media requires an unavailable HDR conversion", async t => {
  let work;
  const source = async folder => {
    work = folder;
    return [{ field: "video", name: "take.mp4", path: path.join(__dirname, "fixtures/dolby-p84-amve.mp4") }];
  };
  await assert.rejects(directCompute(t, "embedded", "dolby_vision", "copy", source,
    { hevc: true, libx264: true, libplacebo: true, vulkan: false }), { workerIssue: "encoder" });
  assert.equal((await fs.readdir(work, { recursive: true })).some(name => name.endsWith(".m3u8")), false);
});

test("direct Dolby Vision delivery checks both the RPU-preserving HLS and rendered SDR reference", async t => {
  const result = await directCompute(t, "embedded", "dolby_vision", "copy", async () => [
    { field: "video", name: "take.mp4", path: path.join(__dirname, "fixtures/dolby-p84-amve.mp4") }
  ]);
  assert.equal(result.primary.verification.content.video[0].frames, 12);
  assert.equal(result.primary.outputContract.dolbyMetadata.rpuCount, 12);
  assert.equal(result.secondary.kind, "derivative");
  const [reference, exact] = result.secondary.verification.content.video;
  assert.equal(reference.engine, "libplacebo");
  assert.equal(reference.frames, 12);
  assert.equal(exact.frames, 12);
  assert.equal(exact.method, "decoded-sha256");
});

test("direct IMF delivery checks cropped RGB reference, synchronized audio and both HLS outputs", async t => {
  const result = await directCompute(t, "master_package", "dolby_vision", "copy", async folder => {
    const { createImfFixture } = require("./helpers/imf-fixture.cjs");
    const imf = await createImfFixture(folder, ffmpeg, true);
    return imf.files.map(item => ({ field: "masterPackage", name: item.filename, path: item.packagePath }));
  });
  for (const part of [result.primary, result.secondary]) {
    assert.equal(part.verification.content.video.length, 2);
    assert.equal(part.verification.content.video[0].frames, 12);
    assert.equal(part.verification.content.audio.length, 2);
  }
});

test("direct SDR transcodes preserve variable frame intervals and verify the filtered reference and AAC audio", async t => {
  const result = await directCompute(t, "embedded", "sdr", "transcode", async folder => {
    const file = path.join(folder, "take.mov");
    await promisify(execFile)(ffmpeg, ["-v", "error", "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=24:duration=2",
      "-f", "lavfi", "-i", "sine=sample_rate=48000:duration=2", "-vf", "select='lt(n,24)+not(mod(n,2))'",
      "-fps_mode", "passthrough", "-c:a", "pcm_s16le", "-c:v", "libx264",
      "-x264-params", "colorprim=bt709:transfer=bt709:colormatrix=bt709", "-pix_fmt", "yuv420p",
      "-color_primaries", "bt709", "-color_trc", "bt709", "-colorspace", "bt709", "-color_range", "tv",
      "-chroma_sample_location", "left", file]);
    return [{ field: "video", name: "take.mov", path: file }];
  });
  assert.equal(result.primary.verification.content.video[0].method, "reference");
  assert.equal(result.primary.verification.content.video[0].frames, 36);
  assert.equal(result.primary.verification.content.audio.length, 1);
});

test("copy and transcode expose both PCM tracks as distinct HLS audio renditions and detect a swap", async t => {
  const root = await directory(t);
  const api = loadServer(root, ffmpeg, ffprobe);
  const input = path.join(root, "two.mov");
  await promisify(execFile)(ffmpeg, ["-v", "error", "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=24:duration=2",
    "-f", "lavfi", "-i", "sine=frequency=330:sample_rate=48000:duration=2",
    "-f", "lavfi", "-i", "sine=frequency=770:sample_rate=44100:duration=2",
    // QuickTime MOV uses the bibliographic code for Chinese.
    "-map", "0:v", "-map", "1:a", "-map", "2:a", "-metadata:s:a:0", "language=eng", "-metadata:s:a:1", "language=chi",
    "-disposition:a:0", "0", "-disposition:a:1", "default", "-c:a", "pcm_s16le", "-c:v", "libx264",
    "-x264-params", "colorprim=bt709:transfer=bt709:colormatrix=bt709", "-pix_fmt", "yuv420p",
    "-color_primaries", "bt709", "-color_trc", "bt709", "-colorspace", "bt709", "-color_range", "tv",
    "-chroma_sample_location", "left", input]);
  for (const mode of ["copy", "transcode"]) {
    const result = await directCompute(t, "embedded", "sdr", mode, async () => [
      { field: "video", name: "two.mov", path: input }
    ]);
    const { directory, verification } = result.primary;
    const master = path.join(directory, "master.m3u8");
    const text = await fs.readFile(master, "utf8");
    assert.match(text, /#EXT-X-STREAM-INF:.*AUDIO="audio"/);
    assert.match(text, /#EXT-X-MEDIA:.*LANGUAGE="eng".*DEFAULT=NO/);
    assert.match(text, /#EXT-X-MEDIA:.*LANGUAGE="chi".*DEFAULT=YES/);
    const audio = verification.content.audio;
    assert.equal(audio.length, 2);
    assert.notEqual(audio[0].alternate, audio[1].alternate);
    assert.equal(audio[0].track, 0);
    assert.equal(audio[1].track, 1);
    const streams = await api.mediaContext.run({ workerRoot: directory }, () => api.probeMediaStreams(master));
    assert.equal(streams.filter(stream => stream.codec_type === "audio" && stream.codec_name === "aac").length, 2);
    const other = path.join(directory, audio[1].alternate);
    const after = await api.mediaContext.run({ workerRoot: directory }, () => api.probeMediaStreams(other));
    await assert.rejects(checkMediaContent({ ffmpeg, audioOnly: true, signal: AbortSignal.timeout(15000),
      source: input, before: { audio_streams: [result.primary.probe.audio_streams[0]] },
      output: other, after: { audio_streams: after } }), /audio content/);
  }
});

test("the primary rejects mismatched reports and corrupt bytes, then reuses only a verified original", async t => {
  const root = await directory(t);
  const hash = bytes => crypto.createHash("sha256").update(bytes).digest("hex");
  const source = Buffer.from("archived media");
  const playlist = Buffer.from("#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=100\nmedia.m3u8\n");
  const media = Buffer.from("#EXTM3U\n#EXTINF:1,\nchunk.ts\n#EXT-X-ENDLIST\n");
  const input = { field: "masterPackage", name: "source/chunk.ts", size: source.length };
  const direct = { id: crypto.randomUUID(), attempt: crypto.randomUUID(), roots: [hash(hash(source))],
    directory: path.join(root, "delivery") };
  const manifest = {
    version: DELIVERY, id: direct.id, receipt: crypto.randomUUID(),
    sources: [{ ...input, sha256: hash(source), chunkRoot: direct.roots[0] }],
    outputs: [["master.m3u8", playlist], ["media.m3u8", media], ["chunk.ts", source]].map(([name, data]) =>
      ({ group: "primary", name, size: data.length, sha256: hash(data) })),
    primary: { outputProbe: { audio_streams: [] }, verification: {
      status: "ready", playlistSha256: hash(playlist), hlsVariants: [{ uri: "media.m3u8", audioTracks: 0 }],
      content: { status: "passed", audio: [], video: [{ uri: "media.m3u8", method: "decoded-sha256",
        frames: 24, sequenceSha256: hash("frame-sequence"), maxSkew: 0 }] }
    } }
  };
  const requests = [], receipts = [];
  const folder = path.join(root, "received");
  const files = [{ originalName: input.name, tempPath: path.join(root, "original") }];
  let result = structuredClone(manifest);
  let corrupt = true;
  const retrieve = () => retrieveDirect({ direct, inputs: [input], files, folder, generateSdr: false,
    timeout: 30000, outputLimit: 1024, metadata: { mode: "copy" },
    checkpoint: async (phase, _, cleanup, receipt) => { if (receipt) receipts.push(receipt); },
    async request(route) {
      if (route.endsWith("/run")) return { state: "ready", result };
      const suffix = route.split("/files/")[1];
      requests.push(suffix);
      const [index, count = 1] = suffix.split("/").map(Number);
      const data = [source, playlist, corrupt ? Buffer.alloc(media.length) : media, source];
      return new Response(Buffer.concat(data.slice(index, index + count)));
    }
  });
  for (const [change, reason] of [
    [r => { r.sources[0].chunkRoot = hash("other"); }, /浏览器/],
    [r => { r.outputs[0].sha256 = hash("other"); }, /主播放列表/],
    [r => { r.primary.verification.content.video = []; }, /校验记录/],
    [r => { r.primary.verification.content.video[0].maxSkew = .1; }, /时间轴/],
    [r => { r.primary.outputProbe.audio_streams.push({ channels: 2 }); }, /音视频轨道/],
    [r => { r.secondary = { failed: true }; }, /版本不完整/]
  ]) {
    result = structuredClone(manifest);
    change(result);
    await assert.rejects(retrieve(), reason);
  }
  assert.deepEqual(requests, []);
  result = structuredClone(manifest);
  await assert.rejects(retrieve(), /校验失败/);
  assert.deepEqual(receipts, []);
  await assert.rejects(fs.stat(path.join(root, "delivery.json")), { code: "ENOENT" });
  corrupt = false;
  const accepted = await retrieve();
  assert.equal(accepted.primary.verification.delivery.reusedBytes, source.length);
  assert.deepEqual(requests, ["0/3", "2"]);
  assert.deepEqual(receipts, [manifest.receipt]);
  assert.deepEqual(await fs.readFile(path.join(folder, "primary/chunk.ts")), source);
  assert.deepEqual(await fs.readFile(path.join(folder, "primary/media.m3u8")), media);
});

test("an immediate stale worker wait cannot spin past the direct processing deadline", async () => {
  let waits = 0;
  await assert.rejects(retrieveDirect({
    direct: { id: crypto.randomUUID(), attempt: crypto.randomUUID() },
    timeout: 100, checkpoint: async () => {}, generateSdr: false,
    async request(route) {
      if (route.endsWith("/wait")) assert.equal(++waits, 1, "the retry should be sleeping");
      return { state: "processing" };
    }
  }), { name: "AbortError" });
  assert.equal(waits, 1);
});

test("concurrent direct grants share the pending byte budget and a failed journal ends the long poll", async t => {
  const root = await directory(t);
  const token = crypto.randomUUID(), page = "https://author.example.test";
  const api = loadServer(root);
  const worker = await startVideoWorker({
    env: workerEnvironment({ VIDEO_WORKER_TOKEN: token, VIDEO_WORKER_ROOT: root,
      VIDEO_WORKER_PORT: "0", VIDEO_WORKER_MAX_BYTES: "100" }),
    readJsonBody: api.readJsonBody, sha256File: api.sha256File,
    probe: async () => ({ ffmpeg: true, ffprobe: true }),
    sendJson: (res, code, body) => res.writeHead(code).end(JSON.stringify(body)),
    compute: async job => {
      // Fail the atomic replacement after the durable "processing" step.
      await fs.mkdir(path.join(root, "direct", job.id, "session.json.next"));
      throw new Error("isolated disk fault");
    }
  });
  t.after(() => new Promise(resolve => { worker.close(resolve); worker.closeAllConnections(); }));
  const origin = "http://127.0.0.1:" + worker.address().port;
  const primary = createVideoWorkers({ root, env: { VIDEO_WORKER_ORIGINS: origin, VIDEO_WORKER_DIRECT_ORIGINS: origin } });
  const { id } = await primary.manage("POST", "", { name: "Single slot", origin, token });
  const files = [{ field: "video", name: "test.mp4", size: 75 }];
  const sessions = Array.from({ length: 4 }, () => ({
    files, chunkBytes: 4 * 1024 ** 2, fields: { processingServerId: id, sourceKind: "embedded" },
    direct: { id: crypto.randomUUID(), attempt: crypto.randomUUID() }
  }));
  const requests = await Promise.allSettled(sessions.map(s => primary.directUploads.grant(s, page)));
  assert.equal(requests.filter(r => r.status === "fulfilled").length, 1);
  assert.ok(requests.every(r => r.status === "fulfilled" || /空间不足/.test(r.reason.message)));
  const index = requests.findIndex(r => r.status === "fulfilled");
  const session = sessions[index], grant = requests[index].value;
  assert.deepEqual(await fs.readdir(path.join(root, "direct")), [session.direct.id]);
  const body = Buffer.alloc(75, 34);
  const checksum = crypto.createHash("sha256").update(body).digest("hex");
  const response = await fetch(grant.url + "/0", { method: "PATCH", body, headers: {
    Origin: page, Authorization: "Bearer " + grant.token, "Content-Type": "application/octet-stream",
    "Upload-Offset": "0", "Upload-Checksum": checksum
  } });
  assert.equal(response.status, 200);
  session.direct.roots = [crypto.createHash("sha256").update(checksum).digest("hex")];
  await primary.directUploads.seal(session, session.direct.roots);
  await assert.rejects(primary.process(id, {
    files: [{ ...files[0], originalName: files[0].name }], direct: session.direct,
    metadata: { mode: "copy" }, generateSdr: false, checkpoint: async () => {},
    signal: AbortSignal.timeout(5000)
  }), /日志/);
  assert.equal((await primary.check(primary.resolve(id))).active, 0);
  assert.deepEqual(await fs.readFile(path.join(root, "direct", session.direct.id, "0.bin")), body);
});

for (const mib of [1, 4]) test(`${mib} MiB direct uploads resume across reboot and truncated delivery without re-encoding`, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "worker-inbox-"));
  const token = crypto.randomUUID(), page = "https://primary.example.test";
  const api = loadServer(root);
  const env = workerEnvironment({ VIDEO_WORKER_TOKEN: token, VIDEO_WORKER_ROOT: root, VIDEO_WORKER_PORT: "0" });
  const hash = bytes => crypto.createHash("sha256").update(bytes).digest("hex");
  const chunkBytes = mib * 1024 ** 2;
  const prefix = Buffer.alloc(chunkBytes, 97);
  const tail = Buffer.from("a short final chunk");
  const bytes = Buffer.concat([prefix, tail]);
  let worker, time = Date.now(), runs = 0, interrupt = true, resumed;
  const partialResponse = Promise.withResolvers();
  const options = {
    env, now: () => time, readJsonBody: api.readJsonBody, sha256File: api.sha256File,
    probe: async () => ({ ffmpeg: true, ffprobe: true }),
    sendJson: (res, code, body) => res.writeHead(code).end(JSON.stringify(body)),
    compute: async job => {
      runs++;
      assert.deepEqual(await fs.readFile(job.files[0].tempPath), bytes);
      const directory = path.join(job.folder, "hls");
      await fs.mkdir(directory);
      const text = "#EXTM3U\n#attempt " + runs + "\n";
      await fs.writeFile(path.join(directory, "master.m3u8"), text);
      const video = [{ method: "decoded-sha256", frames: 1, uri: "media.m3u8", sequenceSha256: hash(bytes), maxSkew: 0 }];
      return { primary: { directory, verification: { status: "ready", playlistSha256: hash(text),
        hlsVariants: [{ uri: "media.m3u8", audioTracks: 0 }],
        content: { status: "passed", video, audio: [] } } } };
    }
  };
  async function stop() {
    if (!worker) return;
    await new Promise(resolve => worker.close(resolve));
    worker = null;
    for (let i = 0; i < 100; i++) {
      if (!await fs.stat(env.MEDIA_ROOT + ".lock").catch(() => null)) break;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  }
  const proxy = http.createServer((req, res) => {
    const upstream = http.request({ hostname: "127.0.0.1", port: worker.address().port, path: req.url,
      method: req.method, headers: req.headers }, response => {
      res.writeHead(response.statusCode, response.headers);
      if (req.url.includes("/files/") && interrupt) {
        interrupt = false;
        let sent = 0;
        response.on("data", data => {
          if (sent === 1234) return;
          const part = data.subarray(0, 1234 - sent);
          res.write(part);
          sent += part.length;
          if (sent === 1234) partialResponse.resolve(res);
        });
        return;
      }
      if (req.headers.range) resumed = req.headers.range;
      response.pipe(res);
    });
    upstream.on("error", () => res.destroy());
    req.pipe(upstream);
  });
  t.after(async () => {
    await new Promise(resolve => proxy.close(resolve));
    await stop();
    await fs.rm(root, { recursive: true, force: true });
  });
  worker = await startVideoWorker(options);
  env.PORT = String(worker.address().port);
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  const control = "http://127.0.0.1:" + proxy.address().port;
  const origin = "http://127.0.0.1:" + env.PORT;
  const config = { root, env: { VIDEO_WORKER_ORIGINS: control, VIDEO_WORKER_DIRECT_ORIGINS: control + "=" + origin } };
  const primary = createVideoWorkers(config);
  const { id } = await primary.manage("POST", "", { name: "Direct", origin: control, token });
  assert.equal((await primary.check(primary.resolve(id))).directChunkBytes, 4 * 1024 ** 2);
  const direct = { id: crypto.randomUUID(), attempt: crypto.randomUUID(), chunkBytes, directory: path.join(root, "delivery") };
  const session = { direct, chunkBytes, fields: { processingServerId: id, sourceKind: "embedded" },
    files: [{ field: "video", name: "movie.mp4", size: bytes.length }] };
  const empty = { ...session, direct: { id: crypto.randomUUID() } };
  const unused = await primary.directUploads.grant(empty, page);
  assert.equal(await primary.directUploads.expireEmpty(empty), false);
  time = unused.expiresAt;
  assert.equal(await primary.directUploads.expireEmpty(empty), true);
  assert.deepEqual(await primary.directUploads.offsets(empty), []);
  const grant = await primary.directUploads.grant(session, page);
  const headers = { Origin: page, Authorization: "Bearer " + grant.token };
  assert.equal((await fetch(origin + "/v1/health", { headers })).status, 401);
  assert.equal((await fetch(grant.url + "/0", { headers: { ...headers, Origin: "https://other.example.test" } })).status, 403);
  const patch = (permit, data, offset) => fetch(permit.url + "/0", { method: "PATCH", headers: {
    Origin: page, Authorization: "Bearer " + permit.token, "Content-Type": "application/octet-stream",
    "Upload-Offset": String(offset), "Upload-Checksum": hash(data)
  }, body: data });
  assert.equal((await (await fetch(grant.url + "/0", { headers })).json()).chunkBytes, chunkBytes);
  assert.equal((await patch(grant, prefix, 0)).status, 200);
  assert.equal((await patch(grant, prefix, 0)).status, 409);
  time = grant.expiresAt;
  assert.equal(await primary.directUploads.expireEmpty(session), false);
  assert.equal((await patch(grant, tail, prefix.length)).status, 401);
  await stop();
  if (mib === 1) {
    // Simulate a pre-upgrade inbox with a confirmed prefix and no size field.
    const filename = path.join(root, "direct", direct.id, "session.json");
    const previous = JSON.parse(await fs.readFile(filename, "utf8"));
    delete previous.chunkBytes;
    await fs.writeFile(filename, JSON.stringify(previous));
  }
  worker = await startVideoWorker(options);
  const changedSize = (mib === 1 ? 4 : 1) * 1024 ** 2;
  await assert.rejects(primary.directUploads.grant({ ...session, chunkBytes: changedSize }, page), { workerStatus: 409 });
  const fresh = await primary.directUploads.grant(session, page);
  assert.equal((await fetch(grant.url + "/0", { headers })).status, 403);
  assert.deepEqual(await primary.directUploads.offsets(session), [prefix.length]);
  assert.equal((await patch(fresh, tail, prefix.length)).status, 200);
  await assert.rejects(primary.directUploads.seal(session, [hash("invalid")]), /分块/);
  direct.roots = [hash(hash(prefix) + hash(tail))];
  await primary.directUploads.seal(session, direct.roots);
  await primary.directUploads.seal(session, direct.roots);
  assert.equal((await patch(fresh, tail, prefix.length)).status, 405);
  const dest = path.join(root, "received.mp4");
  const processJob = manager => manager.process(id, {
    direct, files: [{ field: "video", originalName: "movie.mp4", tempPath: dest, size: bytes.length }],
    folder: path.join(root, "return"), generateSdr: false, metadata: { mode: "copy" },
    checkpoint: async (phase, result, cleanup, receipt) => { if (receipt) direct.receipt = receipt; }
  });
  const interrupted = assert.rejects(processJob(primary), { workerTemporary: true });
  const connection = await Promise.race([partialResponse.promise, interrupted]);
  assert.ok(connection, "expected a partial response from the proxy");
  // A socket write callback only acknowledges the sender's buffer. Cut the
  // connection after the real receiver has actually stored the chosen prefix.
  try {
    for (let i = 0; i < 200; i++) {
      const stat = await fs.stat(path.join(direct.directory, "0")).catch(error => {
        if (error.code !== "ENOENT") throw error;
      });
      if (stat?.size === 1234) break;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  } finally { connection.destroy(); }
  await interrupted;
  const partial = (await fs.stat(path.join(direct.directory, "0"))).size;
  assert.equal(partial, 1234);
  await stop();
  time += 8 * 24 * 3600000;
  worker = await startVideoWorker(options);
  const restarted = createVideoWorkers(config);
  await restarted.init();
  await processJob(restarted);
  assert.equal(resumed, "bytes=" + partial + "-");
  assert.equal(runs, 1);
  assert.deepEqual(await fs.readFile(dest), bytes);
  const priorReceipt = direct.receipt;
  const priorAttempt = direct.attempt;
  const runDirect = (attempt, generateSdr) => fetch(origin + "/v1/direct/" + direct.id + "/run", {
    method: "POST", headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: JSON.stringify({ attempt, generateSdr })
  });
  async function retry() {
    await fs.rm(dest, { force: true });
    await fs.rm(path.join(root, "return"), { recursive: true, force: true });
    direct.attempt = crypto.randomUUID();
    return processJob(restarted);
  }
  await retry();
  assert.equal(direct.receipt, priorReceipt);
  assert.equal(runs, 1, "a healthy cache survives a manual retry");
  assert.equal((await runDirect(priorAttempt, false)).status, 409);
  assert.equal((await runDirect(direct.attempt, true)).status, 409);
  assert.equal((await runDirect(direct.attempt, false)).status, 200);
  const cached = path.join(env.MEDIA_ROOT, direct.id, "hls/master.m3u8");
  await fs.writeFile(cached, "#EXTM3U\n#attempt 0\n");
  await retry();
  assert.equal(runs, 2);
  assert.notEqual(direct.receipt, priorReceipt);
  assert.equal(await fs.readFile(path.join(root, "return/primary/master.m3u8"), "utf8"), "#EXTM3U\n#attempt 2\n");
  await fs.unlink(cached);
  await retry();
  assert.equal(runs, 3);
  assert.equal((await fs.readdir(direct.directory)).length, 2);
  await stop();
  const journal = path.join(root, "direct", direct.id, "session.json");
  const saved = JSON.parse(await fs.readFile(journal, "utf8"));
  saved.delivery.primary.verification.content.audio = [{ track: 0, channels: 1, samples: 8000, minCorrelation: 1 }];
  await fs.writeFile(journal, JSON.stringify(saved));
  worker = await startVideoWorker(options);
  assert.equal((await runDirect(priorAttempt, false)).status, 409);
  await retry();
  assert.equal(runs, 4, "byte-identical pre-upgrade outputs need current timing evidence");
  await assert.rejects(restarted.directUploads.release({ ...session, direct: { ...direct, receipt: "wrong" } }));
  assert.deepEqual(await fs.readFile(path.join(root, "direct", direct.id, "0.bin")), bytes);
  await restarted.directUploads.release(session);
  await restarted.directUploads.release(session);
  assert.deepEqual(await fs.readdir(path.join(root, "direct")), []);
});

test("durable relay commands reattach across worker restarts and never repeat a completed encode", async t => {
  const root = await directory(t);
  const api = loadServer(root);
  const env = workerEnvironment({ VIDEO_WORKER_TOKEN: crypto.randomUUID(), VIDEO_WORKER_ROOT: root, VIDEO_WORKER_PORT: "0" });
  const token = env.VIDEO_WORKER_TOKEN;
  const attempt = crypto.randomUUID();
  const headers = { Authorization: "Bearer " + token };
  const file = path.join(root, "clip.mp4");
  await fs.writeFile(file, "test");
  const metadata = { mode: "copy", sourceKind: "embedded", masterType: "sdr" };
  const body = JSON.stringify({ protocol: PROTOCOL, messageId: attempt, ...metadata, clip: "", generateSdr: false,
    files: [{ name: "clip.mp4", field: "video", size: 4 }] });
  const release = Promise.withResolvers(), running = Promise.withResolvers();
  let server, runs = 0, uploads = 0;
  async function start() {
    server = await startVideoWorker({
      env, readJsonBody: api.readJsonBody, sha256File: api.sha256File,
      sendJson: (res, code, value) => res.writeHead(code).end(JSON.stringify(value)),
      probe: async () => ({ ffmpeg: true, ffprobe: true }),
      async compute(job) {
        runs++;
        await job.reporter.stage("transcoding");
        job.reporter.update({ stage: "transcoding", percent: 52 });
        running.resolve();
        await release.promise;
        const directory = path.join(job.folder, "output");
        await fs.mkdir(directory);
        await fs.rename(job.files[0].tempPath, path.join(directory, "clip.ts"));
        return { primary: { directory } };
      }
    });
    env.PORT = String(server.address().port);
    server.on("request", req => { if (req.method === "PUT") uploads++; });
  }
  async function stop() {
    if (!server) return;
    await new Promise(resolve => server.close(resolve));
    server = undefined;
    for (let i = 0; i < 100 && await fs.stat(env.MEDIA_ROOT + ".lock").catch(() => null); i++) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  }
  t.after(async () => { release.resolve(); await stop(); });
  await start();
  const origin = "http://127.0.0.1:" + env.PORT;
  const url = origin + "/v1/jobs/" + attempt;
  const create = payload => fetch(origin + "/v1/jobs", { method: "POST", headers, body: payload });
  assert.equal((await create(body)).status, 201);
  assert.equal((await create(body.replace("clip.mp4", "other.mp4"))).status, 409);
  assert.equal((await fetch(url + "/inputs/0", { method: "PUT", headers, body: "test" })).status, 200);
  await stop();
  await start();
  const saved = await (await create(body)).json();
  assert.deepEqual(saved.received, [crypto.createHash("sha256").update("test").digest("hex")]);
  const run = () => fetch(url + "/run", { method: "POST", headers });
  assert.equal((await run()).status, 202);
  await running.promise;
  assert.equal((await run()).status, 200);
  assert.equal((await fetch(url + "/events?after=0")).status, 401);
  const delta = await (await fetch(url + "/events?after=1", { headers })).json();
  assert.deepEqual(delta.events.map(e => e.type), ["processing", "transcoding"]);
  assert.equal(delta.activity.percent, 52);
  // Preserve the real in-progress checkpoint separately to simulate sudden
  // process loss without editing a journal or killing the test runner.
  const crashRoot = await directory(t);
  await fs.cp(path.join(env.MEDIA_ROOT, attempt), path.join(crashRoot, "jobs", attempt), { recursive: true });
  release.resolve();
  assert.equal((await (await fetch(url + "/wait", { headers })).json()).state, "ready");
  await stop();
  await start();
  const manager = createVideoWorkers({ root, env: { VIDEO_WORKER_ORIGINS: origin } });
  const { id } = await manager.manage("POST", "", { name: "Restart", origin, token });
  const seen = [];
  const messages = { attempt, admitted: true, managedRelease: true, cursor: delta.latestSequence,
    admit: async id => assert.equal(id, attempt), accept: async delta => seen.push(...delta.events) };
  await manager.process(id, { messages, metadata, folder: root, generateSdr: false, checkpoint: async () => {},
    files: [{ field: "video", originalName: "clip.mp4", size: 4, tempPath: file }] });
  assert.deepEqual(seen.map(e => e.type), ["ready"]);
  assert.equal(await fs.readFile(path.join(root, "primary/clip.ts"), "utf8"), "test");
  assert.equal(uploads, 1);
  assert.equal(runs, 1);
  assert.equal((await (await fetch(url, { headers })).json()).state, "ready");
  await manager.discardRelay(id, attempt);
  await manager.discardRelay(id, attempt);
  assert.deepEqual(await fs.readdir(env.MEDIA_ROOT), []);
  // Replaying a known admission after lease loss must not create a new encode.
  await assert.rejects(manager.process(id, { messages, metadata, folder: root, generateSdr: false, checkpoint: async () => {},
    files: [{ field: "video", originalName: "clip.mp4", size: 4, tempPath: file }] }), { workerStatus: 410 });
  assert.equal(uploads, 1);
  assert.equal(runs, 1);
  await stop();
  env.VIDEO_WORKER_ROOT = crashRoot;
  env.MEDIA_ROOT = path.join(crashRoot, "jobs");
  await start();
  const interrupted = await (await create(body)).json();
  assert.equal(interrupted.state, "receiving");
  assert.deepEqual(interrupted.received, saved.received);
  const recovery = await (await fetch(url + "/events?after=" + delta.latestSequence, { headers })).json();
  assert.deepEqual(recovery.events.map(e => e.type), ["recovered"]);
  assert.equal((await run()).status, 202);
  assert.equal((await (await fetch(url + "/wait", { headers })).json()).state, "ready");
  assert.equal(uploads, 1);
  assert.equal(runs, 2);
  await fs.truncate(path.join(env.MEDIA_ROOT, attempt, "work", "output", "clip.ts"), 1);
  assert.equal((await fetch(url + "/outputs/0", { headers })).status, 410);
});

test("worker event cursors reset after compaction and reject gaps, private fields and invalid counters", async () => {
  const { appendEvent, createTaskFeed, remoteDelta } = require("../src/video-task-events.cjs");
  const record = { state: "ready" };
  for (let i = 0; i < 70; i++) record.events = appendEvent(record, "packaging", i);
  const feed = createTaskFeed();
  const snapshot = await feed.read("key", () => record, new URLSearchParams("after=1"));
  assert.equal(snapshot.reset, true);
  assert.equal(snapshot.latestSequence, 70);
  const delta = remoteDelta({ ...snapshot, activity: { stage: "packaging", percent: 101, fps: 24, token: "private",
    resources: { cpu: 88, secret: "private" } } }, 1);
  assert.equal(delta.events.length, 64);
  assert.deepEqual(delta.activity, { stage: "packaging", fps: 24, resources: { cpu: 88 } });
  assert.throws(() => remoteDelta({ ...snapshot, reset: false }, 1), /顺序/);
  snapshot.events[0].type = "publishing";
  assert.throws(() => remoteDelta(snapshot, 1), /类型/);
});

test("real FFmpeg reports measured output time, per-stage percentage and speed without polluting stdout", async t => {
  const root = await directory(t);
  const api = loadServer(root, ffmpeg, ffprobe);
  const samples = [], stages = [];
  const reporter = { stage: async name => stages.push(name), update: sample => samples.push(sample) };
  const result = await api.mediaContext.run({ reporter }, () =>
    api.runProcess(ffmpeg, ["-hide_banner", "-f", "lavfi", "-i", "testsrc2=size=64x64:rate=12:duration=1", "-f", "null", "-"],
      { stage: "transcoding", duration: 1 }));
  assert.deepEqual(stages, ["transcoding"]);
  assert.equal(result.stdout, "");
  const last = samples.at(-1);
  assert.equal(last.stage, "transcoding");
  assert.ok(last.seconds > 0 && last.percent > 0 && last.percent <= 100);
  assert.ok(last.speed > 0 && last.remainingSeconds >= 0);
});

test("automatic candidates exclude full or incompatible nodes, preferring a free compatible GPU", async t => {
  const fast = await peer(t), loaded = await peer(t);
  const manager = createVideoWorkers({ root: fast.root,
    env: { VIDEO_WORKER_ORIGINS: fast.input.origin + "," + loaded.input.origin } });
  const a = await manager.manage("POST", "", fast.input);
  const b = await manager.manage("POST", "", { ...loaded.input, name: "Loaded" });
  const candidates = async () => (await manager.candidates({ sourceKind: "embedded" }, [{ field: "video", size: 1 }])).map(node => node.id);
  loaded.state.health.resources = { gpu: 97 };
  fast.state.health.resources = { gpu: 12 };
  assert.deepEqual(await candidates(), [a.id, b.id]);
  // Missing GPU counters do not prove a machine is idle. An HDR conversion
  // should still prefer a capable worker over a lighter, copy-only relay.
  delete fast.state.health.resources;
  assert.deepEqual(await candidates(), [b.id, a.id]);
  fast.state.health.resources = { gpu: 12 };
  Object.assign(loaded.state.health.capabilities, { vulkan: true, libplacebo: true, libx264: true, aac: true });
  loaded.state.health.features.hdrToSdr = true;
  const hdr = await manager.candidates({ sourceKind: "embedded", masterType: "hdr10" }, [{ field: "video", size: 1 }]);
  assert.deepEqual(hdr.map(node => node.id), [b.id, a.id]);
  const paired = await manager.candidates({ sourceKind: "embedded", masterType: "hdr10" },
    [{ field: "video", size: 1 }, { field: "sdrVideo", size: 1 }]);
  assert.deepEqual(paired.map(node => node.id), [a.id, b.id]);
  fast.state.health.active = 1;
  assert.deepEqual(await candidates(), [b.id]);
  loaded.state.health.protocol = "video-blog/9";
  assert.deepEqual(await candidates(), []);
});

test("an expired admitted relay fails before polling an offline worker", async t => {
  const { manager, add, state } = await peer(t, 1000);
  const { id } = await add();
  const before = state.calls;
  await assert.rejects(manager.checkWaiting(id, Date.now() - 2000), { statusCode: 504 });
  assert.equal(state.calls, before);
});

test("the optional SSH transport only exposes loopback and stops scheduled reconnects on shutdown", t => {
  const { EventEmitter } = require("node:events");
  const { tunnelAddress, startTunnel } = require("../src/video-worker-tunnel.cjs");
  assert.equal(tunnelAddress({}), undefined);
  assert.throws(() => tunnelAddress({ VIDEO_WORKER_SSH_TARGET: "-oProxyCommand=x" }), /SSH/);
  assert.throws(() => tunnelAddress({ VIDEO_WORKER_SSH_TARGET: "host", VIDEO_WORKER_HOST: "0.0.0.0" }), /SSH/);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const processes = [];
  const tunnel = startTunnel(tunnelAddress({ VIDEO_WORKER_SSH_TARGET: "worker@primary" }), 8061, (file, args) => {
    assert.equal(file, "ssh");
    assert.ok(args.includes("127.0.0.1:18061:127.0.0.1:8061"));
    assert.ok(args.includes("BatchMode=yes") && args.includes("StrictHostKeyChecking=yes"));
    const child = new EventEmitter();
    child.kill = () => child.emit("close");
    processes.push(child);
    return child;
  });
  t.after(tunnel.stop);
  processes[0].emit("spawn");
  assert.equal(tunnel.status.state, "running");
  processes[0].emit("close");
  assert.equal(tunnel.status.state, "retrying");
  t.mock.timers.tick(1000);
  assert.equal(processes.length, 2);
  processes[1].emit("close");
  tunnel.stop();
  t.mock.timers.tick(60000);
  assert.equal(processes.length, 2);
});
