const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const http = require("node:http");
const sharp = require("sharp");
const { webkit, firefox } = require(process.env.PLAYWRIGHT_MODULE || "playwright");
const { startFixture } = require("./helpers/create-menu-fixture.cjs");

async function checkBackgroundPreviews(browser, url, selector) {
  const page = await browser.newPage({ viewport: { width: 1920, height: 1600 } });
  try {
    await page.clock.install();
    // Headless tabs stay visible even when another page is brought to the front.
    // Supply only the OS visibility signal; iframe navigation and layout stay real.
    const setHidden = hidden => page.evaluate(value => {
      Object.defineProperty(document, "hidden", { configurable: true, value });
      Object.defineProperty(document, "visibilityState", { configurable: true, value: value ? "hidden" : "visible" });
      document.dispatchEvent(new Event("visibilitychange"));
    }, hidden);
    let navigations = 0;
    page.on("request", request => {
      if (request.isNavigationRequest() && request.url().startsWith("http://127.0.0.1:18098/")) navigations++;
    });
    await page.goto(url, { waitUntil: "networkidle" });
    const frames = page.locator(selector);
    const waitForCount = count => page.waitForFunction(({ selector, count }) =>
      document.querySelectorAll(selector).length === count, { selector, count });
    await waitForCount(3);
    const originals = await frames.elementHandles();
    const initialNavigations = navigations;
    for (let i = 0; i < 2; i++) {
      await setHidden(true);
      await page.clock.fastForward(20_000);
      await setHidden(false);
      await page.clock.fastForward(500);
    }
    for (const frame of originals) assert.equal(await frame.evaluate(node => node.isConnected), true);
    assert.equal(navigations, initialNavigations, "Quick returns must reuse the original iframe documents.");

    await setHidden(true);
    await page.clock.fastForward(20_000);
    await page.setViewportSize({ width: 390, height: 844 });
    await waitForCount(1);
    await page.setViewportSize({ width: 1920, height: 1600 });
    await page.clock.fastForward(500);
    assert.equal(await frames.count(), 1, "A larger budget cannot start new frames in the background.");
    await page.clock.fastForward(10_000);
    await waitForCount(0);
    assert.equal(navigations, initialNavigations);
    await setHidden(false);
    await waitForCount(3);
    for (const frame of originals) assert.equal(await frame.evaluate(node => node.isConnected), false);
  } finally {
    await page.close();
  }
}

