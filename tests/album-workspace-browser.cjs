const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const sharp = require("sharp");
const { webkit, firefox } = require(process.env.PLAYWRIGHT_MODULE || "playwright");
const { startFixture } = require("./helpers/create-menu-fixture.cjs");

// The album workspace against the real API and Next dev server, with a disposable
// CMS. Fresh headless contexts only; no personal browser profile is used.

const SCHEMA_403 = "You don't have permission to access field \"home_portfolio\" in collection \"site_settings\" or it does not exist.";

async function main() {
  const cms = { schemaMissing: false };
  let waitForWorkspaceRead;
  const fixture = await startFixture({
    name: "album-workspace", cmsPort: 18251, apiPort: 18252, webPort: 13251,
    beforeCmsRead: async (url, res) => {
      if (url.pathname !== "/items/site_settings" || !url.searchParams.get("fields")?.includes("home_portfolio")) return;
      await waitForWorkspaceRead?.();
      if (cms.schemaMissing) {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ errors: [{ message: SCHEMA_403 }] }));
      }
    },
  });
  const files = [];
  for (const color of ["#c08850", "#28506e", "#6b9a74", "#8a8a8a"]) {
    const bytes = await sharp({ create: { width: 600, height: 400, channels: 3, background: color } }).png().toBuffer();
    const form = new FormData();
    form.append("file", new Blob([bytes], { type: "image/png" }), "frame.png");
    files.push((await (await fetch(fixture.cmsUrl + "/files", { method: "POST", body: form })).json()).data.id);
  }
  const { albums, album_photos: photos, site_settings: [settings] } = fixture.collections;
  const album = () => albums.find(item => item.id === 1);
  const order = () => photos.filter(photo => photo.album_id === 1).sort((a, b) => a.sort_order - b.sort_order).map(photo => photo.id);
  function reset() {
    albums.splice(0, albums.length, { id: 1, title: "工作区相簿", slug: "workspace-album", description: "", published: true,
      cover_image: files[0], created_at: "2026-12-01T00:00:00Z" });
    photos.splice(0, photos.length, ...files.map((file, index) => ({ id: index + 1, album_id: 1, sdr_image: file,
      published: index !== 3, caption: `作品 ${index + 1}`, alt_text: "", sort_order: index })));
    settings.home_portfolio = { albumIds: [1], minSeconds: 8, maxSeconds: 15, focus: {}, albumSelections: {} };
    cms.schemaMissing = false;
  }
  const results = [];
  try {
    // API: one read carries the homepage choice; a missing field is named, not called an auth failure.
    reset();
    const headers = { "X-Upload-Token": fixture.token };
    const manage = await (await fetch(`${fixture.apiUrl}/albums/1/manage`, { headers })).json();
    assert.equal(manage.home, null);
    assert.deepEqual(manage.album.photos.map(photo => photo.id), [1, 2, 3, 4]);
    assert.equal((await (await fetch(`${fixture.apiUrl}/albums/manage?slug=workspace-album`, { headers })).json()).album.id, 1);
    assert.equal((await fetch(`${fixture.apiUrl}/albums/manage?slug=missing`, { headers })).status, 404);
    cms.schemaMissing = true;
    const degraded = await (await fetch(`${fixture.apiUrl}/albums/1/manage`, { headers })).json();
    assert.match(degraded.homeError, /npm run setup:cms-schema/);
    const pick = await fetch(`${fixture.apiUrl}/albums/1/home-portfolio`, { headers });
    assert.equal(pick.status, 503);
    assert.equal((await pick.json()).code, "cms_schema");
    const visitor = await fetch(`${fixture.apiUrl}/home-portfolio`);
    assert.equal(visitor.status, 503);
    assert.deepEqual(await visitor.json(), { status: "error", error: "作品暂时无法加载。" });
    cms.schemaMissing = false;
    const before = photos.map(photo => ({ ...photo }));
    assert.equal((await fetch(`${fixture.apiUrl}/albums/1/photos/reorder`, { method: "POST",
      headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify({ photoIds: [2, 1, 3, 4] }) })).status, 200);
    assert.equal(photos[2].updated_at, before[2].updated_at, "an unmoved photo is not rewritten");
    console.log("ok - API: workspace read, slug lookup, schema errors and minimal reorder writes");

    for (const engine of [webkit, firefox]) {
      const name = engine.name();
      reset();
      const browser = await engine.launch({ headless: true });
      const context = await browser.newContext({ viewport: { width: 1280, height: 860 } });
      const page = await context.newPage();
      const errors = [];
      page.on("pageerror", error => errors.push(error.message));
      const step = async (label, run) => {
        try { await run(); } catch (error) {
          await page.screenshot({ path: path.join(fixture.output, `${name}-failure.png`), fullPage: true }).catch(() => {});
          error.message = `${name} · ${label}: ${error.message}`;
          throw error;
        }
      };
      const bar = page.getByRole("region", { name: "相簿管理", exact: true });
      const status = page.locator(".album-workspace-status");
      const albumUrl = `${fixture.url}/albums/workspace-album`;
      try {
        await step("visitors get no workspace and no sign-in prompt", async () => {
          await page.goto(`${albumUrl}?manage`, { waitUntil: "networkidle" });
          await page.waitForURL(albumUrl);
          assert.equal(await page.getByRole("dialog", { name: "作者登录" }).count(), 0);
          assert.equal(await page.getByRole("button", { name: "管理", exact: true }).count(), 0);
          assert.equal(await bar.count(), 0);
        });

        await step("one sign-in opens the workspace from the address", async () => {
          await page.keyboard.press("Control+Alt+Shift+L");
          const signIn = page.getByRole("dialog", { name: "作者登录", exact: true });
          await signIn.getByLabel("上传令牌", { exact: true }).fill(fixture.token);
          await signIn.getByRole("button", { name: "登录", exact: true }).click();
          await signIn.waitFor({ state: "hidden" });
          // Back during entry must cancel the detail read and leave the public URL usable.
          const requested = Promise.withResolvers();
          const release = Promise.withResolvers();
          waitForWorkspaceRead = () => {
            requested.resolve();
            return release.promise;
          };
          try {
            await page.getByRole("button", { name: "管理", exact: true }).click();
            await requested.promise;
            await page.goBack();
            await page.waitForURL(albumUrl);
            await page.getByRole("button", { name: "管理", exact: true }).waitFor();
          } finally {
            waitForWorkspaceRead = undefined;
            release.resolve();
          }
          await page.waitForLoadState("networkidle");
          assert.equal(await bar.count(), 0);
          await page.getByRole("button", { name: "管理", exact: true }).click();
          await bar.waitFor();
          await page.waitForURL(`${albumUrl}?manage`);
          assert.equal(await page.getByLabel("管理员令牌").count(), 0, "no second credential step");
          await status.getByText("改动会自动保存", { exact: true }).waitFor();
          assert.equal(await page.locator('[data-photo-tile="4"]').count(), 1, "drafts are shown");
          await page.reload({ waitUntil: "networkidle" });
          await bar.waitFor();
        });

        await step("the bar stays under the site header while scrolling", async () => {
          for (const width of [1280, 390]) {
            await page.setViewportSize({ width, height: 760 });
            await page.evaluate(() => scrollTo(0, document.body.scrollHeight));
            await page.waitForTimeout(150);
            const [header, box] = await Promise.all([page.locator(".site-header").boundingBox(), bar.boundingBox()]);
            // A sticky header covers the top on wide screens; phones let it scroll away.
            const covered = Math.max(0, header.y + header.height);
            assert.ok(box.y >= covered - 1 && box.y <= covered + 24, `${width}px: bar at ${box.y}, header ends at ${covered}`);
            assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${width}px has no sideways scroll`);
            await page.screenshot({ path: path.join(fixture.output, `${name}-${width}-scrolled.png`) });
            await page.evaluate(() => scrollTo(0, 0));
            await page.screenshot({ path: path.join(fixture.output, `${name}-${width}-top.png`), fullPage: true });
          }
          await page.setViewportSize({ width: 1280, height: 860 });
        });

        await step("text saves on leaving the field and can be undone", async () => {
          const title = page.getByLabel("相簿标题", { exact: true });
          await title.fill("改过的标题");
          await title.press("Enter");
          await status.getByText("相簿信息已保存。", { exact: true }).waitFor();
          assert.equal(album().title, "改过的标题");
          await page.getByRole("heading", { level: 1, name: "改过的标题" }).waitFor();
          await status.getByRole("button", { name: "撤销", exact: true }).click();
          await status.getByText("已撤销，相簿信息已恢复。", { exact: true }).waitFor();
          assert.equal(album().title, "工作区相簿");
          assert.equal(await title.inputValue(), "工作区相簿");
          await title.fill("  ");
          await title.blur();
          await page.getByText("标题不能为空，已恢复原标题。", { exact: true }).waitFor();
          assert.equal(await title.inputValue(), "工作区相簿");
          assert.equal(album().title, "工作区相簿");
        });

        await step("keyboard reordering saves itself once", async () => {
          let posts = 0;
          await page.route("**/api/albums/1/photos/reorder", route => { posts++; return route.continue(); });
          const handle = page.locator('li[data-sort-id="1"] .sort-handle');
          await handle.focus();
          await page.keyboard.press("ArrowRight");
          await page.keyboard.press("ArrowRight");
          await status.getByText("照片顺序已保存。", { exact: true }).waitFor();
          assert.equal(posts, 1, "two quick moves send one request");
          assert.deepEqual(order(), [2, 3, 1, 4]);
          await page.unroute("**/api/albums/1/photos/reorder");
        });

        await step("a rejected change rolls back alone and can be retried", async () => {
          await page.route("**/api/albums/1/cover", route => route.fulfill({ status: 400, json: { error: "Only a published photo can be used as the album cover." } }), { times: 1 });
          await page.getByRole("button", { name: "第 1 张照片的操作", exact: true }).click();
          await page.getByRole("group", { name: "第 1 张照片的操作" }).getByRole("button", { name: "设为封面", exact: true }).click();
          await page.getByRole("alert").filter({ hasText: "设置封面失败：请求未被接受" }).waitFor();
          assert.equal(album().cover_image, files[0]);
          assert.equal(await page.locator('[data-photo-tile="2"]').getByText("封面").count(), 0, "the cover mark is rolled back");
          await status.getByRole("button", { name: "重试", exact: true }).click();
          await status.getByText("封面已更新。", { exact: true }).waitFor();
          assert.equal(album().cover_image, files[1]);
        });

        await step("an outage holds changes until resumed", async () => {
          await page.route("**/api/albums/1/home-portfolio", route => route.abort("internetdisconnected"));
          await page.getByRole("checkbox", { name: "首页展示 作品 3", exact: true }).uncheck();
          await page.getByRole("alert").filter({ hasText: "网络中断，改动已保留在页面上" }).waitFor();
          assert.equal(await page.getByRole("checkbox", { name: "首页展示 作品 3", exact: true }).isChecked(), false, "held changes stay on the page");
          await page.goBack();
          await page.waitForURL(albumUrl);
          await bar.waitFor({ state: "detached" });
          album().description = "另一窗口已更新的说明";
          await page.getByRole("button", { name: "管理", exact: true }).click();
          await status.getByRole("button", { name: "继续保存", exact: true }).waitFor();
          assert.equal(await page.getByLabel("相簿说明", { exact: true }).inputValue(), album().description);
          assert.equal(await page.getByRole("checkbox", { name: "首页展示 作品 3", exact: true }).isChecked(), false);
          await page.unroute("**/api/albums/1/home-portfolio");
          await status.getByRole("button", { name: "继续保存", exact: true }).click();
          await status.getByText("首页展示已更新。", { exact: true }).waitFor();
          assert.deepEqual([...settings.home_portfolio.albumSelections[1]].sort(), [1, 2]);
        });

        await step("a missing homepage field disables only that control", async () => {
          cms.schemaMissing = true;
          await page.reload({ waitUntil: "networkidle" });
          await bar.waitFor();
          await page.getByText(/CMS 缺少所需字段.*npm run setup:cms-schema/).waitFor();
          assert.equal(await page.getByRole("checkbox", { name: /^首页展示 / }).count(), 0);
          await page.getByLabel("相簿说明", { exact: true }).fill("说明文字");
          await page.getByLabel("相簿说明", { exact: true }).blur();
          await status.getByText("相簿信息已保存。", { exact: true }).waitFor();
          assert.equal(album().description, "说明文字");
          cms.schemaMissing = false;
        });

        await step("deleting asks first and cannot be undone", async () => {
          page.once("dialog", dialog => dialog.accept());
          await page.getByRole("button", { name: "第 4 张照片的操作", exact: true }).click();
          await page.getByRole("group", { name: "第 4 张照片的操作" }).getByRole("button", { name: "删除", exact: true }).click();
          await status.getByText("照片已删除。", { exact: true }).waitFor();
          assert.equal(photos.some(photo => photo.id === 4), false);
          assert.equal(await status.getByRole("button", { name: "撤销" }).count(), 0);
          assert.equal(await page.locator('[data-photo-tile="4"]').count(), 0);
        });

        await step("Back leaves the workspace; a draft keeps its address for the author", async () => {
          await page.goBack();
          await bar.waitFor({ state: "detached" });
          await page.getByRole("button", { name: "管理", exact: true }).click();
          await bar.waitFor();
          await page.getByRole("checkbox", { name: /相簿公开/ }).uncheck();
          await status.getByText("相簿已转为草稿，访客暂时看不到它。", { exact: true }).waitFor();
          assert.equal(album().published, false);
          await page.getByRole("button", { name: "完成", exact: true }).click();
          await page.waitForURL(`${fixture.url}/albums`);
          await page.getByRole("navigation", { name: "草稿相簿" }).getByRole("link", { name: "工作区相簿" }).click();
          await bar.waitFor();
          await page.getByText("只有你能看到，访客打开地址会看到 404。").waitFor();
          const guest = await browser.newContext();
          const guestPage = await guest.newPage();
          await guestPage.goto(albumUrl, { waitUntil: "networkidle" });
          await guestPage.getByRole("heading", { name: "没有找到这个页面", exact: true }).waitFor();
          assert.equal(await guestPage.getByRole("region", { name: "相簿管理" }).count(), 0, "visitors still get the 404 page");
          await guest.close();
          await page.getByRole("checkbox", { name: /相簿为草稿/ }).check();
          await status.getByText("相簿已公开。", { exact: true }).waitFor();
          assert.equal(album().published, true);
          await page.getByRole("button", { name: "完成", exact: true }).click();
          await bar.waitFor({ state: "detached" });
          await page.waitForURL(albumUrl);
          await page.getByRole("button", { name: "管理", exact: true }).waitFor();
          await page.waitForTimeout(500);
          assert.equal(await bar.count(), 0, "the published album opens as its public page, not the workspace");
        });

        await step("creating an album continues in its workspace", async () => {
          await page.goto(`${fixture.url}/albums?dialog=create`, { waitUntil: "networkidle" });
          const dialog = page.getByRole("dialog", { name: "新建相簿", exact: true });
          await dialog.getByLabel("标题", { exact: true }).fill("New Roll");
          await dialog.getByRole("button", { name: /创建/ }).click();
          await page.waitForURL(/\/albums\/new-roll\?manage$/);
          await bar.waitFor();
          await page.getByText("点上方的“上传照片”加入第一批照片。").waitFor();
        });

        await step("a manual token creates a draft and opens its workspace", async () => {
          const fresh = await browser.newContext();
          try {
            const tab = await fresh.newPage();
            await tab.goto(`${fixture.url}/albums?dialog=create`, { waitUntil: "networkidle" });
            const form = tab.getByRole("dialog", { name: "新建相簿", exact: true });
            await form.getByLabel(/^管理员令牌/).fill(fixture.token);
            await form.getByLabel("标题", { exact: true }).fill("Manual Draft");
            await form.getByRole("checkbox").uncheck();
            await form.getByRole("button", { name: "保存草稿", exact: true }).click();
            await tab.waitForURL(/\/albums\/manual-draft\?manage$/);
            await tab.getByRole("region", { name: "相簿管理", exact: true }).waitFor();
            const drafts = albums.filter(item => item.slug === "manual-draft" && !item.published);
            assert.equal(drafts.length, 1);

            await tab.route(`**/api/albums/${drafts[0].id}`, route => route.abort(), { times: 1 });
            const title = tab.getByLabel("相簿标题", { exact: true });
            await title.fill("Restored Draft");
            await title.blur();
            await tab.getByRole("alert").filter({ hasText: "网络中断" }).waitFor();
            // Shorten the client session clock while keeping the real sign-in and API writes.
            await tab.route("**/api/author/session", async route => {
              const response = await route.fetch();
              await route.fulfill({ response, json: { ...await response.json(), expiresAt: Date.now() + 250 } });
            }, { times: 1 });
            await tab.evaluate(() => dispatchEvent(new Event("pageshow")));
            await tab.getByRole("button", { name: "重新登录并继续保存", exact: true }).click();
            const login = tab.getByRole("dialog", { name: "作者登录", exact: true });
            await login.getByLabel("上传令牌", { exact: true }).fill(fixture.token);
            await login.getByRole("button", { name: "登录", exact: true }).click();
            await tab.getByRole("heading", { name: "Restored Draft", exact: true }).waitFor();
            await tab.waitForLoadState("networkidle");
            assert.equal(drafts[0].title, "Restored Draft");
          } finally { await fresh.close(); }
        });
        assert.deepEqual(errors, []);
        results.push(name);
        console.log(`ok - ${name}: album workspace`);
      } finally {
        await browser.close();
      }
    }
    await fs.writeFile(path.join(fixture.output, "report.json"), JSON.stringify({ passed: results }, null, 2));
    console.log(`PASS ${results.join(", ")}`);
  } finally {
    await fixture.close();
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
