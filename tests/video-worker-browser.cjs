// A real Next/API/worker split. The primary has deliberately missing FFmpeg and
// FFprobe paths. Only the CMS, storage backend and network failure are fixtures.
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs/promises");
const http = require("node:http");
const { once } = require("node:events");
const { execFileSync } = require("node:child_process");
const path = require("node:path");
const { webkit, firefox } = require("playwright");
const { startFixture } = require("./helpers/video-upload-fixture.cjs");

async function checkOpenGopSeek(browser, fixture, slug) {
  const viewer = await browser.newPage({ viewport: { width: 1280, height: 800 }, reducedMotion: "reduce" });
  try {
    const requests = [];
    viewer.on("response", response => {
      if (response.ok()) requests.push(new URL(response.url()).pathname);
    });
    await viewer.goto(new URL("/videos/" + slug + "?t=4.75", fixture.url).href);
    await viewer.waitForFunction(() => {
      const video = document.querySelector("video");
      return video?.readyState >= 2 && !video.seeking && Math.abs(video.currentTime - 4.75) < 0.25;
    });
    // A seeked event alone is not proof of success. A decoder reset can emit
    // that event at zero after the requested position was briefly visible.
    const bar = await viewer.getByRole("slider", { name: "播放进度" }).boundingBox();
    await viewer.mouse.click(bar.x + bar.width * 0.8, bar.y + bar.height / 2);
    await viewer.waitForFunction(() => {
      const video = document.querySelector("video");
      return video?.readyState >= 2 && !video.seeking && Math.abs(video.currentTime - 7.2) < 0.25;
    });
    await viewer.locator("video").evaluate(video => { video.muted = true; });
    await viewer.locator(".player-play").click();
    await viewer.waitForFunction(() => document.querySelector("video")?.ended, null, { timeout: 8000 });
    if (browser.browserType().name() === "firefox") {
      assert.ok(requests.some(uri => uri.includes("/avc/segment_")), "Firefox received the verified AVC alternative");
    }
  } finally { await viewer.close(); }
}

async function checkAudioPicker(browser, fixture, slug) {
  const viewer = await browser.newPage({ viewport: { width: 390, height: 844 } });
  try {
    await viewer.goto(new URL("/videos/" + slug, fixture.url).href);
    const picker = viewer.getByRole("combobox", { name: "播放音轨" });
    await picker.locator("option").nth(1).waitFor({ state: "attached" });
    const next = await picker.inputValue() === "0" ? "1" : "0";
    const video = viewer.locator("video");
    const before = await video.evaluate(el => ({ src: el.currentSrc, paused: el.paused, time: el.currentTime }));
    await picker.selectOption(next);
    // The title reflects Shaka's active track event, independent of the
    // browser changing the selected option in response to the user action.
    const label = await picker.locator(`option[value="${next}"]`).textContent();
    await viewer.waitForFunction(expected => document.querySelector('select[aria-label="播放音轨"]')?.title === expected, label);
    const after = await video.evaluate(el => ({ src: el.currentSrc, paused: el.paused, time: el.currentTime }));
    assert.equal(after.src, before.src);
    assert.equal(after.paused, before.paused);
    assert.ok(Math.abs(after.time - before.time) < 0.35);
    await viewer.screenshot({ path: path.join(fixture.output, browser.browserType().name() + "-audio-tracks.png") });
  } finally { await viewer.close(); }
}