async function main() {
  const engine = process.env.PROJECT_BROWSER === "firefox" ? firefox : webkit;
  const fixture = await startFixture({ name: engine === firefox ? "project-firefox" : "project", cmsPort: 18097, apiPort: 18096, webPort: 13006 });
  const report = { browser: `headless ${engine.name()}`, checks: [], errors: [], errorDetails: [], failedRequests: [], passed: false };
  const pass = name => { report.checks.push(name); console.log(`PASS ${name}`); };
  let blockedRequests = 0;
  let pendingPreviewImage;
  // A real second origin with a continuously changing picture; no target-site modifications.
  const exhibit = http.createServer((req, res) => {
    // Leave a real navigation pending to exercise timeout without synthetic iframe events.
    if (req.url === "/slow") return;
    if (req.url === "/preview-image") { pendingPreviewImage = res; return; }
    if (req.url === "/progressive") {
      // Paint the document while an image keeps the iframe's load event pending.
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end('<!doctype html><body style="background:#287e73"><h1>预览首屏</h1><img src="/preview-image" width="1" height="1" alt=""></body>');
      return;
    }
    if (req.url === "/blocked") blockedRequests++;
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", ...(req.url === "/blocked" ? { "X-Frame-Options": "DENY" } : {}) });
    res.end(`<!doctype html><html><head><meta name="viewport" content="width=device-width"><style>
      *{box-sizing:border-box}body{margin:0;background:#090b10;color:#cdd5dd;font:16px system-ui;height:100vh;display:grid;place-content:center;text-align:center;overflow:hidden}
      .ring{width:230px;height:230px;border:12px solid #b49973;border-left-color:#252c38;border-right-color:#e6cf9f;border-radius:50%;box-shadow:0 0 60px #b4997350;animation:orbit 8s linear infinite}
      @keyframes orbit{to{transform:rotate(360deg)}}p{margin-top:40px;font-size:14px}#ticks{font-variant-numeric:tabular-nums;color:#718192}
      </style></head><body><div class="ring"></div><p>跨域动态展示验收</p><output id="ticks">0</output><a href="/second" style="color:#718192">内部页面</a>
      <script>let n=0;setInterval(()=>document.getElementById('ticks').textContent=String(++n),100)</script></body></html>`);
  });
  let browser;
  let page;
  try {
    await new Promise((resolve, reject) => { exhibit.once("error", reject); exhibit.listen(18098, "127.0.0.1", resolve); });
    browser = await engine.launch({ headless: true, executablePath: engine === webkit ? process.env.WEBKIT_EXECUTABLE || undefined : undefined });
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    page = await context.newPage();
    page.on("pageerror", error => { report.errors.push(error.message); report.errorDetails.push({ message: error.message, stack: error.stack, after: report.checks.at(-1) || "initialization" }); });
    page.on("requestfailed", request => report.failedRequests.push({ url: request.url(), failure: request.failure()?.errorText, after: report.checks.at(-1) || "initialization" }));
    await page.goto(`${fixture.url}/project`, { waitUntil: "networkidle" });
    await page.getByRole("heading", { name: "作品整理中" }).waitFor();
    const tools = page.getByRole("button", { name: "工具", exact: true });
    assert.equal(await tools.count(), 0);
    assert.equal(await page.getByRole("link", { name: "添加网站", exact: true }).count(), 0);
    assert.equal((await context.request.get(`${fixture.url}/api/external-projects/manage`)).status(), 401);
    assert.equal((await context.request.post(`${fixture.url}/api/external-projects`, { data: {} })).status(), 401);
    await page.keyboard.press("Control+Alt+Shift+L");
    const login = page.getByRole("dialog", { name: "作者登录", exact: true });
    await login.getByLabel("上传令牌", { exact: true }).fill(fixture.token);
    await login.getByRole("button", { name: "登录", exact: true }).click();
    await login.waitFor({ state: "hidden" });
    await tools.click();
    const menu = page.locator(".author-menu");
    assert.equal(await menu.locator(".action-menu-item").first().getAttribute("aria-label"), "添加网站");
    await page.getByRole("link", { name: "添加网站", exact: true }).click();
    const form = page.getByRole("dialog", { name: "添加网站", exact: true });
    await form.waitFor();
    const openMode = form.getByRole("combobox", { name: "打开方式" });
    const chevron = await openMode.evaluate(field => getComputedStyle(field).backgroundImage);
    assert.match(chevron, /url\(/);
    await openMode.focus();
    assert.equal(await openMode.evaluate(field => getComputedStyle(field).backgroundImage), chevron,
      "The single-choice field keeps its chevron on focus.");
    await form.getByRole("button", { name: "保存草稿", exact: true }).click();
    await page.waitForFunction(() => document.activeElement?.getAttribute("name") === "title");
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("name")), "title");
    await form.getByLabel("网站名称 *", { exact: true }).fill("黑洞演示");
    await form.getByLabel("网站地址 *", { exact: true }).fill("http://127.0.0.1:18098/site");
    await form.getByLabel("一句话介绍", { exact: true }).fill("光线与空间的视觉实验");
    const png = await sharp({ create: { width: 960, height: 600, channels: 3, background: "#252b35" } }).png().toBuffer();
    await form.getByLabel("封面图片", { exact: true }).setInputFiles({ name: "cover.png", mimeType: "image/png", buffer: png });
    await page.screenshot({ path: path.join(fixture.output, "create-desktop.png") });
    await form.getByRole("button", { name: "保存草稿", exact: true }).click();
    await form.waitFor({ state: "hidden" }); await page.waitForURL(`${fixture.url}/project`);
    await page.getByText("草稿已保存，可在管理网站中继续编辑。", { exact: true }).waitFor();
    let published = await (await context.request.get(`${fixture.url}/api/external-projects`)).json();
    assert.equal(published.projects.length, 0);
    const session = await (await context.request.get(`${fixture.url}/api/author/session`)).json();
    const headers = { Origin: fixture.url, "X-Author-CSRF": session.csrf };
    const managed = await (await context.request.get(`${fixture.url}/api/external-projects/manage`, { headers })).json();
    const created = managed.projects[0];
    assert.ok(created.cover_image); assert.equal(created.published, false);
    assert.equal((await context.request.get(`${fixture.url}/api/assets/${created.cover_image}`)).status(), 404);
    assert.equal((await context.request.get(`${fixture.url}/api/assets/${created.cover_image}`, { headers })).status(), 200);
    assert.equal((await context.request.patch(`${fixture.url}/api/external-projects/${created.id}`, { data: { published: true } })).status(), 403);
    pass("unified author-only creation, validation, real cover upload, private drafts and CSRF protection");

    await page.getByRole("button", { name: "管理网站", exact: true }).click();
    await page.getByRole("button", { name: "管理黑洞演示", exact: true }).click();
    await page.getByRole("button", { name: "发布到实验室", exact: true }).click();
    await page.getByText("网站已发布到实验室。", { exact: true }).waitFor();
    await page.waitForLoadState("networkidle");
    // The preceding anonymous draft probe deliberately populated the existing
    // two-second negative asset cache; allow that denial to expire on publication.
    let coverStatus = 404;
    for (let attempt = 0; attempt < 30 && coverStatus === 404; attempt++) {
      coverStatus = (await context.request.get(`${fixture.url}/api/assets/${created.cover_image}`)).status();
      if (coverStatus === 404) await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.equal(coverStatus, 200);
    await page.getByRole("button", { name: "返回公开展示", exact: true }).click();
    const card = page.getByRole("button", { name: "查看黑洞演示", exact: true });
    await card.waitFor();
    const preview = page.locator('ol[aria-label="网站作品"] iframe');
    await preview.waitFor();
    assert.equal(await preview.count(), 1);
    assert.equal(await preview.evaluate(element => Boolean(element.closest("[inert]"))), true);
    const frame = page.frames().find(frame => frame.url().includes("18098/site")) || await preview.elementHandle().then(handle => handle.contentFrame());
    await frame.waitForSelector("#ticks");
    const tick = await frame.locator("#ticks").innerText();
    await frame.waitForFunction(value => document.getElementById("ticks").textContent !== value, tick);
    await page.screenshot({ path: path.join(fixture.output, "preview-desktop.png") });
    assert.equal((await page.locator('ol[aria-label="网站作品"]').innerText()).replace(/\s+/g, " "), "黑洞演示 光线与空间的视觉实验");
    const scroll = await page.evaluate(() => scrollY);
    await card.click();
    const viewer = page.getByRole("dialog", { name: "黑洞演示", exact: true });
    await viewer.waitFor();
    assert.equal(await preview.count(), 0);
    assert.equal(await viewer.locator("iframe").count(), 1);
    assert.equal(await page.getByRole("button", { name: "页面工具", exact: true }).isVisible(), false);
    const box = await viewer.boundingBox();
    assert.equal(Math.round(box.width), 1280); assert.equal(Math.round(box.height), 900);
    const fullFrame = await viewer.locator("iframe").elementHandle().then(handle => handle.contentFrame());
    await fullFrame.getByRole("link", { name: "内部页面" }).click();
    await page.screenshot({ path: path.join(fixture.output, "viewer-desktop.png") });
    await viewer.getByRole("button", { name: "← 返回实验室", exact: true }).click();
    await viewer.waitFor({ state: "hidden" });
    assert.equal(await page.evaluate(() => scrollY), scroll);
    assert.equal(await card.evaluate(element => document.activeElement === element), true);
    pass("read-only live preview without hover, frames removed behind the viewer, full-window viewing, nested navigation and focus/scroll restoration");

    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.waitForFunction(() => !document.querySelector('ol[aria-label="网站作品"] iframe'));
    await card.click(); await viewer.waitFor();
    await viewer.getByRole("button", { name: "← 返回实验室", exact: true }).click();
    await page.emulateMedia({ reducedMotion: "no-preference" });
    pass("reduced motion suppresses automatic previews without disabling full viewing");

    await page.getByRole("button", { name: "管理网站", exact: true }).click();
    await page.getByRole("button", { name: "管理黑洞演示", exact: true }).click();
    await page.getByRole("button", { name: "编辑网站", exact: true }).click();
    const edit = page.getByRole("dialog", { name: "编辑网站", exact: true });
    await edit.getByLabel("一句话介绍", { exact: true }).fill("更新后的介绍");
    await edit.getByRole("button", { name: "关闭", exact: true }).click();
    const discard = page.getByRole("dialog", { name: "放弃未保存的更改？", exact: true });
    await discard.getByRole("button", { name: "继续编辑", exact: true }).click();
    assert.equal(await page.evaluate(() => document.body.style.overflow), "hidden",
      "Closing only the confirmation must keep the editor's scroll lock.");
    await edit.getByLabel("预览地址", { exact: true }).fill("unfinished-url");
    await edit.getByLabel("启用卡片实时预览", { exact: true }).uncheck();
    await page.route(`**/api/external-projects/${created.id}`, route => route.fulfill({ status: 503, contentType: "application/json", body: '{"error":"fixture unavailable"}' }));
    await edit.getByRole("button", { name: "保存更改", exact: true }).click();
    await edit.getByRole("alert").waitFor();
    assert.equal(await edit.getByLabel("一句话介绍", { exact: true }).inputValue(), "更新后的介绍");
    await page.unroute(`**/api/external-projects/${created.id}`);
    await edit.getByRole("button", { name: "保存更改", exact: true }).click();
    await edit.waitFor({ state: "hidden" });
    // Finish the save's RSC refresh before a test-owned hard navigation. WebKit
    // otherwise reports cancellation of Next's pending document resources.
    await page.waitForLoadState("networkidle");
    const edited = (await (await context.request.get(`${fixture.url}/api/external-projects/manage`, { headers })).json()).projects.find(item => item.id === created.id);
    assert.equal(edited.preview_enabled, false); assert.equal(edited.preview_url, null);
    await context.request.patch(`${fixture.url}/api/external-projects/${created.id}`, { headers, data: { preview_enabled: true } });
    pass("editing preserves input after failure and guards unsaved dismissal");

    await context.request.post(`${fixture.url}/api/external-projects`, { headers, data: {
      title: "禁止嵌入的作品", description: "用于验证返回入口", url: "http://127.0.0.1:18098/blocked", published: true, sort_order: 1,
    } });
    await page.goto(`${fixture.url}/project`, { waitUntil: "networkidle" });
    await page.getByRole("button", { name: "查看禁止嵌入的作品", exact: true }).click();
    const denied = page.getByRole("dialog", { name: "禁止嵌入的作品", exact: true });
    assert.equal(await denied.getByRole("link", { name: "独立打开 ↗" }).getAttribute("href"), "http://127.0.0.1:18098/blocked");
    await denied.locator('[data-preview-state="unverified"]').waitFor();
    const requestsBeforeRetry = blockedRequests;
    await denied.getByRole("button", { name: "重新加载", exact: true }).click();
    await denied.locator('[data-preview-state="unverified"]').waitFor();
    assert.ok(blockedRequests > requestsBeforeRetry, "Retry must navigate again even after a blocked iframe fires load.");
    await page.screenshot({ path: path.join(fixture.output, "blocked-retry.png") });
    await denied.getByRole("button", { name: "← 返回实验室", exact: true }).click();
    pass("a frame-denied website cannot trap the reader or hide the independent-open fallback");

    await context.request.post(`${fixture.url}/api/external-projects`, { headers, data: {
      title: "下方展品", url: "http://127.0.0.1:18098/site", published: true, sort_order: 2,
    } });
    await page.goto(`${fixture.url}/project`, { waitUntil: "networkidle" });
    const lowerCard = page.getByRole("button", { name: "查看下方展品", exact: true });
    await lowerCard.scrollIntoViewIfNeeded();
    const lowerScroll = await page.evaluate(() => scrollY);
    assert.ok(lowerScroll > 0, "Exercise a genuinely scrolled list, not only its first row.");
    const lowerItem = page.locator("li", { has: lowerCard });
    const glyph = lowerItem.locator('[aria-hidden="true"] > span');
    await lowerItem.locator("iframe").waitFor();
    await lowerItem.locator('[data-preview-state="unverified"]').waitFor();
    await page.emulateMedia({ reducedMotion: "reduce" });
    await lowerItem.locator("iframe").waitFor({ state: "detached" });
    assert.equal(await glyph.evaluate(element => getComputedStyle(element).visibility), "visible");
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await lowerItem.locator("iframe").waitFor();
    pass("a coverless card previews after scheduling; reduced motion keeps the placeholder");
    await lowerCard.click();
    await page.getByRole("dialog", { name: "下方展品", exact: true }).getByRole("button", { name: "← 返回实验室", exact: true }).click();
    assert.equal(await page.evaluate(() => scrollY), lowerScroll);
    assert.equal(await lowerCard.evaluate(element => document.activeElement === element), true);
    pass("return preserves a nonzero list scroll position and the originating lower-row card focus");

    const originalOverflow = await page.evaluate(() => document.body.style.overflow);
    await tools.click();
    await page.getByRole("link", { name: "添加网站", exact: true }).click();
    await form.getByLabel("网站名称 *", { exact: true }).fill("未保存的网站");
    await form.getByRole("button", { name: "关闭", exact: true }).click();
    await discard.getByRole("button", { name: "放弃更改", exact: true }).click();
    await form.waitFor({ state: "hidden" });
    await discard.waitFor({ state: "hidden" });
    await page.waitForURL(`${fixture.url}/project`);
    await page.waitForLoadState("networkidle");
    assert.equal(await page.evaluate(() => document.body.style.overflow), originalOverflow,
      "Simultaneously unmounting both dialogs must restore the original page overflow.");
    // Verify the visible consequence on the already-scrollable list, not just the style.
    await page.evaluate(() => scrollTo(0, 0));
    await page.mouse.move(40, 400);
    await page.mouse.wheel(0, 400);
    await page.waitForFunction(() => scrollY > 0, null, { timeout: 5000 });
    await page.screenshot({ path: path.join(fixture.output, "discard-restores-scroll.png") });
    pass("discarding nested dialogs releases the page scroll lock while continuing edits keeps it");

    for (const title of ["并发展品甲", "并发展品乙"]) {
      const response = await context.request.post(`${fixture.url}/api/external-projects`, { headers, data: {
        title, url: "http://127.0.0.1:18098/site", published: true, sort_order: 3,
      } });
      assert.equal(response.status(), 201);
    }
    // A tall viewport makes more than three real cards visible without changing production CSS.
    await page.setViewportSize({ width: 1280, height: 2600 });
    await page.goto(`${fixture.url}/project`, { waitUntil: "networkidle" });
    await page.waitForFunction(() => document.querySelectorAll('ol[aria-label="网站作品"] iframe').length === 3);
    assert.equal(await page.locator("[data-preview-id]").evaluateAll(cards => cards.filter(card => {
      const box = card.getBoundingClientRect(); return box.bottom > 0 && box.top < innerHeight;
    }).length), 5);
    const idleCards = page.locator('ol[aria-label="网站作品"] [data-preview-state="idle"]');
    assert.equal(await idleCards.count(), 2);
    assert.equal(await idleCards.and(page.locator("[data-media-pending]")).count(), 0);
    assert.equal(await idleCards.locator('[aria-hidden="true"] > span').first().isVisible(), true);
    await page.screenshot({ path: path.join(fixture.output, "preview-budget-desktop.png") });
    await page.setViewportSize({ width: 390, height: 2600 });
    await page.waitForFunction(() => document.querySelectorAll('ol[aria-label="网站作品"] iframe').length === 1);
    await page.setViewportSize({ width: 1280, height: 2600 });
    await page.waitForFunction(() => document.querySelectorAll('ol[aria-label="网站作品"] iframe').length === 3);
    pass("desktop budget is three, mobile resize budget is one, and unscheduled cards retain visible fallbacks");

    const slowResponse = await context.request.post(`${fixture.url}/api/external-projects`, { headers, multipart: {
      title: "超时展品", url: "http://127.0.0.1:18098/site", preview_url: "http://127.0.0.1:18098/slow",
      published: "true", sort_order: "-1", cover: { name: "timeout-cover.png", mimeType: "image/png", buffer: png },
    } });
    assert.equal(slowResponse.status(), 201);
    const slowProject = (await slowResponse.json()).project;
    const progressiveResponse = await context.request.post(`${fixture.url}/api/external-projects`, { headers, data: {
      title: "渐进加载展品", url: "http://127.0.0.1:18098/site", preview_url: "http://127.0.0.1:18098/progressive",
      published: true, sort_order: -2,
    } });
    assert.equal(progressiveResponse.status(), 201);
    const progressiveProject = (await progressiveResponse.json()).project;
    await page.goto(`${fixture.url}/albums`, { waitUntil: "networkidle" });
    await page.getByRole("navigation", { name: "主要导航" }).getByRole("link", { name: "实验室", exact: true }).click();
    await page.waitForURL(`${fixture.url}/project`, { waitUntil: "domcontentloaded" });
    const progressiveCard = page.getByRole("button", { name: "查看渐进加载展品", exact: true });
    const progressiveMedia = progressiveCard.locator("[data-preview-state]");
    await progressiveMedia.frameLocator("iframe").locator("h1").waitFor();
    await page.waitForFunction(() => !document.documentElement.dataset.vtDirection);
    const firstPaint = await progressiveMedia.screenshot({ path: path.join(fixture.output, "preview-before-load.png") });
    assert.equal(await progressiveMedia.getAttribute("data-preview-state"), "loading");
    // A child DOM can be visible to Playwright even while its parent hides its pixels.
    const pixel = await sharp(firstPaint).extract({ left: 32, top: 48, width: 1, height: 1 }).removeAlpha().raw().toBuffer();
    assert.deepEqual([...pixel], [40, 126, 115], "A coverless card should show the painted page before the iframe load event.");

    const slowCard = page.getByRole("button", { name: "查看超时展品", exact: true });
    await slowCard.locator('[data-preview-state="timeout"]').waitFor({ timeout: 20_000 });
    assert.equal(await slowCard.locator("iframe").count(), 0);
    assert.equal(await slowCard.locator("img").isVisible(), true);
    assert.equal(await slowCard.locator("[data-media-pending]").count(), 0);
    // A normal non-cooperating website stays live past the same timeout budget.
    assert.equal(await card.locator('[data-preview-state="unverified"] iframe').count(), 1);
    await page.screenshot({ path: path.join(fixture.output, "preview-timeout-fallback.png") });
    await context.request.patch(`${fixture.url}/api/external-projects/${slowProject.id}`, { headers, data: { published: false } });
    pass("an unanswered frame returns to its cover after 12 seconds while ordinary sites stay compatible without a handshake");
    await progressiveCard.locator('[data-preview-state="timeout"] iframe').waitFor();
    assert.equal(await progressiveMedia.getAttribute("data-media-pending"), null);
    assert.ok(pendingPreviewImage && !pendingPreviewImage.destroyed, "The original navigation must survive the preview timeout.");
    pendingPreviewImage.writeHead(200, { "Content-Type": "image/png" });
    pendingPreviewImage.end(png);
    await progressiveCard.locator('[data-preview-state="unverified"] iframe').waitFor();
    await context.request.patch(`${fixture.url}/api/external-projects/${progressiveProject.id}`, { headers, data: { published: false } });
    pass("after switching sections, a coverless card paints before load and keeps its frame past the timeout");

    await page.setViewportSize({ width: 1920, height: 1080 });
    await page.goto(fixture.url, { waitUntil: "networkidle" });
    await page.waitForFunction(() => document.querySelectorAll(".contact-strip iframe").length === 3);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForFunction(() => document.querySelectorAll(".contact-strip iframe").length === 1);
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.waitForFunction(() => document.querySelectorAll(".contact-strip iframe").length === 0);
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await page.waitForFunction(() => document.querySelectorAll(".contact-strip iframe").length === 1);
    await page.screenshot({ path: path.join(fixture.output, "home-budget-mobile.png") });
    pass("home contact strip shares desktop/mobile budgets and reduced-motion behavior");

    await checkBackgroundPreviews(browser, fixture.url, ".contact-strip iframe");
    pass("contact strip reuses iframe documents on quick returns and releases them after a continuous background stay");
    await checkBackgroundPreviews(browser, `${fixture.url}/project`, 'ol[aria-label="网站作品"] iframe');
    pass("laboratory reuses iframe documents on quick returns and releases them after a continuous background stay");

    const mobile = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: engine === webkit, hasTouch: true });
    const phone = await mobile.newPage();
    await phone.goto(`${fixture.url}/project`, { waitUntil: "networkidle" });
    const phoneFrames = phone.locator('ol[aria-label="网站作品"] iframe');
    await phoneFrames.first().waitFor();
    assert.equal(await phoneFrames.count(), 1, "Mobile runs at most one on-screen frame.");
    assert.ok(await phoneFrames.count() < await phone.locator("[data-preview-id]").count(), "Exercise a card below the fold.");
    assert.equal(await phone.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await phone.screenshot({ path: path.join(fixture.output, "gallery-mobile.png") });
    await phone.getByRole("button", { name: "查看黑洞演示", exact: true }).tap();
    const mobileViewer = phone.getByRole("dialog", { name: "黑洞演示", exact: true });
    await mobileViewer.waitFor();
    const mobileBox = await mobileViewer.boundingBox();
    assert.equal(Math.round(mobileBox.width), 390); assert.equal(Math.round(mobileBox.height), 844);
    await phone.screenshot({ path: path.join(fixture.output, "viewer-mobile.png") });
    await mobileViewer.getByRole("button", { name: "← 返回实验室", exact: true }).tap();
    await mobileViewer.waitFor({ state: "hidden" }); await mobile.close();
    pass("mobile automatic preview, one-column layout, no horizontal overflow and reachable full-screen return");

    await context.request.patch(`${fixture.url}/api/external-projects/${created.id}`, { headers, data: { published: false } });
    assert.equal((await context.request.get(`${fixture.url}/api/assets/${created.cover_image}`)).status(), 404);
    published = await (await context.request.get(`${fixture.url}/api/external-projects`)).json();
    assert.equal(published.projects.some(item => item.id === created.id), false);
    pass("unpublishing removes the public record and revokes cover access immediately");

    const doomed = (await (await context.request.post(`${fixture.url}/api/external-projects`, { headers, data: {
      title: "GitHub 主页面", url: "http://127.0.0.1:18098/github", published: true } })).json()).project;
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto(`${fixture.url}/project`, { waitUntil: "networkidle" });
    await page.getByRole("button", { name: "管理网站", exact: true }).click();
    const doomedMenu = page.getByRole("button", { name: "管理GitHub 主页面", exact: true });
    const doomedCard = page.getByRole("button", { name: "查看GitHub 主页面", exact: true });
    await doomedMenu.click();
    const deleteItem = page.getByRole("button", { name: "删除实验室卡片", exact: true });
    await deleteItem.waitFor();
    // Alone in the last group, below the divider, in the danger tone.
    assert.deepEqual(await page.locator(".action-menu-panel.open .action-menu-group").evaluateAll(groups =>
      groups.map(group => [...group.querySelectorAll(".action-menu-item")].map(item => item.getAttribute("aria-label")))),
    [["编辑网站", "取消发布"], ["删除实验室卡片"]]);
    assert.equal(await deleteItem.getAttribute("data-tone"), "danger");
    assert.equal(await deleteItem.evaluate(node => getComputedStyle(node).color), "rgb(232, 120, 120)");
    assert.equal(await deleteItem.locator("svg").count(), 1);
    await deleteItem.click();
    const confirm = page.getByRole("alertdialog", { name: "从实验室删除“GitHub 主页面”卡片？", exact: true });
    await confirm.waitFor();
    const explanation = await confirm.innerText();
    for (const phrase of ["删除后无法恢复", "127.0.0.1:18098", "公开展示在实验室", "取消发布"]) assert.ok(explanation.includes(phrase), phrase);
    assert.equal(await page.evaluate(() => document.activeElement?.textContent), "取消", "Focus starts on the safe choice.");
    // A focus ring reaches 5px past its button; the row and the buttons leave room for it.
    const confirmSpacing = () => confirm.evaluate(dialog => {
      const surface = dialog.querySelector(".album-dialog-surface").getBoundingClientRect();
      const text = dialog.querySelector(".confirm-dialog-body").getBoundingClientRect();
      const [cancel, accept] = [...dialog.querySelectorAll(".confirm-dialog-actions > button")].map(button => button.getBoundingClientRect());
      return { above: Math.min(cancel.top, accept.top) - text.bottom, between: accept.top >= cancel.bottom ? accept.top - cancel.bottom : accept.left - cancel.right,
        inside: cancel.left >= surface.left && accept.right <= surface.right };
    });
    let spacing = await confirmSpacing();
    assert.ok(spacing.above >= 32 && spacing.between >= 16 && spacing.inside, JSON.stringify(spacing));
    await page.screenshot({ path: path.join(fixture.output, "delete-confirm-desktop.png") });
    await page.setViewportSize({ width: 320, height: 640 });
    spacing = await confirmSpacing();
    assert.ok(spacing.above >= 32 && spacing.between >= 16 && spacing.inside, `320px: ${JSON.stringify(spacing)}`);
    await page.screenshot({ path: path.join(fixture.output, "delete-confirm-320.png") });
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.keyboard.press("Escape");
    await confirm.waitFor({ state: "hidden" });
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("aria-label")), "管理GitHub 主页面");
    assert.equal(await doomedCard.count(), 1);

    let deleteAttempts = 0;
    let releaseDelete;
    const deleteRoute = `**/api/external-projects/${doomed.id}`;
    await page.route(deleteRoute, async route => {
      if (route.request().method() !== "DELETE") return route.fallback();
      deleteAttempts++;
      await new Promise(resolve => { releaseDelete = resolve; });
      await route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "CMS unavailable" }) });
    });
    await doomedMenu.click();
    await deleteItem.click();
    await confirm.waitFor();
    await confirm.getByRole("button", { name: "删除实验室卡片", exact: true }).click();
    const busy = confirm.getByRole("button", { name: "正在删除…", exact: true });
    await busy.waitFor();
    assert.equal(await busy.getAttribute("aria-disabled"), "true");
    assert.equal(await confirm.getByRole("button", { name: "取消", exact: true }).getAttribute("aria-disabled"), "true");
    await busy.click({ force: true });
    await page.keyboard.press("Escape");
    await confirm.getByRole("button", { name: "取消", exact: true }).click({ force: true });
    assert.equal(await confirm.isVisible(), true, "An in-flight deletion cannot be dismissed.");
    while (!releaseDelete) await new Promise(resolve => setTimeout(resolve, 20));
    releaseDelete();
    await confirm.getByText("无法删除这张卡片，请重试。", { exact: true }).waitFor();
    assert.equal(await confirm.getByText("网站服务暂不可用，请检查 API 和 CMS 后重试。", { exact: true }).count(), 1);
    assert.equal(deleteAttempts, 1, "A busy confirm button sends nothing more.");
    assert.equal(await page.evaluate(() => document.activeElement?.textContent), "删除实验室卡片", "Focus stays on the retry.");
    assert.equal(await doomedCard.count(), 1);
    await page.screenshot({ path: path.join(fixture.output, "delete-failed-desktop.png") });
    await page.unroute(deleteRoute);

    await confirm.getByRole("button", { name: "删除实验室卡片", exact: true }).click();
    await confirm.waitFor({ state: "hidden" });
    await page.getByText("卡片已从实验室删除。", { exact: true }).waitFor();
    assert.equal(await doomedCard.count(), 0);
    assert.match(await page.evaluate(() => document.activeElement?.getAttribute("aria-label") || ""), /^查看/, "Focus moves to the next card.");
    const remaining = await (await context.request.get(`${fixture.url}/api/external-projects/manage`, { headers })).json();
    assert.equal(remaining.projects.some(item => item.id === doomed.id), false);
    await page.getByRole("button", { name: "返回公开展示", exact: true }).click();
    assert.equal(await doomedCard.count(), 0, "Leaving management cannot restore a deleted card from the first render.");
    assert.equal((await context.request.delete(`${fixture.url}/api/external-projects/${doomed.id}`)).status(), 403);
    assert.equal((await context.request.delete(`${fixture.url}/api/external-projects/${doomed.id}`, { headers })).status(), 404);
    pass("deleting asks by name, explains the public effect, survives a failed request and removes only the confirmed card");
    assert.deepEqual(report.errors, []);
    report.passed = true;
  } catch (error) {
    report.failure = error.stack || String(error);
    if (page) await page.screenshot({ path: path.join(fixture.output, "failure.png"), fullPage: true }).catch(() => {});
    throw error;
  } finally {
    await fs.writeFile(path.join(fixture.output, "report.json"), JSON.stringify(report, null, 2));
    if (browser) await browser.close();
    exhibit.closeAllConnections(); await new Promise(resolve => exhibit.close(resolve));
    await fixture.close();
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
