const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs/promises");
const sharp = require("sharp");
const { webkit, firefox } = require("playwright");
const { startFixture } = require("./helpers/create-menu-fixture.cjs");

// Samples what a visitor sees on every animation frame, optionally clicking at set times.
const RECORDER = () => {
  const q = selector => document.querySelector(selector);
  const box = el => { if (!el) return null; const r = el.getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height }; };
  const alpha = el => el ? Number(getComputedStyle(el).opacity) : null;
  window.__sample = () => {
    const layer = q('[class*="artwork"]');
    return {
      t: performance.now(), mode: document.documentElement.dataset.portfolio || "", dialog: !!q("dialog[open]"),
      scrollY, height: innerHeight, busy: q('button[aria-label="展示作品"]')?.getAttribute("aria-busy") === "true",
      floating: box(q('button[aria-label="返回个人首页"]')), trigger: box(q('button[aria-label="展示作品"]')),
      hub: box(q(".profile-hub")), coll: box(q(".orbit-collection")), film: box(q(".home-contact-slot")),
      filmScroll: q(".contact-strip")?.scrollLeft ?? 0,
      // The film strip's own playback clock, read without seeking. Chromium starts
      // animations a frame or two after they are created, all tracks alike.
      filmClock: (() => { const a = q(".home-contact-slot")?.getAnimations()[0]; return a && a.startTime != null ? document.timeline.currentTime - a.startTime : null; })(),
      layer: alpha(layer), images: window.__works(),
      glide: q("dialog")?.dataset.glide || "", docked: !!q("dialog[data-docked]"),
      caption: (c => c && { alpha: alpha(c), text: c.textContent })(q("[data-portfolio-caption]")),
    };
  };
  // Each work on screen is a slide: the work, its blurred fill, and how it fits.
  window.__works = () => [...document.querySelectorAll('[class*="artwork"] > [data-slide]')].map(slide => ({
    src: slide.querySelector("[data-work]").src, alpha: alpha(slide), fit: slide.dataset.fit,
  }));
  window.__record = (ms, actions = [], from = "start") => new Promise(resolve => {
    const frames = [], todo = actions.map(action => ({ ...action })), t0 = document.timeline.currentTime;
    let since = null;
    // Time each sample by its frame (the animation timeline), not by when the callback ran.
    (function tick(frame = document.timeline.currentTime) {
      const s = window.__sample();
      s.t = frame;
      s.rel = s.t - t0;
      if (since == null && s.mode) since = s.t;
      s.since = since == null ? null : s.t - since;
      frames.push(s);
      for (const action of todo) {
        if (action.done || ((action.from === "mode" ? s.since : s.rel) ?? -1) < action.at) continue;
        action.done = true;
        s.action = action.do;
        q(action.do === "open" ? 'button[aria-label="展示作品"]' : 'button[aria-label="返回个人首页"]').click();
      }
      // A cold entry may spend part of the recording waiting for the first
      // image. Measure that animation from its first frame, bounded by the load timeout.
      const elapsed = from === "mode" ? s.since ?? 0 : s.rel;
      if (elapsed < ms && s.rel < 10000) requestAnimationFrame(tick); else resolve(frames);
    })();
  });
};

const center = b => [b.x + b.w / 2, b.y + b.h / 2];
const distance = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const shown = frames => frames.filter(f => f.floating && f.floating.w > 0);

