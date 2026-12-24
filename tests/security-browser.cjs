// Run after HOLD_FIXTURE=1 node tests/security-cms-integration.cjs.
// Only the disposable fixture is used, in a fresh headless WebKit browser context.
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const { webkit } = require(process.env.PLAYWRIGHT_MODULE || "playwright");
const root = path.resolve(__dirname, "..");
const output = path.join(root, "test-results/security-remediation-2026-10-22/browser");

async function checkVideoCover(page, fixture) {
  await page.goto(fixture.web + "/upload");
  const token = page.getByLabel("上传令牌", { exact: true });
  const picker = page.getByLabel(/封面图片/);
  const preview = page.getByRole("img", { name: "封面预览" });
  const gallery = page.getByRole("region", { name: "远程图库" });
  const image = await require("sharp")({ create: { width: 320, height: 180, channels: 3, background: "#3c728c" } }).png().toBuffer();
  const file = { name: "2026_12_13_Seascape_HDR_Color_Grading_Thumbnail_v03.png", mimeType: "image/png", buffer: image };
  const portrait = await require("sharp")({ create: { width: 96, height: 128, channels: 3, background: "#46752a" } }).png().toBuffer();
  await picker.setInputFiles({ ...file, buffer: portrait });
  assert.equal(await preview.evaluate(async img => { await img.decode(); return img.naturalWidth; }), 96);
  assert.equal(await gallery.count(), 0);
  await page.getByText("Bilibili 链接", { exact: true }).click();
  await page.getByLabel("Bilibili 视频链接").fill("https://www.bilibili.com/video/BV1B7411m7LV/");
  await page.getByRole("button", { name: "移除封面" }).click();
  await token.fill(fixture.token);
  const thumbnail = gallery.getByRole("img", { name: "远程图片 1", exact: true });
  await thumbnail.scrollIntoViewIfNeeded();
  await page.waitForFunction(() => document.querySelector('img[alt="远程图片 1"]')?.naturalWidth > 0);

  // Reject the next operation without editing the input. A token change alone
  // would remount the gallery and conceal stale authenticated previews.
  await page.route("**/api/uploads/video-targets", route => route.fulfill({ status: 403, json: { error: "Denied" } }), { times: 1 });
  await picker.setInputFiles(file);
  await page.waitForFunction(() => document.querySelector('img[alt="封面预览"]')?.naturalWidth === 320);
  await gallery.getByText("请检查登录状态或令牌").waitFor();
  assert.equal(await gallery.locator("img").count(), 0);
  await gallery.getByRole("button", { name: "重试", exact: true }).click();
  await thumbnail.waitFor();
  await page.getByText("图库暂无相同原图").waitFor();
  for (const width of [1280, 840, 390]) {
    await page.setViewportSize({ width, height: 900 });
    const bounds = await page.locator(".upload-cover").evaluate(field => {
      const zone = field.querySelector(".file-drop-zone");
      return { width: field.clientWidth, drop: zone.offsetWidth, scroll: document.documentElement.scrollWidth };
    });
    assert.ok(bounds.drop <= bounds.width && bounds.scroll <= width, JSON.stringify(bounds));
    await page.locator(".upload-assets-grid").screenshot({ path: path.join(output, width === 1280 ? "video-cover.png" : `video-cover-${width}.png`) });
  }
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.getByLabel("标题", { exact: true }).fill("WebKit cover");
  await page.getByLabel("发布", { exact: true }).uncheck();
  await page.route("**/api/uploads/video-links", route => route.fulfill({ status: 401, json: { error: "Revoked" } }), { times: 1 });
  await page.getByRole("button", { name: "保存版本" }).click();
  await gallery.getByText("请检查登录状态或令牌").waitFor();
  assert.equal(await gallery.locator("img").count(), 0);
  assert.equal(await preview.evaluate(img => img.naturalWidth), 320);
  await gallery.getByRole("button", { name: "重试", exact: true }).click();
  await thumbnail.waitFor();
  await page.getByRole("button", { name: "保存版本" }).click();
  await page.getByText("已保存视频链接。", { exact: true }).waitFor();
  await page.getByRole("link", { name: "图库已有相同原图" }).click();
  await page.waitForFunction(() => document.querySelector('img[alt="相同原图 1"]')?.naturalWidth > 0);
  await page.setViewportSize({ width: 390, height: 844 });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.locator(".upload-assets-grid").screenshot({ path: path.join(output, "video-cover-mobile.png") });
  await token.fill("invalid");
  await gallery.getByText("请检查登录状态或令牌").waitFor();
  assert.equal(await gallery.getByRole("img").count(), 0);
  await token.fill("");
  assert.equal(await gallery.count(), 0);
  assert.equal(await preview.isVisible(), true);
  await page.getByRole("button", { name: "移除封面" }).click();
  assert.equal(await preview.count(), 0);
  await page.setViewportSize({ width: 1280, height: 900 });
}

