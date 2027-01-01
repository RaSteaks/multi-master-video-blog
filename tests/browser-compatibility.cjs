const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { firefox, webkit } = require("playwright");
const { startFixture } = require("./helpers/create-menu-fixture.cjs");

// Discard just the selectors that Firefox 111–120 could not parse. Keep the
// production cascade, viewport queries, markup and React interactions intact.
async function openWithoutHas(page, url) {
  await page.goto(url, { waitUntil: "networkidle" });
  await page.evaluate(() => {
    function removeUnsupportedRules(group) {
      for (let i = group.cssRules.length - 1; i >= 0; i--) {
        const rule = group.cssRules[i];
        if (rule.selectorText?.includes(":has(")) group.deleteRule(i);
        else if (rule.cssRules && rule.deleteRule) removeUnsupportedRules(rule);
      }
    }
    for (const sheet of document.styleSheets) removeUnsupportedRules(sheet);
  });
}

async function checkLayout(page, fixture, phone) {
  for (const [slug, content] of [
    ["posts/fixture-post", ".article-content-grid"],
    ["videos/fixture-video", ".video-title"],
    ["albums/fixture-album", ".album-detail-header"],
  ]) {
    await openWithoutHas(page, fixture.url + "/" + slug);
    const back = await page.locator("main > .back-link").boundingBox();
    const first = await page.locator(content).boundingBox();
    assert.ok(first.y >= back.y + back.height, `${slug}: back link overlaps the first content row`);
  }

  // A single unbroken tag used to widen the grid track beyond the player column.
  const initial = page.viewportSize();
  await page.setViewportSize(phone ? { width: 375, height: 812 } : { width: 901, height: 600 });
  await openWithoutHas(page, fixture.url + "/videos/fixture-video");
  assert.ok(await page.locator(".video-title-tags").isVisible());
  const layout = await page.locator(".player-shell").evaluate(player => ({
    column: player.closest("main").getBoundingClientRect().width,
    width: player.getBoundingClientRect().width,
    overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth
  }));
  assert.ok(layout.overflow <= 1 && Math.abs(layout.column - layout.width) <= 1, "long tags stay inside the player column");
  await page.setViewportSize(initial);

  if (!phone) {
    // The player's width follows the window's height, so in a laptop window it is narrower
    // than the site's column, and the back link sits in the side gutter.
    const size = page.viewportSize();
    await page.setViewportSize({ width: 1512, height: 812 });
    await openWithoutHas(page, fixture.url + "/videos/fixture-video");
    const player = await page.locator(".player-shell").boundingBox();
    const title = await page.locator(".video-title").boundingBox();
    const right = await page.evaluate(() => document.documentElement.clientWidth) - player.x - player.width;
    assert.ok(player.width < 1000, "this window must narrow the player");
    assert.ok(Math.abs(player.x - right) <= 1, `the player is off centre: ${player.x}px left, ${right}px right`);
    assert.ok(Math.abs(title.x - player.x) <= 1, "the title starts on the player's left edge");
    assert.ok((await page.locator("main > .back-link svg").boundingBox()).width >= 14, "the back arrow keeps its size in the gutter");
    await page.setViewportSize(size);
  }

  for (const section of ["posts", "videos"]) {
    await openWithoutHas(page, fixture.url + "/" + section);
    const bare = page.locator(`main a[href="/${section}/fixture-${section === "posts" ? "post" : "video"}"]`);
    assert.ok(await bare.locator("h2").isVisible());
    assert.equal(await bare.locator(".media-placeholder").isVisible(), !phone);
    const covered = page.locator(`main a[href="/${section}/with-cover"] img`);
    assert.ok(await covered.isVisible(), `${section}: a real cover stays visible`);
    if (phone) {
      const handle = await bare.locator("..").getByRole("button").boundingBox();
      const title = await bare.locator("h2").boundingBox();
      assert.ok(title.x + title.width <= handle.x, `${section}: title space clears the sort handle`);
    }
  }

  await openWithoutHas(page, fixture.url + "/project");
  await page.getByRole("button", { name: "管理网站", exact: true }).click();
  await page.getByRole("button", { name: "页面工具", exact: true }).click();
  await page.getByRole("button", { name: "展示布局", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "展示布局" });
  for (const layout of ["grid", "mosaic"]) {
    await dialog.locator(`input[value="${layout}"]`).check();
    const selected = dialog.locator("input:checked + span small");
    assert.ok(await selected.isVisible(), `${layout}: selected description is visible`);
    assert.equal(await dialog.locator("small:visible").count(), 1);
  }
}

// A one-point binary PLY exercises the real scene, without a model download.
const properties = ["x", "y", "z", "f_dc_0", "f_dc_1", "f_dc_2", "opacity", "scale_0", "scale_1", "scale_2", "rot_0", "rot_1", "rot_2", "rot_3"];
const header = ["ply", "format binary_little_endian 1.0", "element vertex 1", ...properties.map(name => "property float " + name), "end_header", ""].join("\n");
const vertex = Buffer.alloc(properties.length * 4);
vertex.writeFloatLE(1, properties.indexOf("rot_0") * 4);
const model = Buffer.concat([Buffer.from(header), vertex]);

