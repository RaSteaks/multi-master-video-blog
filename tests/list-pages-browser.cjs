const assert = require("node:assert/strict");
const http = require("node:http");
const path = require("node:path");
const { webkit } = require(process.env.PLAYWRIGHT_MODULE || "playwright");
const { startFixture } = require("./helpers/create-menu-fixture.cjs");

const ROUTES = ["/videos", "/posts", "/albums", "/project"];

// Geometry the route wipe depends on: anything that differs here jumps as the divider passes.
const measure = page => page.evaluate(() => {
  const rect = element => {
    const box = element.getBoundingClientRect();
    return { left: box.left, top: box.top + scrollY, width: box.width, height: box.height };
  };
  const title = document.querySelector("main h1");
  const content = document.querySelector("main .content-grid, main .empty-state");
  const card = document.querySelector("main .content-card");
  const titleStyle = getComputedStyle(title);
  return {
    head: { ...rect(title), width: 0, height: 0, size: titleStyle.fontSize, weight: titleStyle.fontWeight,
      eyebrow: Boolean(document.querySelector("main .eyebrow")), contentTop: rect(content).top, gap: getComputedStyle(content).columnGap },
    card: card ? { ...rect(card), radius: getComputedStyle(card).borderTopLeftRadius, border: getComputedStyle(card).borderTopWidth,
      media: rect(card.querySelector(".content-card-media")) } : null,
    overflow: document.documentElement.scrollWidth > innerWidth,
  };
});

