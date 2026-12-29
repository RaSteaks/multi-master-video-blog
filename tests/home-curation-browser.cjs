const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs/promises");
const { firefox, webkit } = require("playwright");
const sharp = require("sharp");
const { startFixture } = require("./helpers/create-menu-fixture.cjs");

async function main() {
  const fixture = await startFixture({ name: "home-curation", cmsPort: 18441, apiPort: 18442, webPort: 13441 });
  const data = fixture.collections;
  const api = fixture.apiUrl + "/home-curation";
  const headers = { "X-Upload-Token": fixture.token, "Content-Type": "application/json" };
  const report = [];
  try {
    const upload = new FormData();
    upload.append("file", new Blob([await fs.readFile(path.join("apps/web/public/home", "gallery.webp"))],
      { type: "image/webp" }), "test.webp");
    const cover = (await (await fetch(fixture.cmsUrl + "/files", { method: "POST", body: upload })).json()).data.id;
    data.albums.push({ id: 2, title: "第二本", slug: "second", published: true });
    data.albums.push({ id: 3, title: "隐藏相簿", slug: "private", published: false });
    for (const id of [1, 2, 3]) {
      data.album_photos.push({ id, album_id: id, sdr_image: cover, caption: "相片" + id, published: true });
    }
    for (let id = 1; id <= 7; id++) {
      const item = { id, published: id !== 7, sort_order: id, cover_image: cover, created_at: "2026-01-0" + id };
      data.video_projects.push({ ...item, title: "短片" + id, slug: "clip-" + id, masters: [] });
      data.posts.push({ ...item, id: id + 1, title: "文章" + id, slug: "entry-" + id,
        content: "<style>.exported { color: navy; }</style>\n\n文章的原始段落。" });
      data.external_projects.push({ ...item, title: "实验" + id, group_name: "摄影", description: "实验说明" + id,
        url: fixture.url + "/experimental-" + id, open_mode: "iframe", preview_enabled: false });
    }
    data.posts.push({ id: 9, title: "关于本站", slug: "about", content: "关于内容", published: true });
    const initial = { albumIds: [1], albumSelections: { 1: [1] }, minSeconds: 8, maxSeconds: 15, focus: { 1: [32, 55] } };
    const settings = data.site_settings[0];
    settings.home_portfolio = structuredClone(initial);

    for (const method of ["GET", "PATCH"]) assert.equal((await fetch(api, { method })).status, 401);
    assert.equal((await fetch(api + "?section=photos")).status, 401);
    const readEditor = async () => (await (await fetch(api, { headers })).json());
    const save = async config => fetch(api, { method: "PATCH", headers: { ...headers, "If-Match": (await readEditor()).revision }, body: JSON.stringify(config) });
    const defaults = (await readEditor()).config;
    for (let id = 10; id < 51; id++) data.posts.push({ id, title: "长列表" + id, published: true, slug: "long-" + id });
    const catalogue = async page => (await fetch(api + "?section=posts&q=长列表&page=" + page, { headers })).json();
    const first = await catalogue(1);
    const second = await catalogue(2);
    assert.equal(first.hasMore, true);
    assert.equal(second.hasMore, false);
    assert.equal(first.items.length, 36);
    assert.equal(new Set([...first.items, ...second.items].map(row => row.id)).size, 41);
    data.posts.splice(data.posts.findIndex(row => row.id === 10));
    for (const config of [
      { ...defaults, profile: null },
      { ...defaults, photos: { mode: "manual", ids: [3] } },
      { ...defaults, videos: { mode: "manual", ids: [7] } },
      { ...defaults, videos: { mode: "mixed", ids: [1, 1] } },
      { ...defaults, posts: { mode: "manual", ids: [9] } },
      { ...defaults, projects: { mode: "manual", ids: [1, 2, 3, 4] } },
      { ...defaults, profile: { github: "javascript:alert(1)" } },
    ]) {
      const rejected = await save(config);
      assert.equal(rejected.status, 400, await rejected.text());
    }
    assert.deepEqual(settings.home_portfolio, initial, "Rejected requests never write the singleton");

    for (const [engine, width, height] of [[firefox, 1440, 900], [webkit, 390, 844]]) {
      const browser = await engine.launch({ headless: true });
      const page = await browser.newPage({ viewport: { width, height }, hasTouch: width < 600 });
      const errors = [];
      page.on("pageerror", error => errors.push(error.message));
      const button = name => page.getByRole("button", { name, exact: true });
      const shot = name => page.screenshot({ path: path.join(fixture.output, engine.name() + "-" + name + ".png") });
      try {
        settings.home_portfolio = structuredClone(initial);
        await page.goto(fixture.url + "/studio/home", { waitUntil: "networkidle" });
        await button("作者登录").waitFor();
        assert.equal(await page.getByRole("searchbox").count(), 0);
        const session = await page.request.post(fixture.url + "/api/author/session", { headers: { Origin: fixture.url }, data: { token: fixture.token } });
        assert.equal(session.status(), 200);
        assert.equal((await page.request.patch(fixture.url + "/api/home-curation", { headers: { Origin: fixture.url }, data: defaults })).status(), 403);
        await page.goto(fixture.url, { waitUntil: "networkidle" });
        await button("工具").click();
        await page.locator(".author-menu").getByRole("link", { name: "首页策展", exact: true }).click();
        await page.waitForURL(fixture.url + "/studio/home");
        await button("加入 相片2").click();
        await button("仅手动精选").click();
        assert.equal(await button("加入 相片3").count(), 0, "Unpublished parent stays out of the chooser");
        await button("放映厅").click();
        await button("加入 短片1").click();
        await page.getByRole("searchbox").fill("短片6");
        await button("加入 短片6").click();
        await button("上移 短片6").click();
        assert.equal(await button("精选并补位").getAttribute("aria-pressed"), "true");
        await page.getByRole("searchbox").clear();
        await button("加入 短片2").waitFor();
        await shot("curate");
        await button("影像手记").click();
        await button("仅手动精选").click();
        await button("加入 文章5").click();
        await page.getByLabel("首页摘要").fill("手动选择的首页摘录");
        await button("实验室").click();
        await button("加入 实验4").click();
        await button("个人简介").click();
        await page.getByLabel("个人介绍").fill("用光记录身边的故事。");
        await page.getByLabel("创作经历与研究方向").fill("关注色彩管理。");
        await page.getByLabel("GitHub 链接").fill("https://example.org/work");
        await shot("profile");
        let warning;
        page.once("dialog", dialog => { warning = dialog.message(); return dialog.dismiss(); });
        await page.locator('nav a[href="/videos"]').first().click();
        assert.match(warning, /未保存/);
        assert.equal(await page.getByLabel("个人介绍").inputValue(), "用光记录身边的故事。");

        // Back within the app does not fire beforeunload or a link click.
        // Re-entry must restore unsaved picks, their labels and the active tab.
        await page.goBack({ waitUntil: "networkidle" });
        await page.locator("#home").waitFor();
        assert.equal(page.url(), fixture.url + "/");
        assert.equal(settings.home_portfolio.curation, undefined);
        await page.goForward({ waitUntil: "networkidle" });
        await page.getByText(/已恢复此标签页/).waitFor();
        assert.equal(await page.getByLabel("个人介绍").inputValue(), "用光记录身边的故事。");
        await button("摄影").click();
        await button("移除 相片2").waitFor();
        await button("影像手记").click();
        assert.equal(await page.getByLabel("首页摘要").inputValue(), "手动选择的首页摘录");
        await button("保存首页").click();
        await page.getByText(/已保存，首页/).waitFor();

        // An old desk must explicitly review its restored draft.
        await button("个人简介").click();
        await page.getByLabel("联系说明").fill("并发保存的草稿");
        const other = (await readEditor()).config;
        assert.equal((await save({ ...other, profile: { ...other.profile, work: "另一窗口的方向" } })).status, 200);
        await button("保存首页").click();
        await button("重新读取并核对草稿").click();
        await page.getByText(/已恢复此标签页/).waitFor();
        assert.equal(await page.getByLabel("联系说明").inputValue(), "并发保存的草稿");
        assert.equal(await page.getByLabel("创作经历与研究方向").inputValue(), "另一窗口的方向");

        // Expire the session after a successful save. The replacement session
        // must read current settings and restore only what is still unsaved.
        await button("个人简介").click();
        await page.getByLabel("联系说明").fill("未保存的联系说明");
        await page.context().clearCookies();
        const rejected = page.waitForResponse(response =>
          response.url().endsWith("/api/home-curation") && response.request().method() === "PATCH");
        await button("保存首页").click();
        assert.equal((await rejected).status(), 401);
        await button("作者登录").waitFor();
        assert.equal(await page.getByLabel("个人介绍").count(), 0);
        const previous = (await readEditor()).config;
        assert.equal(previous.profile.contact, undefined);
        const latest = { ...previous, profile: { ...previous.profile, work: "另一页面更新的创作方向" } };
        assert.equal((await save(latest)).status, 200);
        await button("作者登录").click();
        await page.getByLabel("上传令牌", { exact: true }).fill(fixture.token);
        await button("登录").click();
        await page.getByText(/已恢复此标签页/).waitFor();
        assert.equal(await page.getByLabel("个人介绍").inputValue(), previous.profile.intro);
        assert.equal(await page.getByLabel("创作经历与研究方向").inputValue(), latest.profile.work);
        assert.equal(await page.getByLabel("联系说明").inputValue(), "未保存的联系说明");
        await shot("restored");
        await button("保存首页").click();
        await page.getByText(/已保存，首页/).waitFor();
        const saved = (await readEditor()).config;
        assert.deepEqual(saved.profile, { ...latest.profile, contact: "未保存的联系说明" });
        assert.deepEqual(saved.videos, { mode: "mixed", ids: [6, 1] });
        assert.deepEqual(saved.photos, { mode: "manual", ids: [2] });
        assert.deepEqual(saved.posts, { mode: "manual", ids: [6] });
        assert.equal(saved.summaries[6], "手动选择的首页摘录");
        assert.deepEqual(settings.home_portfolio.albumSelections, initial.albumSelections);
        assert.deepEqual(settings.home_portfolio.focus, initial.focus);
        await button("摄影").click();
        await button("移除 相片2").click();
        await button("放弃更改").click();
        await button("移除 相片2").waitFor();
        await page.goBack({ waitUntil: "networkidle" });
        await page.locator("#home").waitFor();
        await page.goForward({ waitUntil: "networkidle" });
        await button("移除 相片2").waitFor();
        assert.ok(await button("保存首页").isDisabled(), "discarded edits do not reappear");
        await page.reload({ waitUntil: "networkidle" });
        await button("移除 相片2").waitFor();
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));

        const feed = async suffix => (await (await fetch(fixture.apiUrl + "/home-portfolio" + suffix)).json()).frames;
        assert.deepEqual((await feed("")).map(row => row.id), [1]);
        assert.deepEqual((await feed("?gallery=1")).map(row => row.id), [2]);
        await page.goto(fixture.url, { waitUntil: "networkidle" });
        await page.locator('#photography a[href="/albums/second"]').waitFor({ state: "attached" });
        await page.locator("#cinema").evaluate(el => el.scrollIntoView({ behavior: "instant" }));
        await page.locator("#cinema [data-stage]:not([data-busy], [inert])").waitFor();
        const order = [6, 1, 2, 3, 4];
        assert.deepEqual(await page.locator("#cinema [data-selected]").allTextContents(), order.map(id => "短片" + id));
        assert.equal(await page.locator("#cinema [data-selected] button").count(), 4);
        // Only the active entry exposes its URL. Check every destination in curated order.
        for (const id of order) {
          assert.equal(await page.locator('#cinema a[aria-current="true"]').getAttribute("href"), "/videos/clip-" + id);
          await button("下一部视频").click();
        }
        await page.locator("#journal").evaluate(el => el.scrollIntoView({ behavior: "instant" }));
        await page.locator('#journal [data-stage]:not([data-busy], [inert]) [data-paper] a[aria-current="true"]').waitFor();
        assert.equal(await page.locator("#journal [data-selected]").count(), 1);
        assert.equal(await page.locator("#journal [data-paper] a").getAttribute("href"), "/posts/entry-5");
        assert.equal(await page.locator('#journal [data-paper] [aria-hidden="true"]').last().innerText(), "文章的原始段落。");
        assert.equal(await page.locator("#journal button").count(), 0, "A single article needs no previous/next buttons.");
        assert.equal(await page.locator("#journal p").innerText(), "手动选择的首页摘录");
        assert.equal(await page.locator('#laboratory a[href*="?project="]').first().getAttribute("href"), "/project?project=4");
        assert.equal(await page.locator("#profile a").nth(1).getAttribute("href"), "https://example.org/work");
        assert.ok(!(await page.locator(".profile-hub").innerText()).includes("用光记录"));
        await page.locator("#profile").evaluate(el => el.scrollIntoView({ behavior: "instant" }));
        await page.locator("#profile [data-stage]:not([data-busy], [inert])").waitFor();
        assert.ok((await page.locator("#profile").innerText()).includes("用光记录"));
        assert.deepEqual(data.video_projects.map(row => row.sort_order), [1, 2, 3, 4, 5, 6, 7]);

        // Revalidate pins each time, including manually selected material older than the automatic list.
        data.video_projects[5].published = data.albums[1].published = data.posts[5].published = false;
        await page.reload({ waitUntil: "networkidle" });
        assert.equal(await page.locator('#cinema a[href="/videos/clip-6"]').count(), 0);
        assert.equal(await page.locator("#cinema [data-selected]", { hasText: "短片6" }).count(), 0);
        assert.equal(await page.locator("#cinema [data-selected]").count(), 5);
        await page.locator("#journal").evaluate(el => el.scrollIntoView({ behavior: "instant" }));
        await page.locator("#journal [data-stage]:not([data-busy], [inert])").waitFor();
        assert.ok(!(await page.locator("#journal").innerText()).includes("手动选择的首页摘录"));
        assert.equal(await page.locator("#journal p").innerText(), "暂无文章");
        assert.equal(await page.locator("#photography [data-frame]").count(), 0);
        assert.equal((await feed("?gallery=1")).length, 0);
        const stale = await save(saved);
        assert.equal(stale.status, 400);
        assert.match(await stale.text(), /摄影.*#2/);
        data.video_projects[5].published = data.albums[1].published = data.posts[5].published = true;
        const original = await fetch(fixture.apiUrl + "/home-portfolio/settings", { method: "PATCH", headers, body: JSON.stringify(initial) });
        assert.equal(original.status, 200);
        assert.deepEqual((await readEditor()).config, saved);

        // The iris must reveal the full height of a long author profile.
        // Sample the actual daylight beside the return link below the fold.
        const paragraph = "我在不同季节记录街头的日光与色彩。".repeat(18);
        assert.equal((await save({ ...saved, photos: { mode: "mixed", ids: [2] }, profile: {
          intro: paragraph.slice(0, 300), work: paragraph.slice(0, 180), contact: paragraph.slice(0, 120),
        } })).status, 200);
        await page.reload({ waitUntil: "networkidle" });
        await page.locator("#photography").evaluate(el => el.scrollIntoView({ behavior: "instant" }));
        await page.locator('#photography [data-stage]:not([data-busy], [inert]) button[data-frame="0"]').waitFor();
        assert.equal(await page.locator("#photography [data-frame] img").count(), 2);
        const center = page.locator('#photography button[data-frame="0"]');
        const side = page.locator('#photography button[data-frame="1"]');
        await side.focus();
        assert.ok(await side.evaluate(button => button === document.activeElement));
        await page.keyboard.press("ArrowRight");
        await button("全屏查看相片1").waitFor();
        assert.ok(await center.evaluate(button => button === document.activeElement));
        await page.keyboard.press("ArrowLeft");
        await button("全屏查看相片2").waitFor();
        if (width < 600) {
          await center.tap();
          await page.locator("dialog[open] img").waitFor();
          await page.locator("dialog[open]").getByRole("button", { name: "关闭" }).tap();
          await page.locator("dialog[open]").waitFor({ state: "hidden" });
        }
        await page.evaluate(() => scrollTo({ top: document.body.scrollHeight, behavior: "instant" }));
        await page.waitForTimeout(600);
        await page.locator('#profile[data-open] [data-state="morning"][data-ready]').waitFor();
        const back = await page.locator('#profile a[href="#home"]').boundingBox();
        assert.ok(back.y >= 0 && back.y + back.height <= height);
        const patch = await sharp(await shot("long-profile")).extract({
          left: Math.floor(back.x - 10), top: Math.floor(back.y), width: 6, height: 6,
        }).greyscale().raw().toBuffer();
        assert.ok(patch.every(value => value > 175), "contact links stay on a light background");

        // Published content remains readable during a settings-only outage.
        // It must not replace the author's deliberately empty manual rooms.
        const empty = { mode: "manual", ids: [] };
        assert.equal((await save({ ...defaults, photos: empty, videos: empty, posts: empty, projects: empty })).status, 200);
        fixture.unavailableCollections.add("site_settings");
        try {
          const gallery = page.waitForResponse(response => response.url().endsWith("/api/home-portfolio?gallery=1"));
          await page.goto(fixture.url, { waitUntil: "networkidle" });
          await page.locator("#photography").evaluate(el => el.scrollIntoView({ behavior: "instant" }));
          assert.equal((await gallery).status(), 503);
          await page.locator("#photography [data-stage]:not([data-busy], [inert])").waitFor();
          assert.ok(await page.locator(".contact-frame").count() > 0);
          assert.equal(await page.locator('#photography [data-frame], #cinema [data-selected], #journal [data-selected], #laboratory a[href*="?project="]').count(), 0);
        } finally { fixture.unavailableCollections.delete("site_settings"); }
        await page.reload({ waitUntil: "networkidle" });
        assert.equal(await page.locator("#cinema [data-selected], #journal [data-selected]").count(), 0);
        assert.deepEqual(errors, []);
        report.push(engine.name());
        console.log("PASS", engine.name());
      } catch (error) {
        console.error(errors);
        await shot("failure");
        throw error;
      } finally { await browser.close(); }
    }
    await fs.writeFile(path.join(fixture.output, "report.json"), JSON.stringify({ passed: report }));
  } finally { await fixture.close(); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
