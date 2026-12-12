const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const { webkit } = require("playwright");
const { startFixture } = require("./helpers/create-menu-fixture.cjs");

async function main() {
  const showDrafts = process.argv.includes("--preview");
  const name = showDrafts ? "article-views-preview" : "article-views";
  let secondaryReads;
  const fixture = await startFixture({ name, showDrafts, production: process.argv.includes("--production"),
    beforeCmsRead: url => {
      if (url.pathname === "/items/analytics_items" || url.searchParams.get("fields") === "id,title,slug") return secondaryReads?.promise;
    },
    cmsPort: showDrafts ? 18231 : 18221, apiPort: showDrafts ? 18232 : 18222, webPort: showDrafts ? 13231 : 13221 });
  let browser, page;
  const requests = [];
  try {
    Object.assign(fixture.collections.posts[0], {
      content: "字".repeat(2300) + "\n\n## 结语\n\n结束。", category: "摄影", tags: ["光线"],
      created_at: "2026-11-30T22:05:00", updated_at: "2026-12-02T12:00:00",
    });
    fixture.collections.posts.push({ id: 2, title: "第二篇", slug: "second", published: !showDrafts, content: [
      "[数据说明](#说明)", "",
      "| 场景编号 | 时段 | 场景名称 | 示例片段数 | 整理状态 | 观察备注 |",
      "| --- | --- | --- | --- | --- | --- |",
      "| A01 | 清晨 | 海岸 | 12 | 完成 | 连续记录 |", "", "## 说明",
    ].join("\n") });
    if (!showDrafts) {
      fixture.collections.analytics_items.push({ id: 1, item_key: "post:2", view_count: 1247, last_event_id: 0 });
    }
    browser = await webkit.launch({ headless: true });
    if (!showDrafts) {
      // Force the count and neighbours into separate segments after the article.
      const noScript = await browser.newPage({ javaScriptEnabled: false, viewport: { width: 390, height: 844 },
        extraHTTPHeaders: { "cache-control": "no-cache" } });
      secondaryReads = Promise.withResolvers();
      try {
        await noScript.goto(fixture.url + "/posts/second", { waitUntil: "commit" });
        await noScript.locator("article.markdown-body").waitFor({ timeout: 6000 });
        secondaryReads.resolve();
        await noScript.waitForLoadState("load");
        assert.equal(await noScript.getByText("1,247 次阅读", { exact: true }).isVisible(), true);
        assert.equal(await noScript.getByText(/… 次阅读/).isVisible(), false);
        assert.equal(await noScript.locator('.article-neighbours a[href="/posts/fixture-post"]').isVisible(), true);
        assert.equal(await noScript.getByRole("link", { name: "全部文章", exact: true }).isVisible(), true);
        await noScript.screenshot({ path: path.join(fixture.output, "no-script.png"), fullPage: true });
      } finally {
        secondaryReads.resolve();
        secondaryReads = undefined;
        await noScript.close();
      }
    }
    page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    page.on("request", request => {
      if (new URL(request.url()).pathname === "/api/analytics/events") requests.push(request.postDataJSON());
    });
    const open = route => page.goto(fixture.url + route, { waitUntil: "networkidle" });
    const meta = page.locator(".article-meta .meta-line");
    await open("/posts");
    await open("/write");
    assert.equal(requests.length, 0);
    await open("/posts/fixture-post");
    const expected = showDrafts ? 0 : 1;
    const row = `预计阅读 6 分钟 · 2026 年 11 月 30 日 · 12 月 2 日更新 · ${expected} 次阅读`;
    await meta.getByText(`${expected} 次阅读`, { exact: true }).waitFor();
    assert.equal(await meta.innerText(), row);
    assert.deepEqual(await page.locator(".article-tags li").allTextContents(), ["分类：摄影", "光线"]);
    assert.equal(await page.locator(".article-tags li.article-category").count(), 1);
    // Only a date's figures are monospaced; 年月日 and its spaces keep the line's face.
    const faces = await meta.evaluate(line => {
      const time = line.querySelector("time");
      return { line: getComputedStyle(line).fontFamily, time: getComputedStyle(time).fontFamily,
        figure: getComputedStyle(time.querySelector("span")).fontFamily };
    });
    assert.equal(faces.time, faces.line);
    assert.notEqual(faces.figure, faces.line);
    assert.match(faces.figure, /mono/i);
    await page.locator(".article-header").screenshot({ path: path.join(fixture.output, "desktop.png") });
    // Nearly all six minutes precede the only heading. The header and resume
    // eligibility must agree even though the TOC lists a one-minute chapter.
    await page.locator("article.markdown-body > p").first().evaluate(p => {
      window.scrollTo({ top: scrollY + p.getBoundingClientRect().top + p.offsetHeight / 2, behavior: "instant" });
    });
    await page.waitForFunction(() => JSON.parse(localStorage.getItem("article-reading:v1:1"))?.fraction > 0);

    if (!showDrafts) {
      // A failed write retains history and leaves the visit eligible to retry.
      await page.route("**/api/analytics/events", route => route.fulfill({ status: 503 }), { times: 1 });
      await open("/posts/second");
      await meta.getByText("1,247 次阅读", { exact: true }).waitFor();
    }
    await open("/posts/second");
    await meta.getByText(showDrafts ? "0 次阅读" : "1,248 次阅读", { exact: true }).waitFor();
    await page.setViewportSize({ width: 375, height: 812 });
    const table = page.getByRole("region", { name: "表格内容" });
    assert.ok(await table.evaluate(el => el.scrollWidth > el.clientWidth));
    await page.getByRole("link", { name: "数据说明" }).focus();
    await page.keyboard.press("Tab");
    assert.ok(await page.locator("article p .paragraph-link").first().evaluate(el => el === document.activeElement));
    await page.keyboard.press("Tab");
    assert.ok(await table.evaluate(el => el === document.activeElement && el.matches(":focus-visible") && getComputedStyle(el).outlineStyle !== "none"));
    // Hold the native key through the scroll animation so the last column is reachable.
    await page.keyboard.down("ArrowRight");
    await page.waitForFunction(() => {
      const container = document.activeElement;
      return container.scrollLeft + container.clientWidth >= container.scrollWidth - 1;
    });
    await page.keyboard.up("ArrowRight");
    const tableScroll = await table.evaluate(el => ({ width: el.clientWidth, scrollWidth: el.scrollWidth, scrollLeft: el.scrollLeft }));
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth));
    await page.screenshot({ path: path.join(fixture.output, "table-keyboard.png") });
    await open("/posts/fixture-post");
    await page.reload({ waitUntil: "networkidle" });
    assert.equal((await meta.textContent()).trim(), row);
    assert.ok(await meta.evaluate(el => el.scrollWidth <= el.clientWidth));
    await page.locator(".article-header").screenshot({ path: path.join(fixture.output, "mobile.png") });
    assert.deepEqual(requests.map(event => event.itemId), showDrafts ? [] : [1, 2, 2]);
    assert.deepEqual(fixture.collections.analytics_items.map(row => row.view_count), showDrafts ? [] : [1248, 1]);
    await fs.writeFile(path.join(fixture.output, "report.json"), JSON.stringify({ browser: "headless WebKit", row, requests: requests.length, tableScroll, passed: true }, null, 2));
    console.log(`${name}: passed`);
  } catch (error) {
    await page?.screenshot({ path: path.join(fixture.output, "failure.png") }).catch(() => {});
    throw error;
  } finally {
    await browser?.close();
    await fixture.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
