const assert = require("node:assert/strict");
const http = require("node:http");
const path = require("node:path");
const sharp = require("sharp");
const { firefox, webkit } = require(process.env.PLAYWRIGHT_MODULE || "playwright");
const { startFixture } = require("./helpers/create-menu-fixture.cjs");

async function checkGitHubContributions(page, browser, fixture) {
  // Short landscape windows put the dock beside the calendar, on the first screen.
  async function checkPlacement(view, { dockBeside = false } = {}) {
    const layout = await view.getByRole("region", { name: "GitHub 贡献" }).evaluate(panel => {
      const profile = document.querySelector(".profile-hub").getBoundingClientRect();
      const box = panel.getBoundingClientRect();
      const actions = [...document.querySelectorAll(".home-action-row a")].map(a => a.getBoundingClientRect());
      const film = document.querySelector(".home-contact-slot").getBoundingClientRect();
      return {
        edges: Math.max(Math.abs(box.left - profile.left), Math.abs(box.right - profile.right)),
        profileGap: box.top - profile.bottom, dockGap: Math.min(...actions.map(a => a.top)) - box.bottom,
        dockTop: Math.min(...actions.map(a => a.top)), dockLeft: Math.min(...actions.map(a => a.left)),
        dockBottom: Math.max(...actions.map(a => a.bottom)) + scrollY, viewport: innerHeight, right: box.right, bottom: box.bottom,
        filmGap: film.top - Math.max(...actions.map(a => a.bottom), box.bottom), height: box.height,
      };
    });
    const dockPlaced = dockBeside
      ? layout.dockLeft >= layout.right && layout.dockTop >= layout.bottom - layout.height && layout.dockBottom <= layout.viewport
      : layout.dockGap >= 0 && layout.dockGap <= 32;
    assert.ok(layout.edges < 1 && layout.profileGap >= 0 && dockPlaced && layout.filmGap >= 0,
      `The calendar shares the profile width and clears the profile, all three actions and the film: ${JSON.stringify(layout)}`);
    return layout;
  }

  await page.goto(fixture.url, { waitUntil: "networkidle" });
  const calendar = page.getByRole("region", { name: "GitHub 贡献" });
  const days = calendar.getByRole("group", { name: "每日 GitHub 贡献" }).getByRole("button");
  assert.equal(await days.count(), 365);
  assert.equal(await calendar.getByRole("link", { name: /RaSteaks/ }).getAttribute("href"), "https://github.com/RaSteaks");
  const desktop = await checkPlacement(page);
  assert.ok(await page.locator(".home-action-row").evaluate(row => {
    const card = document.querySelector(".profile-hub").getBoundingClientRect(), links = [...row.children].map(a => a.getBoundingClientRect());
    return Math.abs(links[0].left - card.left) < 1 && Math.abs(links.at(-1).right - card.right) < 1;
  }), "The desktop dock keeps to both edges of the profile card.");
  assert.ok(desktop.height <= 135 && desktop.profileGap <= 45 && desktop.dockGap <= 24,
    `The full year fits the compact space immediately above the desktop dock: ${JSON.stringify(desktop)}`);
  const box = await calendar.boundingBox(), firstDay = await days.first().boundingBox(), lastDay = await days.last().boundingBox();
  assert.ok(firstDay.x >= box.x && lastDay.x + lastDay.width <= box.x + box.width);
  assert.ok(await calendar.locator('[aria-hidden="true"] span[style*="grid-column"]').evaluateAll(labels =>
    labels.every((label, index) => !index || label.getBoundingClientRect().left >= labels[index - 1].getBoundingClientRect().right)),
    "Month labels have distinct reading space in the compact grid.");
  const legend = await calendar.locator("footer [data-shade]").evaluateAll(cells => cells.map(cell => getComputedStyle(cell).backgroundColor));
  assert.deepEqual(legend, ["rgb(21, 27, 35)", "rgb(172, 131, 90)", "rgb(250, 198, 143)", "rgb(224, 148, 88)", "rgb(196, 98, 18)",
    "rgb(174, 86, 17)", "rgb(152, 75, 16)", "rgb(191, 141, 47)", "rgb(227, 208, 79)"], "Primer's Halloween colours keep the even steps.");
  // Each shade covers a higher count range than the one before it.
  const shades = await days.evaluateAll(buttons => buttons.map(b => [Number(b.dataset.shade), Number(b.title.match(/· (\d+) 次贡献$/)[1])]));
  for (let shade = 1; shade < 8; shade++) {
    const below = shades.filter(([s]) => s === shade).map(([, n]) => n), above = shades.filter(([s]) => s > shade).map(([, n]) => n);
    if (below.length && above.length) assert.ok(Math.max(...below) <= Math.min(...above), `Shade ${shade} counts stay below every higher shade.`);
  }
  assert.ok(shades.every(([s, n]) => (s === 0) === (n === 0)), "Only days without contributions use the empty shade.");
  const counts = await days.evaluateAll(buttons => buttons.map(b => Number(b.title.match(/· (\d+) 次贡献$/)[1])));
  assert.equal(await calendar.locator("strong").innerText(), counts.reduce((a, b) => a + b, 0).toLocaleString("zh-CN"));
  assert.ok((await calendar.innerText()).includes(`${counts.filter(n => n > 0).length} 个活跃日`));
  await days.first().focus();
  await page.keyboard.press("ArrowRight");
  assert.equal(await days.nth(7).evaluate(b => b === document.activeElement), true);
  assert.ok((await calendar.locator("footer").innerText()).includes(await days.nth(7).getAttribute("title")));
  await page.keyboard.press("End");
  assert.equal(await days.last().evaluate(b => b === document.activeElement), true);
  await page.evaluate(() => document.activeElement.blur());
  await calendar.screenshot({ path: path.join(fixture.output, "github-contributions-desktop.png") });
  await page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" }));
  await page.screenshot({ path: path.join(fixture.output, "home-with-contributions.png"), fullPage: true });

  const bio = page.locator(".profile-hub .summary");
  const originalBio = await bio.textContent();
  try {
    await bio.evaluate(node => { node.textContent = Array(17).fill("这是一段会换行的创作者简介。").join("\n"); });
    await checkPlacement(page);
    assert.ok((await page.locator(".profile-hub").boundingBox()).y >= 0, "A long biography stays visible from the top.");
  } finally {
    await bio.evaluate((node, text) => { node.textContent = text; }, originalBio);
  }

  const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, javaScriptEnabled: false });
  try {
    const mobile = await phone.newPage();
    await mobile.goto(fixture.url, { waitUntil: "networkidle" });
    const header = mobile.locator(".site-header");
    assert.equal(await header.evaluate(element => element.hidden), true, "The server marks the home header hidden before hydration.");
    assert.equal(await header.isVisible(), false);
    const panel = mobile.getByRole("region", { name: "GitHub 贡献" });
    await panel.scrollIntoViewIfNeeded();
    const cells = panel.getByRole("button");
    assert.equal(await cells.count(), 365, "Offline snapshot or fresh data also renders without client JavaScript.");
    await checkPlacement(mobile);
    const newest = await cells.last().boundingBox(), oldest = await cells.first().boundingBox();
    assert.ok(newest.x >= 0 && newest.x + newest.width <= 390 && oldest.x < 0, "The phone opens at the newest week.");
    assert.ok(await mobile.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await panel.screenshot({ path: path.join(fixture.output, "github-contributions-mobile.png") });
    for (const viewport of [{ width: 320, height: 760 }, { width: 844, height: 390 },
      { width: 768, height: 1024 }, { width: 1024, height: 768 }]) {
      await mobile.setViewportSize(viewport);
      await checkPlacement(mobile, { dockBeside: viewport.height < 500 });
      if (viewport.width <= 640 || viewport.height < 500) {
        const lines = await mobile.locator(".profile-hub .summary").evaluate(node =>
          node.getBoundingClientRect().height / parseFloat(getComputedStyle(node).lineHeight));
        assert.ok(Math.abs(lines - 2) < .1, `Keep the two short bio lines intact at ${viewport.width}px, got ${lines} lines`);
      }
    }
    for (const viewport of [{ width: 320, height: 650 }, { width: 375, height: 667 }]) {
      await mobile.setViewportSize(viewport);
      assert.equal(await panel.isVisible(), false, `Short phones give the calendar's space to the film strip: ${JSON.stringify(viewport)}`);
    }
  } finally { await phone.close(); }
}

