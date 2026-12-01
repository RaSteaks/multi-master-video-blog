const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { webkit } = require("playwright");
const { startFixture } = require("./helpers/create-menu-fixture.cjs");

async function main() {
  const fixture = await startFixture({ name: "album-initial-layout", turbopack: true, cmsPort: 18241, apiPort: 18242, webPort: 13241 });
  let browser;
  try {
    for (const [index, width] of [1200, 800, 1200, 2400].entries()) {
      const id = randomUUID();
      fixture.collections.files.push({ id, width, height: 800 });
      fixture.collections.album_photos.push({ id: index + 1, album_id: 1, published: true, sort_order: index, sdr_image: id });
    }
    browser = await webkit.launch({ headless: true });
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    await page.route("**/api/assets/**", route => {
      const id = new URL(route.request().url()).pathname.split("/").pop();
      const file = fixture.collections.files.find(entry => entry.id === id);
      return route.fulfill({ contentType: "image/svg+xml", body: `<svg xmlns="http://www.w3.org/2000/svg" width="${file.width}" height="${file.height}"><rect width="100%" height="100%" fill="#656d74"/></svg>` });
    });
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    page.on("console", message => {
      if (/Encountered a script tag|hydration failed|didn.t match|while hydrating/i.test(message.text())) errors.push(message.text());
    });
    const detail = fixture.url + "/albums/fixture-album";
    const grid = page.locator(".album-photo-grid");
    const widths = () => grid.locator(":scope > li").evaluateAll(items => items.map(item => item.style.getPropertyValue("--album-photo-width")));
    // Hold React's external chunks so only the inline, parser-executed layout can run.
    let release;
    const hydration = new Promise(resolve => { release = resolve; });
    await page.route("**/_next/**/*.js*", async route => { await hydration; await route.continue(); });
    await page.goto(detail, { waitUntil: "commit" });
    let initial;
    try {
      await page.waitForFunction(() => document.querySelector(".album-photo-grid > li")?.style.getPropertyValue("--album-photo-width"));
      assert.equal(await grid.getAttribute("data-arranged"), null);
      initial = await widths();
      assert.equal(initial.length, 4);
    } finally { release(); }
    await page.locator(".album-photo-grid[data-arranged]").waitFor();
    assert.deepEqual(await widths(), initial);
    await page.unroute("**/_next/**/*.js*");

    await page.goto(fixture.url + "/albums", { waitUntil: "networkidle" });
    await page.evaluate(() => { document.documentElement.dataset.albumNavigation = "same-document"; });
    await page.locator('a[href="/albums/fixture-album"]').first().click();
    await page.locator(".album-photo-grid[data-arranged]").waitFor();
    assert.equal(await page.locator("html").getAttribute("data-album-navigation"), "same-document");
    assert.equal(await page.locator(".album-photo-grid + script").count(), 0);
    assert.deepEqual(await widths(), initial);
    assert.deepEqual(errors, []);
    await grid.screenshot({ path: path.join(fixture.output, "gallery.png") });
    await fs.writeFile(path.join(fixture.output, "report.json"), JSON.stringify({ browser: "headless WebKit", initial, errors, matchedAfterHydrationAndNavigation: true }, null, 2));
    console.log("Initial HTML, hydrated rows and client navigation agree.");
  } finally {
    await browser?.close();
    await fixture.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