async function checkVideoEditing(page, fixture) {
  const address = fixture.web + "/videos/empty-project";
  await page.route("https://player.bilibili.com/**", route => route.fulfill({
    contentType: "text/html", body: "<p>Official player fixture</p>"
  }));
  await page.goto(address);
  await page.getByText("这个作品还没有添加播放版本。", { exact: true }).waitFor();
  const entry = page.getByRole("link", { name: "编辑视频", exact: true });
  await entry.waitFor();
  const href = await entry.getAttribute("href");
  const projectId = new URL(href, address).searchParams.get("projectId");
  assert.ok(projectId);
  await entry.click();
  const title = page.getByLabel("标题", { exact: true });
  await title.waitFor();
  assert.equal(await title.inputValue(), "Empty project");
  await page.getByRole("button", { name: "添加 Bilibili 链接", exact: true }).click();
  await page.getByLabel("Bilibili 视频链接").fill("https://www.bilibili.com/video/BV1B7411m7LV/?p=2");
  const registered = page.waitForResponse(response => response.url().endsWith("/api/uploads/video-links"));
  await page.getByRole("button", { name: "保存版本" }).click();
  const saved = await (await registered).json();
  assert.equal(String(saved.master.project_id), projectId);
  await page.getByText("已保存视频链接。", { exact: true }).waitFor();
  await page.getByText("已有版本 · 标准版", { exact: true }).waitFor();

  await page.goto(fixture.web + href);
  await title.fill("保留原网址的作品");
  await page.getByLabel("Bilibili 视频链接").fill("https://www.bilibili.com/video/BV1B7411m7LV/?p=4");
  const picture = await require("sharp")({ create: { width: 240, height: 135, channels: 3, background: "#285779" } }).png().toBuffer();
  await page.getByLabel(/封面图片/).setInputFiles({ name: "new-cover.png", mimeType: "image/png", buffer: picture });
  await page.getByLabel("发布", { exact: true }).uncheck();
  const save = page.getByRole("button", { name: "保存更改", exact: true });
  await save.click();
  await page.getByText("已保存视频更改。", { exact: true }).waitFor();
  await page.waitForFunction(() => document.querySelector('img[alt="当前封面"]')?.naturalWidth > 0);
  // Streaming may commit a 200 shell before notFound(). Verify what an anonymous
  // visitor receives, including the serialized payload, not just the status.
  const guest = await page.context().browser().newPage();
  try {
    await guest.route("https://player.bilibili.com/**", route => route.abort());
    const hidden = await guest.goto(address);
    await guest.locator('main[data-route-status="not-found"]').waitFor();
    assert.ok(hidden.status() === 404 || (hidden.status() === 200 &&
      await guest.locator('meta[name="robots"][content*="noindex"]').count() > 0));
    assert.doesNotMatch(await hidden.text(), /保留原网址的作品|BV1B7411m7LV/);
    assert.equal(await guest.locator("video,iframe.video-embed").count(), 0);
    await guest.goto(fixture.web + "/videos");
    assert.equal(await guest.locator('a[href="/videos/empty-project"]').count(), 0);
  } finally { await guest.close(); }
  await page.reload();
  await title.waitFor();
  assert.equal(await title.inputValue(), "保留原网址的作品");
  await page.getByLabel("移除当前封面").check();
  await page.getByLabel("发布", { exact: true }).check();
  await save.click();
  await page.getByText("已保存视频更改。", { exact: true }).waitFor();
  assert.equal(await page.getByRole("img", { name: "当前封面" }).count(), 0);
  await page.getByRole("link", { name: "查看作品" }).click();
  await page.waitForURL(address);
  await page.frameLocator("iframe.video-embed").getByText("Official player fixture").waitFor();
  assert.equal(page.url(), address);
  assert.match(await page.locator("iframe.video-embed").getAttribute("src"), /[?&]p=4&/);
  assert.equal(await entry.getAttribute("href"), href);
  assert.equal(await page.locator("h1").textContent(), "保留原网址的作品");
  await page.goto(fixture.web + href);
  await title.waitFor();
  await page.screenshot({ path: path.join(output, "video-editor.png") });
  await page.locator(".upload-panel").filter({ has: page.getByRole("heading", { name: "播放版本" }) })
    .screenshot({ path: path.join(output, "video-versions.png") });
}

