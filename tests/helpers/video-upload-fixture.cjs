const http = require("node:http");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { spawn, execFileSync } = require("node:child_process");
const { Transform } = require("node:stream");
const { pipeline } = require("node:stream/promises");
const { startS3Fixture } = require("./s3-fixture.cjs");
const root = path.resolve(__dirname, "../..");
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

/** Real API/Next/FFmpeg with an in-memory CMS and private disposable media. */
async function startFixture({ oss = false, worker = false, managedOrigins = "", direct = false } = {}) {
  const name = managedOrigins ? "manager-worker/api" : worker ? "video-worker" : oss ? "video-upload-oss" : "video-upload";
  const output = path.join(root, "test-results", name);
  await fsp.mkdir(output, { recursive: true });
  await fsp.writeFile(path.join(output, "tsconfig.json"), JSON.stringify({
    extends: "../../apps/web/tsconfig.json",
    include: ["../../apps/web/src/**/*.ts", "../../apps/web/src/**/*.tsx", "../../apps/web/next-env.d.ts"]
  }));
  const temp = await fsp.mkdtemp(path.join(os.tmpdir(), "video-upload-browser-"));
  const nas = path.join(temp, "nas");
  await fsp.mkdir(nas);
  const token = "isolated-video-upload-test";
  const collections = { video_projects: [], video_masters: [] };
  const stats = { patches: [], creates: 0, lostResponses: 0, rate: 0, loseNext: false };
  const children = [];
  const servers = [];
  let cloud;
  const json = (res, data, status = 200) => {
    res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(data));
  };
  const cms = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, "http://fixture");
      if (url.pathname === "/auth/login") return json(res, { data: { access_token: "fixture-cms", expires: 3600000 } });
      const [, , collection, id] = url.pathname.split("/");
      const rows = collections[collection] || [];
      if (req.method === "GET") {
        let selected = rows.filter(row => !id || String(row.id) === id);
        for (const [key, value] of url.searchParams) {
          const match = key.match(/^filter\[(\w+)\]\[_(eq|neq|in)\]$/);
          if (match?.[2] === "in") {
            selected = selected.filter(row => value.split(",").includes(String(row[match[1]])));
            continue;
          }
          if (match) selected = selected.filter(row => match[2] === "eq"
            ? String(row[match[1]]) === value : String(row[match[1]]) !== value);
        }
        // Model an installation whose reverse alias is empty. The actual foreign keys remain readable.
        if (collection === "video_projects") selected = selected.map(row => ({ ...row, masters: [] }));
        if (url.searchParams.get("sort") === "id") selected.sort((a, b) => a.id - b.id);
        const offset = Number(url.searchParams.get("offset") || 0);
        const limit = Number(url.searchParams.get("limit") || 100);
        selected = selected.slice(offset, limit === -1 ? undefined : offset + limit);
        return json(res, { data: id ? selected[0] : selected });
      }
      let data = "";
      for await (const chunk of req) data += chunk;
      const body = data ? JSON.parse(data) : {};
      if (stats.rejectNextSdr && collection === "video_masters" && req.method === "POST" && body.type === "sdr") {
        stats.rejectNextSdr = false;
        return json(res, { errors: [{ message: "Isolated secondary registration failure" }] }, 422);
      }
      const row = req.method === "POST" ? { id: rows.length + 1 } : rows.find(item => String(item.id) === id);
      if (collection === "video_projects" && body.masters) {
        const versions = collections.video_masters;
        for (const patch of body.masters.update || []) Object.assign(versions.find(version => version.id === patch.id), patch);
        for (const child of Array.isArray(body.masters) ? body.masters : body.masters.create || []) {
          versions.push({ ...child, project_id: row.id, id: versions.length + 1 });
        }
        delete body.masters;
      }
      if (row) Object.assign(row, body);
      if (req.method === "POST") rows.push(row);
      return json(res, { data: row || null });
    } catch (error) { json(res, { errors: [{ message: error.message }] }, 500); }
  });
  const listen = async (server, port) => {
    await new Promise((resolve, reject) => { server.once("error", reject); server.listen(port, "127.0.0.1", resolve); });
    servers.push(server);
  };
  const start = (name, args, env) => {
    const log = fs.openSync(path.join(output, `${name}.log`), "w");
    const childEnv = { ...process.env, ...env };
    if (name === "fixture-api" && oss) {
      for (const key of Object.keys(childEnv)) if (key === "CONTENT_STORAGE" || key.startsWith("STORAGE_") || key.startsWith("OSS_")) delete childEnv[key];
    }
    const child = spawn(process.execPath, args, { cwd: root, env: childEnv,
      stdio: ["ignore", log, log] });
    fs.closeSync(log); children.push(child); return child;
  };
  async function ready(url, headers) {
    for (let i = 0; i < 120; i++) {
      try { const response = await fetch(url, { headers }); if (response.ok) return; } catch { /* Wait for the isolated listener. */ }
      await delay(500);
    }
    throw new Error(`Fixture failed to start: ${url}`);
  }
  async function stop(child) {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    child.kill("SIGTERM");
    await Promise.race([new Promise(resolve => child.once("exit", resolve)), delay(3000)]);
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
  async function close() {
    for (const child of children.reverse()) await stop(child);
    for (const server of servers) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
    await cloud?.close();
    await fsp.rm(temp, { recursive: true, force: true });
  }
  try {
    if (oss) cloud = await startS3Fixture();
    await listen(cms, 18055);
    const apiEnv = { HOST: "127.0.0.1", PORT: "18060", DIRECTUS_URL: "http://127.0.0.1:18055",
      VIDEO_WORKER_DIRECT_ORIGINS: direct ? "http://127.0.0.1:18068=http://127.0.0.1:18069" : "",
      DIRECTUS_EMAIL: "fixture@example.invalid", DIRECTUS_PASSWORD: "fixture-only", UPLOAD_API_TOKEN: token,
      // A non-default limit catches clients that only validate against the 12 MiB fallback.
      MAX_ARTICLE_IMAGE_BYTES: String(1024 ** 2),
      MEDIA_ROOT: path.join(temp, "media"), VIDEO_NAS_ROOT: nas, FILM_SCAN_ROOT: path.join(temp, "private/film"),
      VIDEO_UPLOAD_ROOT: path.join(temp, "private/video"), RESOURCE_PROFILE: "low-2gb",
      ...(oss ? { CMS_ENV_FILE: path.join(temp, "cms.env") } : { STORAGE_LOCATIONS: "local", VIDEO_STORAGE: "local" }),
      FFMPEG_PATH: process.env.FFMPEG_PATH || "/opt/homebrew/bin/ffmpeg",
      FFPROBE_PATH: process.env.FFPROBE_PATH || "/opt/homebrew/bin/ffprobe" };
    if (cloud) {
      const storage = { STORAGE_LOCATIONS: "oss,local", STORAGE_OSS_DRIVER: "s3", STORAGE_OSS_BUCKET: "fixture-bucket", STORAGE_OSS_REGION: "cn-hangzhou", STORAGE_OSS_ROOT: "blog_all",
        STORAGE_OSS_ENDPOINT: cloud.endpoint, STORAGE_OSS_KEY: "fixture-key", STORAGE_OSS_SECRET: "fixture-secret" };
      await fsp.writeFile(apiEnv.CMS_ENV_FILE, Object.entries(storage).map(([key, value]) => `${key}=${value}`).join("\n"), { mode: 0o600 });
    }
    const workerOrigin = "http://127.0.0.1:18068";
    const workerToken = require("node:crypto").randomUUID();
    let workerProcess;
    async function startWorker(credential = workerToken) {
      workerProcess = start("compute", ["apps/api/src/server.cjs", "--video-worker"], {
        VIDEO_WORKER_TOKEN: credential, VIDEO_WORKER_HOST: "127.0.0.1", VIDEO_WORKER_PORT: "18068",
        VIDEO_WORKER_ROOT: path.join(temp, "worker"), FFMPEG_PATH: apiEnv.FFMPEG_PATH, FFPROBE_PATH: apiEnv.FFPROBE_PATH
      });
      await ready(workerOrigin + "/v1/health", { Authorization: "Bearer " + credential });
    }
    if (worker) await startWorker();
    if (direct) {
      // Separate browser-facing ingress from the private worker control
      // address. The primary proxy at 18061 must never see these bodies.
      stats.direct = [];
      const ingress = http.createServer((req, res) => {
        if (!req.url.startsWith("/v1/ingest/")) return res.writeHead(404).end();
        const upload = req.method === "PATCH";
        const attempt = upload && { offset: Number(req.headers["upload-offset"]),
          cookie: Boolean(req.headers.cookie), contentLength: Number(req.headers["content-length"]),
          leaked: [workerToken, token].some(secret => req.headers.authorization?.includes(secret)) };
        if (attempt) stats.direct.push(attempt);
        const upstream = http.request({ hostname: "127.0.0.1", port: 18068, path: req.url, method: req.method,
          headers: req.headers }, response => {
          if (attempt) attempt.status = response.statusCode;
          if (upload && stats.dropDirect && response.statusCode === 200) {
            stats.dropDirect = false;
            response.resume();
            res.destroy();
            return;
          }
          res.writeHead(response.statusCode, response.headers);
          response.pipe(res);
        });
        upstream.on("error", () => res.destroy());
        req.pipe(upstream);
      });
      await listen(ingress, 18069);
    }
    // No media executable is available on the primary in the two-server fixture.
    start("fixture-api", ["apps/api/src/server.cjs"], worker || managedOrigins ? { ...apiEnv, VIDEO_WORKER_ORIGINS: managedOrigins || workerOrigin,
      TRUST_PROXY: "true", FFMPEG_PATH: path.join(temp, "no-local-ffmpeg"), FFPROBE_PATH: path.join(temp, "no-local-ffprobe") } : apiEnv);
    await ready("http://127.0.0.1:18060/health");
    if (managedOrigins) return { url: "http://127.0.0.1:18060", token, close, temp };
    const proxy = http.createServer((req, res) => {
      const upload = req.method === "PATCH" && req.url.startsWith("/uploads/video-sessions/");
      if (req.method === "PUT") stats.creates++;
      if (upload) stats.patches.push({ offset: Number(req.headers["upload-offset"]), startedAt: Date.now() });
      const lose = upload && stats.loseNext;
      if (lose) stats.loseNext = false;
      const upstream = http.request({ hostname: "127.0.0.1", port: 18060, path: req.url,
        method: req.method, headers: req.headers }, response => {
        if (lose && response.statusCode === 200) {
          stats.lostResponses++; response.resume(); res.destroy(); return;
        }
        res.writeHead(response.statusCode, response.headers); response.pipe(res);
      });
      upstream.on("error", () => { if (!res.headersSent) res.writeHead(502); res.end(); });
      res.on("close", () => { if (!res.writableFinished) upstream.destroy(); });
      // Delay each actual request-body chunk; this constrains transport rather than faking progress events.
      const throttle = new Transform({ transform(chunk, encoding, done) {
        setTimeout(() => done(null, chunk), upload && stats.rate ? chunk.length / stats.rate * 1000 : 0);
      } });
      void pipeline(req, throttle, upstream).catch(() => upstream.destroy());
    });
    await listen(proxy, 18061);
    start("fixture-web", ["node_modules/next/dist/bin/next", "dev", "-H", "127.0.0.1", "-p", "13000", "apps/web"],
      { API_INTERNAL_URL: "http://127.0.0.1:18061", DIRECTUS_URL: "http://127.0.0.1:18055",
        NEXT_DIST_DIR: `../../test-results/${name}/next`,
        NEXT_TSCONFIG_PATH: `../../test-results/${name}/tsconfig.json`,
        NEXT_PUBLIC_DIRECTUS_URL: "http://127.0.0.1:18055", DIRECTUS_EMAIL: "", DIRECTUS_PASSWORD: "",
        CMS_RUNTIME_ONLY: "true", RESOURCE_PROFILE: "low-2gb" });
    await ready("http://127.0.0.1:13000/upload");
    // Keep the 240-frame sample larger than one 4 MiB chunk for pause and retry checks.
    const video = path.join(temp, "weak-network.mp4");
    execFileSync(apiEnv.FFMPEG_PATH, ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=size=640x360:rate=30",
      "-t", "8", "-c:v", "libx264", "-preset", "ultrafast", "-crf", "6", "-pix_fmt", "yuv420p",
      "-x264-params", "colorprim=bt709:transfer=bt709:colormatrix=bt709",
      "-color_primaries", "bt709", "-color_trc", "bt709", "-colorspace", "bt709", "-color_range", "tv",
      "-chroma_sample_location", "left", video]);
    return { output, temp, nas, token, video, stats, collections, cloud, close, workerOrigin, workerToken, startWorker, stopWorker: () => stop(workerProcess), url: "http://127.0.0.1:13000/upload" };
  } catch (error) { await close(); throw error; }
}

module.exports = { startFixture };

if (require.main === module) startFixture().then(fixture => {
  console.log(JSON.stringify({ url: fixture.url, video: fixture.video, token: fixture.token }));
  process.on("SIGTERM", () => void fixture.close().then(() => process.exit()));
}).catch(error => { console.error(error); process.exitCode = 1; });