async function checkScene(page, url, missingFullscreen) {
  if (missingFullscreen) {
    // Scope the missing iPhone element API to this disposable page.
    await page.addInitScript(() => Object.defineProperty(Element.prototype, "requestFullscreen", { value: undefined, configurable: true }));
  }
  await page.route("**/compatibility.ply", route => route.fulfill({ contentType: "application/octet-stream", body: model }));
  await page.goto(url, { waitUntil: "networkidle" });
  await page.getByRole("button", { name: "载入 3D 场景：测试场景" }).click();
  const scene = page.locator(".gaussian-splat-viewport");
  // Activation mounts the toolbar while loading. Both ready and error clear
  // aria-busy, so also check the alert and the actual canvas before testing controls.
  await scene.locator(".gaussian-splat-launch").waitFor({ state: "detached" });
  await page.locator('.gaussian-splat-viewport[aria-busy="false"]').waitFor({ timeout: 30_000 });
  const errors = await scene.getByRole("alert").allTextContents();
  assert.deepEqual(errors, [], "The 3D scene must load successfully");
  await scene.locator("canvas").waitFor({ state: "visible", timeout: 10_000 });
  const toolbar = scene.locator(".gaussian-splat-toolbar");
  await toolbar.waitFor({ state: "attached" });
  const enter = toolbar.getByRole("button", { name: "全屏查看" });
  if (missingFullscreen) {
    assert.equal(await enter.count(), 0);
    return;
  }
  await enter.click();
  await page.waitForFunction(() => document.fullscreenElement === document.querySelector(".gaussian-splat-viewport"));
  await toolbar.getByRole("button", { name: "退出全屏" }).click();
  await page.waitForFunction(() => !document.fullscreenElement);
}

async function runChecks(root) {
  // startFixture warms the public routes before returning the mutable test collections.
  process.env.DIRECTUS_REVALIDATE = "0";
  const fixture = await startFixture({ root, name: "browser-compatibility", production: true, cmsPort: 18571, apiPort: 18572, webPort: 13571 });
  try {
    const cover = "61e43c9f-3d10-4e18-88ef-5ab919c540a6";
    const post = fixture.collections.posts[0];
    fixture.collections.posts.push({ ...post, id: 2, slug: "with-cover", cover_image: cover,
      content: '```3dgs\n{"src":"/compatibility.ply","title":"测试场景"}\n```' });
    fixture.collections.video_projects.push(
      { id: 1, title: "无封面视频", slug: "fixture-video", tags: ["a".repeat(96)], published: true, masters: [] },
      { id: 2, title: "有封面视频", slug: "with-cover", published: true, masters: [], cover_image: cover },
    );
    for (const engine of [firefox, webkit]) {
      const browser = await engine.launch({ headless: true });
      try {
        for (const phone of [false, true]) {
          const viewport = phone ? { width: 390, height: 844 } : { width: 1280, height: 900 };
          const page = await browser.newPage({ viewport, hasTouch: phone, isMobile: phone && engine === webkit });
          try {
            await page.route("**/api/assets/" + cover + "*", route => route.fulfill({
              contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" width="960" height="540"/>',
            }));
            const login = await page.request.post(fixture.url + "/api/author/session", {
              headers: { Origin: fixture.url }, data: { token: fixture.token },
            });
            assert.equal(login.status(), 200);
            await checkLayout(page, fixture, phone);
            await checkScene(page, fixture.url + "/posts/with-cover", phone);
            console.log(`PASS ${engine.name()} ${viewport.width}×${viewport.height}: detail spacing, cards, layout descriptions and scene fullscreen`);
          } finally { await page.close(); }
        }
      } finally { await browser.close(); }
    }
  } finally { await fixture.close(); }
}

async function main() {
  const repo = path.resolve(__dirname, "..");
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "browser-compatibility-"));
  try {
    // Next writes route types beside the app even with a custom distDir.
    // Keep the app and its dependencies inside Turbopack's temporary project root.
    const inputs = ["package.json", "package-lock.json", "config", "shared", "node_modules",
      "apps/api/package.json", "apps/api/src", "apps/web/package.json", "apps/web/next.config.mjs",
      "apps/web/tsconfig.json", "apps/web/src", "apps/web/public", "apps/web/content"];
    for (const app of ["apps/api", "apps/web"]) {
      const localModules = path.join(app, "node_modules");
      if (await fs.stat(path.join(repo, localModules)).catch(error => {
        if (error.code !== "ENOENT") throw error;
      })) inputs.push(localModules);
    }
    for (const input of inputs) {
      await fs.cp(path.join(repo, input), path.join(workspace, input), {
        recursive: true, verbatimSymlinks: true, mode: fs.constants.COPYFILE_FICLONE,
      });
    }
    await runChecks(workspace);
  } catch (error) {
    // Keep diagnostics in the test runner's output before deleting the build tree.
    const output = path.join(workspace, "test-results/browser-compatibility");
    for (const log of ["build.log", "api.log", "web.log"]) {
      const data = await fs.readFile(path.join(output, log), "utf8").catch(() => "");
      if (data) console.error(log, data.slice(-4000));
    }
    throw error;
  } finally {
    await fs.rm(workspace, { recursive: true, force: true, maxRetries: 3 });
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
