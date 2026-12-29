// Real Next routes, isolated CMS and fresh browser contexts. Block external JS on
// the first visit so a correct first frame cannot be mistaken for a hydration fix.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { webkit, firefox } = require(process.env.PLAYWRIGHT_MODULE || "playwright");
const { startFixture } = require("./helpers/create-menu-fixture.cjs");

const root = path.resolve(__dirname, "..");
const output = path.join(root, "test-results/article-reading-modes");
const fixtureText = fs.readFileSync(path.join(root, "apps/web/src/lib/__fixtures__/messy-articles/coastal-translation.md"), "utf8");
const source = fixtureText + "\n\n## 附录 / Appendix\n\n```js\n" +
  Array.from({length: 50}, (_, i) => "const line" + i + " = " + i).join("\n") + "\n```\n\n" + "附录中的共同说明。".repeat(120);
const title = "*海边的观察手记*";
const urlPath = "/posts/coastal-reading";
const report = { checks: [], engines: {}, errors: [] };
const ok = name => { report.checks.push(name); console.log("ok - " + name); };
const role = page => page.locator("[data-reading-languages]").getAttribute("data-reading-mode");

async function verifyHeadingColumns(article, asIs = false) {
  // The manuscript puts Chinese first in the heading, but English first in the prose.
  const heading = article.locator('h2 [data-pair-layout="heading"]').first();
  const prose = article.locator('[data-pair-layout="blocks"]').first();
  const slash = await heading.locator("[data-pair-separator]").boundingBox();
  assert.ok(slash);
  for (const [lang, text] of [["en", "Returning to the shore"], ["zh", "再次回到岸边"]]) {
    const title = await heading.getByText(text, {exact:true}).boundingBox();
    const paragraph = await prose.locator(`:scope > [lang|="${lang}"]`).boundingBox();
    assert.ok(title && paragraph && Math.abs(title.y - slash.y) < 2);
    assert.equal(paragraph.x < slash.x, lang === "en", "the English prose stays on the left");
    assert.equal(title.x < slash.x, asIs ? lang === "zh" : paragraph.x < slash.x,
      `${lang} heading in ${asIs ? "source" : "prose"} order (heading ${title.x}, prose ${paragraph.x}, slash ${slash.x})`);
  }
}

