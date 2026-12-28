// Opt-in integration: real Directus 12 + API against an exclusively temporary SQLite DB.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const http = require("node:http");
const { spawn } = require("node:child_process");
const root = path.resolve(__dirname, "..");
const output = path.join(root, "test-results/security-remediation-2026-10-22/cms-integration");
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function port() {
  const server = http.createServer(); await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const value = server.address().port; await new Promise(resolve => server.close(resolve)); return value;
}
(async () => {
  await fsp.mkdir(output, { recursive: true });
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "blog-cms-security-"));
  const cmsPort = await port(), apiPort = await port(), webPort = await port();
  const cms = `http://127.0.0.1:${cmsPort}`, api = `http://127.0.0.1:${apiPort}`;
  const children = [], checks = [];
  let interrupted = false, stop;
  const stopped = new Promise(resolve => { stop = resolve; });
  const interrupt = () => { interrupted = true; stop(); for (const child of children) if (child.exitCode === null) child.kill("SIGTERM"); };
  process.once("SIGINT", interrupt); process.once("SIGTERM", interrupt);
  // Explicit environment prevents the repository's real connection settings leaking into a fixture.
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR,
    NODE_ENV: "production", HOST: "127.0.0.1", PORT: String(cmsPort), KEY: "isolated-integration-key",
    SECRET: "isolated-integration-secret-at-least-32-characters", DB_CLIENT: "sqlite3", DB_FILENAME: path.join(dir, "cms.db"),
    DB_CONNECTION_STRING: "", DATABASE_URL: "", DB_SSL: "false", DB_POOL__MIN: "1", DB_POOL__MAX: "1",
    ADMIN_EMAIL: "fixture@example.com", ADMIN_PASSWORD: "Fixture-Only-Password-2026!",
    PUBLIC_URL: cms, DIRECTUS_URL: cms, STORAGE_LOCATIONS: "local", STORAGE_LOCAL_DRIVER: "local",
    STORAGE_LOCAL_ROOT: path.join(dir, "uploads"), EXTENSIONS_PATH: path.join(dir, "extensions"),
    TELEMETRY: "false", UPDATE_CHECK: "false", WEBSOCKETS_ENABLED: "false", LOG_LEVEL: "info" };
  function start(name, args, overrides = {}, cwd = dir) {
    const log = fs.openSync(path.join(output, name + ".log"), "w");
    const child = spawn(process.execPath, ["--no-node-snapshot", ...args], { cwd, env: { ...env, ...overrides }, stdio: ["ignore", log, log] });
    fs.closeSync(log); children.push(child); return child;
  }
  async function command(name, args, overrides = {}, cwd) {
    const child = start(name, args, overrides, cwd);
    const timer = setTimeout(() => child.kill("SIGKILL"), 120_000);
    try { const code = await new Promise((resolve, reject) => { child.once("exit", resolve); child.once("error", reject); });
      assert.equal(code, 0, `${name} failed; see ${output}/${name}.log`);
    } finally { clearTimeout(timer); }
  }
  async function ready(url, child) {
    const deadline = Date.now() + 120_000;
    let last = "no response";
    while (Date.now() < deadline) {
      if (interrupted || child.exitCode !== null) throw new Error(`Server exited before ${url}`);
      try {
        if (url === cms + "/server/health") {
          await require("../scripts/directus-health.cjs").directusHealth(env, cms, 3000); return;
        }
        const response = await fetch(url, { signal: AbortSignal.timeout(1000) });
        last = `${response.status}: ${(await response.text()).slice(0, 400)}`;
        if (response.ok) return;
      } catch (error) { last = error.message; }
      await delay(250);
    }
    throw new Error(`Fixture did not become ready: ${url}: ${last}`);
  }
  async function stopChild(child) {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.kill("SIGTERM");
    await Promise.race([new Promise(resolve => child.once("exit", resolve)), delay(1500)]);
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await new Promise(resolve => child.once("exit", resolve));
    }
  }
  async function close() {
    for (const child of children.reverse()) await stopChild(child);
    await fsp.rm(dir, { recursive: true, force: true });
  }
  try {
    // Local drivers exercise real Directus uploads without contacting an OSS bucket.
    // Explicitly selecting the ordinary .env must also honor the launcher's locations.
    await fsp.writeFile(path.join(dir, ".env"), "STORAGE_LOCATIONS=local\n");
    const locations = ["oss_article", "oss_album", "oss_video"];
    const cmsLaunch = { SERVICE_CWD: dir, CONFIG_PATH: ".env", STORAGE_LOCATIONS: ["local", ...locations].join(",") };
    for (const location of locations) {
      cmsLaunch[`STORAGE_${location.toUpperCase()}_DRIVER`] = "local";
      cmsLaunch[`STORAGE_${location.toUpperCase()}_ROOT`] = path.join(dir, location);
    }
    await fsp.writeFile(path.join(dir, "package.json"), JSON.stringify({ name: "isolated-security-fixture", private: true }));
    await fsp.mkdir(env.STORAGE_LOCAL_ROOT); await fsp.mkdir(env.EXTENSIONS_PATH);
    const cli = path.join(root, "node_modules/directus/cli.js");
    await command("bootstrap", [path.join(root, "scripts/run-service.cjs"), "bootstrap"], { ...cmsLaunch, DIRECTUS_CLI: cli });
    let cmsChild = start("cms", [path.join(root, "scripts/run-service.cjs"), "cms"], { ...cmsLaunch, DIRECTUS_CLI: cli,
      ASSETS_TRANSFORM_IMAGE_MAX_DIMENSION: "6000", ASSETS_TRANSFORM_IMAGE_MAX_OUTPUT_DIMENSION: "6000" });
    await ready(cms + "/server/health", cmsChild);
    await command("schema", [path.join(root, "scripts/setup-directus-schema.cjs")]);
    await command("image-reuse-upgrade", [path.join(root, "scripts/setup-directus-schema.cjs"), "--image-reuse-only"]);
    checks.push("Directus bootstrap and schema succeed on an empty isolated database");
    let token;
    async function request(route, method = "GET", body) {
      const response = await fetch(cms + route, { method, headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body) });
      const json = await response.json();
      assert.ok(response.ok, `${method} ${route}: ${response.status} ${JSON.stringify(json)}`);
      return json.data;
    }
    token = (await request("/auth/login", "POST", { email: env.ADMIN_EMAIL, password: env.ADMIN_PASSWORD })).access_token;
    // Start the narrow upgrade with the pre-version shape on this empty, disposable database.
    for (const field of ["version_name", "tags"]) {
      const removed = await fetch(cms + "/fields/album_photo_renditions/" + field, {
        method: "DELETE", headers: { Authorization: `Bearer ${token}` },
      });
      assert.ok(removed.ok, await removed.text());
    }
    await command("homepage-portfolio-upgrade", [path.join(root, "scripts/setup-directus-schema.cjs"), "--home-portfolio-only"]);
    const album = await request("/items/albums", "POST", { title: "隔离测试相簿", slug: "fixture-album", published: true });
    const image = await require("sharp")({ create: { width: 48, height: 64, channels: 3, background: "#79838a" } }).png().toBuffer();
    const uploadedFiles = {};
    for (const location of locations) {
      const form = new FormData(); form.set("storage", location);
      form.append("file", new Blob([image], { type: "image/png" }), "fixture.png");
      const uploaded = await fetch(cms + "/files", { method: "POST", headers: { Authorization: `Bearer ${token}` }, body: form });
      const result = await uploaded.json();
      assert.equal(uploaded.status, 200, JSON.stringify(result.errors));
      assert.equal(result.data.storage, location);
      assert.deepEqual(await fsp.readFile(path.join(dir, location, result.data.filename_disk)), image);
      uploadedFiles[location] = result.data;
      checks.push(`Directus accepts ${location} and writes the uploaded image to its configured root`);
    }
    const file = uploadedFiles.oss_album;
    // Match the dimensions of the failing production scan. Compression makes
    // this fixture small on disk, while Sharp still decodes the full pixel area.
    const scan = await require("sharp")({ create: { width: 6214, height: 4351, channels: 4, background: "#79838a" } }).png().toBuffer();
    const scanForm = new FormData(); scanForm.set("storage", "oss_album");
    scanForm.append("file", new Blob([scan], { type: "image/png" }), "large-scan.png");
    const scanUpload = await fetch(cms + "/files", { method: "POST", headers: { Authorization: `Bearer ${token}` }, body: scanForm });
    const scanResult = await scanUpload.json(); assert.equal(scanUpload.status, 200, JSON.stringify(scanResult));
    const scanFile = scanResult.data;
    assert.equal(scanFile.width, 6214); assert.equal(scanFile.height, 4351);
    async function assertLegacyTransformRejected() {
      const response = await fetch(cms + `/assets/${scanFile.id}?key=album-thumb`, { headers: { Authorization: `Bearer ${token}` } });
      const result = await response.json();
      assert.equal(response.status, 400);
      assert.equal(result.errors[0].extensions.code, "ILLEGAL_ASSET_TRANSFORMATION");
    }
    await assertLegacyTransformRejected();
    await stopChild(cmsChild);
    cmsChild = start("cms-input-only", [path.join(root, "scripts/run-service.cjs"), "cms"], { ...cmsLaunch, DIRECTUS_CLI: cli,
      ASSETS_TRANSFORM_IMAGE_MAX_DIMENSION: "8192", ASSETS_TRANSFORM_IMAGE_MAX_OUTPUT_DIMENSION: "6000" });
    await ready(cms + "/server/health", cmsChild);
    await assertLegacyTransformRejected();
    checks.push("A 6214px scan reproduces HTTP 400 with both legacy defaults and an input-only limit change");
    await stopChild(cmsChild);
    cmsChild = start("cms-fixed", [path.join(root, "scripts/run-service.cjs"), "cms"], { ...cmsLaunch, DIRECTUS_CLI: cli,
      // Empty optional settings must resolve to the same defaults as omitted ones.
      ASSETS_TRANSFORM_IMAGE_MAX_DIMENSION: "", ASSETS_TRANSFORM_IMAGE_MAX_OUTPUT_DIMENSION: "", ASSETS_TRANSFORM_MAX_CONCURRENT: "" });
    await ready(cms + "/server/health", cmsChild);

    await request("/items/album_photos", "POST", { album_id: album.id, sdr_image: file.id, published: true, sort_order: 0 });
    const post = await request("/items/posts", "POST", { title: "Published fixture", slug: "fixture-post", content: "Fixture", published: true });
    const project = await request("/items/video_projects", "POST", { title: "Video fixture", slug: "film", published: true });
    await request("/items/video_masters", "POST", { project_id: project.id, label: "SDR", type: "sdr",
      hls_url: "/media/film/sdr/v1/master.m3u8", status: "ready", verification_status: "ready", is_default: true });
    // Exercise the legacy NOT NULL upgrade with an existing published HLS version.
    await request("/fields/video_masters/hls_url", "PATCH", { meta: { required: true }, schema: { is_nullable: false } });
    const media = path.join(dir, "media"); await fsp.mkdir(path.join(media, "film/sdr/v1"), { recursive: true });
    await fsp.writeFile(path.join(media, "film/sdr/v1/master.m3u8"), "#EXTM3U\n");
    const apiChild = start("api", [path.join(root, "apps/api/src/server.cjs")], { PORT: String(apiPort),
      // Next is the only proxy in this isolated fixture and rewrites the upstream Host.
      TRUST_PROXY: "true", DIRECTUS_EMAIL: env.ADMIN_EMAIL, DIRECTUS_PASSWORD: env.ADMIN_PASSWORD, UPLOAD_API_TOKEN: "fixture-upload",
      ARTICLE_API_TOKEN: "fixture-article", MEDIA_ROOT: media, FILM_SCAN_ROOT: path.join(dir, "film-private"),
      VIDEO_UPLOAD_ROOT: path.join(dir, "video-private"), FFMPEG_PATH: "/opt/homebrew/bin/ffmpeg", FFPROBE_PATH: "/opt/homebrew/bin/ffprobe" });
    await ready(api + "/health", apiChild);
    assert.deepEqual(await (await fetch(api + "/health")).json(), { status: "ok" });
    assert.equal((await fetch(cms + "/items/albums")).status, 403);
    assert.equal((await fetch(cms + `/assets/${file.id}`)).status, 403);
    checks.push("Anonymous CMS collections/files denied; public health is minimal");
    const headers = { Authorization: "Bearer fixture-upload" };
    const cover = await require("sharp")({ create: { width: 160, height: 90, channels: 3, background: "#588a79" } }).png().toBuffer();
    const legacyLink = new FormData();
    legacyLink.set("title", "Legacy link");
    legacyLink.set("slug", "legacy-link");
    legacyLink.set("published", "false");
    legacyLink.set("url", "https://www.bilibili.com/video/BV1B7411m7LV/?spm_id_from=share");
    legacyLink.set("cover", new Blob([cover], { type: "image/png" }), "video-cover.png");
    const legacyResponse = await fetch(api + "/uploads/video-links", { method: "POST", headers, body: legacyLink });
    const legacy = await legacyResponse.json();
    assert.equal(legacyResponse.status, 201, JSON.stringify(legacy));
    const legacyMasters = await request(`/items/video_masters?filter[project_id][_eq]=${legacy.project.id}`);
    assert.equal(legacyMasters.length, 1);
    assert.equal(legacyMasters[0].hls_url, "");
    assert.equal(legacyMasters[0].file_url, "https://www.bilibili.com/video/BV1B7411m7LV/");
    assert.equal(legacyMasters[0].verification_status, null);
    assert.equal(legacyMasters[0].processing_mode, "bilibili");
    assert.ok(legacy.project.cover_image);
    checks.push("A legacy NOT NULL manifest field accepts one Bilibili version and its cover without inventing a playlist");

    // Simulate a one-way installation. The saved link remains readable even if
    // Directus cannot expand the reverse alias. Upgrade also restores nested writes.
    await request("/relations/video_masters/project_id", "PATCH", { meta: { one_field: null } });
    const oldLink = await fetch(api + "/uploads/video-projects?id=" + legacy.project.id, { headers });
    assert.equal(oldLink.status, 200);
    assert.equal((await oldLink.json()).projects[0].masters[0].url, legacyMasters[0].file_url);
    await command("video-versions-upgrade", [path.join(root, "scripts/setup-directus-schema.cjs"), "--video-versions-only"]);
    assert.equal((await request("/relations/video_masters/project_id")).meta.one_field, "masters");
    checks.push("A one-way project relation still reads the saved BV page and the narrow upgrade restores its inverse");
    const hlsField = await request("/fields/video_masters/hls_url");
    assert.equal(hlsField.schema.is_nullable, true);
    assert.equal(hlsField.meta.required, false);
    const link = new FormData();
    link.set("projectId", String(project.id));
    link.set("label", "公开版");
    link.set("url", "https://www.bilibili.com.evil.invalid/video/BV1B7411m7LV");
    const register = () => fetch(api + "/uploads/video-links", { method: "POST", headers, body: link });
    assert.equal((await fetch(api + "/uploads/video-links", { method: "POST", body: link })).status, 401);
    assert.equal((await register()).status, 400);
    link.set("url", "www.bilibili.com/video/BV1B7411m7LV/?p=2&t=16&spm_id_from=share");
    const registered = await register();
    assert.equal(registered.status, 201, await registered.text());
    assert.equal((await register()).status, 409);
    const versions = await request(`/items/video_masters?filter[project_id][_eq]=${project.id}&sort=id`);
    assert.equal(versions.length, 2);
    assert.equal(versions[0].hls_url, "/media/film/sdr/v1/master.m3u8");
    assert.equal(versions[0].is_default, 1); // SQLite stores Directus booleans as integers.
    assert.equal(versions[1].file_url, "https://www.bilibili.com/video/BV1B7411m7LV/?p=2&t=16");
    assert.equal(versions[1].hls_url, null);
    assert.equal(versions[1].verification_status, null);
    assert.equal(versions[1].processing_mode, "bilibili");
    checks.push("Existing HLS survives the schema upgrade; authorized, canonical Bilibili versions need no HLS");
    await verifyVideoEditing({ api, headers, request, authorRequest, project, versions, checks });
    const listing = await (await fetch(api + "/albums/manage", { headers })).json();
    assert.equal(listing.albums[0].photoCount, 1); assert.equal(listing.albums[0].photos.length, 0);
    const detail = await (await fetch(api + `/albums/${album.id}/manage`, { headers })).json();
    assert.equal(detail.album.photos[0].width, 48); assert.equal(detail.album.photos[0].height, 64);
    checks.push("Album summaries use real CMS aggregation; selected detail retains image geometry");
    await request("/items/album_photos", "POST", { album_id: album.id, sdr_image: scanFile.id, published: true, sort_order: 1 });
    const photoPath = `/albums/${album.id}/photos/${detail.album.photos[0].id}`;
    const patch = body => ({ method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const named = await authorRequest(photoPath + "/versions", patch({ fileId: file.id, name: "Original", tags: ["SDR"] }));
    const edited = await authorRequest(photoPath, patch({ caption: "Edited caption" }));
    assert.equal(edited.photo.renditions[0].kind, "custom");
    assert.deepEqual(edited.photo.renditions, named.photo.renditions);
    assert.deepEqual([edited.photo.width, edited.photo.height, edited.coverImage], [48, 64, file.id]);
    assert.equal((await authorRequest(photoPath, patch({ published: false }))).coverImage, scanFile.id);
    await authorRequest(photoPath, patch({ published: true }));
    checks.push("A narrow upgrade supports versioned photo edits with expanded renditions, geometry and the effective cover");
    const portfolioSettings = { albumIds: [album.id], minSeconds: 8, maxSeconds: 15, focus: {} };
    const savedPortfolio = await fetch(api + "/home-portfolio/settings", {
      method: "PATCH", headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify(portfolioSettings),
    });
    assert.equal(savedPortfolio.status, 200, await savedPortfolio.text());
    const portfolio = await (await fetch(api + "/home-portfolio")).json();
    assert.equal(portfolio.frames.length, 2);
    assert.ok(portfolio.frames.every(frame => frame.albumId === album.id));
    assert.equal((await fetch(api + "/home-portfolio/settings")).status, 401);
    checks.push("Homepage portfolio settings round-trip and filter published photos through real Directus");
    const selectionUrl = api + `/albums/${album.id}/home-portfolio`;
    const savePicks = photoIds => fetch(selectionUrl, {
      method: "PUT", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify({ photoIds }),
    });
    assert.equal((await fetch(selectionUrl)).status, 401);
    assert.deepEqual(await (await fetch(selectionUrl, { headers })).json(), { photoIds: null });
    const picked = portfolio.frames[1].id;
    const savedPicks = await savePicks([picked, picked]);
    assert.equal(savedPicks.status, 200);
    assert.deepEqual(await savedPicks.json(), { photoIds: [picked] });
    assert.deepEqual((await (await fetch(api + "/home-portfolio")).json()).frames.map(frame => frame.id), [picked]);
    assert.deepEqual(await (await fetch(selectionUrl, { headers })).json(), { photoIds: [picked] });
    assert.equal((await savePicks([])).status, 200);
    assert.deepEqual((await (await fetch(api + "/home-portfolio")).json()).frames, []);
    assert.equal((await savePicks(null)).status, 200);
    const curation = api + "/home-curation";
    const saved = await (await fetch(curation, { headers })).json();
    const candidates = await (await fetch(curation + "?section=photos&q=Edited", { headers })).json();
    assert.ok(candidates.items.some(item => item.id === detail.album.photos[0].id && item.albumSlug === album.slug));
    const originalGallery = (await (await fetch(api + "/home-portfolio")).json()).frames;
    const curated = { ...saved.config, photos: { mode: "manual", ids: [picked] }, profile: { intro: "Curation fixture" } };
    const pinned = await fetch(curation, { ...patch(curated), headers: { ...headers, "If-Match": saved.revision, "Content-Type": "application/json" } });
    assert.equal(pinned.status, 200, await pinned.text());
    const gallery = await (await fetch(api + "/home-portfolio?gallery=1")).json();
    assert.deepEqual(gallery.frames.map(frame => frame.id), [picked]);
    assert.deepEqual((await (await fetch(api + "/home-portfolio")).json()).frames, originalGallery);
    assert.deepEqual((await (await fetch(curation, { headers })).json()).config, curated);
    const resetCuration = await fetch(curation, { ...patch(saved.config), headers: { ...headers, "If-Match": pinned.headers.get("etag"), "Content-Type": "application/json" } });
    assert.equal(resetCuration.status, 200);
    checks.push("Real Directus round-trips home curation, photo search, publication and an independent avatar selection");
    checks.push("Album author picks persist, deduplicate and filter the home feed; a saved empty list overrides old whole-album enrollment");
    const contactFrameSizes = {};
    const transforms = require("../config/directus-asset-presets.json").map(async preset => {
      const response = await fetch(api + `/assets/${scanFile.id}?key=${preset.key}`);
      const bytes = Buffer.from(await response.arrayBuffer());
      assert.equal(response.status, 200, `${preset.key}: ${bytes.toString().slice(0, 200)}`);
      const metadata = await require("sharp")(bytes).metadata();
      assert.equal(metadata.format, "webp");
      assert.ok(metadata.width <= preset.width && metadata.height <= preset.height, preset.key);
      if (preset.key.startsWith("contact-frame")) contactFrameSizes[preset.key] = [metadata.width, metadata.height];
    });
    assert.equal((await fetch(api + "/health")).status, 200);
    await Promise.all(transforms);
    // This scan exceeds every crop size. Verify the delivered pixels even if a preset or cache key is misconfigured.
    assert.deepEqual(contactFrameSizes, {
      "contact-frame": [93, 62],
      "contact-frame-2x": [186, 124],
      "contact-frame-3x": [279, 186],
    });
    checks.push("Contact-strip WebP images measure 93×62, 186×124 and 279×186 through the asset proxy");
    const scanOriginal = await fetch(api + `/assets/${scanFile.id}`);
    assert.equal(scanOriginal.status, 200);
    assert.deepEqual(Buffer.from(await scanOriginal.arrayBuffer()), scan);
    checks.push("Existing large originals survive CMS restart unchanged; all managed cold presets load concurrently through API admission and health remains available");
    assert.equal((await fetch(api + `/assets/${file.id}`)).status, 200);
    await request(`/items/albums/${album.id}`, "PATCH", { published: false });
    assert.equal((await fetch(api + `/assets/${file.id}`)).status, 404);
    assert.equal((await fetch(api + `/assets/${file.id}`, { headers })).status, 200);
    await request(`/items/albums/${album.id}`, "PATCH", { published: true });
    checks.push("Asset ownership hints still revoke anonymous access immediately");
    const original = await fetch(api + "/media/film/sdr/v1/master.m3u8"); assert.equal(original.status, 200);
    await original.arrayBuffer(); await request(`/items/video_projects/${project.id}`, "PATCH", { published: false });
    assert.equal((await fetch(api + "/media/film/sdr/v1/master.m3u8", { headers: { "If-None-Match": original.headers.get("etag") } })).status, 404);
    checks.push("Unpublishing revokes conditional media requests");
    for (let i = 0; i < 3; i++) {
      const r = await fetch(api + "/analytics/events", { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ itemType: "post", itemId: post.id, eventType: "view", visitorId: "one-fixture-visitor" }) });
      assert.equal(r.status, 202, await r.text());
    }
    const stats = await request("/items/analytics_items");
    assert.equal(stats[0].view_count, 1); assert.equal(stats[0].visitor_count, 1);
    checks.push("Persistent analytics dedupe and cursor counters work against real Directus");
    async function authorRequest(route, options) {
      const response = await fetch(api + route, { ...options, headers: { ...headers, ...options.headers } });
      const result = await response.json();
      assert.ok(response.ok, `${route}: ${response.status} ${JSON.stringify(result)}`);
      return result;
    }
    // This album photo predates content fingerprints and API upload tags.
    await request(`/items/albums/${album.id}`, "PATCH", { published: false });
    const beforeLibraryCheck = await request(`/files/${file.id}?fields=article_upload,image_fingerprint`);
    const descriptor = { size: image.length, mimeType: "image/png", sha256: require("node:crypto").createHash("sha256").update(image).digest("hex") };
    const checkImage = (scope, body, auth = {}) => fetch(api + `/${scope}/image-check`, {
      method: "POST", headers: { "Content-Type": "application/json", ...auth }, body: JSON.stringify(body)
    });
    const articleHeaders = { "X-Article-Token": "fixture-article" };
    const videoLibrary = api + "/uploads/image-library";
    assert.equal((await fetch(videoLibrary)).status, 401);
    assert.equal((await fetch(videoLibrary, { headers: articleHeaders })).status, 401);
    const videoPage = await fetch(videoLibrary, { headers });
    assert.equal(videoPage.status, 200);
    assert.match(videoPage.headers.get("cache-control"), /private, no-store/);
    assert.deepEqual((await videoPage.json()).ids.sort(), [legacy.project.cover_image, scanFile.id, file.id].sort());
    const coverDescriptor = { size: cover.length, mimeType: "image/png", preview: true,
      sha256: require("node:crypto").createHash("sha256").update(cover).digest("hex") };
    assert.deepEqual(await (await checkImage("uploads", coverDescriptor, headers)).json(),
      { exists: true, previewId: legacy.project.cover_image });
    assert.equal((await checkImage("uploads", coverDescriptor, articleHeaders)).status, 401);
    assert.equal((await checkImage("uploads", { ...coverDescriptor, size: 13 * 1024 ** 2 }, headers)).status, 413);
    const coverThumb = api + `/assets/${legacy.project.cover_image}?key=album-thumb-sm`;
    assert.equal((await fetch(coverThumb)).status, 404);
    assert.equal((await fetch(coverThumb, { headers })).status, 200);
    checks.push("Video authors can browse and match private project covers alongside album images without exposing unrelated files");
    for (const [scope, auth, wrongAuth] of [["articles", articleHeaders, headers], ["albums", headers, articleHeaders]]) {
      const libraryUrl = api + `/${scope}/image-library`;
      assert.equal((await fetch(libraryUrl)).status, 401);
      assert.equal((await fetch(libraryUrl, { headers: wrongAuth })).status, 401);
      assert.equal((await fetch(libraryUrl + "?cursor=invalid", { headers: auth })).status, 400);
      const page = await fetch(libraryUrl, { headers: auth });
      const library = await page.json();
      assert.equal(page.status, 200, JSON.stringify(library));
      assert.match(page.headers.get("cache-control"), /private, no-store/);
      assert.deepEqual({ ...library, ids: library.ids.slice().sort() },
        { ids: scope === "albums" ? [scanFile.id, file.id].sort() : [], nextCursor: null });
      assert.equal((await checkImage(scope, descriptor)).status, 401);
      assert.equal((await checkImage(scope, descriptor, wrongAuth)).status, 401);
      const hit = await checkImage(scope, descriptor, auth);
      assert.equal(hit.status, 200);
      assert.match(hit.headers.get("cache-control"), /no-store/);
      assert.deepEqual(await hit.json(), { exists: true });
      const preview = await checkImage(scope, { ...descriptor, preview: true }, auth);
      assert.deepEqual(await preview.json(), scope === "albums" ? { exists: true, previewId: file.id } : { exists: true });
      const thumbnail = await fetch(api + `/assets/${file.id}?key=album-thumb-sm`, { headers: auth });
      assert.equal(thumbnail.status, scope === "albums" ? 200 : 404);
      if (thumbnail.ok) {
        assert.match(thumbnail.headers.get("cache-control"), /no-store/);
        const rendered = await require("sharp")(Buffer.from(await thumbnail.arrayBuffer())).metadata();
        assert.equal(rendered.format, "webp");
        assert.equal(rendered.width, 48);
      }
      assert.deepEqual(await (await checkImage(scope, { size: image.length, mimeType: "image/png", preview: true }, auth)).json(), { needsHash: true });
      assert.deepEqual(await (await checkImage(scope, { ...descriptor, preview: true, sha256: "0".repeat(64) }, auth)).json(), { exists: false });
      assert.deepEqual(await (await checkImage(scope, { size: image.length, mimeType: "image/png" }, auth)).json(), { needsHash: true });
      assert.deepEqual(await (await checkImage(scope, { size: 1234567, mimeType: "image/png" }, auth)).json(), { exists: false });
      assert.deepEqual(await (await checkImage(scope, { ...descriptor, sha256: "0".repeat(64) }, auth)).json(), { exists: false });
      assert.equal((await checkImage(scope, { ...descriptor, sha256: "bad" }, auth)).status, 400);
      assert.equal((await checkImage(scope, { ...descriptor, size: 0 }, auth)).status, 400);
      assert.equal((await checkImage(scope, { ...descriptor, size: 300 * 1024 ** 2 }, auth)).status, 413);
      assert.equal((await checkImage(scope, { ...descriptor, mimeType: "text/plain" }, auth)).status, 415);
    }
    const checkedFile = await request(`/files/${file.id}`);
    assert.equal(checkedFile.image_fingerprint, beforeLibraryCheck.image_fingerprint);
    assert.equal(checkedFile.article_upload, beforeLibraryCheck.article_upload);
    checks.push("Authenticated preflight identifies legacy originals before any multipart upload and returns only existence without changing file ownership or metadata");
    checks.push("Image browsing and exact-match previews respect separate article and album grants and omit unrelated CMS files");
    const story = new FormData();
    story.set("slug", "shared-image"); story.set("title", "Shared image");
    story.set("content", "![Story caption](article-image://detail)");
    story.set("inlineImageManifest", JSON.stringify([{ key: "detail", name: "renamed.png", alt: "Story caption" }]));
    story.append("inlineImages", new Blob([image], { type: "image/png" }), "renamed.png");
    await request("/fields/posts/title", "PATCH", { meta: { validation: { title: { _neq: "Rejected fixture title" } } } });
    story.set("title", "Rejected fixture title");
    const rejectedArticle = await fetch(api + "/articles", { method: "POST", headers: articleHeaders, body: story });
    assert.equal(rejectedArticle.status, 400, await rejectedArticle.text());
    assert.deepEqual(await request("/items/posts?filter[slug][_eq]=shared-image&fields=id"), []);
    assert.equal(Number((await request(`/files/${file.id}?fields=article_upload`)).article_upload), 0);
    story.set("title", "Shared image");
    // Reject the child mutation too: the parent row must not escape its transaction.
    await request("/fields/directus_files/article_upload", "PATCH", { meta: { validation: { article_upload: { _neq: true } } } });
    const rejectedGrant = await fetch(api + "/articles", { method: "POST", headers: articleHeaders, body: story });
    assert.equal(rejectedGrant.status, 400, await rejectedGrant.text());
    assert.deepEqual(await request("/items/posts?filter[slug][_eq]=shared-image&fields=id"), []);
    await request("/fields/directus_files/article_upload", "PATCH", { meta: { validation: null } });
    const article = await authorRequest("/articles", { method: "POST", headers: { "X-Article-Token": "fixture-article" }, body: story });
    assert.deepEqual(article.imageUsage, { created: 0, reused: 1 });
    assert.equal(article.uploadedImages[0].id, file.id);
    const storedStory = await request(`/items/posts/${article.article.id}`);
    assert.equal(storedStory.content, `![Story caption](/api/assets/${file.id})`);
    assert.deepEqual(await (await fetch(api + "/articles/image-library", { headers: articleHeaders })).json(),
      { ids: [file.id], nextCursor: null });
    const adopted = await request(`/files/${file.id}`);
    assert.equal(Number(adopted.article_upload), 1);
    assert.equal(adopted.article_origin, article.article.id);
    checks.push("Rejecting an article leaves album provenance untouched; an accepted post and its verified file grant commit together");
    assert.match(adopted.image_fingerprint, /[0-9a-f]{64}$/);
    assert.equal(adopted.filename_download, file.filename_download);
    assert.equal(adopted.title, file.title);
    assert.equal(adopted.description, file.description);
    await authorRequest(`/albums/${album.id}/photos/${detail.album.photos[0].id}`, { method: "DELETE" });
    assert.deepEqual(Buffer.from(await (await fetch(cms + `/assets/${file.id}`, {
      headers: { Authorization: `Bearer ${token}` }
    })).arrayBuffer()), image);
    assert.equal((await fetch(api + `/assets/${file.id}`)).status, 404);
    assert.equal((await fetch(api + `/assets/${file.id}`, { headers: { "X-Article-Token": "fixture-article" } })).status, 200);
    await request(`/items/albums/${album.id}`, "PATCH", { published: true });
    checks.push("A pre-existing untagged album original is reused by article Markdown and survives removing its last album photo; the draft remains private");

    async function addPhoto(bytes, name, albumId = album.id) {
      const form = new FormData();
      form.set("manifest", JSON.stringify({ photos: [{ key: name, caption: name, published: true }] }));
      form.append("sdrFiles", new Blob([bytes], { type: "image/png" }), name + ".png");
      return (await authorRequest(`/albums/${albumId}/photos`, { method: "POST", body: form })).photos[0];
    }
    const [red, blue] = await Promise.all(["#ff0000", "#0000ff"].map(background =>
      require("sharp")({ create: { width: 12, height: 10, channels: 3, background } }).png({ compressionLevel: 0 }).toBuffer()));
    assert.equal(red.length, blue.length);
    const [left, right] = await Promise.all([addPhoto(red, "first"), addPhoto(red, "second")]);
    assert.equal(left.sdrImage, right.sdrImage);
    assert.notEqual(left.id, right.id);
    assert.deepEqual([left.caption, right.caption], ["first", "second"]);
    const different = await addPhoto(blue, "first");
    assert.notEqual(different.sdrImage, left.sdrImage);
    const originalCount = await request(`/files?filter[filesize][_eq]=${red.length}&fields=id`);
    assert.equal(originalCount.length, 2);
    // Reject the second write after the first row has borrowed a shared asset.
    await request("/fields/album_photos/caption", "PATCH", { meta: { validation: { caption: { _neq: "reject-test-row" } } } });
    const rejected = new FormData();
    rejected.set("manifest", JSON.stringify({ photos: [{ key: "borrowed", caption: "temporary" }, { key: "fresh", caption: "reject-test-row" }] }));
    rejected.append("sdrFiles", new Blob([red], { type: "image/png" }), "borrowed.png");
    const green = await require("sharp")({ create: { width: 12, height: 10, channels: 3, background: "#00ff00" } }).png({ compressionLevel: 0 }).toBuffer();
    rejected.append("sdrFiles", new Blob([green], { type: "image/png" }), "fresh.png");
    const failed = await fetch(api + `/albums/${album.id}/photos`, { method: "POST", headers, body: rejected });
    assert.ok([400, 422].includes(failed.status), await failed.text());
    const surviving = await request(`/items/album_photos?filter[sdr_image][_eq]=${left.sdrImage}&sort=id&fields=id`);
    assert.deepEqual(surviving.map(row => row.id), [left.id, right.id].sort((a, b) => a - b));
    assert.equal((await request(`/files?filter[filesize][_eq]=${green.length}&fields=id`)).length, 2);
    checks.push("Failed batch rolls back its own photo row and newly allocated file while preserving both older uses of the same SDR original");
    await authorRequest(`/albums/${album.id}/cover`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ photoId: left.id }) });
    await authorRequest(`/albums/${album.id}/photos/${left.id}`, { method: "DELETE" });
    assert.equal((await request(`/items/albums/${album.id}?fields=cover_image`)).cover_image, right.sdrImage);
    assert.equal((await fetch(api + `/assets/${right.sdrImage}`)).status, 200);
    await authorRequest(`/albums/${album.id}/photos/${right.id}`, { method: "DELETE" });
    assert.deepEqual(await request(`/files?filter[id][_eq]=${right.sdrImage}&fields=id`), []);
    const cachedBlue = await fetch(api + `/assets/${different.sdrImage}`);
    assert.equal(cachedBlue.status, 200);
    assert.deepEqual(Buffer.from(await cachedBlue.arrayBuffer()), blue);
    checks.push("Concurrent uploads share one file across two independent photo rows; equal-size different bytes stay separate and the final unlink removes the unused original");
    // Directus can replace a library file under the same UUID. Warm the stored
    // fingerprint before replacing it with equally long bytes.
    assert.equal((await addPhoto(blue, "warm")).sdrImage, different.sdrImage);
    const beforeReplace = await request(`/files/${different.sdrImage}?fields=uploaded_on,modified_on,image_fingerprint`);
    const replacement = new FormData();
    replacement.append("file", new Blob([red], { type: "image/png" }), "replaced.png");
    const changed = await fetch(cms + `/files/${different.sdrImage}`, { method: "PATCH", headers: { Authorization: `Bearer ${token}` }, body: replacement });
    assert.ok(changed.ok, await changed.text());
    const afterReplace = await request(`/files/${different.sdrImage}?fields=uploaded_on,modified_on,image_fingerprint`);
    const replacedBytes = await fetch(cms + `/assets/${different.sdrImage}`, { headers: { Authorization: `Bearer ${token}` } });
    assert.deepEqual(Buffer.from(await replacedBytes.arrayBuffer()), red);
    assert.notEqual((await addPhoto(blue, "blue-again")).sdrImage, different.sdrImage, JSON.stringify({ beforeReplace, afterReplace }));
    assert.equal((await addPhoto(red, "red-again")).sdrImage, different.sdrImage);
    const servedAgain = await fetch(api + `/assets/${different.sdrImage}`, { headers: { "If-None-Match": cachedBlue.headers.get("etag") } });
    assert.equal(servedAgain.status, 200);
    assert.deepEqual(Buffer.from(await servedAgain.arrayBuffer()), red);
    checks.push("Replacing a CMS original with equally long bytes invalidates its fingerprint and the reused image's public ETag");
    const makeAlbum = slug => request("/items/albums", "POST", { title: slug, slug, published: true });
    const removePhoto = (albumId, photoId) => authorRequest(`/albums/${albumId}/photos/${photoId}`, { method: "DELETE" });
    const fileRows = id => request(`/files?filter[id][_eq]=${id}&fields=id`);
    const picture = (width, background) => require("sharp")({ create: { width, height: 19, channels: 3, background } }).png({ compressionLevel: 0 }).toBuffer();

    // Remove the last blog use while a different Directus collection still owns the file.
    await request("/users/me", "PATCH", { avatar: file.id });
    await request(`/items/posts/${article.article.id}`, "PATCH", { content: "Detached from article" });
    const avatarAlbum = await makeAlbum("other-cms-owners");
    async function unlinkBlogUse() {
      const photo = await addPhoto(image, "reused-avatar", avatarAlbum.id);
      assert.equal(photo.sdrImage, file.id);
      assert.equal((await removePhoto(avatarAlbum.id, photo.id)).cleanupRequired, false);
      assert.equal((await fileRows(file.id)).length, 1);
    }
    await unlinkBlogUse();
    assert.equal((await request("/users/me?fields=avatar")).avatar, file.id);
    await request("/settings", "PATCH", { project_logo: file.id });
    await request("/users/me", "PATCH", { avatar: null });
    await unlinkBlogUse();
    await request("/collections", "POST", { collection: "fixture_file_uses", schema: {}, meta: {} });
    await request("/fields/fixture_file_uses", "POST", { field: "illustration", type: "uuid", schema: { is_nullable: true } });
    await request("/relations", "POST", { collection: "fixture_file_uses", field: "illustration", related_collection: "directus_files", schema: { on_delete: "SET NULL" } });
    const custom = await request("/items/fixture_file_uses", "POST", { illustration: file.id });
    await request("/settings", "PATCH", { project_logo: null });
    await unlinkBlogUse();
    assert.equal((await request(`/items/fixture_file_uses/${custom.id}`)).illustration, file.id);
    await request("/fields/fixture_file_uses", "POST", { field: "target_collection", type: "string" });
    await request("/fields/fixture_file_uses", "POST", { field: "target_item", type: "string" });
    await request("/relations", "POST", { collection: "fixture_file_uses", field: "target_item",
      related_collection: null, meta: { one_collection_field: "target_collection", one_allowed_collections: ["posts", "directus_files"] } });
    await request(`/items/fixture_file_uses/${custom.id}`, "PATCH", { illustration: null, target_collection: "directus_files", target_item: file.id });
    await unlinkBlogUse();
    assert.equal((await request(`/items/fixture_file_uses/${custom.id}?fields=target_item`)).target_item, file.id);
    checks.push("File cleanup preserves native avatars, singleton logos, custom file fields and polymorphic Directus relations");

    const emptyAlbum = await makeAlbum("parallel-last-photos");
    const pairBytes = await picture(83, "#46752a");
    const p1 = await addPhoto(pairBytes, "row-a", emptyAlbum.id);
    const p2 = await addPhoto(pairBytes, "row-b", emptyAlbum.id);
    assert.equal(p1.sdrImage, p2.sdrImage);
    const removed = await Promise.all([removePhoto(emptyAlbum.id, p1.id), removePhoto(emptyAlbum.id, p2.id)]);
    assert.ok(removed.every(result => !result.cleanupRequired));
    assert.equal((await request(`/items/albums/${emptyAlbum.id}?fields=cover_image`)).cover_image, null);
    assert.deepEqual(await fileRows(p1.sdrImage), []);
    assert.equal((await fetch(api + `/assets/${p1.sdrImage}`)).status, 404);
    checks.push("Concurrent removal of the last two uses clears the published cover and releases its original");

    const [cold, warm] = await Promise.all([picture(101, "#235243"), picture(101, "#772344")]);
    assert.equal(cold.length, warm.length);
    const checkBytes = async bytes => (await checkImage("albums", { size: bytes.length, mimeType: "image/png",
      sha256: require("node:crypto").createHash("sha256").update(bytes).digest("hex") }, headers)).json();
    async function detachObject(id) {
      const stored = await request(`/files/${id}`);
      assert.equal(stored.storage, "local");
      await fsp.rename(path.join(env.STORAGE_LOCAL_ROOT, stored.filename_disk), path.join(dir, id + ".detached"));
      return stored;
    }
    const missing = await addPhoto(cold, "before-restore", emptyAlbum.id);
    await detachObject(missing.sdrImage);
    const missingThumb = api + `/assets/${missing.sdrImage}?key=album-thumb-sm`;
    assert.equal((await fetch(missingThumb, { headers })).status, 404);
    assert.equal((await fetch(missingThumb, { headers: { Authorization: "Bearer invalid" } })).status, 401);
    assert.deepEqual(await checkBytes(warm), { exists: false });
    const other = await addPhoto(warm, "same-size-new-bytes", emptyAlbum.id);
    assert.notEqual(other.sdrImage, missing.sdrImage);
    await delay(1200);
    await addPhoto(warm, "warm-a", emptyAlbum.id);
    await addPhoto(warm, "warm-b", emptyAlbum.id);
    assert.match((await detachObject(other.sdrImage)).image_fingerprint, /\|[0-9a-f]{64}$/);
    assert.deepEqual(await checkBytes(warm), { exists: false });
    const restoredFile = await addPhoto(warm, "upload-again", emptyAlbum.id);
    assert.notEqual(restoredFile.sdrImage, other.sdrImage);
    assert.deepEqual(Buffer.from(await (await fetch(api + `/assets/${restoredFile.sdrImage}`)).arrayBuffer()), warm);
    checks.push("Cold and fingerprinted missing objects neither produce a positive preflight nor block a readable replacement");

    const scanAlbum = await makeAlbum("failed-scan-cover");
    const job = await request("/items/film_scan_jobs", "POST", { album_id: scanAlbum.id, status: "review_required",
      scanner: "hasselblad-x5", frame_format: "135-full", film_type: "slide", film_stock: "Fixture slide", iso: 100, process: "e6" });
    const sourceDir = path.join(dir, "film-private", String(job.id), "sources");
    await fsp.mkdir(sourceDir, { recursive: true });
    const scanBytes = await require("sharp")({ create: { width: 231, height: 142, channels: 3, background: "#3c728c" } }).tiff().toBuffer();
    await fsp.writeFile(path.join(sourceDir, "scan.tif"), scanBytes);
    const source = await request("/items/film_scan_sources", "POST", { job_id: job.id, original_name: "scan.tif",
      relative_path: `film-scans/${job.id}/sources/scan.tif`, format: "tiff", mime_type: "image/tiff", size_bytes: scanBytes.length,
      sha256: require("node:crypto").createHash("sha256").update(scanBytes).digest("hex"), width: 231, height: 142, bit_depth: 8, decode_status: "ready" });
    await request("/items/film_scan_frames", "POST", { job_id: job.id, source_id: source.id, crop_x: 0, crop_y: 0,
      crop_width: 1, crop_height: 1, confidence: 1, review_status: "confirmed", accepted: true, published: true });
    await request("/fields/film_scan_jobs/status", "PATCH", { meta: { validation: { status: { _neq: "committed" } } } });
    const filesBeforeScan = await request("/files?fields=id&sort=id&limit=-1");
    const rejectedScan = await fetch(api + `/albums/${scanAlbum.id}/film-scans/${job.id}/commit`,
      { method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: "{}" });
    assert.equal(rejectedScan.status, 400);
    assert.match((await rejectedScan.json()).error, /committed/);
    assert.equal((await request(`/items/film_scan_jobs/${job.id}?fields=status`)).status, "failed");
    assert.deepEqual(await request(`/items/album_photos?filter[album_id][_eq]=${scanAlbum.id}`), []);
    assert.equal((await request(`/items/albums/${scanAlbum.id}?fields=cover_image`)).cover_image, null);
    assert.deepEqual(await request("/files?fields=id&sort=id&limit=-1"), filesBeforeScan);
    checks.push("Rejecting the final film commit restores the prior cover and removes the rendered photos and files");
    const reads = await verifyGalleryPaging(cms, token, request);
    checks.push(`Restricted CMS gallery fills its first page in ${reads} reads across 40 private images, and continues through insertions, deletions and legacy files`);
    if (process.env.HOLD_FIXTURE === "1") {
      await request("/items/video_projects", "POST", { title: "Empty project", slug: "empty-project", published: true });
      const web = `http://127.0.0.1:${webPort}`;
      // Its own build folder and tsconfig keep a developer's running next dev untouched.
      const webDir = path.join(output, "../web");
      await fsp.mkdir(webDir, { recursive: true });
      await fsp.writeFile(path.join(webDir, "tsconfig.json"), JSON.stringify({
        extends: path.relative(webDir, path.join(root, "apps/web/tsconfig.json")),
        include: ["src/**/*.ts", "src/**/*.tsx", "next-env.d.ts"].map(glob => path.relative(webDir, path.join(root, "apps/web", glob))),
      }));
      const child = start("web", [path.join(root, "node_modules/next/dist/bin/next"), "dev", "-H", "127.0.0.1", "-p", String(webPort)], {
        NODE_ENV: "development", PORT: String(webPort), DIRECTUS_EMAIL: env.ADMIN_EMAIL, DIRECTUS_PASSWORD: env.ADMIN_PASSWORD,
        DIRECTUS_SHOW_DRAFTS: "false", DIRECTUS_REVALIDATE: "0", API_INTERNAL_URL: api, NEXT_TELEMETRY_DISABLED: "1",
        NEXT_DIST_DIR: path.relative(path.join(root, "apps/web"), path.join(webDir, "next")),
        NEXT_TSCONFIG_PATH: path.relative(path.join(root, "apps/web"), path.join(webDir, "tsconfig.json")),
      }, path.join(root, "apps/web"));
      await ready(web, child);
      await fsp.writeFile(path.join(output, "fixture.json"), JSON.stringify({ cms, api, web, albumId: album.id, albumSlug: album.slug, token: "fixture-upload" }, null, 2));
      console.log("Fixture ready for browser checks:", web);
      await stopped;
    }
  } finally {
    await fsp.writeFile(path.join(output, "report.json"), JSON.stringify({ checks }, null, 2));
    await close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });

async function verifyVideoEditing({ api, headers, request, authorRequest, project, versions, checks }) {
  // A rejected first version must not leave a publicly listed project.
  await request("/fields/video_masters/label", "PATCH", { meta: { validation: { label: { _neq: "Refused version" } } } });
  const first = new FormData();
  first.set("title", "Link only");
  first.set("slug", "link-only");
  first.set("published", "true");
  first.set("label", "Refused version");
  first.set("url", "https://www.bilibili.com/video/BV1B7411m7LV/?p=2");
  const createLink = () => fetch(api + "/uploads/video-links", { method: "POST", headers, body: first });
  assert.equal((await createLink()).status, 400);
  assert.deepEqual(await request("/items/video_projects?filter[slug][_eq]=link-only"), []);
  first.set("label", "Main");
  const createdResponse = await createLink();
  const created = await createdResponse.json();
  assert.equal(createdResponse.status, 201, JSON.stringify(created));
  assert.equal(created.master.project_id, created.project.id);
  assert.equal(created.master.file_url, first.get("url"));
  const lookupVideo = id => authorRequest("/uploads/video-projects?id=" + id, {});
  assert.equal((await fetch(api + "/uploads/video-projects")).status, 401);
  const savedProject = (await lookupVideo(created.project.id)).projects[0];
  assert.equal(savedProject.masters.length, 1);
  assert.equal(savedProject.masters[0].url, first.get("url"));
  assert.equal(savedProject.masters[0].playable, true);
  checks.push("Link-only projects and first versions commit together and are readable by project ID");

  const editPath = api + "/uploads/video-projects/" + project.id;
  const editVideo = body => fetch(editPath, { method: "PATCH", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const otherId = created.master.id;
  const localId = versions[0].id, linkId = versions[1].id;
  assert.equal((await fetch(editPath, { method: "PATCH" })).status, 401);
  assert.equal((await editVideo({ slug: "changed" })).status, 400);
  assert.equal((await editVideo({ title: " " })).status, 400);
  assert.equal((await editVideo({ versions: [{ id: otherId, label: "Wrong project" }] })).status, 409);
  assert.equal((await editVideo({ defaultMasterId: otherId })).status, 400);
  assert.equal((await editVideo({ defaultMasterId: [localId] })).status, 400);
  assert.equal((await editVideo({ title: "Invalid form", versions: null })).status, 400);
  assert.equal((await editVideo({ versions: [{ id: linkId, url: "https://example.com/" }] })).status, 400);
  assert.equal((await editVideo({ versions: [{ id: localId, url: first.get("url") }] })).status, 400);
  assert.equal((await editVideo({ versions: [{ id: linkId, label: "SDR" }] })).status, 409);
  const mixedBefore = (await lookupVideo(project.id)).projects[0];
  assert.equal(mixedBefore.masters[0].url, undefined);
  assert.equal((await editVideo({ title: "Should roll back", defaultMasterId: linkId,
    versions: [{ id: linkId, label: "Refused version" }] })).status, 400);
  assert.deepEqual((await lookupVideo(project.id)).projects[0], mixedBefore);
  await request("/fields/video_masters/label", "PATCH", { meta: { validation: null } });
  const change = new FormData();
  change.set("title", "Film · updated");
  change.set("tags", "video, color");
  change.set("description", "Updated description");
  change.set("category", "Test");
  change.set("versions", JSON.stringify([{ id: linkId, label: "New cut", url: first.get("url") + "&t=34.7&spm=test" }]));
  change.set("defaultMasterId", String(linkId));
  const changed = await fetch(editPath, { method: "PATCH", headers, body: change });
  const edited = await changed.json();
  assert.equal(changed.status, 200, JSON.stringify(edited));
  assert.equal(edited.project.slug, "film");
  assert.equal(edited.project.title, "Film · updated");
  assert.equal(edited.project.description, "Updated description");
  assert.deepEqual(edited.project.tags, ["video", "color"]);
  assert.equal(edited.project.category, "Test");
  assert.deepEqual(edited.project.masters.map(v => [v.id, v.label, v.is_default]),
    [[localId, "SDR", false], [linkId, "New cut", true]]);
  assert.equal(edited.project.masters[1].url, first.get("url") + "&t=34");
  assert.deepEqual((await lookupVideo(project.id)).projects[0], edited.project);
  const numericTag = await editVideo({ tags: "2026", defaultMasterId: localId });
  assert.equal(numericTag.status, 200);
  assert.deepEqual((await numericTag.json()).project.tags, ["2026"]);
  const updatedMasters = await request(`/items/video_masters?filter[project_id][_eq]=${project.id}&sort=id`);
  assert.equal(updatedMasters[0].hls_url, versions[0].hls_url);
  assert.equal(updatedMasters[1].verification_status, null);
  assert.deepEqual(updatedMasters.map(v => v.is_default), [1, 0]);
  assert.deepEqual((await lookupVideo(created.project.id)).projects[0], savedProject);
  checks.push("Authenticated video edits keep IDs, protect other projects and HLS, switch defaults and roll back rejected edits");

  first.set("projectId", String(created.project.id));
  first.set("label", "Second cut");
  first.set("isDefault", "true");
  const appended = await createLink();
  assert.equal(appended.status, 201);
  const newVersion = await appended.json();
  assert.deepEqual(newVersion.project.masters.map(version => version.label), ["Main", "Second cut"]);
  assert.ok(newVersion.project.masters[1].is_default);
  first.set("label", "Third cut");
  assert.equal((await createLink()).status, 201);
  const refreshed = (await lookupVideo(created.project.id)).projects[0];
  assert.deepEqual(refreshed.masters.map(version => version.is_default), [false, false, true]);
  checks.push("Appending a default returns the refreshed versions and clears previous defaults without detaching any rows");

  const updateLink = () => fetch(api + "/uploads/video-projects/" + created.project.id, {
    method: "PATCH", headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify({ versions: [{ id: otherId, url: first.get("url") }], defaultMasterId: otherId })
  });
  await request("/items/video_masters/" + otherId, "PATCH", { file_url: "https://outside.invalid/", verification_status: "quarantine" });
  const held = (await lookupVideo(created.project.id)).projects[0].masters[0];
  assert.equal(held.playable, false);
  assert.equal(held.url, undefined);
  assert.equal((await updateLink()).status, 400);
  await request("/items/video_masters/" + otherId, "PATCH", { verification_status: null });
  assert.equal((await lookupVideo(created.project.id)).projects[0].masters[0].url, "");
  const repaired = await updateLink();
  assert.equal(repaired.status, 200);
  assert.deepEqual((await repaired.json()).project.masters.map(row => row.is_default), [true, false, false]);
  checks.push("A malformed link can be repaired and selected in one edit while quarantined versions stay blocked");
}

async function verifyGalleryPaging(cms, admin, request) {
  const { createDirectusClient } = require("../apps/api/src/directus-client.cjs");
  const { createImageLibrary } = require("../apps/api/src/image-library.cjs");
  const { parseGalleryCursor } = require("../apps/api/src/image-gallery.cjs");
  const role = await request("/roles", "POST", { name: "Gallery fixture reader" });
  const policy = await request("/policies", "POST", { name: "Gallery fixture policy" });
  await request("/access", "POST", { role: role.id, policy: policy.id });
  const album = await request("/items/albums", "POST", { title: "Gallery", slug: "gallery-scope", published: false });
  for (const collection of ["directus_files", "album_photos", "posts"]) {
    await request("/permissions", "POST", { policy: policy.id, collection, action: "read", fields: ["*"] });
  }
  const reader = require("node:crypto").randomUUID();
  await request("/users", "POST", { email: "gallery-reader@example.com", role: role.id, token: reader });
  const transport = createDirectusClient({ url: cms });
  const calls = [];
  const library = createImageLibrary({ publicAssetIds: new Set(), request: (route, token, options) => {
    calls.push(route);
    return transport.directusRequest(route, token, options);
  } });
  // This fixture alone uses GIF, so earlier assets do not affect the expected page boundaries.
  const image = await require("sharp")({ create: { width: 12, height: 9, channels: 3, background: "#587480" } }).gif().toBuffer();
  const browse = (cursor = null) => library.browse(reader, parseGalleryCursor(cursor), ["image/gif"],
    { media: true, article: false }, AbortSignal.timeout(20_000));
  const denied = await fetch(cms + "/items/album_photo_renditions?fields=id", { headers: { Authorization: "Bearer " + reader } });
  assert.equal(denied.status, 403);
  async function upload(name) {
    const form = new FormData();
    form.append("file", new Blob([image], { type: "image/gif" }), "gallery-scope-" + name + ".gif");
    const response = await fetch(cms + "/files", { method: "POST", headers: { Authorization: "Bearer " + admin }, body: form });
    assert.equal(response.status, 200);
    return (await response.json()).data;
  }
  const attach = id => request("/items/album_photos", "POST", { album_id: album.id, sdr_image: id, published: false });
  const originals = [];
  for (let i = 0; i < 12; i++) {
    const file = await upload("photo-" + i);
    originals.push({ ...file, owner: (await attach(file.id)).id });
  }
  originals.sort((a, b) => Date.parse(b.uploaded_on) - Date.parse(a.uploaded_on) || b.id.localeCompare(a.id));
  for (let i = 0; i < 10; i++) await attach(originals[0].id);
  // The one published reference below will lie behind a full window of private originals.
  await delay(1100);
  const privateFiles = [];
  for (let i = 0; i < 40; i++) {
    const file = await upload("draft-" + i);
    await request("/files/" + file.id, "PATCH", { article_upload: true });
    privateFiles.push(file);
  }
  privateFiles.sort((a, b) => Date.parse(a.uploaded_on) - Date.parse(b.uploaded_on) || a.id.localeCompare(b.id));
  const privateIds = privateFiles.map(file => file.id);
  const first = await browse();
  const firstPageReads = calls.length;
  assert.deepEqual(first.ids, originals.slice(0, 8).map(file => file.id));
  assert.ok(first.nextCursor);
  assert.ok(calls.length < 20, `Cold gallery made ${calls.length} CMS reads`);
  const retired = originals[7];
  const removed = await fetch(cms + "/items/album_photos/" + retired.owner,
    { method: "DELETE", headers: { Authorization: "Bearer " + admin } });
  assert.equal(removed.status, 204);
  await delay(1100); // Directus SQLite stores upload timestamps to the second.
  const incoming = await upload("new");
  await attach(incoming.id);
  const second = await browse(first.nextCursor);
  assert.deepEqual(second, { ids: originals.slice(8).map(file => file.id), nextCursor: null });
  const linkPost = i => request("/items/posts", "POST", { title: "Linked image", slug: "gallery-scope-" + i,
    published: true, content: `![](/api/assets/${privateIds[0]}) /api/assets/${privateIds[1]}suffix` });
  for (let i = 0; i < 5; i++) {
    await linkPost(i);
    if (i !== 0 && i !== 4) continue;
    const visible = [];
    const cursors = new Set();
    let cursor = null;
    do {
      const page = await browse(cursor);
      assert.ok(page.ids.length);
      visible.push(...page.ids);
      cursor = page.nextCursor;
      assert.ok(!cursors.has(cursor));
      cursors.add(cursor);
    } while (cursor);
    const expected = [incoming.id, privateIds[0], ...originals.filter(file => file !== retired).map(file => file.id)];
    assert.deepEqual(visible.sort(), expected.sort());
  }
  const legacy = originals.filter(file => file !== retired).slice(0, 10);
  for (const file of legacy) await request("/files/" + file.id, "PATCH", { uploaded_on: null });
  const datedAndLegacy = await browse();
  assert.match(datedAndLegacy.nextCursor, /^undated~/);
  const legacyTail = await browse(datedAndLegacy.nextCursor);
  const combined = [...datedAndLegacy.ids, ...legacyTail.ids];
  assert.equal(combined.length, 13);
  assert.deepEqual(combined.slice(-legacy.length), legacy.map(file => file.id).sort().reverse());
  assert.equal(legacyTail.nextCursor, null);
  return firstPageReads;
}
