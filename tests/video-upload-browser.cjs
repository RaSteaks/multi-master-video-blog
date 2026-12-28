const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const { startFixture } = require("./helpers/video-upload-fixture.cjs");
const { webkit } = require(process.env.PLAYWRIGHT_MODULE || "playwright");
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

async function checkUploadRejection(page, fixture, pass) {
  await page.getByLabel("视频存储目标").locator("option[value=local]").waitFor({ state: "attached" });
  const source = page.locator('input[type="file"]').first();
  const cover = page.getByLabel(/封面图片/);
  const submit = page.getByRole("button", { name: "上传视频", exact: true });
  const title = page.getByLabel("标题", { exact: true });
  await title.fill("Cover limits");
  await source.setInputFiles(fixture.video);
  const sharp = require("sharp");
  const image = sharp({ create: { width: 768, height: 512, channels: 3, background: "#3c728c" } });
  const large = await image.png({ compressionLevel: 0 }).toBuffer();
  assert.ok(large.length > 1024 ** 2 && large.length < 12 * 1024 ** 2);
  await cover.setInputFiles({ name: "large.png", mimeType: "image/png", buffer: large });
  const error = page.getByRole("alert").filter({ hasText: "超过 1 MiB" });
  await error.waitFor();
  assert.equal(await submit.isEnabled(), false);
  assert.equal(await page.getByRole("img", { name: "封面预览" }).count(), 0);
  await page.locator(".upload-assets-grid").screenshot({ path: path.join(fixture.output, "cover-size-limit.png") });
  await page.getByText("Bilibili 链接", { exact: true }).click();
  await page.getByLabel("Bilibili 视频链接").fill("https://www.bilibili.com/video/BV1B7411m7LV/");
  const save = page.getByRole("button", { name: "保存版本" });
  assert.equal(await save.isEnabled(), false);
  await cover.setInputFiles({ name: "small.png", mimeType: "image/png", buffer: await image.png({ compressionLevel: 9 }).toBuffer() });
  await error.waitFor({ state: "detached" });
  await page.getByRole("img", { name: "封面预览" }).waitFor();
  assert.equal(await save.isEnabled(), true);
  assert.equal(fixture.stats.creates, 0);
  pass("Both upload modes enforce the configured cover limit and accept a replacement without creating a session");

  // An empty video reaches the real manifest validator and is rejected before any spool is allocated.
  await page.getByText("嵌入式 MP4 / MOV", { exact: true }).click();
  await source.setInputFiles({ name: "empty.mp4", mimeType: "video/mp4", buffer: Buffer.alloc(0) });
  const [refusal] = await Promise.all([
    page.waitForResponse(response => response.request().method() === "PUT" && response.url().includes("/api/uploads/video-sessions/")),
    submit.click(),
  ]);
  assert.equal(refusal.status(), 400);
  await page.getByText(/Invalid upload file/).waitFor();
  assert.equal(await page.evaluate(() => localStorage.getItem("video-upload-session-v1")), null);
  assert.equal(await page.locator(".upload-recovery").count(), 0);
  assert.equal(await title.inputValue(), "Cover limits");
  await page.getByRole("button", { name: "移除 empty.mp4" }).waitFor();
  await page.getByRole("img", { name: "封面预览" }).waitFor();
  await page.getByRole("button", { name: "移除封面" }).click();
  pass("A rejected initial PUT leaves files and metadata editable and no phantom recovery record");
}