async function main() {
  process.env.SITE_HOME_PROFILE_BIO = "第一行说明\\n第二行说明";
  const fixture = await startFixture({ name: "home", cmsPort: 18101, apiPort: 18106, webPort: 13021 });
  const pass = name => console.log(`PASS ${name}`);
  const exhibit = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end("<!doctype html><title>exhibit</title><body style='background:#123'>exhibit</body>");
  });
  let browser;
  const errors = [];
  try {
    await new Promise((resolve, reject) => { exhibit.once("error", reject); exhibit.listen(18128, "127.0.0.1", resolve); });
    fixture.collections.albums[0].created_at = "2026-02-01T00:00:00Z";
    Object.assign(fixture.collections.posts[0], { title: "最新的文章", created_at: "2026-03-15T00:00:00Z" });
    fixture.collections.video_projects.push({ id: 1, title: "最早的视频", slug: "first-video", published: true, created_at: "2026-01-01T00:00:00Z", masters: [] });
    fixture.collections.external_projects.push({ id: 1, title: "最新的网站", url: "http://127.0.0.1:18078/site", open_mode: "external",
      preview_enabled: false, cover_image: null, published: true, sort_order: 1, created_at: "2026-03-01T00:00:00Z" });
    fixture.collections.external_projects.push({ id: 2, title: "草稿网站", url: "http://127.0.0.1:18078/draft", open_mode: "iframe",
      preview_enabled: false, cover_image: null, published: false, sort_order: 2, created_at: "2026-04-01T00:00:00Z" });
    const engine = process.env.HOME_BROWSER === "firefox" ? firefox : webkit;
    browser = await engine.launch({ headless: true, executablePath: engine === webkit ? process.env.WEBKIT_EXECUTABLE || undefined : undefined });
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const page = await context.newPage();
    page.on("pageerror", error => errors.push(error.message));
    await page.goto(`${fixture.url}/`, { waitUntil: "networkidle" });

    const summary = page.locator(".profile-hub .summary");
    assert.equal(await summary.innerText(), "第一行说明\n第二行说明");
    pass("a literal \\n in the profile bio breaks the line");

    assert.deepEqual(await page.locator(".collection-links a").evaluateAll(links => links.map(link => link.pathname)),
      ["/albums", "/videos", "/posts", "/about", "/support"]);
    assert.equal(await page.locator("#laboratory header a").getAttribute("href"), "/project");
    assert.equal(await page.locator("#laboratory [data-stage]").evaluate(stage => stage.inert), true,
      "Offscreen rooms do not accept keyboard input.");
    assert.equal(await page.locator('#laboratory picture').count(), 0, "The lab does not preload on the home screen.");
    // The gallery is made ready ahead of the first scroll, clipped to its own section.
    assert.ok(await page.locator("[data-exhibition] > section").evaluateAll(rooms => rooms.every(room =>
      getComputedStyle(room.querySelector("[data-stage]")).visibility === "hidden" ||
      (getComputedStyle(room).overflow === "clip" && room.getBoundingClientRect().top >= innerHeight - 1))),
      "The pinned exhibition stays behind the profile and contact strip before scrolling.");
    assert.equal(await page.locator('#journal [data-paper] a[aria-current="true"]').getAttribute("href"), "/posts/fixture-post");
    assert.equal(await page.locator("#cinema button").count(), 0, "A single film has no switching controls.");
    pass("home collections follow the exhibition order and the laboratory links to all projects");

    const frames = page.locator(".contact-frame");
    assert.deepEqual(await frames.evaluateAll(links => links.map(link => link.querySelector(".contact-frame-label").textContent)),
      ["01-01最早的视频", "02-01验收相簿", "03-01最新的网站", "03-15最新的文章"]);
    assert.equal(await frames.nth(3).locator(".contact-frame-label time").getAttribute("datetime"), "03-15");
    assert.equal(await frames.nth(0).getAttribute("href"), "/videos/first-video");
    assert.equal(await frames.nth(1).getAttribute("href"), "/albums/fixture-album");
    assert.equal(await frames.nth(2).getAttribute("target"), "_blank");
    assert.equal(await frames.nth(3).getAttribute("href"), "/posts/fixture-post");
    assert.equal(await frames.nth(3).locator(".contact-frame-title").innerText(), "最新的文章");
    const strip = await page.locator(".contact-strip-track").boundingBox();
    assert.ok(strip.height <= 96, `The strip should stay low, got ${strip.height}px.`);
    assert.ok(strip.y + strip.height <= 900, "The strip sits on the first screen.");
    assert.match(await page.locator(".contact-strip").evaluate(element => {
      const style = getComputedStyle(element);
      return style.maskImage || style.webkitMaskImage;
    }), /linear-gradient\(.*30%.*70%/, "The film fades toward both edges.");
    const pageCentre = async () => {
      const box = await frames.nth(3).boundingBox();
      return Math.abs(box.x + box.width / 2 - await page.evaluate(() => {
        const strip = document.querySelector(".contact-strip").getBoundingClientRect();
        return strip.left + strip.width / 2;
      }));
    };
    assert.ok(await pageCentre() < 1, "The newest frame holds the centre of the page.");
    const label = frames.nth(3).locator(".contact-frame-label");
    assert.equal(await label.evaluate(element => getComputedStyle(element).opacity), "0");
    await frames.nth(3).hover();
    await page.waitForFunction(() => getComputedStyle(document.querySelectorAll(".contact-frame-label")[3]).opacity === "1");
    const labelBox = await label.boundingBox();
    const frameBox = await frames.nth(3).boundingBox();
    assert.ok(Math.abs(labelBox.x + labelBox.width / 2 - (frameBox.x + frameBox.width / 2)) < 1, "The label is centred under its frame.");
    const visibleEdge = await page.locator(".contact-strip").evaluate(element => element.getBoundingClientRect().bottom);
    assert.ok(labelBox.y + labelBox.height <= visibleEdge, "The second line is not clipped.");
    assert.ok(await page.locator(".contact-strip").evaluate(element => element.scrollHeight <= element.clientHeight), "No vertical scroll appears in the strip.");
    pass("the low contact strip runs every published collection left to right, oldest first, without drafts");

    const film = page.locator(".contact-strip-track");
    const lamp = () => film.evaluate(track => {
      const style = getComputedStyle(track);
      return { lit: track.dataset.lamp, x: parseFloat(style.getPropertyValue("--lamp-x")), glow: Number(style.getPropertyValue("--lamp-glow")) };
    });
    const frameCentre = nth => frames.nth(nth).evaluate(link => link.parentElement.offsetLeft + link.parentElement.offsetWidth / 2);
    await page.waitForTimeout(350);
    const lifted = await frames.nth(3).locator(".contact-frame-picture").boundingBox();
    assert.ok(Math.abs(lifted.height - 62 * 1.14) < 1, `The hovered frame rises, got ${lifted.height}px.`);
    assert.ok(Math.abs(lifted.y + lifted.height - (frameBox.y + 62)) < 1, "It rises from its lower edge, clear of the label.");
    assert.ok(lifted.y >= strip.y, "The risen frame stays on the film.");
    assert.deepEqual(await lamp(), { lit: "on", x: await frameCentre(3), glow: 1 });
    await frames.nth(0).hover();
    await page.waitForTimeout(70);
    const gliding = await lamp();
    assert.ok(gliding.x < await frameCentre(3) && gliding.x > await frameCentre(0), `The lamp glides between frames, got ${gliding.x}.`);
    await page.mouse.move(10, 10);
    await page.waitForTimeout(350);
    assert.deepEqual(await lamp().then(({ lit, glow }) => ({ lit, glow })), { lit: undefined, glow: 0 });
    await frames.nth(3).hover();
    await page.waitForTimeout(60);
    assert.equal((await lamp()).x, await frameCentre(3), "An unlit lamp comes on under its frame instead of gliding to it.");
    await page.mouse.move(10, 10);
    await page.keyboard.press("Shift");
    await frames.nth(1).focus();
    await page.waitForTimeout(350);
    assert.deepEqual(await lamp(), { lit: "on", x: await frameCentre(1), glow: 1 });
    assert.ok((await frames.nth(1).locator(".contact-frame-picture").boundingBox()).height > 70, "Keyboard focus lifts the frame too.");
    await page.evaluate(() => document.activeElement.blur());
    await page.waitForTimeout(350);
    assert.equal((await lamp()).lit, undefined);
    pass("hovering or focusing a frame lifts it over a lamp that follows along the film");

    const cover = new FormData();
    cover.append("title", "cover");
    cover.append("file", new Blob([await sharp({ create: { width: 1280, height: 720, channels: 3, background: "#c0392b" } }).png().toBuffer()], { type: "image/png" }), "cover.png");
    fixture.collections.posts[0].cover_image = (await (await fetch(`${fixture.cmsUrl}/files`, { method: "POST", body: cover })).json()).data.id;
    // Firefox accepts touch input and a phone viewport, but not isMobile.
    const phone = await browser.newContext({ viewport: { width: 320, height: 568 }, hasTouch: true, isMobile: engine === webkit, reducedMotion: "reduce" });
    const mobile = await phone.newPage();
    await mobile.goto(fixture.url, { waitUntil: "networkidle" });
    const caption = title => mobile.waitForFunction(expected => {
      const shown = [...document.querySelectorAll(".contact-frame-label")].filter(label => getComputedStyle(label).opacity === "1");
      return shown.length === 1 && shown[0].querySelector("strong").textContent === expected;
    }, title);
    const mobileStrip = mobile.locator(".contact-strip");
    await caption("最新的文章");
    await mobileStrip.evaluate(element => element.scrollTo({ left: -element.scrollWidth, behavior: "instant" }));
    await caption("最早的视频");
    await mobileStrip.evaluate(element => element.scrollTo({ left: 0, behavior: "instant" }));
    await caption("最新的文章");
    await mobile.locator('.contact-frame[href="/posts/fixture-post"]').tap();
    await mobile.waitForURL("**/posts/fixture-post");
    await mobile.getByRole("banner").waitFor({ state: "visible" });
    const toggle = mobile.getByRole("button", { name: "目录 · 2 节" });
    const thumb = await mobile.locator(".article-toc-cover").boundingBox();
    const disclosure = await toggle.boundingBox();
    assert.ok(thumb.x + thumb.width <= disclosure.x && thumb.y < disclosure.y + disclosure.height
      && thumb.y + thumb.height > disclosure.y, "The cover and the disclosure share a row.");
    await toggle.tap();
    // Progress ticks share the section name. The directory also shows reading time.
    await mobile.locator(".article-toc").getByRole("link", { name: /^第二节(?:\s|$)/ }).tap();
    assert.ok(await mobile.locator("article h2").last().evaluate(element => element === document.activeElement));
    assert.equal(await toggle.getAttribute("aria-expanded"), "false");
    await phone.close();
    pass("scrolling the film on a phone reveals its caption, one tap opens the work and the compact contents jumps to a chapter");

    await page.goto(fixture.url, { waitUntil: "networkidle" });
    const coverFrame = '.contact-frame[href="/posts/fixture-post"] img';
    assert.equal(await page.locator(coverFrame).evaluate(image => new URL(image.currentSrc).searchParams.get("key")), "contact-frame");
    for (const density of [2, 3]) {
      const retina = await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: density });
      try {
        const retinaPage = await retina.newPage();
        await retinaPage.goto(fixture.url, { waitUntil: "networkidle" });
        const selected = await retinaPage.locator(coverFrame).evaluate(image => new URL(image.currentSrc).searchParams.get("key"));
        assert.equal(selected, `contact-frame-${density}x`);
      } finally {
        await retina.close();
      }
    }
    pass("home contact covers request the small Directus preset for each display density");
    await frames.nth(3).hover();
    await page.waitForTimeout(250);
    const opening = await frames.nth(3).locator(".contact-frame-picture").boundingBox();
    await frames.nth(3).click();
    await page.waitForFunction(() => document.getAnimations().some(animation => animation.animationName === "vt-wipe-reveal-frame"));
    const origin = await page.evaluate(() => {
      const root = document.documentElement;
      const value = name => parseFloat(root.style.getPropertyValue(name));
      const animations = document.getAnimations().filter(animation => animation.effect?.pseudoElement?.startsWith("::view-transition"));
      animations.forEach(animation => { animation.pause(); animation.currentTime = 600; });
      return { origin: root.dataset.vtOrigin, cover: root.dataset.vtCover, x: value("--frame-left"), y: value("--frame-top"), width: value("--frame-width"), height: value("--frame-height"),
        clocks: animations.filter(animation => /^vt-wipe/.test(animation.animationName || "")).length, landing: animations.some(animation => animation.animationName === "vt-cover-land") };
    });
    assert.deepEqual({ ...origin, x: Math.round(origin.x), y: Math.round(origin.y), width: Math.round(origin.width), height: Math.round(origin.height) },
      { origin: "frame", cover: "landed", clocks: 2, landing: true, x: Math.round(opening.x), y: Math.round(opening.y), width: Math.round(opening.width), height: Math.round(opening.height) });
    await page.waitForTimeout(60);
    const arriving = await page.locator('[data-vt="cover"]').boundingBox();
    const [red, , blue] = await sharp(await page.screenshot()).extract({ left: Math.round(arriving.x + arriving.width / 2), top: Math.round(arriving.y + arriving.height / 2), width: 1, height: 1 }).removeAlpha().raw().toBuffer();
    assert.ok(red > 150 && blue < 90, `The cover is still solid as it lands, got ${red}/${blue}.`);
    await page.evaluate(() => document.getAnimations()
      .filter(animation => animation.effect?.pseudoElement?.startsWith("::view-transition")).forEach(animation => animation.finish()));
    await page.waitForURL("**/posts/fixture-post");
    await page.waitForFunction(() => !document.documentElement.dataset.vtOrigin && !document.querySelector(".route-wipe-line"));
    assert.equal(await page.evaluate(() => ["--frame-left", "--wipe-top"].some(name => document.documentElement.style.getPropertyValue(name)) || "vtCover" in document.documentElement.dataset), false);
    pass("a strip frame opens into its page from its own rectangle, carrying its cover and leaving nothing behind");

    await page.goto(fixture.url, { waitUntil: "networkidle" });
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.evaluate(() => {
      const start = document.startViewTransition.bind(document);
      document.startViewTransition = callback => { window.__transitioned = true; return start(callback); };
    });
    await frames.nth(3).click();
    await page.waitForURL("**/posts/fixture-post");
    assert.equal(await page.evaluate(() => window.__transitioned), undefined);
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await page.goto(fixture.url, { waitUntil: "networkidle" });
    pass("under reduced motion a frame goes straight to its page");

    const painted = () => page.locator(".home-diagram canvas").evaluate(canvas => canvas.getContext("2d")
      .getImageData(0, 0, canvas.width, canvas.height).data.some(value => value !== 0));
    assert.equal(await painted(), true);
    const drawn = new Set();
    for (let visit = 0; visit < 120 && drawn.size < 8; visit++) {
      drawn.add(await page.locator(".home-diagram").getAttribute("data-diagram"));
      assert.equal(await painted(), true, "Every diagram paints.");
      await page.reload({ waitUntil: "networkidle" });
    }
    assert.equal(drawn.size, 8, `Refreshing reaches every diagram, got ${[...drawn]}.`);
    pass("by default a refresh can land on any diagram");

    await page.evaluate(() => localStorage.setItem("mm-home-diagram-v2", JSON.stringify({ version: 2, diagram: "volume", gamut: "random", model: "xyz" })));
    await page.reload({ waitUntil: "networkidle" });
    assert.equal(await painted(), true);
    assert.equal(await page.locator(".liquid-bg").count(), 1);
    assert.equal(await page.evaluate(() => document.querySelector(".liquid-bg").getBoundingClientRect().width > 0), true);
    assert.match(await page.locator(".home-diagram figcaption").innerText(), /^(Rec\.709|P3-D65|Rec\.2020|ACES AP0|ACES AP1|DaVinci WG|ARRI WG4|S-Gamut3) · CIE XYZ$/);
    pass("the diagram paints a random gamut in XYZ over the retained liquid background");

    await page.emulateMedia({ reducedMotion: "reduce" });
    const pixels = () => page.locator(".home-diagram canvas").evaluate(canvas => canvas.toDataURL());
    const solid = page.locator(".home-diagram canvas");
    const box = await solid.boundingBox();
    await page.waitForTimeout(100);
    const before = await pixels();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    assert.equal(await solid.evaluate(canvas => getComputedStyle(canvas).cursor), "grab");
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2 + 90, box.y + box.height / 2 + 40, { steps: 6 });
    await page.mouse.up();
    assert.notEqual(await pixels(), before, "Dragging turns the solid even with reduced motion.");
    await page.emulateMedia({ reducedMotion: "no-preference" });
    pass("the colour volume turns under a mouse drag");

    await page.evaluate(() => {
      const prototype = CanvasRenderingContext2D.prototype;
      const fillText = prototype.fillText;
      window.__labelPath = [];
      prototype.fillText = function (text, x, ...rest) {
        if (text === "X") window.__labelPath.push(x);
        return fillText.call(this, text, x, ...rest);
      };
    });
    await page.mouse.move(box.x + 60, box.y + box.height / 2);
    await page.mouse.down();
    for (let step = 1; step <= 8; step++) await page.mouse.move(box.x + 60 + step * 42, box.y + box.height / 2);
    await page.mouse.up();
    // Only the coast counts: under the hand the solid follows the pointer exactly.
    await page.evaluate(() => { window.__labelPath = []; });
    await page.waitForTimeout(900);
    const labelPath = await page.evaluate(() => window.__labelPath);
    const fastest = Math.max(...labelPath.slice(1).map((x, index) => Math.abs(x - labelPath[index])));
    assert.ok(fastest < box.width * 0.25, `A flick stays readable, moved ${fastest}px in one frame.`);
    pass("a hard flick cannot spin the colour volume into a strobe");

    const longStrip = page.locator(".contact-strip");
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForFunction(() => {
      const element = document.querySelector(".contact-strip");
      return element.scrollWidth > element.clientWidth;
    });
    assert.equal(await longStrip.evaluate(element => Math.abs(element.scrollLeft)), 0, "A long strip opens on its newest frame.");
    assert.ok(await pageCentre() < 1, "The newest frame stays centred on a long strip.");
    // On a short phone even the compact profile and index put the pinned plot offscreen.
    await page.setViewportSize({ width: 320, height: 420 });
    await page.evaluate(() => scrollTo({ top: 0, behavior: "instant" }));
    await page.waitForFunction(() => document.querySelector(".home-diagram canvas").getBoundingClientRect().top > innerHeight);
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const offscreen = await pixels();
    await page.waitForTimeout(300);
    assert.equal(await pixels(), offscreen, "The offscreen volume stays still.");
    await solid.scrollIntoViewIfNeeded();
    await page.waitForFunction(last => document.querySelector(".home-diagram canvas").toDataURL() !== last, offscreen);
    pass("the pinned diagram stops offscreen and resumes when scrolled into view");
    await page.setViewportSize({ width: 1280, height: 900 });

    await page.setViewportSize({ width: 390, height: 844 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, "No horizontal page scroll on a phone.");
    await page.setViewportSize({ width: 1280, height: 900 });

    await page.getByRole("button", { name: "外观设置", exact: true }).click();
    const options = page.getByRole("group", { name: "首页图示", exact: true });
    const customHsv = page.getByRole("button", { name: /^HSV 自定义/ });
    await customHsv.click();
    await page.locator(".sv-plane").press("Enter");
    assert.equal(await page.getByRole("spinbutton", { name: "S", exact: true }).evaluate(element => element === document.activeElement), true);
    await customHsv.click();
    const rowHeights = await page.evaluate(async () => {
      const rows = document.querySelector(".home-diagram-rows");
      const before = rows.getBoundingClientRect().height;
      [...document.querySelectorAll('[aria-label="首页图示"] button')].find(button => button.textContent === "矢量图").click();
      const heights = [];
      for (let frame = 0; frame < 5; frame++) {
        await new Promise(resolve => requestAnimationFrame(resolve));
        heights.push(rows.getBoundingClientRect().height);
      }
      return { before, heights, animating: rows.dataset.panelAnimating };
    });
    // The volume's rows outnumber the vectorscope's, so the panel eases shut by steps.
    const steps = rowHeights.heights.map((height, index, all) => index ? height - all[index - 1] : height - rowHeights.before);
    assert.ok(new Set(rowHeights.heights).size > 1 && (steps.every(step => step <= 0) || steps.every(step => step >= 0)),
      `Rows ease to their new height, got ${JSON.stringify(rowHeights)}.`);
    const signals = page.getByRole("group", { name: "信号", exact: true });
    const looks = page.getByRole("group", { name: "样式", exact: true });
    const phosphors = page.getByRole("group", { name: "荧光色", exact: true });
    const drawingCaption = () => page.locator(".home-diagram figcaption").innerText();
    const drawingPixels = () => page.locator(".home-diagram canvas").evaluate(canvas => canvas.toDataURL());
    await signals.getByRole("button", { name: "75%", exact: true }).click();
    await looks.getByRole("button", { name: "标准", exact: true }).click();
    await phosphors.getByRole("button", { name: "白", exact: true }).click();
    assert.equal(await drawingCaption(), "矢量图 · 标准 · 75% 彩条 · Rec.709");
    // The panel covers the page's diagram, so it previews the same drawing itself.
    assert.equal(await page.locator(".home-diagram-preview figcaption").innerText(), await drawingCaption());
    assert.equal(await page.locator(".home-diagram-preview canvas").evaluate(canvas => canvas.getContext("2d")
      .getImageData(0, 0, canvas.width, canvas.height).data.some(value => value !== 0)), true, "The preview paints.");
    const seenLooks = new Set([await drawingPixels()]);
    for (const [group, name] of [[looks, "点阵"], [looks, "×2"], [signals, "色相环"], [signals, "色卡"], [phosphors, "信号色"]]) {
      const previous = await drawingPixels();
      await group.getByRole("button", { name, exact: true }).click();
      await page.waitForFunction(last => document.querySelector(".home-diagram canvas").toDataURL() !== last, previous);
      seenLooks.add(await drawingPixels());
    }
    assert.equal(seenLooks.size, 6, "Each vectorscope option changes the drawing.");
    await options.getByRole("button", { name: "波形", exact: true }).click();
    for (const [name, label] of [["亮度", "亮度"], ["RGB", "RGB 分量"], ["YCbCr", "YCbCr 分量"], ["叠加", "RGB 叠加"]]) {
      await looks.getByRole("button", { name, exact: true }).click();
      assert.match(await drawingCaption(), new RegExp(`^波形 · ${label} · `));
    }
    await options.getByRole("button", { name: "矢量图", exact: true }).click();
    assert.equal(await page.locator(".home-diagram[data-draggable]").count(), 0, "Only the solid can be turned.");
    assert.equal(await page.getByRole("group", { name: "色彩空间", exact: true }).count(), 0);
    await options.getByRole("button", { name: "体积", exact: true }).click();
    await page.getByRole("group", { name: "色彩空间", exact: true }).getByRole("button", { name: "2020", exact: true }).click();
    const xyY = page.getByRole("group", { name: "坐标", exact: true }).getByRole("button", { name: "xyY", exact: true });
    await xyY.focus();
    await page.keyboard.press("Enter");
    assert.equal(await xyY.getAttribute("aria-pressed"), "true");
    assert.equal(await page.locator(".home-diagram figcaption").innerText(), "Rec.2020 · CIE xyY · 白色 Y=1");
    await page.reload({ waitUntil: "networkidle" });
    await page.emulateMedia({ reducedMotion: "reduce" });
    assert.equal(await page.locator(".home-diagram figcaption").innerText(), "Rec.2020 · CIE xyY · 白色 Y=1");
    assert.equal(await painted(), true);
    await page.screenshot({ path: path.join(fixture.output, "home-xyy.png"), fullPage: true });
    await page.locator(".home-diagram").screenshot({ path: path.join(fixture.output, "xyy-volume.png") });
    const still = await pixels();
    await page.waitForTimeout(150);
    assert.equal(await pixels(), still, "xyY remains still under reduced motion.");
    const xyYBox = await solid.boundingBox();
    await page.mouse.move(xyYBox.x + xyYBox.width / 2, xyYBox.y + xyYBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(xyYBox.x + xyYBox.width / 2 + 60, xyYBox.y + xyYBox.height / 2 + 20, { steps: 4 });
    await page.mouse.up();
    assert.notEqual(await pixels(), still, "xyY still supports explicit rotation.");
    await page.setViewportSize({ width: 320, height: 844 });
    await page.getByRole("button", { name: "外观设置", exact: true }).click();
    assert.equal(await xyY.getAttribute("aria-pressed"), "true");
    const coordinates = page.getByRole("group", { name: "坐标", exact: true });
    const coordinateButtons = await coordinates.getByRole("button").evaluateAll(buttons => buttons.map(button => {
      const box = button.getBoundingClientRect();
      return { top: box.top, left: box.left, right: box.right, fits: button.scrollWidth <= button.clientWidth };
    }));
    assert.equal(coordinateButtons.length, 14);
    assert.equal(new Set(coordinateButtons.map(button => button.top)).size, 3, "The fourteen models use three rows of five or fewer.");
    assert.ok(coordinateButtons.every(button => button.fits && button.left >= 0 && button.right <= 320));
    const unfit = await page.locator(".home-diagram-options button").evaluateAll(buttons => buttons
      .filter(button => button.scrollWidth > button.clientWidth || button.getBoundingClientRect().height > 40).map(button => button.textContent));
    assert.deepEqual(unfit, [], "Every option label fits on one line at 320px.");
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
    await xyY.click(); // Scroll the coordinate controls into the panel's visible area.
    await page.screenshot({ path: path.join(fixture.output, "home-xyy-mobile.png"), fullPage: true });
    await page.setViewportSize({ width: 1280, height: 900 });
    pass("xyY supports keyboard selection, persistence, reduced motion, dragging and narrow-screen settings");
    await page.getByRole("group", { name: "坐标", exact: true }).getByRole("button", { name: "CAM16", exact: true }).click();
    await page.getByRole("group", { name: "色彩空间", exact: true }).getByRole("button", { name: "AP0", exact: true }).click();
    assert.equal(await page.locator(".home-diagram figcaption").innerText(), "ACES AP0 · CAM16-UCS");
    await page.waitForFunction(() => document.querySelector(".home-diagram canvas").getContext("2d")
      .getImageData(0, 0, 400, 400).data.some(value => value !== 0));
    await page.getByRole("group", { name: "叠加", exact: true }).getByRole("button", { name: "Pointer", exact: true }).click();
    assert.equal(await page.locator(".home-diagram figcaption").innerText(), "ACES AP0 · CAM16-UCS · Pointer 色域");
    const contentRow = page.getByRole("group", { name: "内容", exact: true });
    for (const [diagram, content, label, turnable] of [
      ["变换", "红色盲", "色觉模拟 · 红色盲（Machado 2009）", true],
      ["色度图", "椭圆", "麦克亚当椭圆 ×10 · xy ↔ u′v′", false],
      ["光谱", "TM-30", "ANSI/IES TM-30 色矢量图", false],
      ["曲线", "胶片", "胶片特性曲线 · 示意", false],
      ["像素", "拜耳", "拜耳阵列 · RGGB 与双线性去马赛克", false],
    ]) {
      await options.getByRole("button", { name: diagram, exact: true }).click();
      await contentRow.getByRole("button", { name: content, exact: true }).click();
      assert.equal(await page.locator(".home-diagram figcaption").innerText(), label);
      assert.equal(await page.locator(".home-diagram[data-draggable]").count(), turnable ? 1 : 0, `${diagram} turnable`);
      assert.equal(await painted(), true, `${diagram} paints`);
    }
    const appearance = page.getByRole("button", { name: "外观设置", exact: true });
    const closeAppearance = page.getByRole("button", { name: "关闭外观设置", exact: true });
    const stage = page.getByRole("slider", { name: "图示阶段", exact: true });
    await closeAppearance.click();
    assert.equal(await stage.getAttribute("aria-valuetext"), "原始画面");
    const bayerFrames = new Set([await pixels()]);
    for (const label of ["RGGB 马赛克", "双线性去马赛克"]) {
      const previous = await pixels();
      await stage.press("ArrowRight");
      assert.equal(await stage.getAttribute("aria-valuetext"), label);
      await page.waitForFunction(last => document.querySelector(".home-diagram canvas").toDataURL() !== last, previous);
      bayerFrames.add(await pixels());
    }
    assert.equal(bayerFrames.size, 3, "All three Bayer stages are distinct stills.");
    const heldFrame = await pixels();
    await page.waitForTimeout(400);
    assert.equal(await pixels(), heldFrame, "A timed diagram rests under reduced motion.");
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await stage.waitFor({ state: "hidden" });
    const movingFrame = await pixels();
    await page.waitForFunction(last => document.querySelector(".home-diagram canvas").toDataURL() !== last, movingFrame, { timeout: 5000 });
    await page.emulateMedia({ reducedMotion: "reduce" });
    await appearance.click();
    await contentRow.getByRole("button", { name: "抽样", exact: true }).click();
    await closeAppearance.click();
    for (const label of ["4:4:4", "4:2:2", "4:2:0"]) {
      assert.equal(await stage.getAttribute("aria-valuetext"), label);
      if (label !== "4:2:0") await stage.press("ArrowRight");
    }
    pass("timed diagrams play with motion allowed and expose comparison stages under reduced motion");

    await appearance.click();
    await options.getByRole("button", { name: "光谱", exact: true }).click();
    await contentRow.getByRole("button", { name: "相机", exact: true }).click();
    await closeAppearance.click();
    await page.setViewportSize({ width: 390, height: 844 });
    const figure = page.locator(".home-diagram");
    await figure.scrollIntoViewIfNeeded();
    await stage.waitFor({ state: "visible" });
    const cameraLayout = await figure.evaluate(element => {
      const canvas = element.querySelector("canvas");
      const box = canvas.getBoundingClientRect();
      const title = element.querySelector("figcaption").getBoundingClientRect();
      const panel = element.getBoundingClientRect();
      const profile = document.querySelector(".profile-hub").getBoundingClientRect();
      return {
        left: box.left, right: box.right, viewport: innerWidth,
        stageBottom: document.querySelector(".orbital-stage").getBoundingClientRect().bottom,
        figureTop: panel.top,
        gutterDifference: Math.max(Math.abs(profile.left - panel.left), Math.abs(profile.right - panel.right)),
        titleHeight: title.height, titleBottom: title.bottom, canvasTop: box.top,
        sliderBottom: element.querySelector('input[type="range"]').getBoundingClientRect().bottom,
      };
    });
    assert.ok(cameraLayout.left >= 0 && cameraLayout.right <= cameraLayout.viewport, JSON.stringify(cameraLayout));
    assert.ok(cameraLayout.figureTop >= cameraLayout.stageBottom, "The pinned chart sits below the cards.");
    assert.ok(cameraLayout.gutterDifference < 1, "The pinned chart aligns with the profile card.");
    assert.ok(cameraLayout.titleHeight > 0 && cameraLayout.titleBottom <= cameraLayout.canvasTop, "The title sits above the full canvas.");
    assert.ok(cameraLayout.sliderBottom <= cameraLayout.canvasTop, "The stage control clears the floating button at the bottom of the chart.");
    assert.equal(await solid.evaluate(canvas => {
      // The fit used to send coloured curves into the tick-label band below the plot.
      const top = Math.ceil(canvas.height * 0.9);
      const pixels = canvas.getContext("2d").getImageData(0, top, canvas.width, canvas.height - top).data;
      for (let index = 0; index < pixels.length; index += 4) {
        const [r, g, b, alpha] = pixels.subarray(index, index + 4);
        if (alpha && Math.max(r, g, b) - Math.min(r, g, b) > 45) return true;
      }
      return false;
    }), false);
    await figure.screenshot({ path: path.join(fixture.output, "home-camera-mobile.png") });
    pass("a pinned camera plot fits the phone and keeps the fit clear of the wavelength labels");

    await page.setViewportSize({ width: 1440, height: 940 });
    await appearance.click();
    await options.getByRole("button", { name: "体积", exact: true }).click();
    await page.getByRole("group", { name: "色彩空间", exact: true }).getByRole("button", { name: "DWG", exact: true }).click();
    await page.getByRole("group", { name: "坐标", exact: true }).getByRole("button", { name: "ICtCp", exact: true }).click();
    await page.getByRole("group", { name: "叠加", exact: true }).getByRole("button", { name: "无", exact: true }).click();
    // Start from the initial orientation, independent of earlier drag tests.
    await page.reload({ waitUntil: "networkidle" });
    // Firefox may restore the previous phone scroll offset on reload.
    // Let Playwright bring the canvas back under the pointer before measuring.
    await solid.hover();
    const wideVolume = await solid.boundingBox();
    const volumeStart = await pixels();
    const centreX = wideVolume.x + wideVolume.width / 2, centreY = wideVolume.y + wideVolume.height / 2;
    await page.mouse.move(centreX, centreY);
    await page.mouse.down();
    await page.mouse.move(centreX + 170, centreY, { steps: 10 });
    await page.mouse.up();
    assert.notEqual(await pixels(), volumeStart, "The drag changes the projected volume.");
    assert.equal(await solid.evaluate(canvas => canvas.getContext("2d")
      .getImageData(canvas.width - 1, 0, 1, canvas.height).data.some((value, index) => index % 4 === 3 && value)), false,
    "DaVinci WG in ICtCp clears the right canvas edge after a drag.");
    await figure.screenshot({ path: path.join(fixture.output, "home-ictcp-fit.png") });
    await page.setViewportSize({ width: 1280, height: 900 });
    pass("the wide-gamut wireframe fits after the drag that used to clip it");

    await appearance.click();
    await options.getByRole("button", { name: "关闭", exact: true }).click();
    await page.locator(".home-diagram").waitFor({ state: "detached" });
    await page.reload({ waitUntil: "networkidle" });
    assert.equal(await page.locator(".home-diagram").count(), 0, "The choice survives a reload.");
    await page.getByRole("button", { name: "外观设置", exact: true }).click();
    await page.getByRole("button", { name: "恢复背景默认", exact: true }).click();
    await page.locator(".home-diagram").waitFor();
    pass("the appearance panel switches, configures, remembers and resets the diagram");
    await page.keyboard.press("Escape");

    await page.goto(`${fixture.url}/albums`, { waitUntil: "networkidle" });
    assert.equal(await page.locator(".home-diagram").count(), 0);
    await page.goBack({ waitUntil: "networkidle" });
    await page.evaluate(() => document.documentElement.classList.add("route-transition-pending"));
    await page.waitForFunction(() => getComputedStyle(document.body, "::after").opacity === "1");
    assert.match(await page.evaluate(() => getComputedStyle(document.body, "::after").backgroundImage), /rgb\(0, 0, 0\).*rgb\(255, 255, 255\)/);
    const lineExit = await page.evaluate(async () => {
      document.documentElement.classList.remove("route-transition-pending");
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const style = getComputedStyle(document.body, "::after");
      return { opacity: Number(style.opacity), transform: style.transform };
    });
    assert.equal(lineExit.transform, "matrix(1, 0, 0, 1, 0, 0)", "The line reaches its white end as it finishes.");
    assert.ok(lineExit.opacity > 0.3, `The finished line stays visible while it fades, got ${lineExit.opacity}.`);
    await page.screenshot({ path: path.join(fixture.output, "home.png"), fullPage: true });
    pass("the loading line ramps from black to white and the diagram stays on the home page");

    await page.emulateMedia({ reducedMotion: "no-preference" });
    fixture.collections.external_projects.push(...[3, 4, 5, 6].map(id => ({ id, title: `实时网站${id}`, url: `http://127.0.0.1:18128/site${id}`,
      open_mode: "iframe", preview_enabled: true, cover_image: null, published: true, sort_order: id, created_at: `2026-05-0${id}T00:00:00Z` })));
    await page.goto(`${fixture.url}/`, { waitUntil: "networkidle" });
    const live = page.locator(".contact-frame iframe");
    await live.nth(2).waitFor({ state: "attached" });
    assert.deepEqual(await live.evaluateAll(frames => frames.map(frame => new URL(frame.src).pathname)), ["/site4", "/site5", "/site6"]);
    assert.equal(await live.first().evaluate(frame => Boolean(frame.closest("[inert]"))), true);
    assert.equal(await page.locator(".contact-frame", { hasText: "最新的网站" }).locator("iframe").count(), 0, "A site with previews off stays a title.");
    const frameWidth = await live.first().evaluate(frame => frame.getBoundingClientRect().width);
    assert.ok(frameWidth < 93, `The page fits inside its frame, got ${frameWidth}px.`);
    await page.locator(".contact-frame", { hasText: "实时网站6" }).click();
    await page.waitForURL(`${fixture.url}/project?project=6`);
    await page.goto(`${fixture.url}/`, { waitUntil: "networkidle" });
    await live.first().waitFor({ state: "attached" });
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.waitForFunction(() => !document.querySelector(".contact-frame iframe"));
    assert.equal(await page.locator(".contact-frame", { hasText: "实时网站6" }).locator(".contact-frame-title").count(), 1);
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await page.screenshot({ path: path.join(fixture.output, "home-live.png"), fullPage: true });
    pass("coverless laboratory sites preview live in the strip: newest three, inert, still links, off under reduced motion");

    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.getByRole("button", { name: "外观设置", exact: true }).click();
    await options.getByRole("button", { name: "体积", exact: true }).click();
    await xyY.click();
    const other = await context.newPage();
    await other.goto(fixture.url, { waitUntil: "networkidle" });
    assert.match(await other.locator(".home-diagram figcaption").innerText(), /xyY/);
    await other.getByRole("button", { name: "外观设置", exact: true }).click();
    await other.getByRole("button", { name: "恢复背景默认", exact: true }).click();
    await page.bringToFront();
    await page.waitForFunction(() => document.querySelector('[aria-label="首页图示"] [aria-pressed="true"]')?.textContent === "随机");
    assert.equal(await page.evaluate(() => localStorage.getItem("mm-home-diagram-v2")), null);
    await page.screenshot({ path: path.join(fixture.output, "home-cross-tab-reset.png"), fullPage: true, animations: "disabled" });
    await other.close();
    await page.keyboard.press("Escape");
    pass("resetting defaults in another tab clears a previously saved local selection");

    // A scoped storage failure isolates the case where reads still return the old
    // persisted choice. Closing this context restores the native storage methods.
    const blocked = await browser.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: "reduce",
      storageState: { cookies: [], origins: [{ origin: fixture.url, localStorage: [{ name: "mm-home-diagram-v2",
        value: JSON.stringify({ version: 2, diagram: "volume", gamut: "rec2020", model: "xyz" }) }] }] } });
    try {
      await blocked.addInitScript(() => {
        for (const method of ["setItem", "removeItem"]) {
          const original = Storage.prototype[method];
          Storage.prototype[method] = function (key, ...args) {
            if (key === "mm-home-diagram-v2") throw new DOMException("Fixture storage unavailable", "QuotaExceededError");
            return original.call(this, key, ...args);
          };
        }
      });
      const fallback = await blocked.newPage();
      await fallback.goto(fixture.url, { waitUntil: "networkidle" });
      await fallback.getByRole("button", { name: "外观设置", exact: true }).click();
      await fallback.getByRole("group", { name: "首页图示", exact: true }).getByRole("button", { name: "体积", exact: true }).click();
      await fallback.getByRole("group", { name: "坐标", exact: true }).getByRole("button", { name: "xyY", exact: true }).click();
      assert.match(await fallback.locator(".home-diagram figcaption").innerText(), /xyY/);
      await fallback.getByRole("group", { name: "首页图示", exact: true }).getByRole("button", { name: "关闭", exact: true }).click();
      await fallback.locator(".home-diagram").waitFor({ state: "detached" });
      await fallback.getByRole("button", { name: "恢复背景默认", exact: true }).click();
      await fallback.locator(".home-diagram").waitFor();
      assert.equal(await fallback.getByRole("group", { name: "首页图示", exact: true }).getByRole("button", { name: "随机", exact: true }).getAttribute("aria-pressed"), "true");
    } finally { await blocked.close(); }
    pass("failed storage writes and removals retain working local choices and resets");

    const project = id => ({ id, title: `回归网站${id}`, url: `http://127.0.0.1:18128/project/${id}`,
      open_mode: "iframe", preview_enabled: false, cover_image: null, published: true, sort_order: 0,
      created_at: new Date(Date.UTC(2027, 0, id)).toISOString() });
    fixture.collections.external_projects.splice(0, fixture.collections.external_projects.length,
      ...Array.from({ length: 30 }, (_, index) => project(index + 1)), { ...project(31), title: "回归草稿", published: false });
    await page.goto(fixture.url, { waitUntil: "networkidle" });
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await page.locator('.contact-frame[href="/project?project=1"]').click();
    await page.waitForFunction(() => document.getAnimations().some(animation => animation.animationName === "vt-wipe-reveal-frame"));
    assert.equal(await page.evaluate(() => document.querySelector("dialog.project-viewer")?.open), true, "The frame opens into the site, not onto the list.");
    await page.waitForURL(`${fixture.url}/project?project=1`);
    const linkedViewer = page.getByRole("dialog", { name: "回归网站1", exact: true });
    await linkedViewer.waitFor();
    assert.equal(await linkedViewer.locator("iframe").getAttribute("src"), "http://127.0.0.1:18128/project/1", "A strip link opens the site itself.");
    assert.equal(await page.locator('ol[aria-label="网站作品"] > li').count(), 25, "Only the requested row is added to the first page.");
    await linkedViewer.getByRole("button", { name: "← 返回实验室", exact: true }).click();
    await linkedViewer.waitFor({ state: "hidden" });
    assert.equal(page.url(), `${fixture.url}/project`, "Closing drops the query.");
    assert.equal(await page.locator("#project-1").count(), 1, "Closing keeps a row from beyond the first page.");
    assert.equal(await page.evaluate(() => document.activeElement.getAttribute("aria-label")), "查看回归网站1", "Focus returns to the card.");
    await page.getByRole("button", { name: "查看回归网站1", exact: true }).click();
    await linkedViewer.waitFor();
    assert.equal(await linkedViewer.locator("iframe").count(), 1, "The card still opens its viewer.");
    await page.keyboard.press("Escape");
    await linkedViewer.waitFor({ state: "hidden" });
    await page.getByRole("button", { name: "加载更多", exact: true }).click();
    await page.waitForFunction(() => document.querySelectorAll('ol[aria-label="网站作品"] > li').length === 30);
    assert.equal(await page.locator("#project-1").count(), 1, "Ordinary pagination does not duplicate the requested row.");
    await page.screenshot({ path: path.join(fixture.output, "home-project-target.png"), fullPage: true });
    await page.goto(`${fixture.url}/project?project=7`, { waitUntil: "networkidle" });
    await page.getByRole("dialog", { name: "回归网站7", exact: true }).waitFor();
    assert.equal(await page.evaluate(() => scrollY), 0, "The list does not move under the viewer.");
    await page.keyboard.press("Escape");
    await page.waitForURL(`${fixture.url}/project`);
    await page.waitForFunction(() => scrollY > 0);
    const landing = await page.evaluate(() => ({
      card: document.querySelector("#project-7").getBoundingClientRect().top,
      header: document.querySelector(".site-header").getBoundingClientRect().bottom,
    }));
    assert.ok(landing.card >= landing.header, `A linked card lands below the header, got ${JSON.stringify(landing)}.`);
    await page.reload({ waitUntil: "networkidle" });
    assert.equal(await page.getByRole("dialog").count(), 0, "A reload after closing shows the laboratory.");
    fixture.collections.external_projects[9].open_mode = "external";
    await page.goto(`${fixture.url}/project?project=10`, { waitUntil: "networkidle" });
    await page.locator("#project-10").waitFor();
    assert.equal(await page.getByRole("dialog").count(), 0, "An independently opened site stays a card.");
    for (const id of [31, 999]) {
      await page.goto(`${fixture.url}/project?project=${id}`, { waitUntil: "networkidle" });
      await page.getByText("此网站已下架或不存在，以下为其他已发布作品。", { exact: true }).waitFor();
      assert.equal(await page.locator(`#project-${id}`).count(), 0);
      assert.equal(await page.getByRole("dialog").count(), 0);
      assert.equal(await page.locator('ol[aria-label="网站作品"] > li').count(), 24);
    }
    pass("contact links resolve later-page projects without exposing drafts or breaking pagination");

    fixture.collections.external_projects.splice(0, fixture.collections.external_projects.length,
      ...Array.from({ length: 200 }, (_, index) => project(index + 1)));
    await page.goto(fixture.url, { waitUntil: "networkidle" });
    assert.equal(await page.locator('.contact-frame[href="/project?project=1"]').count(), 1);
    fixture.collections.external_projects.push(project(201));
    await page.reload({ waitUntil: "networkidle" });
    assert.equal(await page.locator('.contact-frame[href="/project?project=201"]').count(), 1);
    assert.equal(await page.locator('.contact-frame[href="/project?project=1"]').count(), 0);
    assert.equal(await page.locator(".contact-frame").count(), 203, "Display payloads retain their per-collection limit.");
    pass("the strip keeps the newest 200 projects at its per-collection limit");

    const video = id => ({ id, title: `时间线视频${id}`, slug: `timeline-${id}`, published: true, sort_order: id === 201 ? 1 : 0, masters: [],
      created_at: new Date(Date.UTC(2028, 0, id)).toISOString() });
    fixture.collections.video_projects.splice(0, fixture.collections.video_projects.length, ...Array.from({ length: 201 }, (_, index) => video(index + 1)));
    await page.goto(fixture.url, { waitUntil: "networkidle" });
    assert.equal(await page.locator('.contact-frame[href="/videos/timeline-201"]').count(), 1, "A low display priority cannot hide the newest video.");
    assert.equal(await page.locator('.contact-frame[href="/videos/timeline-1"]').count(), 0, "The oldest video makes room.");
    pass("the strip chooses recent videos by date, whatever their display order");

    const focusFrame = async nth => {
      const frame = page.locator(".contact-frame").nth(nth);
      await frame.focus();
      await page.waitForTimeout(100);
      const box = await frame.boundingBox();
      const width = await page.locator(".contact-strip").evaluate(element => element.clientWidth);
      return { left: box.x / width, right: (box.x + box.width) / width };
    };
    for (const nth of [0, 1, 40, 120]) {
      const { left, right } = await focusFrame(nth);
      assert.ok(left >= 0.295 && right <= 0.705, `Focused frame ${nth} stays clear of the fades, got ${left.toFixed(3)}–${right.toFixed(3)}.`);
    }
    await page.locator(".contact-strip").evaluate(element => { element.scrollLeft = -element.scrollWidth; });
    const earliest = await page.locator(".contact-frame").first().boundingBox();
    assert.ok(earliest.x >= 1280 * 0.295, `The oldest frame scrolls clear of the left fade, got ${earliest.x}.`);
    pass("the oldest frame and keyboard focus reach the opaque part of the strip");

    fixture.collections.external_projects.splice(0, fixture.collections.external_projects.length);
    fixture.collections.video_projects.splice(0, fixture.collections.video_projects.length, video(1));
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(fixture.url, { waitUntil: "networkidle" });
    const phoneFilm = await page.locator(".contact-strip-track").boundingBox();
    assert.ok(phoneFilm.y < 844 - 60, `A phone shows the film on its first screen, got y=${phoneFilm.y}.`);
    // 375x812 keeps the compact calendar; 375x667 hides it so the film still fits.
    for (const viewport of [{ width: 375, height: 812 }, { width: 375, height: 667 }]) {
      await page.setViewportSize(viewport);
      await page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" }));
      const film = await page.locator(".contact-strip-track").boundingBox();
      assert.ok(film.y < viewport.height - 60, `A ${viewport.width}x${viewport.height} phone shows the film on its first screen, got y=${film.y}.`);
    }
    await page.setViewportSize({ width: 390, height: 1200 });
    const tallFilm = await page.locator(".contact-strip").boundingBox();
    assert.ok(tallFilm.y + tallFilm.height >= 1190, `A short page keeps the strip at the bottom, ended at ${tallFilm.y + tallFilm.height}.`);
    await page.setViewportSize({ width: 390, height: 500 });
    assert.ok(await page.evaluate(() => document.documentElement.scrollHeight > innerHeight), "Long content still scrolls.");
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
    await page.setViewportSize({ width: 1280, height: 900 });
    pass("a phone shows the strip on its first screen and keeps normal scrolling");
    await checkGitHubContributions(page, browser, fixture);
    pass("the compact Halloween calendar aligns beneath the profile and above the dock, fitting the desktop year and scrolling to recent weeks on phones without JavaScript");

    // A missing count must leave the profile and the other navigation links intact.
    const failed = await context.newPage();
    fixture.unavailableCollections.add("posts");
    try {
      await failed.goto(`${fixture.url}/`, { waitUntil: "networkidle" });
      await failed.locator("#home-title").waitFor();
      const posts = failed.locator('.collection-links a[href="/posts"]');
      await posts.locator('[aria-label="数量暂不可用"]').waitFor();
      assert.equal(await posts.isVisible(), true);
      assert.equal(await failed.locator(".collection-links data").count(), 2);
      assert.equal(await failed.locator('[data-route-status="error"]').count(), 0);
      fixture.unavailableCollections.delete("posts");
      await failed.reload({ waitUntil: "networkidle" });
      await posts.locator("data").waitFor();
      await failed.waitForFunction(() => document.querySelector(".site-header").hidden);
    } finally {
      fixture.unavailableCollections.delete("posts");
      await failed.close();
    }
    pass("a failed count leaves home navigation usable and recovers on the next visit");

    // Put a scrollport inside the viewport: the fourth card is partially visible,
    // while the fifth sits inside the window but outside the scrollport.
    fixture.collections.video_projects.splice(0, fixture.collections.video_projects.length,
      ...Array.from({ length: 12 }, (_, i) => ({ ...video(i + 1), cover_image: fixture.collections.posts[0].cover_image })));
    await page.goto(`${fixture.url}/posts/fixture-post`, { waitUntil: "networkidle" });
    await page.addStyleTag({ content: `
      main .content-grid { display:flex; gap:0; width:350px; padding:0; overflow:auto; }
      main .content-grid > li { flex:0 0 100px; min-width:0; }
    ` });
    await page.getByRole("navigation", { name: "主要导航" }).getByRole("link", { name: "视频", exact: true }).click();
    await page.waitForURL(`${fixture.url}/videos`);
    const pictures = page.locator("main .content-grid img");
    await page.waitForFunction(() => document.querySelectorAll("main .content-grid img")[3]?.loading === "eager");
    const clip = await page.locator("main .content-grid").boundingBox();
    const fourth = await pictures.nth(3).boundingBox();
    const fifth = await pictures.nth(4).boundingBox();
    assert.ok(fourth.x < clip.x + clip.width && fourth.x + fourth.width > clip.x + clip.width);
    assert.ok(fifth.x >= clip.x + clip.width && fifth.x < 1280);
    assert.equal(await pictures.nth(4).getAttribute("loading"), "lazy");
    pass("the native transition promotes a partially visible image and leaves its clipped neighbor lazy");
    assert.deepEqual(errors, []);
  } finally {
    await browser?.close();
    await new Promise(resolve => exhibit.close(resolve));
    await fixture.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