async function checkDirect(page, fixture, workerId, call, pass, name, restartWorker) {
  await page.goto(fixture.url);
  await page.getByLabel("上传令牌", { exact: true }).fill(fixture.token);
  const picker = page.getByRole("combobox", { name: "视频处理服务器", exact: true });
  await picker.selectOption(workerId);
  const route = page.getByRole("combobox", { name: "素材上传路径", exact: true });
  assert.equal(await route.inputValue(), "direct");
  const target = fixture.cloud ? "oss" : "local";
  await page.getByLabel("视频存储目标").selectOption(target);
  await page.getByLabel("标题", { exact: true }).fill("Direct " + name);
  await page.locator('input[type="file"]').first().setInputFiles(fixture.video);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.locator(".upload-panel").filter({ has: picker }).screenshot({
    path: path.join(fixture.output, "direct-" + name + ".png") });
  const patches = fixture.stats.patches.length;
  const first = fixture.stats.direct.length;
  const credentials = new Set();
  page.on("request", request => {
    if (request.method() === "PATCH" && request.url().includes("/v1/ingest/")) credentials.add(request.headers().authorization);
  });
  fixture.stats.dropDirect = true;
  let paused = false;
  if (restartWorker) {
    // Hold the next chunk before it reaches the worker while the user
    // pauses. The first chunk is already durable despite its lost ACK.
    await page.route("**/v1/ingest/**", async route => {
      if (!paused && route.request().method() === "PATCH" && Number(route.request().headers()["upload-offset"]) > 0) {
        paused = true;
        await page.getByRole("button", { name: "暂停上传" }).click();
        await route.abort();
        return;
      }
      await route.continue();
    });
  }
  const created = page.waitForResponse(r => r.request().method() === "PUT" && r.url().includes("/video-sessions/"));
  await page.getByRole("button", { name: "上传视频", exact: true }).click();
  const session = await (await created).json();
  assert.equal(session.fields.uploadPath, "direct");
  assert.equal(session.chunkBytes, 4 * 1024 ** 2);
  if (restartWorker) {
    await page.getByText(/上传已暂停/).waitFor();
    assert.ok(paused);
    const media = path.join(fixture.temp, "private/video", session.id, "0.bin");
    await assert.rejects(fs.stat(media), { code: "ENOENT" });
    await page.getByRole("button", { name: "取消此上传" }).click();
    await page.getByRole("button", { name: "保留任务" }).click();
    await restartWorker();
    await page.reload();
    await page.getByLabel("上传令牌", { exact: true }).fill(fixture.token);
    await page.getByRole("button", { name: "恢复上传 / 刷新状态" }).click();
    const reselect = page.getByLabel("重新选择原文件", { exact: true });
    await reselect.waitFor();
    const saved = await (await call("video-sessions/" + session.id)).json();
    assert.equal(saved.files[0].offset, session.chunkBytes);
    await reselect.setInputFiles(fixture.video);
    await page.getByRole("button", { name: "继续上传" }).click();
    pass("A page reload and worker restart recover the direct prefix without storing a source on the primary");
  }
  await page.locator(".upload-status-done, .upload-status.error").waitFor({ timeout: 75000 });
  const completed = await (await call("video-sessions/" + session.id)).json();
  assert.equal(completed.state, "completed", completed.error || await page.locator(".upload-status-done, .upload-status.error").first().innerText());
  assert.equal(completed.result.verification.content.status, "passed");
  await page.getByText("主站已验收节点交付包", { exact: true }).click();
  await page.locator(".upload-delivery p").filter({ hasText: "解码像素与时间轴" }).getByText("240 帧").waitFor();
  await page.locator(".upload-status").screenshot({ path: path.join(fixture.output, "verified-" + name + ".png") });
  assert.equal(completed.result.verification.content.video[0].frames, 240);
  assert.equal(completed.result.processingServerId, workerId);
  assert.ok(completed.events.some(event => event.type === "worker.checking_media"));
  assert.ok(completed.events.some(event => event.type === "worker.ready"));
  assert.equal(completed.result.storage, target);
  assert.equal(fixture.stats.patches.length, patches);
  const sent = fixture.stats.direct.slice(first);
  assert.equal(fixture.stats.dropDirect, false);
  // Firefox can replay a PATCH on a broken reused socket before fetch
  // returns to the app. That replay must be rejected before writing bytes.
  const accepted = sent.filter(item => item.status === 200);
  const duplicates = sent.filter(item => item.status !== 200);
  assert.ok(duplicates.length <= 1 && duplicates.every(item => item.status === 409 && item.offset === 0));
  assert.ok(accepted.length > 1 && accepted.every((item, i) => item.offset === i * session.chunkBytes));
  const original = await fs.readFile(fixture.video);
  assert.equal(accepted.reduce((size, part) => size + part.contentLength, 0), original.length);
  assert.ok(sent.every(part => !part.cookie && !part.leaked));
  assert.ok(credentials.size > 0 && [...credentials].every(auth => auth && auth.startsWith("Bearer ")));
  const saved = await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]));
  assert.ok(!saved.includes("ingest/") && ![...credentials].some(v => saved.includes(v.slice(7))));
  const archive = await fetch("http://127.0.0.1:18060" + completed.result.sourceUrl,
    { headers: { Authorization: "Bearer " + fixture.token } });
  assert.deepEqual(Buffer.from(await archive.arrayBuffer()), original);
  const dir = path.join(fixture.temp, "private/video", session.id);
  const delivery = JSON.parse(await fs.readFile(path.join(dir, "delivery.json"), "utf8"));
  assert.equal(delivery.sources[0].sha256, crypto.createHash("sha256").update(original).digest("hex"));
  assert.ok(delivery.outputs.some(item => item.name === "master.m3u8"));
  assert.deepEqual(await fs.readdir(path.join(fixture.temp, "worker/direct")), []);
  pass(name + " commits each direct chunk once across a lost ACK, bypasses the primary and publishes verified originals and HLS");
  return { bytes: original.length, chunks: accepted.length, primaryMediaPatches: fixture.stats.patches.length - patches,
    frames: completed.result.verification.content.video[0].frames, delivery: completed.result.verification.delivery };
}