async function main() {
  const fixture = await startFixture({ name: "home-portfolio", cmsPort: 18231, apiPort: 18232, webPort: 13231 });
  const results = [];
  try {
    const album = fixture.collections.albums[0];
    fixture.collections.albums.push({ ...album, id: 2, slug: "other", title: "未选相簿" }, { ...album, id: 3, published: false });
    for (const [i, color] of ["#f0dabc", "#183d55", "#579687", "#aaaaaa", "#111111", "#feaeee"].entries()) {
      const bytes = await sharp({ create: { width: 600, height: 400, channels: 3, background: color } })
        .composite([{ input: await sharp({ create: { width: 50, height: 90, channels: 3, background: "#a7744d" } }).png().toBuffer(), top: 100, left: 470 }])
        .png().toBuffer();
      const form = new FormData();
      form.append("file", new Blob([bytes], { type: "image/png" }), "still.png");
      const { data } = await (await fetch(fixture.cmsUrl + "/files", { method: "POST", body: form })).json();
      fixture.collections.album_photos.push({ id: i + 1, album_id: i === 4 ? 2 : i === 5 ? 3 : 1, sdr_image: data.id, published: i !== 3, caption: "作品 " + (i + 1) });
    }
    const photoFile = id => fixture.collections.album_photos.find(photo => photo.id === id).sdr_image;
    const settings = fixture.collections.site_settings[0];
    assert.equal((await fetch(fixture.apiUrl + "/home-portfolio/settings")).status, 401);

    const endpoint = fixture.apiUrl + "/albums/1/home-portfolio";
    const headers = { "X-Upload-Token": fixture.token, "Content-Type": "application/json" };
    const put = (albumId, photoIds) => fetch(fixture.apiUrl + "/albums/" + albumId + "/home-portfolio", {
      method: "PUT", headers, body: JSON.stringify({ photoIds }),
    });
    const feed = async () => (await fetch(fixture.apiUrl + "/home-portfolio")).json();
    const ids = async () => (await feed()).frames.map(frame => frame.id);
    assert.equal((await fetch(endpoint)).status, 401);
    // Use an existing whole-album configuration, with non-default timing and focus.
    const legacy = { albumIds: [1], minSeconds: 1, maxSeconds: 1, focus: { 1: [100, 50] } };
    const setLegacy = () => fetch(fixture.apiUrl + "/home-portfolio/settings", { method: "PATCH", headers, body: JSON.stringify(legacy) });
    assert.equal((await setLegacy()).status, 200);
    for (const engine of [firefox, webkit]) {
      const name = engine.name();
      const browser = await engine.launch({ headless: true });
      const page = await browser.newPage({ viewport: { width: 1280, height: 880 } });
      await page.addInitScript(RECORDER);
      const errors = [];
      let currentStep = "";
      page.on("pageerror", error => errors.push(currentStep + ": " + error.message));
      const open = page.getByRole("button", { name: "展示作品", exact: true });
      const close = page.getByRole("button", { name: "返回个人首页", exact: true });
      const waitMode = mode => page.waitForFunction(mode => (document.documentElement.dataset.portfolio || "") === mode, mode, { timeout: 15000 });
      const notice = () => page.evaluate(() => [...document.querySelectorAll('span[role="status"]')].map(el => el.textContent).join("|"));
      const step = async (label, run) => {
        currentStep = label;
        try { await run(); } catch (error) { error.message = `${name} · ${label}: ${error.message}`; throw error; }
      };
      try {
        await step("empty selection", async () => {
          const saved = settings.home_portfolio;
          settings.home_portfolio = null;
          await page.setViewportSize({ width: 390, height: 560 });
          await page.goto(fixture.url, { waitUntil: "networkidle" });
          await page.waitForTimeout(1500);
          assert.ok(!(await notice()).includes("点头像看作品"), "no invitation without selected works");
          const nativeScroll = async () => {
            assert.equal(await open.getAttribute("aria-keyshortcuts"), null);
            assert.ok(await page.evaluate(() => document.scrollingElement.scrollHeight > innerHeight));
            await page.evaluate(() => scrollTo({ top: 0, behavior: "instant" }));
            await page.mouse.move(4, 320);
            await page.mouse.wheel(0, 120);
            await page.waitForFunction(() => scrollY > 0);
            await page.evaluate(() => scrollTo({ top: 0, behavior: "instant" }));
            // WebKit needs the key held through the first native scroll frame.
            await page.keyboard.down("ArrowDown");
            await page.waitForFunction(() => scrollY > 0);
            await page.keyboard.up("ArrowDown");
            assert.equal(await open.getAttribute("aria-expanded"), "false");
          };
          await nativeScroll();
          await open.click();
          await page.getByText("暂无可展示的作品").waitFor();
          settings.home_portfolio = saved;
          // A returning visitor still needs the availability check, even after seeing the hint.
          await page.evaluate(() => sessionStorage.setItem("home-portfolio-hint", "1"));
          await page.mouse.move(4, 320);
          await page.route("**/api/home-portfolio", route => route.fulfill({ status: 503, json: {} }));
          await page.reload({ waitUntil: "networkidle" });
          await nativeScroll();
          await page.unroute("**/api/home-portfolio");
          await page.evaluate(() => dispatchEvent(new Event("online")));
          await page.waitForFunction(() => document.querySelector('button[aria-label="展示作品"]').getAttribute("aria-keyshortcuts") === "ArrowDown");
          await page.evaluate(() => sessionStorage.removeItem("home-portfolio-hint"));
          await page.setViewportSize({ width: 1280, height: 880 });
        });

        await step("appearance settings retain their arrow keys and wheel scrolling", async () => {
          await page.setViewportSize({ width: 1080, height: 520 });
          await page.getByRole("button", { name: "外观设置", exact: true }).click();
          const panel = page.getByRole("dialog", { name: "外观设置" });
          await panel.getByRole("radio", { name: "液体流动" }).click();
          const speed = panel.getByRole("slider", { name: "流动速度" });
          const before = Number(await speed.inputValue());
          await speed.press("ArrowDown");
          assert.ok(Number(await speed.inputValue()) < before);
          await speed.press("ArrowUp");
          await panel.hover();
          const top = await panel.evaluate(el => el.scrollTop);
          await page.mouse.wheel(0, 170);
          await page.waitForFunction(top => document.querySelector(".bg-control-panel").scrollTop > top, top);
          assert.equal(await open.getAttribute("aria-expanded"), "false");
          await panel.getByRole("button", { name: "关闭外观设置" }).click();
          await page.setViewportSize({ width: 1280, height: 880 });
        });

        await step("album author picks save themselves", async () => {
          await page.goto(fixture.url + "/albums/fixture-album", { waitUntil: "networkidle" });
          assert.equal(await page.getByRole("checkbox", { name: /^首页展示 / }).count(), 0, "visitors see no picking controls");
          await page.keyboard.press("Control+Alt+Shift+L");
          await page.getByLabel("上传令牌", { exact: true }).fill(fixture.token);
          await page.getByRole("button", { name: "登录", exact: true }).click();
          await page.getByRole("dialog", { name: "作者登录" }).waitFor({ state: "hidden" });
          if (engine === webkit) {
            await page.getByRole("button", { name: "管理", exact: true }).click();
          } else {
            await page.setViewportSize({ width: 390, height: 750 });
            await page.goto(fixture.url + "/albums/fixture-album?manage", { waitUntil: "networkidle" });
          }
          await page.getByRole("region", { name: "相簿管理", exact: true }).waitFor();
          const box = id => page.getByRole("checkbox", { name: `首页展示 作品 ${id}`, exact: true });
          const whole = page.getByRole("checkbox", { name: "整本展示，以后新公开的照片也自动加入", exact: true });
          // Each pick is one request after a short pause; wait for its answer.
          const saved = async action => {
            const response = page.waitForResponse(r => r.url().endsWith("/api/albums/1/home-portfolio") && r.request().method() === "PUT");
            await action();
            return (await response).status();
          };
          await box(1).waitFor();
          assert.equal(await box(1).isChecked(), true);
          assert.equal(await box(3).isChecked(), true);
          assert.equal(await whole.isChecked(), true);
          assert.equal(await box(4).isDisabled(), true, "a draft photo cannot be picked");
          assert.equal(await saved(() => box(2).uncheck()), 200);
          assert.deepEqual(await ids(), [1, 3]);
          assert.equal(await whole.isChecked(), false, "unticking one photo keeps the rest as a fixed list");
          assert.equal(await saved(() => page.getByRole("button", { name: "撤销", exact: true }).click()), 200);
          assert.deepEqual(await ids(), [1, 2, 3], "undo restores the whole album");
          assert.equal(await whole.isChecked(), true);
          await page.screenshot({ path: path.join(fixture.output, name + "-album-picks.png") });

          const saveUrl = "**/api/albums/1/home-portfolio";
          await page.route(saveUrl, route => route.fulfill({ status: 503, json: { error: "选片保存失败" } }), { times: 1 });
          assert.equal(await saved(() => box(2).uncheck()), 503);
          await page.getByRole("alert").filter({ hasText: "更新首页展示失败：选片保存失败" }).waitFor();
          assert.equal(await box(2).isChecked(), true, "a rejected pick is rolled back on the page");
          assert.deepEqual(await ids(), [1, 2, 3]);
          assert.equal(await saved(() => page.getByRole("button", { name: "重试", exact: true }).click()), 200);
          assert.deepEqual(await ids(), [1, 3]);
          await page.locator('[data-photo-tile="2"]').waitFor();
          fixture.collections.album_photos.find(photo => photo.id === 4).published = true;
          assert.deepEqual(await ids(), [1, 3], "publishing a photo does not select it in a curated album");
          fixture.collections.album_photos.find(photo => photo.id === 4).published = false;
          assert.equal((await setLegacy()).status, 200);
          assert.deepEqual(await ids(), [1, 3], "a settings write preserves the saved picks");
          const withDraft = await put(1, [1, 3, 4]);
          assert.equal(withDraft.status, 200);
          assert.deepEqual((await withDraft.json()).photoIds, [1, 3, 4], "author picks can retain a draft");
          assert.deepEqual(await ids(), [1, 3], "visitors only see the published picks");
          assert.equal((await put(1, [5])).status, 400, "a photo in another album cannot be selected");
          assert.deepEqual(await ids(), [1, 3]);
          assert.equal(await box(2).isChecked(), false);
          assert.equal(await saved(() => page.getByRole("button", { name: "全部移出首页", exact: true }).click()), 200);
          assert.deepEqual(await ids(), []);
          assert.equal(await box(1).isChecked(), false);
          assert.equal(await saved(() => whole.check()), 200);
          assert.deepEqual(await ids(), [1, 2, 3]);
          fixture.collections.album_photos.find(photo => photo.id === 4).published = true;
          assert.deepEqual(await ids(), [1, 2, 3, 4], "whole albums include newly published photos");
          fixture.collections.album_photos.find(photo => photo.id === 4).published = false;
          assert.equal((await feed()).minSeconds, 1);
          assert.deepEqual((await feed()).frames[0].point, [100, 50]);
          await page.getByRole("button", { name: "完成", exact: true }).click();
          await page.getByRole("region", { name: "相簿管理", exact: true }).waitFor({ state: "detached" });
          await page.waitForURL(url => !url.search, { timeout: 5000 }); // finishing leaves ?manage
          await page.setViewportSize({ width: 1280, height: 880 });
        });
        const config = structuredClone(settings.home_portfolio);

        await step("invitation", async () => {
          await page.goto(fixture.url, { waitUntil: "networkidle" });
          await page.waitForFunction(() => [...document.querySelectorAll('span[role="status"]')].some(el => el.textContent === "点头像看作品"), null, { timeout: 5000 });
        });

        await step("finish author setup", async () => {
          const menu = page.locator(".author-menu");
          const trigger = page.getByRole("button", { name: "工具", exact: true });
          await trigger.click();
          assert.equal(await menu.getByText(/^首页(作品)?展示$/).count(), 0);
          // Playback is a visitor flow. Signing out stops author task polling across reloads
          // while the remembered device still exposes the real tool menu for keyboard checks.
          await menu.getByRole("button", { name: "退出", exact: true }).click();
          await menu.getByRole("button", { name: "作者登录", exact: true }).waitFor();
          await trigger.click();
        });

        let start, film0, filmScroll0;
        await step("pointer entry geometry", async () => {
          await page.evaluate(() => document.querySelector(".contact-strip")?.scrollBy({ left: -60, behavior: "instant" }));
          start = await open.boundingBox();
          const before = await page.evaluate(() => window.__sample());
          film0 = before.film; filmScroll0 = before.filmScroll;
          const c0 = center(before.coll);
          const C = [start.x + start.width / 2, start.y + start.height / 2];
          const recording = page.evaluate(() => window.__record(1600, [], "mode"));
          await open.click();
          const frames = (await recording).filter(f => f.mode);
          assert.equal(frames.at(-1).mode, "showing");
          assert.equal(frames.at(-1).layer, 1);
          for (const f of shown(frames)) {
            if (f.mode === "entering") assert.ok(Math.abs(f.floating.x - start.x) <= 1.1 && Math.abs(f.floating.y - start.y) <= 1.1 && Math.abs(f.floating.w - start.width) <= 1.1,
              "avatar stays put during the entry " + JSON.stringify([f.since, f.floating, start]));
            assert.ok(Math.abs(f.film.x - film0.x) <= 1 && Math.abs(f.film.w - film0.w) <= 1 && Math.abs(f.film.h - film0.h) <= 1 && f.filmScroll === filmScroll0,
              "film strip keeps size and horizontal offset " + JSON.stringify([f.since, f.film, f.filmScroll, film0, filmScroll0]));
          }
          const out = frames.find(f => f.filmClock >= 250);
          assert.ok(out.film.y >= out.height, "film strip has left by 250 ms " + JSON.stringify([out.filmClock, out.film.y, out.height]));
          let previous = distance(c0, C);
          for (const f of frames.filter(f => f.coll.w > 2)) {
            const d = distance(center(f.coll), C);
            assert.ok(d <= previous + .5, "components travel straight into the avatar");
            assert.ok(Math.abs(f.coll.w / f.coll.h - before.coll.w / before.coll.h) <= .01 * before.coll.w / before.coll.h, "proportional scaling");
            previous = d;
          }
          // Then the glass glides to the lower-left corner, clear of the work's subject.
          const docking = frames.filter(f => f.glide === "dock");
          assert.ok(docking.length >= 3, "the glass glides to its dock " + docking.length);
          for (let k = 1; k < docking.length; k++) assert.ok(docking[k].floating.w <= docking[k - 1].floating.w + .5, "the glass shrinks steadily");
          const last = frames.at(-1);
          assert.ok(last.docked && Math.abs(last.floating.x - 24) <= 1 && Math.abs(last.floating.y + last.floating.h - (last.height - 24)) <= 1
            && Math.abs(last.floating.w - 56) <= 1, "docked in the lower-left corner " + JSON.stringify(last.floating));
          assert.ok(last.caption.alpha > .95 && last.caption.text.includes("验收相簿"), "the caption names the album " + JSON.stringify(last.caption));
          const ring = await close.evaluate(el => [getComputedStyle(el).outlineStyle, getComputedStyle(el).boxShadow]);
          assert.deepEqual(ring, ["none", "none"], "a pointer entry draws no keyboard ring around the glass");
        });

        const frameImages = () => page.evaluate(() => window.__works().map(work => work.src));
        await step("two shuffled rounds", async () => {
          const seen = [];
          for (let j = 0; j < 6; j++) {
            await page.waitForFunction(previous => {
              const images = window.__works();
              return images.length === 1 && images[0].src !== previous;
            }, seen.at(-1) ?? "", { timeout: 15000 });
            seen.push((await frameImages())[0]);
          }
          assert.equal(new Set(seen.slice(0, 3)).size, 3);
          assert.equal(new Set(seen.slice(3)).size, 3);
          assert.notEqual(seen[2], seen[3]);
          await page.screenshot({ path: path.join(fixture.output, name + "-works.png") });
          assert.equal((await page.evaluate(() => window.__works()))[0].fit, "fill", "a work close to the window's shape fills it");
          await page.waitForFunction(() => !document.querySelector("[data-portfolio-caption]").hasAttribute("data-changing"));
          const now = (await frameImages())[0];
          const work = fixture.collections.album_photos.find(photo => now.includes(photo.sdr_image));
          assert.ok((await page.locator("[data-portfolio-caption]").textContent()).includes(work.caption), "the caption follows the work on screen");
          const bar = () => page.evaluate(() => new DOMMatrix(getComputedStyle(document.querySelector("[data-countdown] > span")).transform).a);
          const early = await bar(); await page.waitForTimeout(300);
          assert.ok(await bar() > early, "the countdown runs with the dwell");
        });

        let incoming;
        await step("exit during a dissolve and return geometry", async () => {
          await page.waitForFunction(() => {
            const images = window.__works();
            const alpha = images.length === 2 && images[1].alpha;
            return alpha > .15 && alpha < .6;
          }, null, { timeout: 15000 });
          // A real pointer click: the restored avatar must not draw the keyboard ring.
          const recording = page.evaluate(() => window.__record(1300));
          await close.click();
          const frames = await recording;
          await waitMode("");
          const leaving = frames.filter(f => f.mode === "returning" && f.images.length === 2);
          incoming = leaving[0].images[1].src;
          const mix = leaving.map(f => f.images[1].alpha);
          assert.ok(Math.max(...mix) - Math.min(...mix) <= .01, "the dissolve holds its mix while the works fade " + JSON.stringify(mix));
          // The glass first glides back onto the avatar, then stays put while the home page unfolds.
          const undock = frames.filter(f => f.glide === "undock");
          assert.ok(undock.length >= 3, "the glass glides back before the home page unfolds");
          const C = [start.x + start.width / 2, start.y + start.height / 2];
          for (let k = 1; k < undock.length; k++) assert.ok(distance(center(undock[k].floating), C) <= distance(center(undock[k - 1].floating), C) + .5, "straight back to the avatar");
          for (const f of shown(frames).filter(f => f.mode === "returning" && !f.glide)) {
            assert.ok(Math.abs(f.floating.x - start.x) <= 1.1 && Math.abs(f.floating.y - start.y) <= 1.1, "avatar stays put while the home page unfolds");
          }
          const ys = frames.filter(f => f.mode).map(f => f.film.y);
          const low = Math.min(...ys), at = ys.indexOf(low);
          assert.ok(film0.y - low >= 4 && film0.y - low <= 6.5, "film strip overshoots once by up to 6 px " + (film0.y - low));
          for (let k = at + 1; k < ys.length; k++) assert.ok(ys[k] >= ys[k - 1] - .2, "film strip settles without a second bounce");
          for (let k = 1; k < at; k++) assert.ok(ys[k] <= ys[k - 1] + .2, "film strip rises in one motion");
          const restored = await page.evaluate(() => window.__sample());
          assert.ok(Math.abs(restored.film.y - film0.y) <= 1 && restored.filmScroll === filmScroll0, "film strip lands where it was");
          for (const key of ["x", "y", "width", "height"]) assert.ok(Math.abs((await open.boundingBox())[key] - start[key]) <= 1);
          const ring = await open.evaluate(el => getComputedStyle(el).outlineStyle);
          assert.equal(ring, "none", "a pointer return draws no keyboard ring on the avatar");
        });

        await step("re-entry starts on the prepared work", async () => {
          const frames = await page.evaluate(() => window.__record(900, [{ at: 0, do: "open" }]));
          await waitMode("showing");
          assert.ok(!frames.some(f => f.busy), "no loading arc when the next work was prepared");
          const entering = frames.find(f => f.mode === "entering");
          assert.ok(entering && entering.rel < 300, "entry starts at once");
          assert.equal(entering.images[0]?.src, incoming, "the interrupted dissolve's work opens the next viewing");
          await close.click();
          await waitMode("");
        });

        await step("second click halfway through entry", async () => {
          await open.hover(); await page.waitForTimeout(300);
          const frames = await page.evaluate(() => window.__record(1500, [{ at: 0, do: "open" }, { from: "mode", at: 300, do: "close" }]));
          await waitMode("");
          const turn = frames.findIndex(f => f.action === "close");
          const live = frames.filter(f => f.mode);
          const speeds = frames.slice(1).map((f, k) => f.mode && frames[k].mode ? distance(center(f.coll), center(frames[k].coll)) / (f.t - frames[k].t) : 0);
          const before = Math.max(...speeds.slice(0, turn));
          const after = Math.max(...speeds.slice(turn));
          assert.ok(after <= before * 1.5 + .05, "reversal continues from the displayed frame " + JSON.stringify([before, after]));
          const elapsed = frames[turn].since;
          const end = frames.find((f, k) => k > turn && !f.mode);
          const took = end.t - frames[turn].t;
          assert.ok(took >= elapsed * .6 && took <= elapsed * 1.6 + 120, "reversal takes about as long as the entry had run " + JSON.stringify([elapsed, took]));
          assert.ok(live.every(f => f.dialog), "the glass avatar is clickable throughout");
        });

        await step("click during return", async () => {
          await open.click(); await waitMode("showing");
          await page.waitForSelector("dialog[data-docked]");
          // The second click lands about 300 ms into the unfolding, after the 260 ms glide back.
          const frames = await page.evaluate(() => window.__record(1700, [{ at: 0, do: "close" }, { at: 560, do: "close" }]));
          await waitMode("showing");
          await page.waitForSelector("dialog[data-docked]");
          const turn = frames.findIndex(f => f.action === "close" && f.rel >= 560);
          const speeds = frames.slice(1).map((f, k) => distance(center(f.coll), center(frames[k].coll)) / (f.t - frames[k].t));
          assert.ok(Math.max(...speeds.slice(turn)) <= Math.max(...speeds.slice(0, turn)) * 1.5 + .05, "return reversal is continuous");
          const before = await frameImages();
          await page.waitForFunction(before => {
            const images = window.__works().map(work => work.src);
            return images.length === 1 && images[0] !== before;
          }, before[0], { timeout: 8000 });
          await close.click(); await waitMode("");
        });

        await step("rapid clicks", async () => {
          await page.evaluate(() => document.querySelector('button[aria-label="展示作品"]').click());
          await page.waitForFunction(() => document.documentElement.dataset.portfolio === "entering");
          for (let i = 0; i < 4; i++) {
            await page.waitForTimeout(60);
            await page.evaluate(() => document.querySelector('button[aria-label="返回个人首页"]').click());
          }
          await waitMode("showing");
          await close.click(); await waitMode("");
        });

        await step("keyboard: Enter, Tab containment, repeated Escape", async () => {
          await open.focus();
          await page.keyboard.press("Enter");
          await waitMode("showing");
          assert.equal(await close.evaluate(el => document.activeElement === el && getComputedStyle(el).outlineStyle), "solid");
          for (const key of ["Tab", "Shift+Tab", "Tab"]) {
            await page.keyboard.press(key);
            assert.equal(await close.evaluate(el => document.activeElement === el), true, key + " keeps focus on the glass avatar");
          }
          const recording = page.evaluate(() => window.__record(1000));
          await page.keyboard.press("Escape");
          await page.waitForTimeout(120);
          await page.keyboard.press("Escape");
          const frames = await recording;
          await waitMode("");
          for (const f of frames.filter(f => f.mode === "returning")) {
            assert.ok(f.dialog && f.floating.w > 0, "a second Escape leaves the glass avatar in place " + JSON.stringify([f.rel, f.dialog, f.floating]));
          }
          assert.equal(await open.evaluate(el => document.activeElement === el && getComputedStyle(el).outlineStyle), "solid");
          await page.keyboard.down("Enter");
          await page.waitForTimeout(400);
          for (let i = 0; i < 3; i++) { await page.keyboard.down("Enter"); await page.waitForTimeout(120); }
          await page.keyboard.up("Enter");
          await waitMode("showing");
          await page.waitForTimeout(400);
          assert.equal(await page.evaluate(() => document.documentElement.dataset.portfolio), "showing", "held Enter toggles once");
          await page.keyboard.press("Escape");
          await waitMode("");
        });

        await step("works withdrawn while showing", async () => {
          await open.click(); await waitMode("showing");
          const before = new Set(await frameImages());
          fixture.collections.albums[0].published = false;
          try {
            const seen = new Set();
            const deadline = Date.now() + 8000;
            while (Date.now() < deadline && (await page.evaluate(() => document.documentElement.dataset.portfolio || "")) !== "") {
              for (const src of await frameImages()) seen.add(src);
              await page.waitForTimeout(100);
            }
            await waitMode("");
            for (const src of seen) assert.ok(before.has(src), "no withdrawn work appears after unpublishing");
          } finally { fixture.collections.albums[0].published = true; }
        });

        await step("album deselected while showing", async () => {
          await open.click(); await waitMode("showing");
          const before = new Set(await frameImages());
          assert.equal((await put(2, null)).status, 200);
          assert.equal((await put(1, [])).status, 200);
          try {
            const other = photoFile(5);
            await page.waitForFunction(id => {
              const images = window.__works();
              return images.length === 1 && images[0].src.includes(id);
            }, other, { timeout: 10000 });
            await page.waitForTimeout(1500);
            for (const src of await frameImages()) assert.ok(src.includes(other) || before.has(src));
          } finally { settings.home_portfolio = config; }
          await close.click(); await waitMode("");
        });

        await step("withdrawing a single static work closes the show", async () => {
          try {
            assert.equal((await put(1, [1])).status, 200);
            await page.evaluate(() => dispatchEvent(new Event("home-portfolio-saved")));
            await open.click(); await waitMode("showing");
            const shown = await frameImages();
            assert.equal(shown.length, 1);
            assert.ok(shown[0].includes(photoFile(1)));
            assert.equal(await page.locator("[data-countdown]").isHidden(), true);
            assert.equal((await put(1, [])).status, 200);
            await waitMode("");
          } finally { settings.home_portfolio = config; }
        });

        await step("network failure recovers", async () => {
          await open.click(); await waitMode("showing");
          const first = await frameImages();
          let failedReads = 0;
          await page.route("**/api/home-portfolio", route => {
            failedReads++;
            return route.fulfill({ status: 503, json: { error: "temporary outage" } });
          });
          // Assets remain available here: even a decoded successor needs a fresh selection.
          await page.waitForTimeout(3000);
          assert.ok(failedReads > 0);
          assert.deepEqual(await frameImages(), first);
          await page.route("**/api/assets/**", route => route.abort());
          await page.waitForTimeout(3500);
          const stuck = await frameImages();
          await page.unrouteAll({ behavior: "ignoreErrors" });
          await page.waitForFunction(stuck => {
            const images = window.__works().map(work => work.src);
            return images.length === 1 && images[0] !== stuck.at(-1);
          }, stuck, { timeout: 10000 });
          await close.click(); await waitMode("");
        });

        await step("directional keys take priority over the calendar and menu", async () => {
          async function enterFrom(control) {
            await control.focus();
            // A bubbling shortcut could still open the works after the widget moved focus.
            // Observe the first focus transfer, before the native dialog takes over.
            const transfer = await control.evaluateHandle(el => {
              const result = { movedWithinWidget: false };
              el.addEventListener("blur", event => {
                result.movedWithinWidget = Boolean(event.relatedTarget?.closest("[data-day], .action-menu-item"));
              }, { once: true });
              return result;
            });
            await page.keyboard.down("ArrowDown");
            await page.keyboard.down("ArrowDown");
            await waitMode("showing");
            assert.equal((await transfer.jsonValue()).movedWithinWidget, false);
            await transfer.dispose();
            await page.keyboard.up("ArrowDown");
            await page.keyboard.press("ArrowUp");
            await waitMode("");
          }
          const day = page.locator('button[data-day="14"]');
          await day.press("ArrowUp");
          assert.equal(await page.locator('button[data-day="13"]').evaluate(el => document.activeElement === el), true,
            "the calendar still handles ArrowUp on the homepage");
          await enterFrom(day);
          await page.getByRole("button", { name: "工具", exact: true }).click();
          await enterFrom(page.locator(".author-menu .action-menu-item").first());
        });

        await step("vertical trackpad gestures and inertia", async () => {
          const wheel = (target, deltas) => target.evaluate((el, samples) => samples.map(([deltaX, deltaY, ctrlKey = false]) => {
            const event = new WheelEvent("wheel", { deltaX, deltaY, ctrlKey, bubbles: true, cancelable: true });
            return el.dispatchEvent(event);
          }), deltas);
          const strip = page.locator(".contact-strip");
          assert.deepEqual(await wheel(strip, [[0, 8, true]]), [true], "pinch zoom stays native");
          assert.deepEqual(await wheel(strip, [[14, 2], [0, 1]]), [true, true], "horizontal scrolling and its tail stay native");
          await page.waitForTimeout(250); // Lift the fingers before starting a new vertical gesture.
          assert.deepEqual(await wheel(strip, [[1, 4], [0, 3], [0, -1]]), [false, false, false]);
          await waitMode("showing");
          assert.deepEqual(await wheel(close, [[0, -5], [0, -3], [0, 1]]), [false, false, false]);
          await waitMode("");
        });

        await step("scroll lock", async () => {
          await page.setViewportSize({ width: 390, height: 560 });
          await page.goto(fixture.url, { waitUntil: "networkidle" });
          await page.evaluate(() => scrollTo({ top: 0, behavior: "instant" }));
          await page.mouse.move(200, 400); await page.mouse.wheel(0, 120); await waitMode("showing");
          await page.mouse.move(200, 400); await page.mouse.wheel(0, 300); await page.waitForTimeout(400);
          assert.equal(await page.evaluate(() => scrollY), 0, "the page does not scroll under the works");
          const cover = await page.evaluate(() => { const r = document.querySelector('[class*="artwork"]').getBoundingClientRect(); return [r.left, r.top, r.right - innerWidth, r.bottom - innerHeight]; });
          assert.ok(cover[0] <= 0 && cover[1] <= 0 && cover[2] >= 0 && cover[3] >= 0, "the works cover the whole viewport");
          // Filling a phone with a 3:2 work would hide two thirds of it: show it whole over its blurred fill.
          const whole = () => page.evaluate(() => {
            const slide = document.querySelector('[class*="artwork"] > [data-slide]');
            const [fill, work] = [slide.querySelector("[data-fill]"), slide.querySelector("[data-work]")];
            return { fit: slide.dataset.fit, objectFit: getComputedStyle(work).objectFit, fill: getComputedStyle(fill).display,
              overflow: work.getBoundingClientRect().bottom - innerHeight };
          });
          const phone = await whole();
          assert.deepEqual([phone.fit, phone.objectFit, phone.fill], ["whole", "contain", "block"]);
          assert.ok(phone.overflow <= 1, "the whole work stays inside the visible area");
          await page.screenshot({ path: path.join(fixture.output, name + "-whole.png") });
          await page.setViewportSize({ width: 840, height: 560 });
          await page.waitForFunction(() => window.__works()[0]?.fit === "fill");
          assert.deepEqual(Object.values(await whole()).slice(0, 3), ["fill", "cover", "none"], "a window of the work's shape fills again");
          await page.setViewportSize({ width: 390, height: 560 });
          await page.waitForFunction(() => window.__works()[0]?.fit === "whole");
          await close.click(); await waitMode("");
          const offset = await page.evaluate(() => {
            scrollTo({ top: (document.scrollingElement.scrollHeight - innerHeight) / 2, behavior: "instant" });
            return scrollY;
          });
          assert.ok(offset > 0, "the short homepage has more than one screen");
          await page.mouse.move(200, 400); await page.mouse.wheel(0, 120); await waitMode("showing");
          await page.mouse.wheel(0, -120); await waitMode("");
          assert.equal(await page.evaluate(() => scrollY), offset, "wheel navigation restores the entry position");
          const bottom = await page.evaluate(() => {
            scrollTo({ top: document.scrollingElement.scrollHeight, behavior: "instant" });
            return scrollY;
          });
          assert.ok(bottom > offset);
          await page.keyboard.press("ArrowDown"); await waitMode("showing");
          await page.keyboard.down("ArrowUp"); await waitMode("");
          await page.keyboard.down("ArrowUp"); await page.keyboard.up("ArrowUp");
          await page.waitForTimeout(250);
          assert.equal(await page.evaluate(() => scrollY), bottom, "a held return key does not scroll the restored page");
          // Use a real wheel to check the scroll lock was released in both engines.
          await page.mouse.move(4, 320); await page.mouse.wheel(0, -120);
          await page.waitForFunction(bottom => scrollY < bottom, bottom);
        });

        await step("scrolled phone and rotation", async () => {
          for (const [portrait, landscape, rotateBack] of [[[390, 760], [760, 390], false], [[390, 750], [750, 390], true]]) {
            await page.setViewportSize({ width: portrait[0], height: portrait[1] });
            await page.goto(fixture.url, { waitUntil: "networkidle" });
            await page.evaluate(() => scrollTo({ top: 120, behavior: "instant" }));
            const scroll = await page.evaluate(() => scrollY);
            await open.click(); await waitMode("showing");
            await page.waitForSelector("dialog[data-docked]");
            await page.setViewportSize({ width: landscape[0], height: landscape[1] });
            await page.waitForTimeout(700);
            const glass = await close.boundingBox();
            const gap = landscape[0] <= 640 ? 16 : 24;
            assert.ok(Math.abs(glass.x - gap) <= 1.1 && Math.abs(glass.y + glass.height - (landscape[1] - gap)) <= 1.1 && Math.abs(glass.width - 56) <= 1,
              "the glass stays docked after rotation " + JSON.stringify(glass));
            if (rotateBack) {
              await page.setViewportSize({ width: portrait[0], height: portrait[1] });
              await page.waitForTimeout(700);
            }
            // Where the unfolded avatar is now: the glide back must end there.
            const avatar = await page.evaluate(() => {
              const animations = document.querySelector(".profile-hub").getAnimations();
              const times = animations.map(a => { a.pause(); const t = a.currentTime; a.currentTime = 0; return t; });
              const r = document.querySelector('button[aria-label="展示作品"]').getBoundingClientRect();
              animations.forEach((a, i) => { a.currentTime = times[i]; a.play(); });
              return { x: r.left, y: r.top };
            });
            const frames = await page.evaluate(() => window.__record(1400, [{ at: 0, do: "close" }]));
            await waitMode("");
            const unfolding = frames.find(f => f.mode === "returning" && !f.glide && f.floating.w > 0);
            assert.ok(Math.abs(unfolding.floating.x - avatar.x) <= 1.1 && Math.abs(unfolding.floating.y - avatar.y) <= 1.1,
              "the glass glides back onto the rotated avatar " + JSON.stringify([unfolding.floating, avatar]));
            const last = frames.filter(f => f.mode === "returning").at(-1);
            const after = await page.evaluate(() => window.__sample());
            assert.ok(Math.abs(last.trigger.y - after.trigger.y) <= 1 && Math.abs(last.scrollY - after.scrollY) <= 1, "the return lands without a jump " + JSON.stringify([last.scrollY, after.scrollY]));
            if (rotateBack) assert.ok(Math.abs(after.scrollY - scroll) <= 1, "scroll position restored");
          }
          await page.setViewportSize({ width: 1280, height: 880 });
        });

        await step("reduced motion", async () => {
          await page.emulateMedia({ reducedMotion: "reduce" });
          await page.goto(fixture.url, { waitUntil: "networkidle" });
          await open.focus();
          await open.hover(); await page.waitForTimeout(300);
          const hub = await page.evaluate(() => window.__sample().hub);
          const recording = page.evaluate(() => window.__record(600));
          await page.keyboard.press("Enter");
          const frames = await recording;
          await waitMode("showing");
          const first = frames.find(f => f.mode === "showing");
          assert.ok(first && first.since <= 250, "a short cross-fade replaces the motion");
          for (const f of frames.filter(f => f.mode)) assert.ok(Math.abs(f.hub.x - hub.x) <= .5 && Math.abs(f.hub.w - hub.w) <= .5, "no travel or scaling");
          assert.equal(await close.evaluate(el => document.activeElement === el), true);
          const only = (await frameImages())[0];
          await page.waitForTimeout(2350);
          assert.deepEqual(await frameImages(), [only]);
          await page.keyboard.press("Escape");
          await waitMode("");
          assert.equal(await open.evaluate(el => document.activeElement === el), true);
          await page.emulateMedia({ reducedMotion: "no-preference" });
        });

        await step("cancel a slow first image", async () => {
          let release;
          const gate = new Promise(resolve => { release = resolve; });
          // Gate the uncached list too: a document reuses images it has already decoded without the network.
          for (const pattern of ["**/api/home-portfolio", "**/api/assets/**"]) {
            await page.route(pattern, async route => { await gate; await route.continue().catch(() => {}); });
          }
          await page.evaluate(() => dispatchEvent(new Event("home-portfolio-saved")));
          await open.click();
          await page.waitForFunction(() => document.querySelector('button[aria-label="展示作品"]').getAttribute("aria-busy") === "true");
          assert.ok((await notice()).includes("正在加载作品…"), "screen readers hear the wait");
          await page.keyboard.press("Escape");
          release();
          await page.waitForTimeout(1500);
          assert.equal(await page.evaluate(() => (document.documentElement.dataset.portfolio || "") + !!document.querySelector("dialog[open]")), "false");
          assert.equal(await open.getAttribute("aria-busy"), null);
          await page.unrouteAll({ behavior: "wait" });
        });
        assert.deepEqual(errors, []);
        results.push(name);
      } catch (error) {
        await page.screenshot({ path: path.join(fixture.output, name + "-failure.png") }).catch(() => {});
        console.error(errors);
        throw error;
      } finally { await browser.close(); }
    }

    // Two independent album managers save to the same settings record.
    const writes = await Promise.all([put(1, [2]), put(2, [5])]);
    assert.deepEqual(writes.map(res => res.status), [200, 200]);
    assert.deepEqual(await ids(), [2, 5]);
    assert.equal((await put(1, [])).status, 200);
    assert.deepEqual(await ids(), [5]);

    // Publication filtering is exercised with a selected album that is unpublished.
    settings.home_portfolio = { albumIds: [1, 3], minSeconds: 8, maxSeconds: 15, focus: {} };
    assert.deepEqual((await (await fetch(fixture.apiUrl + "/home-portfolio")).json()).frames.map(f => f.id), [1, 2, 3]);
    // A value edited by hand in the CMS keeps the homepage and the editor usable.
    settings.home_portfolio = { albumIds: [1, "x"], minSeconds: 8.5, maxSeconds: 0, focus: { abc: [1, 2], 2: [10, 20] } };
    const repaired = await (await fetch(fixture.apiUrl + "/home-portfolio")).json();
    assert.equal(repaired.minSeconds, 9);
    assert.equal(repaired.maxSeconds, 9);
    assert.deepEqual(repaired.frames.find(f => f.id === 2).point, [10, 20]);
    const editor = await fetch(fixture.apiUrl + "/home-portfolio/settings", { headers: { "X-Upload-Token": fixture.token } });
    assert.equal(editor.status, 200);

    await fs.writeFile(path.join(fixture.output, "report.json"), JSON.stringify({ passed: results, checks: [
      "No invitation for an empty selection, native scrolling on empty or unavailable feeds and shortcut recovery on reconnect", "Album author multi-select in both workspaces, legacy defaults, cancel, retry, empty selection and explicit save",
      "Avatar, proportional travel and film strip geometry sampled every frame during real playback",
      "Two shuffled rounds without neighbouring repeats", "Exit freezes the dissolve mix; single film overshoot on return",
      "Re-entry starts on the prepared work without waiting", "Continuous reversal during entry and return", "Rapid click parity",
      "Pointer entries draw no keyboard ring; keyboard entries do", "Tab containment and repeated Escape keep the glass avatar",
      "Withdrawing the last static work closes the show", "Unpublished and deselected works leave a running show",
      "Feed failures hold the current work until recovery",
      "Appearance settings keep native slider keys and panel scrolling while the portfolio is available",
      "Arrow keys open from the contribution calendar and open menu before either moves focus",
      "One switch per vertical trackpad gesture, with native horizontal scrolling and pinch zoom",
      "Vertical navigation from the top, middle and bottom of a short viewport and return to the entry position",
      "Rotation keeps the glass on the avatar and returns without a jump",
      "Reduced motion and keyboard focus restoration", "Cancel slow first load; wait announced",
      "Unpublished selected album filtered; hand-edited settings sanitized",
    ] }, null, 2));
    console.log("PASS", results.join(", "));
  } finally { await fixture.close(); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