(async () => {
  const fixture = JSON.parse(await fs.readFile(path.join(output, "../cms-integration/fixture.json"), "utf8"));
  await fs.mkdir(output, { recursive: true });
  const report = { browser: "headless WebKit", status: "running", checks: [], errors: [] };
  const browser = await webkit.launch({ headless: true, executablePath: process.env.WEBKIT_EXECUTABLE_PATH || undefined });
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: "reduce" });
  await context.tracing.start({ screenshots: true, snapshots: true });
  const page = await context.newPage();
  page.on("pageerror", error => report.errors.push(error.message));
  page.on("console", message => {
    if (page.url().includes("/upload") && /hydration failed|tree hydrated|hydration-mismatch/i.test(message.text())) {
      report.errors.push("Upload form hydration mismatch");
    }
  });
  try {
    await checkVideoCover(page, fixture);
    report.checks.push("Long filenames fit at 1280, 840 and 390px. Rejected settings and saves clear private previews, preserving the local cover for retry");
    report.checks.push("The local cover decodes before sign-in, the library matches the saved draft and clearing credentials removes private previews");
    // WebKit cancels the session probe if the next document replaces the album index too early.
    const session = page.waitForResponse(response => response.url().endsWith("/api/author/session"));
    await page.goto(fixture.web + "/albums");
    // The fixture retains one scan and four published uses from its image replacement checks.
    const albumLink = page.getByRole("link", { name: /隔离测试相簿.*共 5 张照片/ });
    await albumLink.waitFor();
    assert.equal(await (await session).finished(), null);
    await page.screenshot({ path: path.join(output, "album-index.png"), fullPage: true });
    await page.goto(fixture.web + "/albums?dialog=upload");
    await page.getByLabel(/^管理员令牌/).fill(fixture.token);
    const list = page.waitForResponse(response => response.url().includes("/api/albums/manage?page=1"));
    await page.getByRole("button", { name: "验证令牌并加载草稿" }).click();
    assert.equal((await (await list).json()).albums[0].photos.length, 0);
    report.checks.push("Picker loads bounded summaries; public album count is correct");

    // The dialog uploads only; editing the album happens in its own workspace.
    const workspaceLink = page.getByRole("link", { name: /的管理页面/ });
    await workspaceLink.waitFor();
    assert.equal(new URL(await workspaceLink.getAttribute("href"), fixture.web).search, "?manage");
    report.checks.push("The upload dialog links the selected album to its workspace instead of embedding a second manager");
    await page.keyboard.press("Escape");
    await page.getByRole("heading", { name: "相簿", exact: true }).waitFor();
    await page.keyboard.press("Control+Alt+Shift+L");
    const signIn = page.getByRole("dialog", { name: "作者登录", exact: true });
    await signIn.getByLabel("上传令牌", { exact: true }).fill(fixture.token);
    await signIn.getByRole("button", { name: "登录", exact: true }).click();
    await signIn.waitFor({ state: "hidden" });

    await page.goto(fixture.web + "/upload");
    await page.getByRole("button", { name: "下一页远程图片" }).click();
    await page.getByRole("button", { name: "English", exact: true }).click();
    const nextPage = page.getByRole("region", { name: "Image library" });
    await nextPage.getByRole("img", { name: "Library image 1", exact: true }).waitFor();
    assert.equal(await nextPage.getByRole("button", { name: "Previous images" }).isEnabled(), true);
    await page.getByLabel("Add to an existing project", { exact: true }).check();
    assert.equal(await nextPage.count(), 0);
    assert.equal(await page.getByLabel(/Cover image/).count(), 0);
    report.checks.push("An author session pages through the library across a locale change and appending a version hides cover controls");
    await checkVideoEditing(page, fixture);
    report.checks.push("A signed-in author repairs an empty project, edits its BV source and cover, unpublishes and republishes it at its original URL");

    const detailRoute = `**/api/albums/${fixture.albumId}/manage`;
    await page.route(detailRoute, route => route.fulfill({ status: 503, contentType: "application/json", body: '{"error":"相簿载入失败，请重试。"}' }));
    await page.goto(`${fixture.web}/albums/${fixture.albumSlug}?manage`);
    await page.getByRole("alert").filter({ hasText: "无法进入管理：相簿载入失败" }).waitFor();
    await page.waitForURL(url => !url.search);
    await page.screenshot({ path: path.join(output, "manager-error.png"), fullPage: true });
    await page.unroute(detailRoute);
    report.checks.push("A failed workspace load stays on the public page, explains why and leaves ?manage");

    let release, entered;
    const gate = new Promise(resolve => { release = resolve; });
    const requested = new Promise(resolve => { entered = resolve; });
    await page.route(detailRoute, async route => { entered(); await gate; await route.continue(); });
    await page.getByRole("button", { name: "管理", exact: true }).click();
    await requested;
    assert.equal(await page.getByRole("button", { name: "正在载入…", exact: true }).isDisabled(), true);
    await page.screenshot({ path: path.join(output, "manager-pending.png"), fullPage: true });
    release();
    await page.getByRole("region", { name: "相簿管理", exact: true }).waitFor();
    await page.unroute(detailRoute);
    await page.getByRole("button", { name: "查看第 1 张照片" }).scrollIntoViewIfNeeded();
    await page.screenshot({ path: path.join(output, "manager-loaded.png"), fullPage: true });
    report.checks.push("A pending workspace load prevents duplicate activation, then opens the album with drafts");
    await page.setViewportSize({ width: 390, height: 844 });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.screenshot({ path: path.join(output, "manager-mobile.png"), fullPage: true });
    await page.getByRole("button", { name: "完成", exact: true }).click();
    await page.getByRole("region", { name: "相簿管理", exact: true }).waitFor({ state: "detached" });
    await page.waitForURL(`${fixture.web}/albums/${fixture.albumSlug}`);
    await page.waitForLoadState("networkidle");
    await page.goto(fixture.web + "/albums");
    await albumLink.click();
    await page.getByRole("button", { name: "查看第 1 张照片" }).waitFor();
    await page.screenshot({ path: path.join(output, "album-detail-mobile.png"), fullPage: true });
    report.checks.push("390px layout, keyboard dismissal and public detail navigation remain usable");

    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto(fixture.web + "/albums?dialog=film");
    await page.getByRole("dialog", { name: "导入胶片扫描" }).getByText("已作为作者登录").waitFor();
    const job = { id: 999, albumId: fixture.albumId, status: "uploaded", scanner: "hasselblad-x5", frameFormat: "135-full",
      filmType: "color-negative", filmStock: "Fixture", iso: 400, process: "c41", pushPull: 0, progress: 0,
      frames: [], warnings: [], experimentalCompatibility: false, error: null,
      rollAdjustments: { maskMode: "auto", maskRgb: null, filmBaseSample: null, exposure: 0, temperature: 0, tint: 0,
        blackPoint: [0,0,0], whitePoint: [1,1,1], contrast: 0, saturation: 0, highlightRolloff: 0.25 } };
    let active = 0, peak = 0, polls = 0, fullReads = 0;
    await page.route("**/api/albums/*/film-scans**", async route => {
      const req = route.request();
      if (req.method() === "POST") return route.fulfill({ json: { status: "ok", job } });
      if (req.url().includes("progressOnly=true")) {
        active++; peak = Math.max(peak, active); polls++;
        await new Promise(resolve => setTimeout(resolve, 2000));
        active--;
        const { frames, ...summary } = job;
        return route.fulfill({ json: { status: "ok", job: { ...summary, status: polls < 2 ? "analyzing" : "review_required" } } });
      }
      fullReads++; return route.fulfill({ json: { status: "ok", job: { ...job, status: "review_required" } } });
    });
    await page.locator('input[type="file"]').setInputFiles({ name: "fixture.jpg", mimeType: "image/jpeg", buffer: Buffer.from([255,216,255,217]) });
    await page.getByRole("button", { name: "上传并开始分析", exact: true }).click();
    await page.getByText("待审核", { exact: true }).waitFor({ timeout: 20_000 });
    assert.equal(peak, 1); assert.equal(polls, 2); assert.equal(fullReads, 1);
    await page.screenshot({ path: path.join(output, "film-review.png"), fullPage: true });
    report.checks.push("Slow film polling never overlaps and loads full frames once at review readiness");
    assert.equal(await page.evaluate(token => [...Object.values(localStorage), ...Object.values(sessionStorage)].some(value => value.includes(token)), fixture.token), false);
    assert.deepEqual(report.errors, []);
    report.status = "passed";
  } catch (error) {
    report.status = "failed"; report.failure = error.message;
    await page.screenshot({ path: path.join(output, "failure.png"), fullPage: true });
    throw error;
  } finally {
    await context.tracing.stop({ path: path.join(output, "trace.zip") });
    await fs.writeFile(path.join(output, "report.json"), JSON.stringify(report, null, 2));
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