async function checkVideoVersions(page, fixture, pass) {
  fixture.stats.rate = 0;
  // Isolate the third-party origin. Exercise our real embed URL, not Bilibili availability.
  const embeds = [];
  await page.route("https://player.bilibili.com/**", route => {
    embeds.push(route.request().url());
    return route.fulfill({ contentType: "text/html", body: "<p>Official player fixture</p>" });
  });
  // In this fixture no cover has been published. Wait for the authenticated
  // gallery response before navigating away: WebKit reports a delayed fetch
  // started during document teardown as an access-control page error.
  const galleryReady = page.getByText("暂无可预览的远程图片", { exact: true });
  const targets = page.getByLabel("视频存储目标");
  const openForm = async () => {
    await page.goto(fixture.url);
    await page.getByLabel("上传令牌", { exact: true }).fill(fixture.token);
    await galleryReady.waitFor();
    await targets.locator("option[value=nas]").waitFor({ state: "attached" });
  };
  await openForm();
  assert.equal(await targets.inputValue(), fixture.cloud ? "oss" : "local");
  await targets.selectOption("nas");
  await page.locator('input[type="file"]').first().setInputFiles(fixture.video);
  await page.getByLabel("标题", { exact: true }).fill("Mixed versions");
  await page.getByRole("button", { name: "上传视频", exact: true }).click();
  await page.getByText("上传完成，服务器已检测到元数据。", { exact: true }).waitFor({ timeout: 60000 });
  const master = fixture.collections.video_masters.at(-1);
  assert.equal(master.storage_target, "nas");
  assert.match(master.hls_url, /^\/media\/_nas\/mixed-versions\//);
  const staleJob = new URL("/api/uploads/video-sessions/" + require("node:crypto").randomUUID(), fixture.url).href;
  const auth = { "X-Upload-Token": fixture.token };
  const refused = await page.request.put(staleJob, { headers: auth, data: {
    fields: { projectId: String(master.project_id), replaceMasterId: "999999", sourceKind: "embedded", masterType: "sdr" },
    files: [{ field: "video", name: "take.mp4", size: 2 ** 30, fingerprint: "f".repeat(64) }]
  } });
  assert.equal(refused.status(), 422);
  assert.equal((await page.request.get(staleJob, { headers: auth })).status(), 404);
  pass("A retired replacement target is refused before a large upload can reserve a session");
  const source = path.join(fixture.nas, master.file_url.slice("/media/_nas/".length));
  assert.deepEqual(await fs.readFile(source), await fs.readFile(fixture.video));
  const playlist = await page.request.get(new URL(master.hls_url, fixture.url).href);
  assert.equal(playlist.status(), 200);
  assert.match(await playlist.text(), /media\.m3u8/);
  const range = await page.request.get(new URL(master.file_url, fixture.url).href, { headers: { Range: "bytes=0-7" } });
  assert.equal(range.status(), 206);
  assert.deepEqual(await range.body(), (await fs.readFile(fixture.video)).subarray(0, 8));
  pass("Selected NAS stores both original and HLS; the canonical player route supports public and range reads");

  const creates = fixture.stats.creates;
  await openForm();
  await page.getByText("Bilibili 链接", { exact: true }).click();
  const input = page.getByLabel("Bilibili 视频链接");
  await input.fill("https://bilibili.com.invalid/video/BV1B7411m7LV");
  await page.getByRole("alert").filter({ hasText: "BV" }).waitFor();
  assert.equal(await targets.count(), 0);
  await input.fill("www.bilibili.com/video/BV1B7411m7LV?p=2&t=65&spm=test");
  await page.getByLabel("标题", { exact: true }).fill("Mixed versions");
  await page.getByRole("button", { name: "预览", exact: true }).click();
  await page.frameLocator("iframe.video-embed").getByText("Official player fixture").waitFor();
  await page.screenshot({ path: path.join(fixture.output, "link-preview-mobile.png"), fullPage: true });
  await page.getByRole("button", { name: "保存版本" }).click();
  await page.getByText("已保存视频链接。", { exact: true }).waitFor();
  assert.equal(fixture.stats.creates, creates);
  const linked = fixture.collections.video_masters.at(-1);
  assert.equal(linked.project_id, master.project_id);
  assert.equal(linked.hls_url, null);
  assert.equal(linked.file_url, "https://www.bilibili.com/video/BV1B7411m7LV/?p=2&t=65");
  pass("BV preview and registration validate the host, preserve the selected part and skip video upload sessions");

  await page.goto(new URL("/videos/mixed-versions", fixture.url).href);
  const versions = page.getByRole("group", { name: "播放版本" });
  await versions.waitFor();
  assert.deepEqual(await versions.getByRole("button").allTextContents(), ["SDR", "标准版"]);
  await page.frameLocator("iframe.video-embed").getByText("Official player fixture").waitFor();
  assert.equal(embeds.at(-1), "https://player.bilibili.com/player.html?bvid=BV1B7411m7LV&p=2&t=65&autoplay=0&danmaku=0");
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.screenshot({ path: path.join(fixture.output, "mixed-versions-mobile.png"), fullPage: true });
  await page.setViewportSize({ width: 1280, height: 900 });
  await versions.getByRole("button", { name: "SDR" }).click();
  await page.waitForFunction(() => document.querySelector("video")?.readyState >= 2);
  assert.equal(await page.locator("iframe.video-embed").count(), 0);
  await page.screenshot({ path: path.join(fixture.output, "mixed-versions-hls.png"), fullPage: true });
  await page.locator("video").evaluate(video => { video.currentTime = 4; });
  await page.waitForFunction(() => {
    const video = document.querySelector("video");
    return !video.seeking && Math.floor(video.currentTime) === 4;
  });
  // Keep the system clipboard untouched. This document is replaced on navigation.
  await page.evaluate(() => Object.defineProperty(navigator, "clipboard", { configurable: true,
    value: { writeText: async text => { document.body.dataset.copied = text; } } }));
  await page.getByRole("button", { name: "页面工具", exact: true }).click();
  await page.getByRole("button", { name: "复制当前时间点链接" }).click();
  const copied = new URL(await page.locator("body").getAttribute("data-copied"));
  assert.equal(copied.searchParams.get("master"), String(master.id));
  assert.equal(copied.searchParams.get("t"), "4");
  await page.keyboard.press("Escape");
  await versions.getByRole("button", { name: "标准版" }).click();
  await page.locator("iframe.video-embed").waitFor();
  assert.equal(await page.locator("video").count(), 0);
  pass("A single version selector switches between the official embed and a real NAS HLS stream, unmounting the former player");

  // Give automatic selection a different SDR version so the ID matters.
  const other = { ...master, id: linked.id + 1, label: "Alternate", sort_order: -1 };
  fixture.collections.video_masters.push(other);
  for (const [url, expected] of [[copied.href, master], [copied.pathname + "?t=4", other]]) {
    await page.goto(new URL(url, fixture.url).href);
    await page.waitForFunction(() => {
      const video = document.querySelector("video");
      return video?.readyState >= 2 && !video.seeking && Math.abs(video.currentTime - 4) < 0.35;
    });
    assert.equal(await versions.locator('button[aria-pressed="true"]').textContent(), expected.label);
    assert.equal(await page.locator("iframe.video-embed").count(), 0);
  }
  pass("Timed shares restore their selected HLS version and older links seek on the automatic stream");

  await openForm();
  await page.getByText("Bilibili 链接", { exact: true }).click();
  await input.fill("https://m.bilibili.com/video/BV1B7411m7LV/");
  await page.getByLabel("标题", { exact: true }).fill("Only link");
  await page.getByLabel("描述", { exact: true }).fill("来自链接的作品简介");
  await page.getByLabel("版本名称").fill("预告片");
  await page.getByRole("button", { name: "保存版本" }).click();
  await page.getByText("已保存视频链接。", { exact: true }).waitFor();
  // The iframe is server rendered. Wait for the author's client-side session check
  // before leaving this page, or WebKit cancels it during the following navigation.
  const session = page.waitForResponse(response => response.url().endsWith("/api/author/session"));
  await page.goto(new URL("/videos/only-link", fixture.url).href);
  await page.locator('iframe[title="视频：预告片"]').waitFor();
  assert.equal(await page.locator(".video-notes .summary").textContent(), "来自链接的作品简介");
  assert.equal(await (await session).finished(), null);
  assert.equal(await versions.count(), 0);
  assert.equal(await page.locator("video").count(), 0);
  await page.goto(new URL("/videos", fixture.url).href);
  await page.locator('a[href="/videos/only-link"]').getByText("预告片", { exact: true }).waitFor();
  pass("A link alone creates a listed project, with no redundant picker, HLS player, or invented HDR label");
  await page.locator('a[href="/videos/only-link"]').click();
  await page.locator("iframe.video-embed").waitFor();
  assert.equal(await page.getByRole("link", { name: "编辑视频" }).count(), 0);
  // A remembered device only exposes the entry point. Loading and saving still require authentication.
  await page.context().addCookies([{ name: "author_device", value: "1", url: fixture.url }]);
  await page.reload();
  const edit = page.getByRole("link", { name: "编辑视频", exact: true });
  await edit.click();
  const read = page.getByRole("button", { name: "读取此项目" });
  await read.waitFor();
  assert.equal(await read.isEnabled(), false);
  const readProject = async () => {
    await page.getByLabel("上传令牌", { exact: true }).fill(fixture.token);
    await read.click();
    await galleryReady.waitFor();
  };
  await readProject();
  const title = page.getByLabel("标题", { exact: true });
  await title.waitFor();
  const currentLink = fixture.collections.video_masters.at(-1);
  const linkId = currentLink.id;
  const count = fixture.collections.video_masters.length;
  assert.equal(await title.inputValue(), "Only link");
  assert.equal(await input.inputValue(), currentLink.file_url);
  await title.fill("新版 · 光与影");
  await page.getByLabel("版本名称").fill("正式版");
  await input.fill("https://bilibili.com.invalid/video/BV1B7411m7LV");
  const save = page.getByRole("button", { name: "保存更改", exact: true });
  assert.equal(await save.isEnabled(), false);
  await input.fill("https://www.bilibili.com/video/BV1B7411m7LV/?p=3&t=12&spm=ignored");
  await page.getByRole("button", { name: "预览", exact: true }).click();
  await page.frameLocator("iframe.video-embed").getByText("Official player fixture").waitFor();
  await page.screenshot({ path: path.join(fixture.output, "video-edit-desktop.png"), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.screenshot({ path: path.join(fixture.output, "video-edit-mobile.png"), fullPage: true });
  await save.click();
  await page.getByText("已保存视频更改。", { exact: true }).waitFor();
  assert.equal(fixture.collections.video_masters.length, count);
  assert.equal(currentLink.id, linkId);
  assert.equal(currentLink.file_url, "https://www.bilibili.com/video/BV1B7411m7LV/?p=3&t=12");
  await page.getByRole("link", { name: "查看作品" }).click();
  await page.locator('iframe[title="视频：正式版"]').waitFor();
  assert.equal(new URL(page.url()).pathname, "/videos/only-link");
  assert.match(await page.locator("h1").textContent(), /新版/);
  assert.match(embeds.at(-1), /p=3&t=12&/);
  pass("An empty reverse relation still reads by project ID; editing a link changes its title, name and part in place");

  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(new URL("/videos/mixed-versions", fixture.url).href);
  await edit.click();
  await readProject();
  await page.getByRole("radio", { name: "默认播放 · SDR", exact: true }).check();
  await save.click();
  await page.getByText("已保存视频更改。", { exact: true }).waitFor();
  assert.equal(master.is_default, true);
  assert.equal(linked.is_default, false);
  assert.equal(other.is_default, false);
  await page.getByRole("link", { name: "查看作品" }).click();
  await page.waitForFunction(() => document.querySelector("video")?.readyState >= 2);
  assert.equal(await versions.locator('button[aria-pressed="true"]').textContent(), "SDR");
  pass("Switching the default from a Bilibili link to a verified local version changes normal playback");

  await edit.click();
  await readProject();
  const oldUrl = master.hls_url, otherUrl = other.hls_url;
  // Select the second file explicitly. Both are SDR, and list order differs from insertion order.
  await page.getByRole("button", { name: "更换文件", exact: true }).nth(1).click();
  await page.getByLabel("视频存储目标").locator("option[value=local]").waitFor({ state: "attached" });
  await page.locator('input[type="file"]').first().setInputFiles(fixture.video);
  await page.getByRole("button", { name: "更换文件", exact: true }).click();
  await page.getByText("上传完成，服务器已检测到元数据。", { exact: true }).waitFor({ timeout: 60000 });
  assert.equal(fixture.collections.video_masters.length, count);
  assert.notEqual(master.hls_url, oldUrl);
  assert.equal(other.hls_url, otherUrl);
  assert.equal(master.is_default, true);
  assert.equal(master.verification_status, "ready");
  assert.equal((await page.request.get(new URL(master.hls_url, fixture.url).href)).status(), 200);
  pass("Replacing one selected file keeps its ID and default, runs actual media verification and leaves the other SDR untouched");

  // A CMS editor can also set the URL. Do not load an invalid host or mistake this for an unfinished HLS job.
  currentLink.file_url = "https://outside.invalid/video/BV1B7411m7LV/";
  const rejectedPage = await page.goto(new URL("/videos/only-link", fixture.url).href);
  await page.getByText("外链暂不可用", { exact: true }).waitFor();
  assert.doesNotMatch(await rejectedPage.text(), /outside\.invalid/);
  assert.equal(await page.locator("iframe.video-embed,video").count(), 0);
  await edit.click();
  await readProject();
  await input.waitFor();
  assert.equal(await input.inputValue(), "");
  await input.fill("https://www.bilibili.com/video/BV1B7411m7LV/?cid=42");
  await save.click();
  await page.getByText("已保存视频更改。", { exact: true }).waitFor();
  await page.getByRole("link", { name: "查看作品" }).click();
  await page.frameLocator("iframe.video-embed").getByText("Official player fixture").waitFor();
  assert.match(embeds.at(-1), /cid=42&/);
  assert.equal(currentLink.id, linkId);
  pass("An invalid CMS embed stays private and can be repaired in place without uploading a file");


}

// This suite only launches headless WebKit with a fresh browser context.
(async () => {
  const fixture = await startFixture({ oss: process.env.VIDEO_TEST_OSS === "true" });
  let browser, page;
  const report = { browser: "headless WebKit", checks: [], consoleErrors: [] };
  const pass = message => { report.checks.push(message); console.log(message); };
  try {
    browser = await webkit.launch({ headless: true,
      ...(process.env.WEBKIT_EXECUTABLE ? { executablePath: process.env.WEBKIT_EXECUTABLE } : {}) });
    const context = await browser.newContext({ viewport: { width: 1280, height: 960 }, reducedMotion: "reduce" });
    await context.tracing.start({ screenshots: true, snapshots: true });
    page = await context.newPage();
    page.on("pageerror", error => report.consoleErrors.push(error.message));
    page.on("dialog", dialog => dialog.accept());
    await page.goto(fixture.url);
    await page.getByLabel("上传令牌", { exact: true }).fill(fixture.token);
    await checkUploadRejection(page, fixture, pass);
    const previousCreates = fixture.stats.creates;
    await page.locator('input[type="file"]').first().setInputFiles(fixture.video);
    await page.getByLabel("标题", { exact: true }).fill("Weak network fixture");
    // First chunk travels at 256 Kbps; its ACK is deliberately lost.
    fixture.stats.rate = 32_000; fixture.stats.loseNext = true;
    await page.getByRole("button", { name: "上传视频", exact: true }).click();
    await page.getByRole("button", { name: "暂停上传", exact: true }).waitFor();
    console.log("Uploading first chunk at 256 Kbps with a deliberately lost response");
    // 4 MiB at 256 Kbps takes about 131 seconds before the lost ACK.
    for (let i = 0; i < 360 && fixture.stats.patches.length < 2; i++) await delay(500);
    assert.ok(fixture.stats.patches.length >= 2, "A lost response should reconcile and continue");
    await page.getByRole("button", { name: "暂停上传", exact: true }).click();
    await page.getByText("上传已暂停，已确认的数据保留。", { exact: true }).waitFor();
    assert.equal(fixture.stats.lostResponses, 1);
    assert.deepEqual(fixture.stats.patches.slice(0, 2).map(p => p.offset), [0, 4 * 1024 ** 2]);
    await page.screenshot({ path: path.join(fixture.output, "paused-desktop.png"), fullPage: true });
    const id = await page.evaluate(() => localStorage.getItem("video-upload-session-v1"));
    assert.ok(id);
    assert.equal(await page.evaluate(token => Object.values(localStorage).some(value => value.includes(token)), fixture.token), false);
    pass("256 Kbps upload, lost ACK reconciliation, pause and credential-free persistence");

    await page.reload();
    await page.getByRole("button", { name: "恢复上传 / 刷新状态", exact: true }).waitFor();
    await page.getByLabel("上传令牌", { exact: true }).fill("wrong-token");
    await page.getByRole("button", { name: "恢复上传 / 刷新状态", exact: true }).click();
    await page.getByText(/Missing or invalid upload API token/).waitFor();
    await page.getByLabel("上传令牌", { exact: true }).fill(fixture.token);
    await page.getByRole("button", { name: "恢复上传 / 刷新状态", exact: true }).click();
    await page.getByLabel("重新选择原文件", { exact: true }).waitFor();
    pass("Page reload restores the same session; invalid token preserves recovery");

    // The first/last fingerprint is unchanged, but a confirmed interior byte differs.
    const changedDir = path.join(fixture.temp, "changed"); await fs.mkdir(changedDir);
    const changed = path.join(changedDir, path.basename(fixture.video));
    const content = await fs.readFile(fixture.video); content[100000] ^= 1; await fs.writeFile(changed, content);
    await page.getByLabel("重新选择原文件", { exact: true }).setInputFiles(changed);
    await page.getByRole("button", { name: "继续上传", exact: true }).click();
    await page.getByText(/File contents changed/).waitFor();
    await page.getByLabel("重新选择原文件", { exact: true }).setInputFiles(fixture.video);
    await page.setViewportSize({ width: 390, height: 844 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await page.screenshot({ path: path.join(fixture.output, "recovery-mobile.png"), fullPage: true });
    pass("Changed original rejected by prefix hashes; recovery fits a 390px viewport");

    fixture.stats.rate = 125_000;
    await page.getByRole("button", { name: "继续上传", exact: true }).press("Enter");
    console.log("Resuming remaining bytes at 1 Mbps");
    await page.waitForFunction(() => document.querySelector(".upload-status")?.textContent?.includes("上传完成，服务器已检测到元数据。")
      || document.querySelector(".upload-status.error"), null, { timeout: 90000 });
    assert.match(await page.locator(".upload-status").innerText(), /上传完成，服务器已检测到元数据。/);
    assert.equal(fixture.stats.creates, previousCreates + 1);
    assert.equal(fixture.collections.video_projects.length, 1);
    assert.equal(fixture.collections.video_masters.length, 1);
    assert.equal(fixture.collections.video_masters[0].verification_status, "ready");
    const history = page.locator(".upload-recovery details").filter({ hasText: "任务记录" });
    await history.locator("summary").click();
    await history.getByText("封装 HLS", { exact: true }).first().waitFor();
    assert.equal(await history.getByText(/节点 ·/).count(), 0);
    await history.screenshot({ path: path.join(fixture.output, "local-task-history.png") });
    await history.locator("summary").click();
    const sourceUrl = fixture.collections.video_masters[0].file_url;
    const original = fixture.cloud ? Buffer.from(await (await fetch(`http://127.0.0.1:18060${sourceUrl}`, {
      headers: { Authorization: `Bearer ${fixture.token}` }
    })).arrayBuffer()) : await fs.readFile(path.join(fixture.temp, sourceUrl.replace("/media/", "media/")));
    assert.deepEqual(original, await fs.readFile(fixture.video));
    if (fixture.cloud) {
      await assert.rejects(fs.access(path.join(fixture.temp, sourceUrl.replace("/media/", "media/"))), { code: "ENOENT" });
      await assert.rejects(fs.access(path.join(fixture.temp, "private/video", id, "0.bin")), { code: "ENOENT" });
      assert.deepEqual(fixture.cloud.errors, []);
      assert.equal(fixture.cloud.calls.some(call => call.method === "DELETE" && !call.multipart), false);
      pass("OSS publication frees the local source and receive spool; the original media URL streams identical bytes");
    }
    await page.screenshot({ path: path.join(fixture.output, "success-mobile.png"), fullPage: true });
    pass("1 Mbps resume through real FFmpeg verification and a single CMS publication; source bytes unchanged");

    const complete = await fetch(`http://127.0.0.1:18060/uploads/video-sessions/${id}/complete`, {
      method: "POST", headers: { Authorization: `Bearer ${fixture.token}` },
    });
    assert.equal(complete.status, 202); assert.equal((await complete.json()).state, "completed");
    assert.equal(fixture.collections.video_masters.length, 1);
    await page.getByRole("button", { name: "English", exact: true }).click();
    await page.getByRole("heading", { name: "Upload task", exact: true }).waitFor();
    assert.equal(await page.getByRole("progressbar").getAttribute("aria-valuenow"), "100");
    assert.deepEqual(report.consoleErrors, []);
    pass("Repeated completion is idempotent; keyboard resume and English task controls work");
    await checkVideoVersions(page, fixture, pass);
    assert.deepEqual(report.consoleErrors, []);
    await context.tracing.stop({ path: path.join(fixture.output, "webkit-trace.zip") });
    report.stats = fixture.stats; report.videoBytes = content.length; report.passed = true;
  } catch (error) {
    report.passed = false; report.error = error.stack;
    if (page) {
      await page.screenshot({ path: path.join(fixture.output, "browser-failure.png"), fullPage: true }).catch(() => {});
      report.pageText = await page.locator("body").innerText().catch(() => "");
    }
    console.error(error); process.exitCode = 1;
  } finally {
    await fs.writeFile(path.join(fixture.output, "browser-report.json"), JSON.stringify(report, null, 2));
    await browser?.close(); await fixture.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