async function main() {
  const fixture = await startFixture({ name: "list-pages", cmsPort: 18071, apiPort: 18076, webPort: 13011 });
  const pass = name => console.log(`PASS ${name}`);
  const exhibit = http.createServer((req, res) => {
    const delay = Number(new URL(req.url, "http://exhibit").searchParams.get("delay")) || 0;
    setTimeout(() => {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end("<!doctype html><title>exhibit</title><body style='background:#123'>exhibit</body>");
    }, delay);
  });
  let browser;
  const errors = [];
  try {
    await new Promise((resolve, reject) => { exhibit.once("error", reject); exhibit.listen(18078, "127.0.0.1", resolve); });
    fixture.collections.external_projects.push({ id: 1, title: "光线实验", description: "验证卡片外框", url: "http://127.0.0.1:18078/site",
      preview_url: null, preview_enabled: true, open_mode: "iframe", cover_image: null, published: true, sort_order: 1 });
    fixture.collections.video_projects.push({ id: 1, title: "验收视频", slug: "fixture-video", published: true, masters: [] });
    browser = await webkit.launch({ headless: true, executablePath: process.env.WEBKIT_EXECUTABLE || undefined });
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const page = await context.newPage();
    page.on("pageerror", error => errors.push(error.message));

    for (const [width, height] of [[1280, 900], [800, 900], [390, 844]]) {
      await page.setViewportSize({ width, height });
      const measured = {};
      for (const route of ROUTES) {
        await page.goto(`${fixture.url}${route}`, { waitUntil: "networkidle" });
        measured[route] = await measure(page);
        assert.equal(measured[route].overflow, false, `${route} overflows at ${width}px`);
      }
      for (const route of ROUTES.slice(1)) assert.deepEqual(measured[route].head, measured["/videos"].head, `${route} head at ${width}px`);
      // Only an album counts its pictures, and above 960px the cells of 自由网格 set the height
      // of a laboratory card. Every other edge that the wipe crosses is the same.
      const edges = ({ card: { height, media, ...card } }) => ({ ...card, media: width > 960 ? { ...media, height: 0 } : media });
      assert.deepEqual(edges(measured["/project"]), edges(measured["/albums"]), `album and laboratory cards at ${width}px`);
      await page.screenshot({ path: path.join(fixture.output, `list-${width}.png`) });
    }
    pass("all list pages share one page head and content start; album and laboratory cards share their edges at every width");

    await page.setViewportSize({ width: 1280, height: 900 });
    const nav = page.getByRole("navigation", { name: "主要导航" });
    await page.goto(`${fixture.url}/videos`, { waitUntil: "networkidle" });
    assert.equal(await page.evaluate(() => getComputedStyle(document.documentElement).scrollbarGutter), "stable");
    await page.locator(".liquid-bg").evaluate(element => { element.dataset.survives = "true"; });
    for (const [label, route] of [["相簿", "/albums"], ["文章", "/posts"], ["实验室", "/project"]]) {
      await nav.getByRole("link", { name: label, exact: true }).click();
      await page.waitForURL(`${fixture.url}${route}`);
      await page.waitForFunction(() => !document.documentElement.dataset.vtDirection);
      assert.equal(await page.locator(".liquid-bg").count(), 1);
      assert.equal(await page.locator('.liquid-bg[data-survives="true"]').count(), 1, `background restarted on ${route}`);
    }
    await page.getByRole("button", { name: "查看光线实验", exact: true }).waitFor();
    pass("the liquid background is one instance that survives section changes");

    // Polled by timer: requestAnimationFrame stops while the wipe holds for the page.
    const wipeStarted = () => page.waitForFunction(() => document.getAnimations().some(animation => /^vt-wipe-reveal/.test(animation.animationName)), null, { polling: 20 });
    const frameState = () => page.evaluate(() => ({ frames: document.querySelectorAll("main iframe").length, pending: document.querySelectorAll("main [data-media-pending]").length }));
    const arrive = async delay => {
      fixture.collections.external_projects[0].url = `http://127.0.0.1:18078/site?delay=${delay}`;
      await page.goto(`${fixture.url}/albums`, { waitUntil: "networkidle" });
      await nav.getByRole("link", { name: "实验室", exact: true }).click();
      await wipeStarted();
      return frameState();
    };
    assert.deepEqual(await arrive(100), { frames: 1, pending: 0 });
    pass("a coverless preview that loads quickly is already on the card when the wipe starts");
    assert.deepEqual(await arrive(1500), { frames: 1, pending: 1 });
    await page.waitForFunction(() => document.querySelector("main iframe") && !document.querySelector("main [data-media-pending]"));
    assert.equal(await page.evaluate(() => Boolean(document.documentElement.dataset.vtDirection)), true, "The frame should load during the wipe.");
    pass("a slow preview starts on arrival and finishes during the wipe");

    fixture.collections.external_projects.push(...[2, 3, 4].map(id => ({ ...fixture.collections.external_projects[0],
      id, title: `无说明网站${id}`, description: "", sort_order: id })));
    await page.goto(`${fixture.url}/project`, { waitUntil: "networkidle" });
    const heights = await page.locator("main .content-card").evaluateAll(cards => cards.map(card => card.getBoundingClientRect().height));
    assert.equal(heights.length, 4);
    assert.ok(heights.every(height => height === heights[0]), `Every card of 自由网格 fills its cells, got ${heights}.`);
    await page.screenshot({ path: path.join(fixture.output, "list-bare-cards.png"), fullPage: true });
    pass("laboratory cards keep to their cells, with or without a description");

    const albumCard = page.locator("main .content-card");
    const cardHeight = () => albumCard.evaluate(card => card.getBoundingClientRect().height);
    await page.goto(`${fixture.url}/albums`, { waitUntil: "networkidle" });
    const describedAlbum = await cardHeight();
    const description = await albumCard.locator(".content-card-copy > p:not(.meta-line)").evaluate(text => text.getBoundingClientRect().height);
    fixture.collections.albums[0].description = "";
    await page.goto(`${fixture.url}/albums`, { waitUntil: "networkidle" });
    assert.equal(await albumCard.locator(".content-card-copy > p:not(.meta-line)").count(), 0);
    const shrunk = describedAlbum - await cardHeight();
    assert.ok(description > 15 && shrunk >= description - 1, `An album without a description should shrink by its ${description}px, got ${shrunk}.`);
    await page.screenshot({ path: path.join(fixture.output, "list-bare-album.png") });
    pass("an album without a description shows no placeholder and drops the reserved text block");
    assert.deepEqual(errors, []);
  } finally {
    await browser?.close();
    await new Promise(resolve => exhibit.close(resolve));
    await fixture.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
