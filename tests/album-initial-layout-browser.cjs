const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { firefox, webkit } = require("playwright");
const { startFixture } = require("./helpers/create-menu-fixture.cjs");

async function checkLayout(page, fixture, hasTouch) {
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("console", message => {
    if (/Encountered a script tag|hydration failed|didn.t match|while hydrating/i.test(message.text())) errors.push(message.text());
  });
  await page.route("**/api/assets/**", route => {
    const id = new URL(route.request().url()).pathname.split("/").pop();
    const file = fixture.collections.files.find(entry => entry.id === id);
    return route.fulfill({ contentType: "image/svg+xml", body: `<svg xmlns="http://www.w3.org/2000/svg" width="${file.width}" height="${file.height}"><rect width="100%" height="100%" fill="#656d74"/></svg>` });
  });
  const grid = page.locator(".album-photo-grid");
  // Relative coordinates exclude header height and scroll restoration during navigation.
  const tiles = () => grid.evaluate(list => {
    const bounds = list.getBoundingClientRect();
    return [...list.children].map(item => {
      const box = item.getBoundingClientRect();
      return { x: box.left - bounds.left, y: box.top - bounds.top, width: box.width, height: box.height,
        assignedWidth: item.style.getPropertyValue("--album-photo-width") };
    });
  });

  // Hold external scripts until the parser-executed layout has arranged the initial HTML.
  let release;
  const hydration = new Promise(resolve => { release = resolve; });
  await page.route("**/_next/**/*.js*", async route => { await hydration; await route.continue(); });
  let initial;
  try {
    await page.goto(fixture.url + "/albums/fixture-album", { waitUntil: "commit" });
    await page.waitForFunction(() => document.querySelector(".album-photo-grid > li")?.style.getPropertyValue("--album-photo-width"));
    assert.equal(await grid.getAttribute("data-arranged"), null);
    initial = await tiles();
    assert.equal(initial.length, fixture.collections.album_photos.length);
    const gridWidth = (await grid.boundingBox()).width;
    for (const tile of initial) {
      assert.ok(tile.width > 0 && tile.height > 0 && tile.x >= 0 && tile.x + tile.width <= gridWidth + 1,
        `Photo outside the ${gridWidth}px gallery: ${JSON.stringify(tile)}`);
    }
  } finally { release(); }

  async function assertStableRows(stage) {
    await page.locator(".album-photo-grid[data-arranged]").waitFor();
    const current = await tiles();
    assert.equal(current.length, initial.length, stage);
    for (const [index, tile] of current.entries()) {
      assert.equal(tile.assignedWidth, initial[index].assignedWidth, stage);
      // Relative DOMRects can differ by a fraction of a layout unit in Firefox.
      for (const key of ["x", "y", "width", "height"]) {
        const before = initial[index][key];
        assert.ok(Math.abs(tile[key] - before) <= 0.02, `${stage}: photo ${index + 1} ${key} changed from ${before} to ${tile[key]}`);
      }
    }
  }
  await assertStableRows("Hydration");
  await page.unroute("**/_next/**/*.js*");

  await page.goto(fixture.url + "/albums");
  // Wait until React has attached handlers before testing same-document navigation.
  await page.locator(".nav-pill[data-ready=true]").waitFor({ state: "attached" });
  await page.evaluate(() => { document.documentElement.dataset.albumNavigation = "same-document"; });
  const album = page.locator('a[href="/albums/fixture-album"]').first();
  if (hasTouch) await album.tap();
  else await album.click();
  await assertStableRows("Client navigation");
  assert.equal(await page.locator("html").getAttribute("data-album-navigation"), "same-document");
  assert.equal(await page.locator(".album-photo-grid + script").count(), 0);
  assert.deepEqual(errors, []);
}

async function main() {
  const fixture = await startFixture({ name: "album-initial-layout", turbopack: true, cmsPort: 18241, apiPort: 18242, webPort: 13241 });
  try {
    for (const [index, width] of [1200, 800, 1200, 2400].entries()) {
      const id = randomUUID();
      fixture.collections.files.push({ id, width, height: 800 });
      fixture.collections.album_photos.push({ id: index + 1, album_id: 1, published: true, sort_order: index, sdr_image: id });
    }
    for (const engine of [webkit, firefox]) {
      const browser = await engine.launch({ headless: true });
      try {
        for (const viewport of [{ width: 1280, height: 900 }, { width: 390, height: 844 }]) {
          const hasTouch = viewport.width === 390;
          // Firefox supports touch input and narrow viewports, but not isMobile emulation.
          const page = await browser.newPage({ viewport, hasTouch, isMobile: hasTouch && engine === webkit });
          const scenario = `${engine.name()} ${viewport.width}×${viewport.height}`;
          try {
            await checkLayout(page, fixture, hasTouch);
            console.log(`PASS ${scenario} initial, hydrated and client-navigated album layout`);
          } catch (error) {
            throw new Error(scenario, { cause: error });
          } finally { await page.close(); }
        }
      } finally { await browser.close(); }
    }
  } finally { await fixture.close(); }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