async function verifyPost(browser, engine, base, width, screenshots) {
  const ctx = await browser.newContext({ viewport: {width, height: width === 390 ? 844 : 980}, reducedMotion: "reduce" });
  try {
    const page = await ctx.newPage();
    page.on("pageerror", error => report.errors.push(error.message));
    await page.route("**/shore-*.svg", route => route.fulfill({ contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="800"><rect width="1200" height="800" fill="#748b92"/></svg>' }));
    await page.goto(base + urlPath);
    // The widened reading shell must never push the back button off screen.
    const back = await page.locator(".back-link").boundingBox();
    assert.ok(back && back.x >= 0 && back.x + back.width <= width, `back link visible at ${width}px: ${JSON.stringify(back)}`);
    const radios = page.locator(".article-meta .reading-language");
    const select = async mode => {
      await radios.locator(`input[value="${mode}"]`).evaluate(el => el.click());
      await page.waitForFunction(mode => document.querySelector("[data-reading-languages]").dataset.readingMode === mode, mode);
    };
    await page.waitForFunction(() => !!document.querySelector('[data-reading-fold="code"]:not([open])'));
    assert.equal(await role(page), width >= 1440 ? "both" : "translation");
    const pageTitle = page.locator(".article-header h1");
    assert.equal((await pageTitle.innerText()).includes("Notes from the shore"), width >= 1440);
    assert.ok((await pageTitle.innerText()).includes("海边的观察手记"));
    const chapterTicks = page.getByRole("navigation", {name:"阅读进度章节"}).locator("a");
    assert.deepEqual(await chapterTicks.evaluateAll(links => links.map(link => document.getElementById(link.dataset.section).tagName)), ["H2","H2"]);
    assert.match(await page.title(), /海边的观察手记/);
    assert.equal(await page.locator('meta[property="og:title"]').getAttribute("content"), "海边的观察手记");
    assert.match(await page.locator('meta[name="description"]').getAttribute("content"), /^开机之前/);
    const canonical = () => page.locator("article.markdown-body").evaluate(el =>
      [...el.querySelectorAll("[data-fingerprint]")].map(node => [node.id, node.textContent]));
    const all = await canonical();
    const h2 = page.locator("article h2").filter({hasText:"再次回到岸边"}).first();
    const id = await h2.getAttribute("id");
    const link = page.locator(`.article-toc [data-toc-id="${id}"]`);
    for (const [mode, label] of [["translation","zh"],["both","both"],["original","en"]]) {
      await select(mode);
      assert.deepEqual(await canonical(), all, "mode preserves all author text and IDs in DOM order");
      const headingText = await h2.innerText();
      const mainTitle = await pageTitle.innerText();
      assert.equal(mainTitle.includes("海边的观察手记"), mode !== "original");
      assert.equal(mainTitle.includes("Notes from the shore"), mode !== "translation");
      assert.equal(headingText.includes("再次回到岸边"), mode !== "original");
      assert.equal(headingText.includes("Returning to the shore"), mode !== "translation");
      if (width >= 1440) {
        const text = await link.innerText();
        assert.equal(text.includes("再次回到岸边"), mode !== "original");
        assert.equal(text.includes("Returning to the shore"), mode !== "translation");
        if (mode === "both") await verifyHeadingColumns(page.locator("article.markdown-body"));
      }
      if (screenshots) {
        await page.evaluate(() => scrollTo({top:0,behavior:"instant"}));
        await page.screenshot({ path: path.join(output, `coastal-${width}-${label}.png`) });
      }
    }
    ok(`${engine} ${width}: default, modes, title, description and DOM fidelity`);

    // Verify geometry against a live heading after the translation above it changes height.
    await h2.evaluate(el => scrollTo({top: scrollY + el.getBoundingClientRect().top - parseFloat(getComputedStyle(el).scrollMarginTop) + 2, behavior:"instant"}));
    const top = await h2.evaluate(el => el.getBoundingClientRect().top);
    await select("translation");
    const newTop = await h2.evaluate(el => el.getBoundingClientRect().top);
    assert.ok(Math.abs(newTop - top) <= 3, `anchor moved ${top} -> ${newTop}`);
    if (width >= 1440) {
      await page.waitForFunction(id => {
        const link = document.querySelector(`.article-toc [data-toc-id="${id}"]`);
        const indicator = document.querySelector('.article-toc [data-visible="true"]');
        if (!indicator || !link.matches('[aria-current="location"]')) return false;
        const a = indicator.getBoundingClientRect(), b = link.getBoundingClientRect();
        return Math.abs(a.height-b.height) < 2 && Math.abs(a.top-b.top) < 2;
      }, id);
    }
    if (width === 390) {
      const trigger = page.getByRole("button", {name:"页面工具", exact:true});
      const group = page.locator(".create-menu").getByRole("radiogroup", {name:"阅读语言"});
      await select("original");
      const pair = page.locator('article [data-pair-layout="blocks"]').first();
      const line = await pair.locator('[data-pair-role="original"]').evaluate(el => {
        const box = el.getBoundingClientRect();
        const line = parseFloat(getComputedStyle(el).scrollMarginTop);
        scrollTo({top: scrollY + box.top + box.height * .8 - line, behavior:"instant"});
        return line;
      });
      await trigger.click();
      await group.getByText("中文", {exact:true}).click();
      const fraction = await pair.locator('[data-pair-role="translation"]').evaluate((el, line) => {
        const box = el.getBoundingClientRect();
        return (line - box.top) / box.height;
      }, line);
      assert.ok(Math.abs(fraction - .8) < .05, "same translated paragraph fraction: " + fraction);
      await group.getByText("英语", {exact:true}).click();
      assert.equal(await role(page), "original");
      await group.getByText("中文", {exact:true}).click();
      await page.keyboard.press("Escape");
    }
    const copied = await page.locator("article.markdown-body [data-pair-layout=blocks]").first().evaluate(el => {
      const selection = getSelection();
      const range = document.createRange();
      range.selectNodeContents(el);
      selection.removeAllRanges();
      selection.addRange(range);
      const text = selection.toString();
      selection.removeAllRanges();
      return text;
    });
    assert.match(copied, /开机之前/);
    assert.doesNotMatch(copied, /Before we started/);
    await page.locator("[data-show-pair]:visible").first().click();
    assert.equal(await role(page), "both");
    await select("translation");
    const original = page.locator('article blockquote[data-pair-role="original"]').first();
    const hidden = await original.getAttribute("hidden");
    const support = await page.evaluate(() => {
      const div = document.createElement("div");
      div.setAttribute("hidden","until-found");
      return div.hidden === "until-found" && "onbeforematch" in div;
    });
    report.engines[engine] = { version: browser.version(), untilFound: support };
    assert.equal(hidden, support ? "until-found" : "");
    assert.equal(await original.getAttribute("aria-hidden"), "true");
    if (support) assert.equal(await original.evaluate(el => getComputedStyle(el).display), "block");
    await page.emulateMedia({media:"print"});
    assert.equal(await original.isVisible(), false);
    await page.emulateMedia({media:"screen"});
    await original.evaluate(el => {
      document.addEventListener("beforematch", () => document.body.dataset.nativeMatch = "yes", {once:true});
      location.hash = el.querySelector("[id]").id;
    });
    await page.waitForFunction(() => document.querySelector("[data-reading-languages]").dataset.readingMode === "both");
    assert.equal(await original.getAttribute("aria-hidden"), null);
    report.engines[engine].nativeBeforematchOnFragment = await page.locator("body").getAttribute("data-native-match") === "yes";
    ok(`${engine} ${width}: position, fragment reveal, print language and hidden semantics`);

    const fold = page.locator('details[data-reading-fold="code"]');
    const tail = page.locator("[data-code-tail]");
    assert.equal(await tail.isVisible(), false);
    // Intercept only the fixture clipboard sink, exercising the real copy button.
    await page.evaluate(() => Object.defineProperty(navigator, "clipboard", {configurable:true,
      value:{writeText: async text => {document.querySelector("[data-fold-code]").dataset.copied = text;}}}));
    await page.locator("[data-fold-code] .code-block-copy").click();
    assert.match(await page.locator("[data-fold-code]").getAttribute("data-copied"), /const line49 = 49$/);
    await fold.locator("summary").click();
    assert.equal(await tail.isVisible(), true);
    await page.evaluate(() => history.replaceState(history.state, "", location.pathname));
    await page.reload();
    await page.waitForFunction(() => document.querySelector('.reading-language input[value="translation"]:checked'));
    assert.equal(await fold.getAttribute("open"), "");
    await fold.locator("summary").click();
    await page.evaluate(() => window.dispatchEvent(new Event("beforeprint")));
    assert.equal(await tail.isVisible(), true);
    await page.evaluate(() => window.dispatchEvent(new Event("afterprint")));
    assert.equal(await tail.isVisible(), false);
    ok(`${engine} ${width}: disclosure survives reload and restores after print`);

    // Disallow hydration while observing the server markup and the inline bootstrap.
    await select("original");
    const cold = await ctx.newPage();
    await cold.route("**/*.js*", route => route.fulfill({contentType:"text/javascript",body:"/* hydration withheld */"}));
    await cold.goto(base + urlPath + "?prepaint=1", {waitUntil:"domcontentloaded"});
    assert.equal(await role(cold), "original");
    assert.equal(await cold.locator('article blockquote[data-pair-role="original"]').first().isVisible(), true);
    const inactive = cold.locator('article p[data-pair-role="translation"]').first();
    assert.equal(await inactive.isVisible(), false);
    assert.equal(await inactive.getAttribute("hidden"), null);
    ok(`${engine} ${width}: remembered mode precedes hydration`);
  } finally { await ctx.close(); }
}

async function verifyPairedNavigation(browser, base) {
  const page = await browser.newPage({ viewport: {width:1280,height:900}, reducedMotion:"reduce" });
  try {
    page.on("pageerror", error => report.errors.push(error.message));
    await page.goto(base + "/posts/paired-sections");
    await page.locator("[data-reading-ready]").waitFor();
    const links = page.locator(".article-toc a[data-toc-id]");
    const ticks = page.getByRole("navigation", { name:"阅读进度章节" }).locator("a");
    assert.equal(await role(page), "translation");
    const second = links.nth(1);
    assert.match(await second.innerText(), /我们在最后一站/);
    assert.equal(await ticks.nth(1).getAttribute("href"), await second.getAttribute("href"));
    await second.click();
    const focused = () => page.evaluate(() => document.activeElement.id);
    const target = link => link.evaluate(a => decodeURIComponent(a.hash.slice(1)));
    assert.equal(await focused(), await target(second));
    assert.equal(await page.evaluate(() => document.activeElement.lang.split("-")[0]), "zh");
    await page.keyboard.press("j");
    assert.equal(await focused(), await target(links.nth(2)));
    await page.keyboard.press("k");
    assert.equal(await focused(), await target(second));
    assert.equal(await role(page), "translation");
    await page.locator('.article-meta input[value="original"]').evaluate(el => el.click());
    assert.match(await second.innerText(), /We left the train/);
    await ticks.nth(1).click();
    await page.waitForFunction(() => location.hash === document.querySelectorAll(".article-toc a[data-toc-id]")[1].hash);
    assert.equal(await role(page), "original");
    ok("Generated sections, ticks and keyboard navigation follow the selected language");

    // Vary the lengths in opposite directions so preserving the fraction of
    // the entire list would land several entries away from the current pair.
    await page.setViewportSize({width:390,height:844});
    await page.goto(base + "/posts/paired-list");
    await page.locator("[data-reading-ready]").waitFor();
    assert.equal(await role(page), "original");
    const pair = page.locator('article li [data-pair-layout="blocks"]').nth(4);
    const line = await pair.locator('[data-pair-role="original"]').evaluate(el => {
      const line = parseFloat(getComputedStyle(document.querySelector("article h2")).scrollMarginTop);
      const box = el.getBoundingClientRect();
      scrollTo({top: scrollY + box.top + box.height / 2 - line, behavior:"instant"});
      return line;
    });
    await page.locator('.article-meta input[value="translation"]').evaluate(el => el.click());
    const fraction = await pair.locator('[data-pair-role="translation"]').evaluate((el, line) => {
      const box = el.getBoundingClientRect();
      return (line - box.top) / box.height;
    }, line);
    assert.ok(Math.abs(fraction - .5) < .05, "same list entry and paragraph fraction: " + fraction);
    ok("Language switching keeps the reader halfway through the fifth list item");
  } finally { await page.close(); }
}

async function verifyFallback(browser, base) {
  const ctx = await browser.newContext({ viewport: {width:390,height:844} });
  try {
    // Exercise the older-engine branch without a personal browser or an old binary.
    await ctx.addInitScript(() => {
      delete HTMLElement.prototype.onbeforematch;
      localStorage.setItem("reading-language:en/zh", "en");
    });
    const page = await ctx.newPage();
    page.on("pageerror", error => report.errors.push(error.message));
    await page.route("**/paper-*.svg", route => route.fulfill({contentType:"image/svg+xml", body:'<svg xmlns="http://www.w3.org/2000/svg" width="48" height="32"/>'}));
    await page.goto(base + "/posts/diagram-reading");
    await page.locator("article picture img").scrollIntoViewIfNeeded();
    await page.waitForFunction(() => document.querySelector("picture img")?.currentSrc.endsWith("/paper-narrow.svg"));
    const table = page.locator('details[data-reading-fold="figure-table"]');
    await page.waitForFunction(() => document.querySelector('details[data-reading-fold="figure-table"]:not([open])'));
    assert.equal(await role(page), "translation", "English preference survives reversed column order");
    assert.equal(await page.locator("details[data-reading-fold=manual-toc]:not([open])").count(), 1);
    await table.locator("summary").click();
    assert.equal(await table.locator("th:visible").innerText(), "English");
    const partial = page.locator("#user-content-glossary");
    assert.deepEqual(await partial.locator("th:visible").allTextContents(), ["中文", "English"]);
    assert.deepEqual(await partial.locator("td:visible").allTextContents(), ["潮汐", ""]);
    assert.equal(await partial.locator("th .paragraph-link").count(), 1);
    const target = page.locator("#user-content-glossary-end");
    await page.getByRole("link", {name:"词表结尾",exact:true}).click();
    assert.equal(await target.evaluate(el => el.getClientRects().length), 1);
    assert.equal(await target.evaluate(el => el.getBoundingClientRect().height), 0);
    assert.equal(new URL(page.url()).hash, "#user-content-glossary-end");
    ok("Incomplete table keeps both native columns, its copy link hydrates inside a cell and its blank anchor stays reachable");
    const inactive = table.locator("td[hidden]").first();
    assert.equal(await inactive.getAttribute("hidden"), "");
    await inactive.evaluate(el => {location.hash = el.querySelector("a").id;});
    await page.waitForFunction(() => document.querySelector("[data-reading-languages]").dataset.readingMode === "both");
    assert.equal(await table.locator("th:visible").count(), 2);
    ok("Capability fallback: kept language preference with reversed columns, manual TOC and figure table disclosures, fragment reveal");
  } finally { await ctx.close(); }
}

async function verifyEditor(browser, fixture) {
  const page = await browser.newPage({viewport:{width:1440,height:980}});
  try {
    await page.goto(fixture.url + "/write", {waitUntil:"networkidle"});
    await page.route("**/api/assets/preview-*", route => route.fulfill({contentType:"image/svg+xml", body:'<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="800"/>'}));
    await page.locator("#article-content").fill("![东岸](/api/assets/preview-east)\n\n![西岸](/api/assets/preview-west)");
    await page.locator(".markdown-flow [data-image-row] img").nth(1).waitFor();
    assert.equal(await page.locator(".markdown-flow img").first().getAttribute("src"), "/api/assets/preview-east");
    await page.locator("#article-token").fill(fixture.token);
    await page.waitForFunction(() => [...document.querySelectorAll(".markdown-flow [data-image-row] img")].filter(img => img.currentSrc.startsWith("blob:") && img.naturalWidth === 1200).length === 2);
    ok("Guest and authenticated previews group loaded CMS originals using their intrinsic dimensions");
    await page.locator("#article-title").fill(title);
    await page.locator("#article-content").fill(source);
    const preview = page.getByRole("region",{name:"文章预览"});
    const cb = page.getByRole("checkbox",{name:"原样显示"});
    await preview.locator(".reading-language").waitFor();
    const titleField = page.locator("#article-title");
    await titleField.fill("另一篇手记");
    await page.waitForFunction(() => document.querySelector(".markdown-flow h1")?.getAttribute("aria-hidden") === null);
    await titleField.fill(title);
    await page.waitForFunction(() => document.querySelector(".markdown-flow h1")?.getAttribute("aria-hidden") === "true");
    for (const enabled of [true,false]) {
      await cb.setChecked(enabled);
      const value = await page.locator("#article-content").inputValue();
      assert.equal(value, enabled ? "<!-- reading: as-is -->\n" + source : source);
      await page.waitForFunction(enabled => {
        const article = document.querySelector('.markdown-flow');
        return article && Boolean(article.querySelector("[data-duplicate-title]")) === !enabled;
      }, enabled);
      assert.equal(await preview.locator(".reading-language").count(), enabled ? 0 : 1);
      assert.equal(await preview.locator("details[data-reading-fold]").count(), enabled ? 0 : 1);
      await verifyHeadingColumns(preview.locator(".markdown-flow"), enabled);
      await cb.scrollIntoViewIfNeeded();
      await page.getByRole("region",{name:"Markdown 正文",exact:true}).screenshot({ path: path.join(output, "write-as-is-" + (enabled ? "on" : "off") + ".png") });
    }
    ok("Actual /write preview inserts and removes the exact marker and restores reader rendering");

    const editor = page.locator("#article-content");
    const slug = "directive-validation";
    await page.locator("#article-slug").fill(slug);
    await page.locator("#article-token").fill(fixture.token);
    await editor.fill("");
    await cb.check();
    const marker = await editor.inputValue();
    const publish = page.locator('form button[type="submit"]');
    await publish.click();
    await page.getByText("发布前请填写 Markdown 正文", {exact:true}).waitFor();
    assert.equal(await editor.getAttribute("aria-invalid"), "true");
    for (const empty of [marker, "<!-- keep -->", marker + "<!-- keep -->"]) {
      await editor.fill(empty);
      await publish.click();
      await page.getByText("发布前请填写 Markdown 正文", {exact:true}).waitFor();
      const rejected = await page.request.post(fixture.apiUrl + "/articles", {
        headers: { Authorization: "Bearer " + fixture.token },
        multipart: { title, slug, published: "true", content: empty, inlineImageManifest: "[]" },
      });
      assert.equal(rejected.status(), 400, await rejected.text());
    }
    await editor.fill(marker);
    assert.ok(!fixture.collections.posts.some(post => post.slug === slug));
    const saved = page.waitForResponse(res => res.url().endsWith("/api/articles") && res.request().method() === "POST");
    await page.getByRole("button", {name:/^保存草稿/}).click();
    assert.equal((await saved).status(), 201);
    await page.getByRole("button", {name:/^更新草稿/}).waitFor();
    const draft = fixture.collections.posts.find(post => post.slug === slug);
    assert.equal(draft.published, false);
    // The browser serializes string fields in multipart/form-data with CRLF.
    assert.equal(draft.content, marker.replaceAll("\n", "\r\n"));
    const content = marker + "我在海边\n看见了潮汐。";
    await editor.fill(content);
    const paragraph = preview.locator(".markdown-flow p").first();
    await paragraph.waitFor();
    const previewId = await paragraph.getAttribute("id");
    const published = page.waitForResponse(res => res.url().endsWith("/api/articles") && res.request().method() === "POST");
    await publish.click();
    assert.ok((await published).ok());
    const post = fixture.collections.posts.find(post => post.id === draft.id);
    assert.equal(post.published, true);
    assert.equal(post.content, content.replaceAll("\n", "\r\n"));
    await page.goto(fixture.url + "/posts/" + slug);
    const publishedParagraph = page.locator("article.markdown-body p").first();
    assert.equal(await publishedParagraph.innerText(), "我在海边看见了潮汐。");
    assert.equal(await publishedParagraph.getAttribute("id"), previewId);
    ok("Marker-only drafts round-trip, both publishing checks require a body, and publication preserves the directive");
  } finally { await page.close(); }
}

(async () => {
  process.env.DIRECTUS_REVALIDATE = "0";
  const fixture = await startFixture({name:"article-reading-modes", production:true, cmsPort:18671,apiPort:18672,webPort:13671});
  try {
    fixture.collections.posts.push({...fixture.collections.posts[0], id:55,slug:"coastal-reading",title,content:source});
    const en = "We left the train at the last station and waited for the next boat. ";
    const zh = "我们在最后一站下了火车，走到码头，等候下一艘进港的小船。";
    fixture.collections.posts.push({...fixture.collections.posts[0], id:57, slug:"paired-sections",
      content:Array.from({length:8}, (_, i) => i + " " + en.repeat(8) + "\n\n" + i + " " + zh.repeat(8)).join("\n\n")});
    fixture.collections.posts.push({...fixture.collections.posts[0], id:58, slug:"paired-list",
      content:"## Notebook\n\n" + Array.from({length:10}, (_, i) =>
        "- " + i + " " + en.repeat(i < 5 ? 3 : 6) + "\n\n  " + i + " " + zh.repeat(i < 5 ? 6 : 3)).join("\n\n")});
    const table = "| 中文 | English |\n|---|---|\n" + Array.from({length:5}, (_,i) => `| <a id="term-${i}">海岸</a> | Coast |`).join("\n");
    fixture.collections.posts.push({...fixture.collections.posts[0], id:56,slug:"diagram-reading",title:"Diagram",
      content:"- [Image](#image)\n- [End](#end)\n\n## Image\n\n![图](/diagram.svg)\n\n" + table + "\n\n## End\n\n" +
        '[词表结尾](#glossary-end)\n\n<table id="glossary"><colgroup><col><col></colgroup><thead><tr><th>中文</th><th>English</th></tr></thead>' +
        '<tbody><tr><td>潮汐</td><td></td></tr></tbody></table>\n\n<p id="glossary-end">&nbsp;</p>\n\n' +
        '<picture><source media="(max-width: 640px)" srcset="/paper-narrow.svg"><img src="/paper-default.svg" alt="Paper"></picture>'});
    for (const engine of [webkit,firefox]) {
      const browser = await engine.launch({headless:true});
      try {
        for (const width of engine === webkit ? [1440,1920,390] : [1440]) await verifyPost(browser, engine.name(), fixture.url, width, engine === webkit);
        await verifyPairedNavigation(browser, fixture.url);
        if (engine === webkit) {
          await verifyFallback(browser, fixture.url);
          await verifyEditor(browser, fixture);
          const ctx = await browser.newContext({javaScriptEnabled:false,viewport:{width:390,height:844}});
          const page = await ctx.newPage();
          await page.goto(fixture.url + urlPath);
          assert.equal(await role(page), null);
          assert.equal(await page.locator("article [data-pair-role][hidden]").count(), 0);
          const tail = page.locator("[data-code-tail]");
          assert.equal(await tail.isVisible(), true, await tail.evaluate(el => {
            const ancestors = [];
            for (let parent = el; parent; parent = parent.parentElement) ancestors.push([parent.tagName,parent.id,parent.hidden,getComputedStyle(parent).display,getComputedStyle(parent).visibility]);
            return JSON.stringify(ancestors);
          }));
          // The server sends a long article in many pieces. The page must hold them as one,
          // or the later ones lie hidden behind it until a script puts them in place.
          const html = await (await fetch(fixture.url + urlPath)).text();
          assert.ok(html.indexOf("data-code-tail") > 0 && html.indexOf("data-code-tail") < html.indexOf("</article>"), "the whole article arrives in place");
          ok("No-JS mobile renders both languages and the full source code");
          await ctx.close();
        }
      } finally { await browser.close(); }
    }
    assert.deepEqual(report.errors, []);
  } finally { await fixture.close(); }
})().catch(err => { report.errors.push(err.stack); console.error(err); process.exitCode = 1; })
  .finally(() => {fs.mkdirSync(output,{recursive:true});fs.writeFileSync(path.join(output,"report.json"),JSON.stringify(report,null,2));});
