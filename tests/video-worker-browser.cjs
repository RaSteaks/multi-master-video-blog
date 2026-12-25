// A real Next/API/worker split. The primary has deliberately missing FFmpeg and
// FFprobe paths. Only the CMS, storage backend and network failure are fixtures.
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs/promises");
const { execFileSync } = require("node:child_process");
const path = require("node:path");
const { webkit, firefox } = require("playwright");
const { startFixture } = require("./helpers/video-upload-fixture.cjs");

async function main() {
  const fixture = await startFixture({ worker: true, oss: process.env.VIDEO_TEST_OSS === "true" });
  const report = { checks: [], errors: [], passed: false };
  const pass = value => { report.checks.push(value); console.log(value); };
  const api = new URL("/api/uploads/", fixture.url).href;
  const headers = { Authorization: "Bearer " + fixture.token };
  const jsonHeaders = { ...headers, "Content-Type": "application/json" };
  const call = (url, method = "GET", body) => fetch(api + url, { method, headers: jsonHeaders,
    body: body && JSON.stringify(body), signal: AbortSignal.timeout(20000) });
  let browser, page;
  try {
    fixture.stats.rate = 0;
    assert.equal((await fetch(api + "video-workers")).status, 401);
    assert.equal((await fetch(fixture.workerOrigin + "/v1/health")).status, 401);
    const invalid = await call("video-workers", "POST", { name: "Blocked", origin: "http://127.0.0.1:18055", token: fixture.workerToken });
    assert.equal(invalid.status, 403);
    const wrong = await call("video-workers", "POST", { name: "Wrong", origin: fixture.workerOrigin, token: crypto.randomUUID() });
    assert.equal(wrong.status, 502);
    assert.deepEqual((await (await call("video-workers")).json()).servers, []);
    pass("Only authenticated authors can pair allowed origins with a valid worker credential");

    const legacy = "video-sessions/" + crypto.randomUUID();
    const manifest = { fields: { sourceKind: "embedded", title: "Legacy", slug: "legacy", masterType: "sdr", mode: "copy" },
      files: [{ field: "video", name: "original.mp4", size: 1, type: "video/mp4", fingerprint: "0".repeat(64) }] };
    assert.equal((await call(legacy, "PUT", manifest)).status, 201);
    browser = await webkit.launch({ headless: true });
    page = await browser.newPage({ viewport: { width: 1280, height: 940 }, reducedMotion: "reduce" });
    page.on("pageerror", error => report.errors.push(error.message));
    await page.goto(fixture.url);
    await page.getByLabel("上传令牌", { exact: true }).fill(fixture.token);
    await page.getByRole("button", { name: /添加其他服务器地址/ }).click();
    const name = page.getByLabel("服务器名称", { exact: true });
    await name.fill("工作室 GPU");
    await page.getByLabel("服务器地址", { exact: true }).fill(fixture.workerOrigin);
    await page.getByLabel("设为默认处理服务器", { exact: true }).check();
    await page.getByRole("group").filter({ has: name }).last().screenshot({ path: path.join(fixture.output, "register.png") });
    await page.getByLabel("节点专用令牌").fill(fixture.workerToken);
    await page.getByRole("button", { name: "测试连接并添加" }).click();
    await page.getByText(/连接正常/).waitFor();
    const select = page.getByRole("combobox", { name: "视频处理服务器", exact: true });
    const workerId = await select.inputValue();
    assert.notEqual(workerId, "local");
    assert.equal(await page.evaluate(secret => [...Object.values(localStorage), ...Object.values(sessionStorage)].some(x => x.includes(secret)), fixture.workerToken), false);
    const settings = await (await call("video-targets")).json();
    assert.equal(settings.workers.defaultId, workerId);
    assert.ok(!JSON.stringify(settings).includes(fixture.workerToken));
    assert.ok(!JSON.stringify(settings).includes(fixture.workerOrigin));
    const replay = await call(legacy, "PUT", manifest);
    assert.equal(replay.status, 201);
    assert.equal((await replay.json()).fields.processingServerId, undefined);
    pass("A legacy local upload stays local when its initial PUT is retried after changing the default");
    const cancelPage = await browser.newPage();
    try {
      await cancelPage.goto(fixture.url + "?session=" + legacy.split("/")[1]);
      await cancelPage.getByLabel("上传令牌", { exact: true }).fill(fixture.token);
      await cancelPage.getByRole("button", { name: "恢复上传 / 刷新状态", exact: true }).click();
      await cancelPage.route("**/video-sessions/*/cancel", async route => {
        await route.fetch();
        await route.abort();
      }, { times: 1 });
      await cancelPage.getByRole("button", { name: "取消此上传" }).click();
      await cancelPage.getByText("上传已取消。", { exact: true }).waitFor();
      assert.equal((await (await call(legacy)).json()).state, "canceled");
      assert.equal(await cancelPage.getByText(/取消未获确认|上传已暂停/).count(), 0);
    } finally { await cancelPage.close(); }
    pass("A lost cancellation reply is reconciled with the server's canceled session");
    const registryFile = path.join(fixture.temp, "private/video/processing-servers.json");
    if (process.platform !== "win32") assert.equal((await fs.stat(registryFile)).mode & 0o777, 0o600);
    await page.getByLabel("视频存储目标").selectOption("nas");
    await page.getByRole("button", { name: "检查连接" }).click();
    await page.getByText(/连接正常/).waitFor();
    await page.locator(".upload-panel").filter({ has: select }).screenshot({ path: path.join(fixture.output, "processor.png") });
    await page.setViewportSize({ width: 390, height: 844 });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.locator(".upload-panel").filter({ has: select }).screenshot({ path: path.join(fixture.output, "processor-mobile.png") });
    await page.getByText("Bilibili 链接", { exact: true }).click();
    assert.equal(await select.count(), 0);
    await page.getByText("嵌入式 MP4 / MOV", { exact: true }).click();
    await select.waitFor();
    assert.equal(await select.inputValue(), workerId);
    pass("WebKit pairs the default worker, separates NAS from processing and keeps secrets out of responses and browser storage");

    await page.getByLabel("标题", { exact: true }).fill("Remote fixture");
    const filename = 'What is "this"?.mp4';
    await page.locator('input[type="file"]').first().setInputFiles({ name: filename, mimeType: "video/mp4", buffer: await fs.readFile(fixture.video) });
    // Drop only the worker after all source bytes have reached the primary.
    const disconnectAtCompletion = () => page.route("**/api/uploads/video-sessions/*/complete", async route => {
      await fixture.stopWorker();
      await route.continue();
    }, { times: 1 });
    await disconnectAtCompletion();
    await page.getByRole("button", { name: "上传视频", exact: true }).click();
    const waiting = page.getByText(/原片已保存在主站，恢复后将自动继续/);
    await waiting.waitFor({ timeout: 60000 });
    assert.equal(fixture.collections.video_projects.length, 0);
    const sessionId = await page.evaluate(() => localStorage.getItem("video-upload-session-v1"));
    const journal = await fs.readFile(path.join(fixture.temp, "private/video", sessionId, "session.json"), "utf8");
    assert.ok(!journal.includes(fixture.workerToken) && !journal.includes(fixture.workerOrigin));
    assert.equal(JSON.parse(journal).fields.processingServerId, workerId);
    assert.equal(JSON.parse(journal).files[0].name, filename);
    assert.equal((await call("video-workers/default", "PUT", { id: "local" })).status, 200);
    assert.equal((await call("video-workers/" + workerId, "DELETE")).status, 409);
    const patches = fixture.stats.patches.length;
    // Reproduce a rejected cancellation while the server still owns the job.
    // Subsequent status reads are real and must continue beyond reconciliation.
    await page.route("**/video-sessions/*/cancel", route => route.fulfill({
      status: 409, json: { error: "Task is being updated" }
    }), { times: 1 });
    await page.getByRole("button", { name: "取消此上传" }).click();
    await page.getByRole("alert").filter({ hasText: "Task is being updated" }).waitFor();
    await waiting.waitFor();
    await page.waitForResponse(r => r.url().endsWith("/video-sessions/" + sessionId) && r.request().method() === "GET");
    assert.equal(await page.getByText(/上传已暂停/).count(), 0);
    await page.locator(".upload-recovery").screenshot({ path: path.join(fixture.output, "cancel-refused.png") });
    pass("An offline worker keeps the uploaded source queued and a refused cancellation resumes status polling");
    // Drop React state and all selected File objects. Recovery must be possible
    // from the saved session ID alone, even after a change of default.
    await page.reload();
    const recover = page.getByRole("button", { name: "恢复上传 / 刷新状态", exact: true });
    await recover.waitFor();
    await page.getByLabel("上传令牌", { exact: true }).fill(fixture.token);
    await recover.click();
    await waiting.waitFor();
    const rotated = crypto.randomUUID();
    await fixture.startWorker(rotated);
    const retry = page.getByRole("button", { name: /重试远程处理/ });
    await retry.waitFor({ timeout: 30000 });
    const recovery = page.locator(".upload-recovery");
    await recovery.getByRole("button", { name: "检查连接" }).waitFor();
    await recovery.getByText(/工作室 GPU/).waitFor();
    await recovery.screenshot({ path: path.join(fixture.output, "retry.png") });
    const updatePath = "video-workers/" + workerId + "/token";
    assert.equal((await call(updatePath, "PUT", { token: fixture.workerToken })).status, 502);
    await recovery.getByRole("button", { name: "更新节点令牌" }).click();
    assert.equal(await recovery.getByRole("combobox").count(), 0);
    assert.equal(await recovery.getByRole("button", { name: /移除节点|设为默认/ }).count(), 0);
    await recovery.getByLabel("节点专用令牌").fill(rotated);
    const response = page.waitForResponse(r => r.url().endsWith(updatePath) && r.request().method() === "PUT");
    await recovery.getByRole("button", { name: "测试并更新令牌" }).click();
    const updated = await response;
    assert.equal(updated.status(), 200);
    assert.ok(!(await updated.text()).includes(rotated));
    await recovery.getByText(/连接正常/).waitFor();
    pass("A failed job can rotate the credential on its recovery screen without changing workers");
    // Reserve the only slot for another primary. The queued request may
    // retry its manifest, but must not transfer any source until admitted.
    const workerHeaders = { Authorization: "Bearer " + rotated, "Content-Type": "application/json" };
    const reserve = await fetch(fixture.workerOrigin + "/v1/jobs", { method: "POST", headers: workerHeaders, body: JSON.stringify({
      protocol: "video-blog/1", sourceKind: "embedded", masterType: "sdr", mode: "copy", clip: "", generateSdr: false,
      files: [{ field: "video", size: 1, name: "other.mp4" }]
    }) });
    assert.equal(reserve.status, 201);
    const busyJob = (await reserve.json()).id;
    await retry.click();
    await waiting.waitFor({ timeout: 20000 });
    assert.equal(fixture.collections.video_masters.length, 0);
    assert.equal((await fetch(fixture.workerOrigin + "/v1/jobs/" + busyJob, { headers: workerHeaders, method: "DELETE" })).status, 200);
    await page.getByText("上传完成，服务器已检测到元数据。", { exact: true }).waitFor({ timeout: 60000 });
    pass("The primary keeps the job queued when the destination is full and resumes automatically when released");
    assert.equal(fixture.stats.patches.length, patches);
    const completed = await (await call("video-sessions/" + sessionId)).json();
    assert.equal(completed.result.processingServerId, workerId);
    assert.equal(completed.result.storage, "nas");
    assert.equal(completed.result.verification.status, "ready");
    assert.equal(completed.result.verification.playlistUrl, completed.result.hlsUrl);
    assert.match(completed.result.hlsUrl, /^\/media\/_nas\/remote-fixture\/sdr\//);
    assert.equal((await call("video-sessions/" + sessionId + "/retry-processing", "POST")).status, 409);
    const master = fixture.collections.video_masters[0];
    assert.equal(fixture.collections.video_masters.length, 1);
    assert.deepEqual(await fs.readFile(path.join(fixture.nas, master.file_url.slice("/media/_nas/".length))), await fs.readFile(fixture.video));
    await page.goto(new URL("/videos/remote-fixture", fixture.url).href);
    await page.waitForFunction(() => document.querySelector("video")?.readyState >= 2);
    pass("A worker outage preserves uploaded bytes and target selection, retries once and plays the verified NAS output");

    const delivery = path.join(fixture.temp, "encrypted");
    await fs.mkdir(delivery);
    const key = path.join(delivery, "local.key");
    const info = path.join(fixture.temp, "key-info");
    await fs.writeFile(key, crypto.randomBytes(16));
    await fs.writeFile(info, "local.key\n" + key + "\n");
    execFileSync(process.env.FFMPEG_PATH || "ffmpeg", ["-v", "error", "-i", fixture.video, "-t", "1", "-c:v", "copy",
      "-f", "hls", "-hls_playlist_type", "vod", "-hls_key_info_file", info, "media.m3u8"], { cwd: delivery });
    await fs.writeFile(path.join(delivery, "master.m3u8"), "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=8000000,VIDEO-RANGE=SDR\nmedia.m3u8\n");
    await page.goto(fixture.url);
    await page.getByLabel("上传令牌", { exact: true }).fill(fixture.token);
    await select.selectOption(workerId);
    await page.getByLabel("视频存储目标").selectOption("nas");
    await page.getByText("已验证 HLS 包", { exact: true }).click();
    await page.getByRole("combobox", { name: "母版类型", exact: true }).selectOption("sdr");
    await page.getByLabel("标题", { exact: true }).fill("Encrypted delivery");
    await page.getByLabel("完整 HLS 包文件夹").setInputFiles(delivery);
    await disconnectAtCompletion();
    await page.getByRole("button", { name: "上传视频", exact: true }).click();
    await waiting.waitFor({ timeout: 30000 });
    const encryptedId = await page.evaluate(() => localStorage.getItem("video-upload-session-v1"));
    const received = fixture.stats.patches.length;
    await fixture.startWorker(rotated);
    await page.locator(".upload-status-done, .upload-status.error").waitFor({ timeout: 60000 });
    const encrypted = await (await call("video-sessions/" + encryptedId)).json();
    assert.equal(encrypted.state, "completed", encrypted.error);
    assert.equal(encrypted.result.processingServerId, workerId);
    assert.equal(fixture.stats.patches.length, received);
    const encryptedMaster = new URL(encrypted.result.hlsUrl, fixture.url);
    const variant = (await (await fetch(encryptedMaster)).text()).split(/\r?\n/).find(line => line && !line.startsWith("#"));
    const media = new URL(variant, encryptedMaster);
    assert.match(await (await fetch(media)).text(), /METHOD=AES-128,URI="local.key/);
    assert.ok(Buffer.from(await (await fetch(new URL("local.key", media))).arrayBuffer()).equals(await fs.readFile(key)));
    pass("The original worker automatically resumes an encrypted HLS folder, publishes its local key and needs no new upload");
    await browser.close(); browser = null; page = null;

    const post = async (fields, media) => {
      const form = new FormData();
      for (const [key, value] of Object.entries({ processingServerId: workerId, published: true, mode: "copy", ...fields })) form.set(key, String(value));
      for (const file of media) form.append(file.field || "video", new Blob([await fs.readFile(file.path)]), file.name);
      const response = await fetch(api + "videos", { method: "POST", headers, body: form, signal: AbortSignal.timeout(90000) });
      const payload = await response.json();
      assert.equal(response.status, 201, payload.error);
      return payload;
    };
    const hlg = path.join(fixture.temp, "hdr.mp4");
    execFileSync(process.env.FFMPEG_PATH || "ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc2=size=160x96:rate=12:duration=0.5",
      "-c:v", "libx265", "-pix_fmt", "yuv420p10le", "-preset", "ultrafast", "-x265-params",
      "log-level=error:pools=1:colorprim=bt2020:transfer=arib-std-b67:colormatrix=bt2020nc",
      "-color_primaries", "bt2020", "-color_trc", "arib-std-b67", "-colorspace", "bt2020nc", "-color_range", "tv",
      "-chroma_sample_location", "left", hlg]);
    const hdr = await post({ title: "Remote HLG", slug: "remote-hlg", sourceKind: "embedded", masterType: "hlg", isDefault: true },
      [{ path: hlg, name: "hdr.mp4" }]);
    assert.equal(hdr.sdrDerivative?.status, "ready", hdr.sdrDerivative?.error);
    assert.equal(hdr.sdrDerivative.master.derived_from_master_id, hdr.master.id);
    assert.equal(hdr.sdrDerivative.verification.conversion.derivedFromMasterId, hdr.master.id);
    assert.equal(hdr.sdrDerivative.verification.conversion.engine, "libplacebo");
    assert.equal(hdr.sdrDerivative.master.source_sha256, hdr.master.source_sha256);
    if (fixture.cloud) {
      assert.equal(hdr.storage, "oss");
      assert.equal((await fetch(new URL(hdr.hlsUrl, fixture.url))).status, 200);
      assert.equal((await fetch(new URL(hdr.sdrDerivative.hlsUrl, fixture.url))).status, 200);
      assert.deepEqual(fixture.cloud.errors, []);
      pass("The primary publishes and serves both worker renditions through the isolated OSS backend");
    }
    const pair = await post({ title: "Pair", slug: "remote-pair", sourceKind: "embedded", masterType: "sdr" },
      [{ path: fixture.video, name: "cut.mp4" }, { path: hlg, name: "cut.mp4" }]);
    assert.equal(pair.master.type, "hlg");
    assert.equal(pair.companionSdr?.status, "ready", pair.companionSdr?.error);
    assert.equal(pair.sdrDerivative, null);
    assert.equal(pair.masters.length, 2);
    pass("Real HLG processing, Vulkan tone mapping and reversed same-name HDR/SDR pairs run without primary media tools");

    const nasSource = path.dirname(path.join(fixture.nas, master.hls_url.slice("/media/_nas/".length)));
    const packageFiles = (await fs.readdir(nasSource)).filter(file => !file.endsWith(".json"));
    const packaged = await post({ title: "Package", slug: "remote-package", sourceKind: "hls_package", masterType: "sdr" },
      packageFiles.map(name => ({ path: path.join(nasSource, name), field: "masterPackage", name: "delivery/" + name })));
    assert.equal(packaged.verification.status, "ready");
    assert.equal(packaged.masterPackage.fileCount, packageFiles.length);
    assert.deepEqual(await fs.readdir(path.join(fixture.temp, "worker/jobs")), []);
    pass("An HLS folder round trip preserves the original package and removes worker staging");

    const dolby = await post({ title: "Camera", slug: "remote-camera", sourceKind: "embedded", masterType: "dolby_vision" },
      [{ path: path.resolve("apps/api/test/fixtures/dolby-p84-amve.mp4"), name: "camera.mp4" }]);
    assert.equal(dolby.master.dolby_rpu_present, true);
    // This is the original 12-frame fixture, without the playback suite's looping.
    assert.equal(dolby.colorContract.dolbyMetadata.rpuCount, 12);
    assert.equal(dolby.colorContract.dolbyMetadata.rpuSha256, dolby.probe.dovi_rpu_integrity.sha256);
    assert.equal(dolby.sdrDerivative.status, "ready", dolby.sdrDerivative.error);
    assert.equal(dolby.sdrDerivative.verification.conversion.usesDolbyMetadata, true);
    pass("Dolby Vision P8.4 preserves RPU and uses it for the remote SDR derivative");

    const imfRoot = path.join(fixture.temp, "imf");
    await fs.mkdir(imfRoot);
    const { createImfFixture } = require("../apps/api/test/helpers/imf-fixture.cjs");
    const imf = await createImfFixture(imfRoot, process.env.FFMPEG_PATH || "ffmpeg", true);
    const converted = await post({ title: "IMF", slug: "remote-imf", sourceKind: "master_package", masterType: "dolby_vision" },
      imf.files.map(file => ({ field: "masterPackage", path: file.packagePath, name: file.filename })));
    assert.equal(converted.master.type, "hdr10");
    assert.equal(converted.verification.conversion.intent, "imf_rgb_to_hdr10");
    assert.equal(converted.master.source_format.container, "imf");
    assert.equal(converted.sdrDerivative.status, "ready", converted.sdrDerivative.error);
    assert.equal(converted.sdrDerivative.master.source_sha256, converted.master.source_sha256);
    pass("An RGB IMF folder produces HDR10 and SDR with the same archived source identity");

    browser = await firefox.launch({ headless: true });
    page = await browser.newPage({ viewport: { width: 360, height: 780 }, reducedMotion: "reduce" });
    page.on("pageerror", error => report.errors.push(error.message));
    await page.goto(fixture.url);
    await page.getByLabel("上传令牌", { exact: true }).fill(fixture.token);
    await page.getByRole("button", { name: "English", exact: true }).click();
    await page.getByRole("combobox", { name: "Video processing server", exact: true }).selectOption(workerId);
    await page.getByRole("button", { name: "Test connection" }).click();
    await page.getByText(/Connected/).waitFor();
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.getByRole("button", { name: "Update worker token" }).click();
    await page.getByLabel("Worker token", { exact: true }).fill(rotated);
    await page.getByRole("button", { name: "Test and update token" }).click();
    await page.getByText(/Connected/).waitFor();
    assert.equal((await page.getByRole("combobox", { name: "Video processing server", exact: true }).inputValue()), workerId);
    pass("A rotated worker credential is verified before replacement and preserves the selected server ID");
    await page.getByRole("button", { name: "Remove server" }).click();
    await page.getByRole("button", { name: "Confirm removal" }).click();
    await page.getByText(/Worker removed/).waitFor();
    assert.deepEqual((await (await call("video-workers")).json()).servers, []);
    assert.equal((await fetch(new URL(master.hls_url, fixture.url))).status, 200);
    assert.deepEqual(report.errors, []);
    pass("Firefox verifies narrow English management and removal leaves existing playback available");
    report.passed = true;
  } catch (error) {
    report.error = error.stack?.replaceAll(fixture.workerToken, "[redacted]");
    if (page) await page.screenshot({ path: path.join(fixture.output, "failure.png"), fullPage: true,
      mask: [page.locator('input[type="password"]')] }).catch(() => {});
    throw error;
  } finally {
    await fs.writeFile(path.join(fixture.output, "report.json"), JSON.stringify(report, null, 2));
    await browser?.close();
    await fixture.close();
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