async function main() {
  const fixture = await startFixture({ worker: true, direct: true, oss: process.env.VIDEO_TEST_OSS === "true" });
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
    assert.equal((await fetch(api + "video-workers/monitor")).status, 401);
    assert.equal((await call("video-workers/monitor")).status, 200);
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
    await select.selectOption("auto");
    assert.equal(await page.getByRole("combobox", { name: "素材上传路径", exact: true }).count(), 0);
    await select.selectOption(workerId);
    await page.getByRole("combobox", { name: "素材上传路径", exact: true }).waitFor();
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

    await page.getByRole("combobox", { name: "素材上传路径", exact: true }).selectOption("relay");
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
    const delta = await page.waitForResponse(r => r.url().includes("/video-sessions/" + sessionId + "/events?after=")
      && r.request().method() === "GET" && r.ok());
    assert.equal((await delta.json()).state, "queued");
    // A rolling downgrade or older proxy may still serve snapshots while
    // the events route is missing. Keep the existing author session alive.
    await page.route("**/video-sessions/*/events?*", route => route.fulfill({
      status: 404, json: { error: "No event feed on this version" }
    }), { times: 1 });
    const snapshot = await page.waitForResponse(r => r.url().endsWith("/video-sessions/" + sessionId)
      && r.request().method() === "GET" && r.ok(), { timeout: 15000 });
    assert.equal((await snapshot.json()).state, "queued");
    pass("A missing event feed falls back to the authenticated task snapshot");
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
    // Temporarily serve the pre-feature health contract on the same origin.
    // The API has no local FFprobe and must not send even a job manifest.
    await fixture.stopWorker();
    const unexpected = [];
    let protocol = "video-blog/1";
    const previous = http.createServer((req, res) => {
      if (req.url !== "/v1/health") { unexpected.push(req.url); return res.writeHead(404).end(); }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ protocol, capacity: 1, active: 0, maxBytes: 1024 ** 3,
        capabilities: { ffmpeg: true, ffprobe: true } }));
    });
    previous.listen(Number(new URL(fixture.workerOrigin).port), "127.0.0.1");
    await once(previous, "listening");
    const limited = await browser.newPage({ viewport: { width: 390, height: 844 } });
    try {
      await limited.goto(fixture.url);
      await limited.getByLabel("上传令牌", { exact: true }).fill(fixture.token);
      const servers = limited.getByRole("combobox", { name: "视频处理服务器", exact: true });
      await servers.selectOption(workerId);
      await limited.getByText(/无法确认此节点能保留全部音轨/).waitFor();
      assert.equal(await limited.getByRole("combobox", { name: "素材上传路径" }).count(), 0);
      await limited.getByLabel("标题", { exact: true }).fill("Legacy worker");
      await limited.locator('input[type="file"]').first().setInputFiles(fixture.video);
      assert.ok(await limited.getByRole("button", { name: "上传视频", exact: true }).isDisabled());
      assert.ok(await limited.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      await limited.locator(".upload-panel").filter({ hasText: "无法确认此节点" }).screenshot({
        path: path.join(fixture.output, "limited-worker.png"), mask: [limited.locator('input[type="password"]')] });
      for (const uploadPath of ["direct", undefined]) {
        const route = "video-sessions/" + crypto.randomUUID();
        const denied = await call(route, "PUT", { ...manifest, fields: { ...manifest.fields, processingServerId: workerId, uploadPath } });
        assert.equal(denied.status, 422);
        assert.match((await denied.json()).error, uploadPath ? /直收/ : /音轨/);
        assert.equal((await call(route)).status, 404);
      }
      protocol = "video-blog/2";
      await servers.selectOption("local");
      await servers.selectOption(workerId);
      await limited.getByRole("alert").filter({ hasText: "节点不兼容" }).waitFor();
      assert.ok(await limited.getByRole("button", { name: "上传视频", exact: true }).isDisabled());
      // A slow diagnostic must not trap the author on an offline selection.
      await servers.selectOption("local");
      const held = Promise.withResolvers();
      await limited.route("**/video-workers/*/check", async route => {
        await held.promise;
        await route.abort();
      }, { times: 1 });
      const started = limited.waitForRequest("**/video-workers/*/check");
      await servers.selectOption(workerId);
      await started;
      try { await servers.selectOption("local", { timeout: 2500 }); }
      finally { held.resolve(); }
      await limited.locator('.upload-actions button[type="submit"]:enabled').waitFor();
      assert.equal(await servers.inputValue(), "local");
      protocol = "video-blog/1";
      await retry.click();
      await page.locator(".upload-status.error").filter({ hasText: "无法确认此节点能保留全部音轨" }).waitFor();
      await retry.waitFor();
      assert.deepEqual(unexpected, []);
      assert.equal(fixture.stats.patches.length, patches);
      pass("The picker and API block unsafe legacy routes, and a downgrade leaves queued sources retryable");
    } finally {
      await limited.close();
      previous.closeAllConnections();
      await new Promise(resolve => previous.close(resolve));
    }
    await fixture.startWorker(rotated);
    // Reserve the only slot for another primary. The queued request may
    // retry its manifest, but must not transfer any source until admitted.
    const workerHeaders = { Authorization: "Bearer " + rotated, "Content-Type": "application/json" };
    const reserve = await fetch(fixture.workerOrigin + "/v1/jobs", { method: "POST", headers: workerHeaders, body: JSON.stringify({
      protocol: "video-blog/1", sourceKind: "embedded", masterType: "sdr", mode: "copy", clip: "", generateSdr: false,
      files: [{ field: "video", size: 1, name: "other.mp4" }]
    }) });
    assert.equal(reserve.status, 201);
    const busyJob = (await reserve.json()).id;
    await page.route("**/video-sessions/*/retry-processing", async route => {
      assert.equal((await route.fetch()).status(), 202);
      await route.abort();
    }, { times: 1 });
    await retry.click();
    await waiting.waitFor({ timeout: 20000 });
    assert.equal(fixture.collections.video_masters.length, 0);
    assert.equal((await fetch(fixture.workerOrigin + "/v1/jobs/" + busyJob, { headers: workerHeaders, method: "DELETE" })).status, 200);
    await page.getByText("上传完成，服务器已检测到元数据。", { exact: true }).waitFor({ timeout: 60000 });
    pass("The primary keeps the job queued when the destination is full and resumes automatically when released");
    assert.equal(fixture.stats.patches.length, patches);
    const completed = await (await call("video-sessions/" + sessionId)).json();
    assert.ok(completed.events.some(event => event.type === "worker.packaging"));
    const history = page.locator(".upload-recovery details").filter({ hasText: "任务记录" });
    await history.locator("summary").click();
    await history.getByText("节点 · 封装 HLS", { exact: true }).first().waitFor();
    await history.screenshot({ path: path.join(fixture.output, "task-history.png") });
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
    const nested = path.join(delivery, "720p");
    await fs.mkdir(nested, { recursive: true });
    const key = path.join(nested, "local.key");
    const info = path.join(fixture.temp, "key-info");
    await fs.writeFile(key, crypto.randomBytes(16));
    await fs.writeFile(info, "local.key\n" + key + "\n");
    execFileSync(process.env.FFMPEG_PATH || "ffmpeg", ["-v", "error", "-i", fixture.video, "-t", "1", "-c:v", "copy",
      "-f", "hls", "-hls_playlist_type", "vod", "-hls_key_info_file", info, "media.m3u8"], { cwd: nested });
    await fs.writeFile(path.join(delivery, "master.m3u8"), "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=8000000,VIDEO-RANGE=SDR\n720p/media.m3u8\n");
    await page.goto(fixture.url);
    await page.getByLabel("上传令牌", { exact: true }).fill(fixture.token);
    await select.selectOption(workerId);
    await page.getByRole("combobox", { name: "素材上传路径", exact: true }).selectOption("relay");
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
    assert.match(media.pathname, /\/encrypted\/720p\/media\.m3u8$/);
    assert.match(await (await fetch(media)).text(), /METHOD=AES-128,URI="local.key/);
    assert.ok(Buffer.from(await (await fetch(new URL("local.key", media))).arrayBuffer()).equals(await fs.readFile(key)));
    pass("The original worker automatically resumes an encrypted HLS folder, publishes its local key and needs no new upload");
    await page.setViewportSize({ width: 1280, height: 900 });
    report.webkit = await checkDirect(page, fixture, workerId, call, pass, "webkit", async () => {
      await fixture.stopWorker();
      await page.reload();
      await page.getByLabel("上传令牌", { exact: true }).fill(fixture.token);
      await page.getByRole("button", { name: "恢复上传 / 刷新状态" }).click();
      await page.getByText(/暂时无法读取节点进度/).waitFor();
      assert.equal(await page.locator(".upload-recovery [role=progressbar]").count(), 0);
      pass("An offline worker is reported as unavailable, not as a zero-byte upload");
      await fixture.startWorker(rotated);
    });
    const prior = fixture.stats.patches.length;
    await page.goto(fixture.url);
    await page.getByLabel("上传令牌", { exact: true }).fill(fixture.token);
    await select.selectOption(workerId);
    await page.getByText("已验证 HLS 包", { exact: true }).click();
    await page.getByRole("combobox", { name: "母版类型", exact: true }).selectOption("sdr");
    await page.getByLabel("标题", { exact: true }).fill("Direct encrypted");
    await page.getByLabel("完整 HLS 包文件夹").setInputFiles(delivery);
    const sealed = page.waitForResponse(response => response.url().endsWith("/complete") && response.request().method() === "POST");
    await page.getByRole("button", { name: "上传视频", exact: true }).click();
    const accepted = await (await sealed).json();
    assert.equal(accepted.fields.uploadPath, "direct");
    await page.locator(".upload-status-done, .upload-status.error").waitFor({ timeout: 60000 });
    const returned = await (await call("video-sessions/" + accepted.id)).json();
    assert.equal(returned.state, "completed", returned.error);
    assert.equal(returned.result.verification.content.video[0].frames, 30);
    assert.equal(returned.result.verification.delivery.originals, 1 + (await fs.readdir(nested)).length);
    assert.equal(returned.result.masterPackage.sourceFile, "encrypted/master.m3u8");
    const directMaster = new URL(returned.result.hlsUrl, fixture.url);
    const directVariant = (await (await fetch(directMaster)).text()).split(/\r?\n/).find(line => line && !line.startsWith("#"));
    assert.match(directVariant, /^encrypted\/720p\/media\.m3u8/);
    const directKey = await fetch(new URL("local.key", new URL(directVariant, directMaster)));
    assert.deepEqual(Buffer.from(await directKey.arrayBuffer()), await fs.readFile(key));
    assert.ok(returned.result.verification.delivery.reusedBytes > 16, "the primary reuses verified HLS media and key bytes");
    assert.equal(fixture.stats.patches.length, prior);
    report.hlsDelivery = returned.result.verification.delivery;
    pass("Direct encrypted HLS preserves the original package, verifies decoded frames and publishes the rebased playlist");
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
    report.firefox = await checkDirect(page, fixture, workerId, call, pass, "firefox");
    for (const packageMode of [true, false]) {
      const before = fixture.stats.patches.length;
      await page.goto(fixture.url);
      await page.getByLabel("上传令牌", { exact: true }).fill(fixture.token);
      await page.getByRole("combobox", { name: "视频处理服务器", exact: true }).selectOption(workerId);
      await page.getByLabel("视频存储目标").selectOption(fixture.cloud ? "oss" : "nas");
      await page.getByLabel("标题", { exact: true }).fill(packageMode ? "Direct IMF" : "Direct pair");
      if (packageMode) {
        await page.getByText("HEVC / RGB IMF 母版包", { exact: true }).click();
        await page.getByLabel("完整母版包文件夹").setInputFiles(imfRoot);
      } else {
        await page.locator('input[type="file"]').first().setInputFiles([fixture.video, hlg]);
      }
      const complete = page.waitForResponse(response => response.url().endsWith("/complete") && response.request().method() === "POST");
      await page.getByRole("button", { name: "上传视频", exact: true }).click();
      const job = await (await complete).json();
      assert.equal(job.fields.uploadPath, "direct");
      await page.locator(".upload-status-done, .upload-status.error").waitFor({ timeout: 75000 });
      const done = await (await call("video-sessions/" + job.id)).json();
      assert.equal(done.state, "completed", done.error);
      const result = done.result;
      assert.equal(result.verification.content.status, "passed");
      assert.equal(result.verification.delivery.originals, packageMode ? imf.files.length : 2);
      assert.equal(fixture.stats.patches.length, before);
      assert.equal(result.master.type, packageMode ? "hdr10" : "hlg");
      const secondary = packageMode ? result.sdrDerivative : result.companionSdr;
      assert.equal(secondary.status, "ready");
      assert.equal(secondary.verification.content.status, "passed");
      await page.getByText("主站已验收节点交付包", { exact: true }).click();
      const details = page.locator(".upload-delivery");
      const sdrChecks = details.locator("div").filter({ hasText: packageMode ? "自动生成的 SDR" : "配对 SDR" });
      await sdrChecks.locator("p").filter({ hasText: packageMode ? "转换参考画面" : "解码像素与时间轴" })
        .getByText(packageMode ? "12 帧" : "240 帧").waitFor();
      assert.ok(await details.evaluate(element => element.scrollWidth <= element.clientWidth + 1));
      await details.screenshot({ path: path.join(fixture.output, packageMode ? "imf-firefox.png" : "pair-firefox.png") });
      if (packageMode) {
        assert.equal(result.master.source_format.container, "imf");
        assert.equal(result.master.source_sha256, secondary.master.source_sha256);
        assert.equal(result.verification.content.audio.length, 2);
        assert.equal(secondary.verification.content.video[0].method, "reference");
      } else {
        assert.equal(result.verification.content.video[0].frames, 6);
        assert.equal(secondary.verification.content.video[0].frames, 240);
      }
      pass(packageMode ? "Direct RGB IMF publishes verified HDR10, SDR and the original archive together"
        : "Direct upload identifies reversed HDR and SDR files and verifies each against its own source");
    }
    const dual = path.join(fixture.temp, "two-tracks.mov");
    execFileSync(process.env.FFMPEG_PATH || "ffmpeg", ["-v", "error", "-i", fixture.video, "-f", "lavfi", "-i",
      "sine=frequency=375:duration=2:sample_rate=48000", "-f", "lavfi", "-i", "sine=frequency=811:duration=2:sample_rate=48000",
      "-t", "2", "-map", "0:v:0", "-map", "1:a", "-map", "2:a", "-c:v", "copy", "-c:a", "pcm_s16le", dual]);
    const uploadDirect = async (title, files, masterType) => {
      await page.goto(fixture.url);
      await page.getByLabel("上传令牌", { exact: true }).fill(fixture.token);
      await page.getByRole("combobox", { name: "视频处理服务器", exact: true }).selectOption(workerId);
      await page.getByLabel("标题", { exact: true }).fill(title);
      await page.locator('input[type="file"]').first().setInputFiles(files);
      if (masterType) await page.getByRole("combobox", { name: "母版类型", exact: true }).selectOption(masterType);
      const created = page.waitForResponse(r => r.request().method() === "PUT" && r.url().includes("/video-sessions/"));
      await page.getByRole("button", { name: "上传视频", exact: true }).click();
      const job = await (await created).json();
      assert.equal(job.fields.uploadPath, "direct");
      await page.locator(".upload-status-done, .upload-status.error").waitFor({ timeout: 75000 });
      return (await call("video-sessions/" + job.id)).json();
    };
    const multi = await uploadDirect("Two audio tracks", dual);
    assert.equal(multi.state, "completed", multi.error);
    const masterUrl = new URL(multi.result.hlsUrl, fixture.url);
    const trackList = await (await fetch(masterUrl)).text();
    const audioPaths = [...trackList.matchAll(/#EXT-X-MEDIA:TYPE=AUDIO,.*URI="([^"]+)"/g)].map(match => match[1]);
    assert.equal(audioPaths.length, 2);
    assert.deepEqual(multi.result.verification.content.audio.map(track => track.alternate), audioPaths);
    for (const member of audioPaths) assert.match(await (await fetch(new URL(member, masterUrl))).text(), /^#EXTM3U/);
    await checkAudioPicker(browser, fixture, multi.result.project.slug);
    const openGop = path.join(fixture.temp, "open-gop.mp4");
    execFileSync(process.env.FFMPEG_PATH || "ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc2=size=160x96:rate=24:duration=9",
      "-c:v", "libx265", "-preset", "ultrafast", "-x265-params",
      "log-level=error:pools=1:keyint=24:min-keyint=24:scenecut=0:open-gop=1:bframes=3:b-adapt=0:colorprim=bt709:transfer=bt709:colormatrix=bt709",
      "-tag:v", "hvc1", openGop]);
    const seek = await post({ title: "Open GOP", slug: "remote-open-gop", sourceKind: "embedded", masterType: "sdr" },
      [{ path: openGop, name: "take.mp4" }]);
    assert.deepEqual(seek.verification.content.video.map(item => item.method), ["decoded-sha256", "reference"]);
    await checkOpenGopSeek(browser, fixture, seek.project.slug);
    const safari = await webkit.launch({ headless: true });
    try {
      await checkAudioPicker(safari, fixture, multi.result.project.slug);
      await checkOpenGopSeek(safari, fixture, seek.project.slug);
    }
    finally { await safari.close(); }
    pass("Open-GOP relay output opens at a linked time, seeks across a cut and plays to the end in both browsers");
    pass("Both verified audio renditions are selectable without reloading the master");

    const hlgDual = path.join(fixture.temp, "hdr-two-tracks.mov");
    execFileSync(process.env.FFMPEG_PATH || "ffmpeg", ["-v", "error", "-i", hlg, "-i", dual, "-t", "0.5",
      "-map", "0:v:0", "-map", "1:a", "-c", "copy", "-tag:v", "hvc1", hlgDual]);
    const convertedDual = await uploadDirect("HLG two tracks", hlgDual, "hlg");
    assert.equal(convertedDual.state, "completed", convertedDual.error);
    assert.equal(convertedDual.result.sdrDerivative?.status, "ready", convertedDual.result.sdrDerivative?.error);
    assert.equal(convertedDual.result.verification.content.audio.length, 2);
    const sdrAudio = convertedDual.result.sdrDerivative.verification.content.audio;
    assert.deepEqual(sdrAudio.filter(track => !track.alternate).map(track => track.track), [0, 1]);
    assert.deepEqual(sdrAudio.filter(track => track.alternate).map(track => track.track), [0, 1]);
    pass("HLG to SDR preserves both audio tracks in the downloadable MP4 and the two HLS versions");

    fixture.stats.rejectNextSdr = true;
    const partial = await uploadDirect("Partial pair", [fixture.video, hlg]);
    assert.equal(partial.state, "completed", partial.error);
    assert.equal(partial.result.companionSdr.status, "failed");
    assert.equal(partial.deliveryReview, "required");
    const reviewPath = "video-sessions/" + partial.id + "/review-delivery";
    const published = fixture.collections.video_masters.length;
    assert.equal((await fetch(api + reviewPath, { method: "POST" })).status, 401);
    assert.equal((await call(reviewPath, "POST", { checkedPublication: true })).status, 400);
    const panel = page.locator(".upload-review");
    const release = panel.getByRole("button", { name: "确认核对并释放暂存" });
    assert.ok(await release.isDisabled());
    await panel.getByLabel("已核对作品和发布结果").check();
    assert.ok(await release.isDisabled());
    await panel.getByLabel(/原片和需要的版本已另存/).check();
    assert.ok(await release.isEnabled());
    assert.ok(await panel.evaluate(node => node.scrollWidth <= node.clientWidth + 1));
    await panel.screenshot({ path: path.join(fixture.output, "delivery-review.png") });
    await page.route("**/review-delivery", async route => {
      const response = await route.fetch();
      assert.equal(response.status(), 200);
      await route.abort();
    }, { times: 1 });
    await release.click();
    await page.getByText(/已完成核对并释放暂存/).waitFor();
    assert.equal(fixture.collections.video_masters.length, published);
    assert.equal((await (await call("video-sessions/" + partial.id)).json()).deliveryReview, "released");
    assert.deepEqual(await fs.readdir(path.join(fixture.temp, "worker/direct")), []);
    pass("Partial publication keeps the inbox until two author confirmations and reconciles a lost reply without republishing");
    await page.goto(fixture.url);
    await page.getByLabel("上传令牌", { exact: true }).fill(fixture.token);
    await page.getByRole("combobox", { name: "视频处理服务器", exact: true }).selectOption("auto");
    await page.getByLabel("标题", { exact: true }).fill("Automatic relay");
    await page.locator('input[type="file"]').first().setInputFiles(fixture.video);
    const automatic = page.waitForResponse(r => r.request().method() === "PUT" && r.url().includes("/video-sessions/"));
    await page.getByRole("button", { name: "上传视频", exact: true }).click();
    const automaticSession = await (await automatic).json();
    assert.equal(automaticSession.fields.processingServerId, "auto");
    assert.equal(automaticSession.fields.uploadPath, undefined);
    await page.getByText("上传完成，服务器已检测到元数据。", { exact: true }).waitFor({ timeout: 60000 });
    const assigned = await (await call("video-sessions/" + automaticSession.id)).json();
    assert.equal(assigned.assigned, workerId);
    assert.equal(assigned.result.processingServerId, workerId);
    assert.equal(assigned.events.filter(event => event.type === "admitted").length, 1);
    pass("Automatic routing dispatches a real relay to the paired worker and records its single admission");
    await page.goto(fixture.url);
    await page.getByLabel("上传令牌", { exact: true }).fill(fixture.token);
    await page.getByRole("button", { name: "English", exact: true }).click();
    await page.getByRole("combobox", { name: "Video processing server", exact: true }).selectOption(workerId);
    await page.getByRole("button", { name: "Test connection" }).click();
    await page.getByText(/Connected/).waitFor();
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    const selectedRoute = page.getByRole("combobox", { name: "Media upload route", exact: true });
    await selectedRoute.selectOption("relay");
    await page.getByRole("button", { name: "Update worker token" }).click();
    await page.getByLabel("Worker token", { exact: true }).fill(rotated);
    await page.getByRole("button", { name: "Test and update token" }).click();
    await page.getByText(/Connected/).waitFor();
    assert.equal((await page.getByRole("combobox", { name: "Video processing server", exact: true }).inputValue()), workerId);
    assert.equal(await selectedRoute.inputValue(), "relay");
    pass("Credential rotation preserves the selected server and the explicit relay route");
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
