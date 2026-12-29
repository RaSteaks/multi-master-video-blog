const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs/promises");
const http = require("node:http");
const { firefox, webkit } = require("playwright");
const sharp = require("sharp");
const { startFixture } = require("./helpers/create-menu-fixture.cjs");
const { cinema } = require("../apps/web/public/home/scenes.json");

// Software WebGL can take longer than a fixed timeout after a large
// reverse jump. Wait for scroll, pose, paint and composite before sampling.
async function jump(page, y) {
  await page.keyboard.press("Shift");
  await page.evaluate(async y => {
    scrollTo({ top: y, behavior: "instant" });
    for (let i = 0; i < 4; i++) await new Promise(requestAnimationFrame);
  }, y);
}

// Compare the real projected case with the exact static pose at the handoff.
// Keep the room, hide the clipped studio in both.
async function checkMonitorPaint(page, screenshot, name) {
  await page.locator("[data-bench][data-moving]").waitFor();
  const { width } = page.viewportSize();
  const compare = async (suffix, canvas, still) => {
    const style = `#profile { visibility:hidden!important }
      [data-bench] canvas { opacity: ${canvas} !important }
      [data-bench] [data-state=signal] > picture:last-of-type img { opacity: 1 !important; visibility: ${still} !important }`;
    return sharp(await screenshot(name + suffix, style)).removeAlpha().raw().toBuffer();
  };
  const poster = await compare("-still", 0, "visible");
  const plate = await compare("-bare", 0, "hidden");
  const live = await compare("-webgl", 1, "hidden");
  let changed = 0, sum = 0;
  const histogram = new Uint32Array(256);
  for (let i = 0; i < poster.length; i += 3) {
    if (Math.abs(poster[i+1] - plate[i+1]) > 12) changed++;
    const delta = Math.max(Math.abs(poster[i] - live[i]), Math.abs(poster[i+1] - live[i+1]), Math.abs(poster[i+2] - live[i+2]));
    histogram[delta]++;
    sum += delta;
  }
  const pixels = poster.length / 3;
  assert.ok(changed > pixels * .01, "Monitor visible at " + width);
  let p99 = 0, n = 0;
  while ((n += histogram[p99]) < pixels * .99) p99++;
  const mean = sum / pixels;
  assert.ok(mean <= 1.5 && p99 <= 10, "Monitor registration " + JSON.stringify({ width, mean, p99 }));
  return { width, mean, p99 };
}

// Transform feedback projects the surveyed 560 x 350 mm screen corners
// through the actual linked shader, independently of the DOM studio crop.
async function checkPortal(page) {
  const result = await page.locator("#laboratory canvas").evaluate(canvas => {
    const clip = getComputedStyle(document.querySelector("#profile [data-stage] > div")).clipPath;
    const points = [...clip.matchAll(/(-?[\d.]+)px\s+(-?[\d.]+)px/g)].map(m => [+m[1], +m[2]]);
    const gl = canvas.getContext("webgl2");
    const current = gl.getParameter(gl.CURRENT_PROGRAM);
    const probe = gl.createProgram();
    for (const shader of gl.getAttachedShaders(current)) gl.attachShader(probe, shader);
    gl.transformFeedbackVaryings(probe, ["gl_Position"], gl.INTERLEAVED_ATTRIBS);
    gl.linkProgram(probe);
    if (!gl.getProgramParameter(probe, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(probe));
    const feedback = gl.createBuffer(), input = gl.createBuffer(), vao = gl.createVertexArray();
    const previous = gl.getParameter(gl.ARRAY_BUFFER_BINDING);
    const vertices = new Float32Array([-.28, .175, 0, .28, .175, 0, .28, -.175, 0, -.28, -.175, 0]);
    const projected = new Float32Array(16);
    try {
      gl.useProgram(probe);
      const loc = name => gl.getUniformLocation(probe, name);
      const copy = key => gl.getUniform(current, gl.getUniformLocation(current, key));
      for (const key of ["uSize", "uCenter"]) gl.uniform2fv(loc(key), copy(key));
      for (const key of ["uFocus", "uLens", "uZoom", "uPlane"]) gl.uniform1f(loc(key), copy(key));
      gl.uniform3f(loc("uScale"), 1, 1, 1);
      gl.bindVertexArray(vao);
      gl.bindBuffer(gl.ARRAY_BUFFER, input);
      gl.bufferData(gl.ARRAY_BUFFER, vertices, gl.STATIC_DRAW);
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0);
      gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER, 0, feedback);
      gl.bufferData(gl.TRANSFORM_FEEDBACK_BUFFER, projected.byteLength, gl.STREAM_READ);
      gl.enable(gl.RASTERIZER_DISCARD);
      gl.beginTransformFeedback(gl.POINTS);
      gl.drawArrays(gl.POINTS, 0, vertices.length / 3);
      gl.endTransformFeedback();
      gl.getBufferSubData(gl.TRANSFORM_FEEDBACK_BUFFER, 0, projected);
    } finally {
      gl.disable(gl.RASTERIZER_DISCARD);
      gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER, 0, null);
      gl.bindVertexArray(null);
      gl.bindBuffer(gl.ARRAY_BUFFER, previous);
      gl.useProgram(current);
      gl.deleteBuffer(input);
      gl.deleteBuffer(feedback);
      gl.deleteVertexArray(vao);
      gl.deleteProgram(probe);
    }
    const bounds = canvas.getBoundingClientRect();
    const differences = points.map(([x, y], i) => {
      const k = i * 4;
      const px = (projected[k] / projected[k+3] + 1) * bounds.width / 2;
      const py = (1 - projected[k+1] / projected[k+3]) * bounds.height / 2;
      return Math.hypot(x - px, y - py);
    });
    return { corners: differences.length, error: Math.max(...differences), pixels: canvas.width * canvas.height };
  });
  assert.equal(result.corners, 4);
  assert.ok(result.error < 1, "studio vs projected display " + JSON.stringify(result));
  assert.ok(result.pixels <= (page.viewportSize().width < 800 ? 1400000 : 2600000));
  return result;
}

async function checkBench(page, fixture, screenshot, requests) {
  const bench = page.locator("[data-bench]");
  const frame = bench.locator("[data-picture] a");
  await page.locator('[data-bench][data-live="true"]').waitFor({ timeout: 20000 });
  await bench.locator('[data-preview-state="unverified"]').waitFor();
  assert.equal(await bench.locator("iframe").count(), 1);
  assert.equal(await bench.locator("a iframe").count(), 0);
  assert.equal(await bench.locator("input, [role=slider]").count(), 0);
  assert.doesNotMatch(await bench.textContent(), /拆解|旋转镜头|查看三维镜头/);
  assert.equal(await frame.getAttribute("href"), "/project?project=1");
  assert.equal(await frame.getAttribute("aria-current"), "true");
  assert.equal(await bench.locator('a[href="/project?project=1"]').count(), 2);
  assert.deepEqual(await bench.locator('a[href*="?project="] > [aria-hidden]').allTextContents(), ["→"]);
  const destination = new URL(fixture.url).host + "/studio";
  assert.ok(await bench.getByText(destination, { exact: true }).isVisible());
  assert.equal(await bench.locator("iframe").getAttribute("tabindex"), "-1");
  assert.ok(await bench.locator("iframe").evaluate(el => el.closest("[inert]") != null));
  const box = await frame.boundingBox();
  const centre = await sharp(await screenshot("live-preview")).extract({
    left: Math.floor(box.x + box.width/2), top: Math.floor(box.y + box.height/2), width: 1, height: 1,
  }).removeAlpha().raw().toBuffer();
  assert.ok(centre.every((v,i) => Math.abs(v - [50,168,127][i]) < 3), "The running cross-origin page painted " + centre.toString("hex"));
  const current = async i => {
    await page.waitForFunction(i => {
      const node = document.querySelector("[data-bench]");
      return node.dataset.index === String(i);
    }, i, { timeout: 4000 });
    assert.equal(await bench.locator("[aria-current=true]").count(), 1);
    const href = await frame.getAttribute("href");
    assert.equal(href, i === 2 ? fixture.url + "/gallery" : "/project?project=" + (i+1));
    assert.equal(await bench.locator('a:not([aria-current])').getAttribute("href"), href);
    assert.equal(await bench.locator("h3").textContent(), fixture.collections.external_projects[i].title);
    assert.equal(await bench.locator("button[data-selected=false]").count(), 2);
    assert.equal(await bench.locator("iframe").count(), i ? 0 : 1);
  };
  const next = page.getByRole("button", { name: "下一个项目" });
  const prev = page.getByRole("button", { name: "上一个项目" });
  await next.click();
  await current(1);
  await prev.click();
  await current(0);
  await bench.getByRole("button", { name: "切换到 电影摄影机的动态范围测量指南" }).click();
  await current(2);
  assert.deepEqual(await bench.locator('a[target="_blank"] > [aria-hidden]').allTextContents(), ["↗"]);
  assert.ok(await page.evaluate(() => document.activeElement.closest("#laboratory") !== null));
  await page.keyboard.press("ArrowLeft");
  await current(1);
  assert.ok(await frame.evaluate(el => el === document.activeElement));
  await bench.getByRole("button", { name: "切换到 色彩管理与显示变换的实时预览" }).click();
  await current(0);
  const x = box.x + box.width/2, y = box.y + box.height/2;
  await page.mouse.move(x, y);
  assert.deepEqual(await frame.boundingBox(), box, "Reading a preview never moves it under the pointer");
  await page.mouse.down();
  await page.mouse.move(x - 90, y + 5, { steps: 5 });
  await page.mouse.up();
  await current(1);
  await page.mouse.wheel(78, 0);
  await current(2);
  await page.locator("#laboratory").focus();
  for (const key of ["ArrowRight", "ArrowRight", "ArrowLeft", "ArrowRight"]) await page.keyboard.press(key);
  await current(1);
  await page.mouse.move(30, 100);
  // The second internal link shares its pathname with the first.
  const top = await page.evaluate(() => scrollY);
  await frame.click();
  await page.waitForURL(fixture.url + "/project?project=2");
  await page.goBack({ waitUntil: "networkidle" });
  await page.waitForFunction(y => Math.abs(scrollY - y) < 2, top);
  await current(1);
  await page.locator('[data-bench][data-live="true"]').waitFor();
  await next.click();
  await page.locator("#profile").evaluate(el => el.scrollIntoView({ behavior: "instant" }));
  await current(2);
  await page.locator("#laboratory").evaluate(el => el.scrollIntoView({ behavior: "instant" }));
  await next.click();
  await current(0);
  await page.mouse.move(20, 120);
  await page.waitForTimeout(1000);
  const idle = await page.evaluate(async () => {
    const canvas = document.querySelector("[data-bench] canvas");
    const gl = canvas.getContext("webgl2");
    // Instrument only this canvas and one idle window. Restore all methods
    // even on failure; Playwright polling would itself schedule RAFs here.
    const raf = window.requestAnimationFrame, arrays = gl.drawArrays, elements = gl.drawElements;
    let frames = 0, draws = 0;
    try {
      window.requestAnimationFrame = fn => { frames++; return raf.call(window, fn); };
      gl.drawArrays = function(...args) { draws++; return arrays.apply(this, args); };
      gl.drawElements = function(...args) { draws++; return elements.apply(this, args); };
      await new Promise(resolve => setTimeout(resolve, 450));
      return { frames, draws, pixels: canvas.width * canvas.height };
    } finally {
      window.requestAnimationFrame = raf;
      gl.drawArrays = arrays;
      gl.drawElements = elements;
    }
  });
  assert.equal(idle.frames, 0);
  assert.equal(idle.draws, 0);
  assert.ok(idle.pixels <= 2600000);
  assert.ok(!requests.some(url => /playcanvas|home-optics|lens\.glb/i.test(url)));
  return idle;
}

async function checkLayout(page, count) {
  const result = await page.locator("[data-bench]").evaluate((node, count) => {
    const rect = el => el.getBoundingClientRect();
    const view = rect(node);
    const issues = [];
    const visible = selector => [...node.querySelectorAll(selector)].map(rect).filter(b => b.width && b.height);
    const items = visible("h3, p, a, button");
    const header = rect(node.closest("section").querySelector("header"));
    const controls = [...document.querySelectorAll(".bg-control-floating button, .author-menu-floating button")].map(rect);
    const overlap = (a,b) => a.left < b.right-1 && a.right > b.left+1 && a.top < b.bottom-1 && a.bottom > b.top+1;
    if (document.documentElement.scrollWidth > innerWidth) issues.push("horizontal overflow");
    for (const [i, box] of items.entries()) {
      if (box.left < -1 || box.right > innerWidth+1 || box.top < -1 || box.bottom > innerHeight+1) issues.push(["outside", i]);
      if (items.slice(i+1).some(other => overlap(box, other))) issues.push(["overlap", i]);
      if (controls.some(other => overlap(box, other))) issues.push(["tools", i]);
      if (box.top < header.bottom-1 && box.x < innerWidth*.3 && box.width < innerWidth*.5) issues.push(["heading", i]);
    }
    if (visible("button[data-selected=false]").length !== Math.max(0, count-1)) issues.push("choices");
    if (visible("button, a").some(b => b.width < 43.99 || b.height < 43.99)) issues.push("target");
    if (count < 2 && visible("button").length) issues.push("unnecessary controls");
    if (count) {
      const glass = rect(node.querySelector("[data-glass]"));
      const preview = node.querySelector("iframe");
      if (preview) {
        if (Math.abs(rect(preview).width-glass.width) > 1 || Math.abs(rect(preview).height-glass.height) > 1) issues.push("iframe");
        if (innerWidth <= 420 && preview.clientWidth > 510) issues.push("site not using mobile layout");
      }
      if (innerWidth <= 420 && innerHeight > innerWidth * 1.7 && glass.width < innerWidth*.82) issues.push("small mobile preview");
      if (innerWidth >= 1000 && innerWidth/innerHeight < 1.8 && glass.width < innerWidth*.5) issues.push("small desktop preview");
      const picture = node.querySelector("[data-picture] a");
      const box = rect(picture);
      for (const x of [box.left+1,box.right-1]) for (const y of [box.top+1,box.bottom-1]) {
        if (document.elementFromPoint(x,y) !== picture) issues.push(["corner", x, y]);
      }
      if (Math.abs(box.width/box.height - 1.6) > .01 || !view.width) issues.push("aspect");
    }
    return issues;
  }, count);
  assert.deepEqual(result, [], JSON.stringify({ viewport: page.viewportSize(), count, result }));
}

async function layoutMatrix(page, fixture, screenshot, visit) {
  const rows = fixture.collections.external_projects;
  const original = rows.slice();
  const viewports = [[1920,1080], [1440,900], [1280,720], [1024,768], [1000,581], [844,390],
    [820,1180], [768,1024], [390,844], [375,667], [320,568], [1280,800], [640,360], [800,800], [1366,600],
    [390,505], [552,644]];
  try {
    for (const count of [0, 1, 2, 3]) {
      rows.splice(0, rows.length, ...original.slice(0, count).map((item, i) => ({
        ...item, title: ["摄影镜头与景深的互动演示工具", "电影摄影机的动态范围测量指南", "色彩管理与显示变换的实时预览"][i].repeat(2),
        description: item.description.repeat(5),
      })));
      await page.goto(fixture.url, { waitUntil: "networkidle" });
      await page.locator(`[data-bench][data-count="${count}"]`).waitFor({ state: "attached" });
      for (const [width, height] of viewports) {
        await page.setViewportSize({ width, height });
        await visit("laboratory");
        await page.waitForFunction(() => {
          const bench = document.querySelector("[data-bench]");
          return !bench.closest("[data-busy], [inert]") && bench.querySelector('[data-state="signal"][data-ready]') &&
            [...bench.querySelectorAll("picture img")].every(img => img.complete && img.naturalWidth);
        });
        if (count) await page.locator('[data-bench] [data-preview-state="unverified"]').waitFor();
        else {
          assert.equal(await page.locator('#laboratory a[href*="?project="]').count(), 0);
          assert.equal(await page.locator("#laboratory h3").textContent(), "暂无展示项目");
          assert.equal(await page.locator("#laboratory iframe").count(), 0);
        }
        await screenshot("layout-" + count + "-" + width + "x" + height);
        await checkLayout(page, count);
      }
    }
  } finally {
    rows.splice(0, rows.length, ...original);
  }
}

// Reduced motion keeps the physical seam, including subpixel offsets on Safari. A solid
// horizontal cut changes most columns together, unlike an object or its shadow.
async function checkBoundary(page, id, screenshot, inset = page.viewportSize().height / 2) {
  const room = page.locator("#" + id);
  // Keep the frame paused for pixel sampling even when encoding a 1920px
  // screenshot takes longer than the idle delay. checkSnap tests the timer.
  const top = await room.evaluate(el => el.getBoundingClientRect().top + scrollY - innerHeight);
  await jump(page, top + inset);
  const { width, height } = page.viewportSize();
  const y = Math.round((await room.boundingBox()).y);
  assert.ok(Math.abs(y - (height - inset)) < 3, "Can pause between rooms at " + id);
  const background = await screenshot();
  const pixels = await sharp(background).extract({
    left: Math.floor(width / 4), top: y - 5, width: Math.floor(width / 2), height: 10,
  }).removeAlpha().raw().toBuffer();
  const stride = Math.floor(width / 2) * 3;
  let peak = 0;
  for (let row = 1; row < 10; row++) {
    let delta = 0;
    for (let i = row * stride; i < (row + 1) * stride; i++) delta += Math.abs(pixels[i] - pixels[i - stride]);
    peak = Math.max(peak, delta / stride);
    assert.ok(delta / stride < 12, "Abrupt background change at " + id + " / " + inset + "px, row " + row + ": " + delta / stride);
  }
  return peak;
}

// The two rooms overlap. Sample the actual image, including the art,
// instead of looking for a horizontal boundary that no longer exists.
function exposure(pixels, previous, width, height) {
  let delta = 0, band = 0, run = 0;
  for (let y = 0; y < height; y++) {
    let lit = 0;
    for (let i = y * width * 3, end = i + width * 3; i < end; i += 3) {
      if (previous) delta += Math.abs(previous[i] - pixels[i]) + Math.abs(previous[i+1] - pixels[i+1]) +
        Math.abs(previous[i+2] - pixels[i+2]);
      if (Math.max(pixels[i], pixels[i+1], pixels[i+2]) > 16) lit++;
    }
    // Ignore a narrow scrollbar or the room index at the right.
    run = lit < width * .04 ? run + 1 : 0;
    band = Math.max(band, run);
  }
  return { difference: delta / pixels.length, band: band / height };
}

async function checkMoonlight(page, screenshot) {
  const heading = await page.locator('#journal [data-front="true"] h3').boundingBox();
  const frame = await screenshot("moonlight-" + page.viewportSize().width);
  const ink = await sharp(frame).extract({ left: Math.ceil(heading.x), top: Math.ceil(heading.y),
    width: Math.floor(heading.width), height: Math.floor(heading.height) }).removeAlpha().raw().toBuffer();
  const red = ink.filter((_, i) => i % 3 === 0).sort();
  const blue = ink.filter((_, i) => i % 3 === 2).sort();
  const paper = red[Math.floor(red.length * .9)];
  const contrast = paper - red[Math.floor(red.length * .05)];
  const cool = blue[Math.floor(blue.length * .9)] - paper;
  assert.ok(paper >= 65 && cool >= 12 && contrast >= 35,
    "Moonlit paper, colour and ink: " + JSON.stringify({ paper, cool, contrast }));
  return { paper, cool, contrast };
}

async function intervals(page) {
  return page.locator("[data-exhibition] > section").evaluateAll(rooms => rooms.map((room, i) => {
    const top = room.getBoundingClientRect().top + scrollY;
    return { name: room.id, start: i ? top : top - innerHeight, end: top - parseFloat(getComputedStyle(room).scrollMarginTop) };
  }));
}

async function checkReels(page) {
  const wheels = await page.locator("#cinema [data-scene]").evaluate((scene, anchors) => {
    const projector = scene.querySelector('[data-state="house"] picture:last-child').getBoundingClientRect();
    return [...scene.querySelectorAll("canvas")].map((canvas, i) => {
      const box = canvas.getBoundingClientRect();
      const [x, y] = anchors[i];
      const { data } = canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height);
      return {
        pixels: canvas.width * canvas.height,
        painted: data.some((value, index) => index % 4 === 3 && value > 0),
        error: Math.hypot(box.left + box.width/2 - projector.left - x*projector.width,
          box.top + box.height/2 - projector.top - y*projector.height)
      };
    });
  }, cinema.anchors.reels);
  assert.equal(wheels.length, 2);
  assert.ok(wheels.every(w => w.painted && w.error < 1), JSON.stringify(wheels));
  assert.ok(wheels.reduce((sum, w) => sum + w.pixels, 0) < 100000, "bound the two reel buffers");
}

async function registration(page, id, p) {
  const sample = await page.evaluate(({ id, p }) => {
    const stage = document.querySelector("#" + id + " [data-stage]");
    const rooms = [...document.querySelectorAll("[data-exhibition] > section")];
    const overlay = document.querySelector("[data-cut]");
    const anchors = [
      document.querySelector('#photography [data-frame="0"]'),
      document.querySelector("#cinema [data-scene] a"),
      document.querySelector('#journal [data-front="true"] img') ?? document.querySelector('#journal [data-front="true"]'),
      document.querySelector("#laboratory [data-glass]"),
    ];
    const index = rooms.indexOf(stage.parentElement);
    const visible = rooms.slice(Math.max(0, index - 1), index + 1).map(room => room.querySelector("[data-stage]"));
    const active = visible.filter(s => getComputedStyle(s).visibility === "visible").map(s => s.closest("section").id);
    // A neighbour may keep its layers for the next cut, but never shows: it
    // lies under the opaque room before this cut, or has not opened yet.
    const stray = rooms.filter((room, i) => {
      if (i === index || i === index - 1) return false;
      const style = getComputedStyle(room.querySelector("[data-stage]"));
      return style.visibility === "visible" && i > index && style.opacity !== "0" &&
        style.clipPath !== `inset(0px ${innerWidth}px 0px 0px)` && getComputedStyle(room.querySelector("[data-stage] > div")).opacity !== "0";
    }).map(room => room.id);
    const wiped = id === "laboratory";
    const bench = getComputedStyle(stage);
    const check = wiped ? Boolean(overlay) : index === 0 ? p >= .8 : index < 4 && (p <= .39 || p >= .61);
    let error;
    if (check && p > 0 && p < 1 && overlay) {
      const a = anchors[wiped || p < .4 ? index - 1 : index].getBoundingClientRect();
      const b = overlay.getBoundingClientRect();
      error = Math.max(...["top", "left", "right", "bottom"].map(key => Math.abs(a[key] - b[key])));
    }
    const { width: w, height: h } = document.documentElement.getBoundingClientRect();
    return { active, stray, pinned: visible.every(s => Math.abs(s.getBoundingClientRect().top) <= 1),
      blocked: visible.every(s => s.hasAttribute("data-busy") && [s, ...s.querySelectorAll("a, button")].every(el => getComputedStyle(el).pointerEvents === "none")) &&
        !document.elementFromPoint(w / 2, Math.min(h, innerHeight) / 2)?.closest("[data-stage]"),
      error, check, overlay: overlay?.dataset.cut,
      wipe: wiped && { opacity: bench.opacity, clip: bench.clipPath, over: Number(getComputedStyle(stage.parentElement).zIndex) > Number(overlay ? getComputedStyle(overlay).zIndex : 0) },
      layers: overlay && [...overlay.children].map(print => Number(getComputedStyle(print).opacity)),
      files: overlay && [...overlay.children].map(print => print.src.split("?")[0]) };
  }, { id, p });
  const label = JSON.stringify({ id, p, width: page.viewportSize().width, sample });
  assert.ok(sample.pinned && sample.blocked, label);
  assert.equal(sample.active.length, id === "photography" ? 1 : 2, label);
  assert.equal(sample.active.at(-1), id, label);
  assert.deepEqual(sample.stray, [], "only the two rooms of a cut show " + label);
  if (id === "laboratory") {
    // One straight line parts the rooms. Neither is ever seen through the other.
    assert.equal(sample.wipe.opacity, "1", label);
    // Whole-pixel scrolling can leave the line a hair short of the edge at .66.
    if (p <= .65 || p >= .67) assert.equal(sample.overlay, p < .66 ? id : undefined, label);
    if (sample.check) assert.ok(sample.error < 1, "the still stays on its page " + label);
    if (p === .5) {
      assert.deepEqual(sample.layers.filter(Boolean), [1], label);
      assert.match(sample.wipe.clip, /^inset\(0px \d+px 0px 0px\)$/, label);
      assert.ok(sample.wipe.over, "the lab covers the still where it is wiped in " + label);
    }
    if (p >= .67) assert.equal(sample.wipe.clip, "none", label);
  } else if (id !== "profile") {
    assert.equal(sample.overlay, id, label);
    if (sample.check) assert.ok(sample.error < 1, label);
    if (p === .5) {
      const [below, above, ...others] = sample.layers.filter(Boolean);
      // The strip can hold the very photograph that hangs on the wall.
      const same = id === "photography" && sample.files[0] === sample.files[1];
      assert.ok(below === 1 && (same ? above === undefined : above > .2 && above < .8) && !others.length,
        "the new work dissolves in over the old one, unless it is the same " + label);
    }
  }
  return sample.error ?? 0;
}

// Keys can start native scrolling that outlives a fixed pause on a busy machine.
// Wait until the page has started any scroll and then held still.
async function scrolled(page) {
  await page.waitForTimeout(280);
  await page.evaluate(async () => {
    for (let y = scrollY, still = performance.now(); performance.now() - still < 200;) {
      await new Promise(requestAnimationFrame);
      if (scrollY !== y) { y = scrollY; still = performance.now(); }
    }
  });
}

// Hit test rotated paper, not the centre of an axis-aligned bounding box.
// A complete 44 px square must be exposed by every sheet in the pile.
async function paperTarget(page, index, size = 44) {
  const point = await page.locator(`[data-paper="${index}"]`).evaluate((paper, size) => {
    const box = paper.getBoundingClientRect();
    const radius = (size - 1) / 2;
    const hit = (x, y) => document.elementFromPoint(x, y)?.closest("[data-paper]") === paper;
    for (let y = Math.max(0, box.top) + radius + 1; y < Math.min(innerHeight, box.bottom) - radius; y += 4) {
      for (let x = Math.max(0, box.left) + radius + 1; x < Math.min(innerWidth, box.right) - radius; x += 4) {
        if (hit(x, y) && [-radius, radius].every(dx => [-radius, radius].every(dy => hit(x + dx, y + dy)))) return { x, y };
      }
    }
  }, size);
  assert.ok(point, `Paper ${index} exposes ${size}px at ${page.viewportSize().width}`);
  return point;
}

// A rear sheet comes to the front under the pointer without being chosen. After
// a choice, the sheet that slides beneath a resting pointer stays at the back.
async function checkRaise(page, screenshot) {
  const desk = page.locator("[data-desk]");
  const raised = desk.locator("[data-raised]");
  const settle = async () => {
    // A sheet that rises as the others land replaces their animations. Hover
    // waits until a change of newspaper has landed (PAPER_SWITCH_MS, 1.3 s).
    await page.waitForTimeout(1400);
    await page.waitForFunction(el => el.getAnimations({ subtree: true }).every(a => a.playState !== "running"),
      await desk.elementHandle());
  };
  const top = () => desk.locator("[data-paper]").evaluateAll(nodes => {
    const z = nodes.map(node => Number(getComputedStyle(node).zIndex));
    return z.indexOf(Math.max(...z));
  });
  const enter = async ({ x, y }) => {
    await page.mouse.move(x - 2, y);
    await page.mouse.move(x, y, { steps: 3 });
  };
  const chosen = await desk.locator('[data-front="true"]').getAttribute("data-paper");
  const state = await desk.getAttribute("data-desk");
  // Measure the pile at rest. A raised sheet exposes points over the others.
  await page.mouse.move(4, 5);
  await settle();
  const points = [];
  for (let i = 0; i < 4; i++) points.push(await paperTarget(page, i));
  for (const i of [1, 2, 3]) {
    await enter(points[i]);
    await settle();
    assert.equal(await raised.getAttribute("data-paper"), String(i));
    assert.equal(await top(), i, "the hovered sheet covers every other");
    assert.equal(await desk.getAttribute("data-desk"), state);
    assert.equal(await desk.locator('[data-front="true"]').getAttribute("data-paper"), chosen, "hover never chooses");
    if (i === 1) await screenshot("raised-" + state);
  }
  await page.mouse.move(4, 5, { steps: 3 });
  await settle();
  assert.equal(await raised.count(), 0);
  assert.equal(await top(), Number(chosen));

  await enter(points[1]);
  await page.mouse.down();
  await page.mouse.up();
  await settle();
  assert.equal(await top(), 1);
  const under = ({ x, y }) => page.evaluate(({ x, y }) =>
    document.elementFromPoint(x, y)?.closest("[data-paper]")?.dataset.paper, { x, y });
  const beneath = await under(points[1]);
  assert.ok(beneath && beneath !== "1", "a rear sheet slid beneath the pointer");
  await page.mouse.move(points[1].x + 3, points[1].y + 3, { steps: 3 });
  await settle();
  assert.equal(await raised.count(), 0, "paper " + beneath + " does not cover the new choice");
  const next = await paperTarget(page, 2);
  await page.mouse.move(4, 5);
  await enter(next);
  await settle();
  assert.equal(await top(), 2, "leaving the desk arms hover again");
  const reset = async () => {
    await page.keyboard.press("Escape");
    await page.mouse.move(4, 5);
    await settle();
  };

  // The first movement after the sheets land can be a long one.
  await reset();
  await enter(points[1]);
  await page.mouse.down();
  await page.mouse.up();
  await settle();
  const flick = { x: points[1].x, y: points[1].y + 40 };
  assert.equal(await under(flick), await under(points[1]), "the flick stays on one sheet");
  await page.mouse.move(flick.x, flick.y);
  await settle();
  assert.equal(await raised.count(), 0, "a flick does not cover the new choice");
  const other = await paperTarget(page, 3);

  // Moving on to another sheet while they are still landing raises that sheet.
  await reset();
  await enter(points[1]);
  await page.mouse.down();
  await page.mouse.up();
  await page.waitForTimeout(150);
  await enter(other);
  await settle();
  assert.equal(await raised.getAttribute("data-paper"), "3");

  // Going away and back in that time is a fresh approach to the same sheet.
  await reset();
  await enter(points[1]);
  await page.keyboard.press("Escape");
  await page.mouse.move(4, 5);
  await enter(points[1]);
  await settle();
  assert.equal(await raised.getAttribute("data-paper"), "1", "a quick return raises the sheet");

  // Repeated keys keep protecting the choice from a pointer that never moved.
  await reset();
  await enter(points[1]);
  for (let i = 0; i < 3; i++) {
    await page.keyboard.press("ArrowRight");
    await page.waitForTimeout(i ? 60 : 800);
  }
  await settle();
  const landed = await under(points[1]);
  const front = await desk.locator('[data-front="true"]').getAttribute("data-paper");
  assert.ok(landed && landed !== front, "a rear sheet rests beneath the pointer");
  await page.mouse.move(points[1].x + 1, points[1].y);
  await settle();
  assert.equal(await raised.count(), 0, "a nudge does not cover the keyboard choice");

  // Keyboard focus takes the top from a hovered sheet, and stays put under it.
  await reset();
  await enter(points[1]);
  await settle();
  assert.equal(await top(), 1);
  await desk.locator('[data-paper="2"] button').evaluate(el => el.focus({ focusVisible: true }));
  await settle();
  assert.ok(await desk.locator('[data-paper="2"]').evaluate(el => el.matches(":has(:focus-visible)")));
  assert.equal(await top(), 2, "the focused sheet is not hidden by the hovered one");
  const box = () => desk.locator('[data-paper="2"]').evaluate(el => el.getBoundingClientRect().toJSON());
  const still = await box();
  await enter({ x: still.x + 12, y: still.y + still.height / 2 });
  await settle();
  assert.deepEqual(await box(), still, "a focused sheet does not slide away from the pointer");

  // A browser repeating the last position is not a movement.
  await reset();
  await page.evaluate(({ x, y }) => {
    const move = () => document.elementFromPoint(x, y).dispatchEvent(new PointerEvent("pointermove",
      { bubbles: true, pointerType: "mouse", clientX: 4, clientY: 5 }));
    move();
    move();
  }, points[1]);
  await settle();
  assert.equal(await raised.count(), 0);

  await page.keyboard.press("Escape");
  await page.mouse.move(4, 5);
  await settle();
  assert.equal(await raised.count(), 0);
  assert.equal(await desk.getAttribute("data-desk"), "stack");
}

// Watch every frame of a change of newspaper on a grid over the desk. Only the
// chosen sheet may go over another one that stays in view, and a sheet that
// is already raised is never set down before it is carried to the front.
async function checkShuffle(page, name, act) {
  const record = page.evaluate(() => new Promise(resolve => {
    const desk = document.querySelector("[data-desk]");
    const papers = [...desk.querySelectorAll("[data-paper]")];
    const boxes = papers.map(paper => paper.getBoundingClientRect());
    const left = Math.min(...boxes.map(b => b.left)) - 60, right = Math.max(...boxes.map(b => b.right)) + 60;
    const top = Math.min(...boxes.map(b => b.top)) - 60, bottom = Math.max(...boxes.map(b => b.bottom)) + 60;
    const points = [];
    for (let i = 0; i < 16; i++) for (let j = 0; j < 10; j++) {
      points.push([left + (right - left) * (i + .5) / 16, top + (bottom - top) * (j + .5) / 10]);
    }
    const frames = [], start = performance.now();
    (function tick() {
      frames.push({
        t: Math.round(performance.now() - start),
        scales: papers.map(paper => new DOMMatrix(getComputedStyle(paper.firstElementChild).transform).a),
        stacks: points.map(([x, y]) => x < 0 || y < 0 || x >= innerWidth || y >= innerHeight ? [] :
          [...new Set(document.elementsFromPoint(x, y).map(el => el.closest("[data-paper]"))
            .filter(paper => paper && desk.contains(paper)).map(paper => Number(paper.dataset.paper)))]),
      });
      if (performance.now() - start < 1500) requestAnimationFrame(tick);
      else resolve(frames);
    })();
  }));
  await page.waitForTimeout(30);
  await act();
  const frames = await record;
  const chosen = Number(await page.locator('[data-desk] [data-front="true"]').getAttribute("data-paper"));
  const pops = [];
  for (let k = 1; k < frames.length; k++) {
    frames[k].stacks.forEach((now, p) => {
      const was = frames[k - 1].stacks[p];
      if (!was.length || !now.length || was[0] === now[0]) return;
      if (now.includes(was[0]) && was.includes(now[0]) && was[0] !== chosen && now[0] !== chosen) {
        pops.push({ t: frames[k].t, from: was[0], to: now[0] });
      }
    });
  }
  assert.deepEqual(pops, [], name + ": no other sheet jumps over one in view");
  const scales = frames.map(frame => frame.scales[chosen]);
  const peak = scales.indexOf(Math.max(...scales));
  assert.ok(scales.slice(0, peak).every((s, i) => !i || s >= scales[i - 1] - .002), name + ": lifted without dropping " + scales);
  assert.ok(scales[peak] > 1.03 && Math.abs(scales.at(-1) - 1) < .002, name + ": picked up and laid down " + scales);
  return frames.length;
}

// Sweep the pointer over the rear sheets, slowly and quickly. Their lift is a
// transition from wherever they are, so no frame jumps, and sheets trade places
// only where a hovered one comes up over the pile or goes back under it.
async function checkHover(page, points) {
  const record = () => page.evaluate(() => {
    const desk = document.querySelector("[data-desk]"), papers = [...desk.querySelectorAll("[data-paper]")];
    const boxes = papers.map(paper => paper.getBoundingClientRect());
    const left = Math.min(...boxes.map(b => b.left)) - 40, right = Math.max(...boxes.map(b => b.right)) + 40;
    const top = Math.min(...boxes.map(b => b.top)) - 40, bottom = Math.max(...boxes.map(b => b.bottom)) + 40;
    const grid = [];
    for (let i = 0; i < 16; i++) for (let j = 0; j < 10; j++) grid.push([left + (right - left) * (i + .5) / 16, top + (bottom - top) * (j + .5) / 10]);
    window.hoverFrames = [];
    window.hovering = true;
    // The time of the frame, not of the clock, which Firefox rounds.
    requestAnimationFrame(function tick(t) {
      window.hoverFrames.push({
        t,
        phase: papers.map(paper => paper.dataset.hover ?? ""),
        sheet: papers.map(paper => { const m = new DOMMatrix(getComputedStyle(paper.firstElementChild).transform); return [m.a, m.e, m.f]; }),
        stacks: grid.map(([x, y]) => x < 0 || y < 0 || x >= innerWidth || y >= innerHeight ? [] :
          [...new Set(document.elementsFromPoint(x, y).map(el => el.closest("[data-paper]"))
            .filter(paper => paper && desk.contains(paper)).map(paper => Number(paper.dataset.paper)))]),
      });
      if (window.hovering) requestAnimationFrame(tick);
    });
  });
  const stop = () => page.evaluate(() => { window.hovering = false; return window.hoverFrames; });
  // Rest on two sheets, sweep across all three, then go back and forth.
  const sweep = [[0, 900], [1, 900], [2, 130], [0, 130], [1, 130], [0, 220], [1, 220], [0, 220], [1, 220]];
  await record();
  for (const [i, dwell] of sweep) {
    await page.mouse.move(points[i].x, points[i].y, { steps: 3 });
    await page.waitForTimeout(dwell);
  }
  await page.mouse.move(4, 5, { steps: 3 });
  await page.waitForTimeout(1100);
  const frames = await stop();
  const jumps = [], pops = [];
  for (let k = 1; k < frames.length; k++) {
    const a = frames[k - 1], b = frames[k];
    // Judge speed, not distance per frame: headless Firefox may paint only
    // every 30-100 ms. The lift peaks near 350 px/s and 0.2 scale per second;
    // the old keyframes snapped at over 1200 px/s and 2.4 per second.
    const dt = (b.t - a.t) / 1000;
    b.sheet.forEach((s, i) => {
      const was = a.sheet[i];
      const speed = Math.hypot(s[1] - was[1], s[2] - was[2]) / dt, growth = Math.abs(s[0] - was[0]) / dt;
      if (speed > 800 || growth > .5) jumps.push({ k, i, dt, speed: Math.round(speed), growth: +growth.toFixed(2) });
    });
    // Only a sheet that comes up, or goes back down, may change layers.
    const turned = i => (a.phase[i] === "out" && b.phase[i] === "up") || (a.phase[i] === "away" && b.phase[i] === "down");
    b.stacks.forEach((now, q) => {
      const was = a.stacks[q];
      if (!was.length || !now.length || was[0] === now[0] || !now.includes(was[0]) || !was.includes(now[0])) return;
      if (!turned(was[0]) && !turned(now[0])) pops.push({ k, from: was[0], to: now[0], phases: [a.phase, b.phase] });
    });
  }
  assert.deepEqual(jumps, [], "hovered sheets move without jumping");
  assert.deepEqual(pops, [], "sheets trade places only as a hovered one comes up or goes down");
  assert.ok(frames.some(frame => frame.phase.includes("up")), "a sheet held under the pointer comes up");
  assert.ok(frames.at(-1).phase.every(phase => !phase), "every sheet is back in the pile");
  return frames.length;
}

async function checkPapers(page, fixture, screenshot, reduced = false) {
  const desk = page.locator("[data-desk]");
  const lead = desk.locator('[data-front="true"]');
  const link = desk.locator('a[aria-current="true"]');
  const settle = async () => {
    await page.mouse.move(4, 5);
    await desk.evaluate(async el => {
      await new Promise(requestAnimationFrame);
      // Choosing a sheet as it rises replaces that animation, which rejects.
      let running;
      while ((running = el.getAnimations({ subtree: true }).filter(a => a.playState === "running")).length) {
        await Promise.allSettled(running.map(a => a.finished));
      }
    });
  };
  const geometry = () => desk.locator("[data-paper]").evaluateAll(nodes => nodes.map(node => {
    const box = node.getBoundingClientRect();
    return { x: box.left + box.width / 2 - innerWidth / 2, y: box.top + box.height / 2 - innerHeight / 2,
      width: box.width, transform: getComputedStyle(node).transform };
  }));
  const checkCentre = async i => {
    await settle();
    const papers = await geometry();
    assert.ok(Math.abs(papers[i].x) < 1 && Math.abs(papers[i].y) < 1, JSON.stringify(papers));
    assert.equal(papers[i].transform, "none");
    assert.equal(await lead.getAttribute("data-paper"), String(i));
    assert.equal(await link.count(), 1);
    assert.ok(await link.evaluate(el => document.activeElement === el), "the new central link owns keyboard input");
    if (page.viewportSize().width < 800) assert.ok(papers[i].width <= page.viewportSize().width * .78);
    return papers;
  };
  await settle();
  assert.equal(await desk.getAttribute("data-desk"), "stack");
  assert.equal(await desk.locator("button").count(), 4);
  assert.equal(await link.count(), 0);
  const pile = await geometry();
  const points = [];
  for (let i = 0; i < 4; i++) points.push(await paperTarget(page, i));
  await screenshot(reduced ? "mobile-pile" : "pile");
  const url = page.url();
  await page.mouse.move(points[1].x, points[1].y);
  await page.waitForTimeout(280);
  assert.equal(await link.count(), 0, "hover leaves the pile closed");
  await checkRaise(page, (name) => screenshot((reduced ? "mobile-" : "") + name));
  await page.locator("#journal header a").press("Shift+ArrowRight");
  assert.equal(await link.count(), 0);
  // Firefox may scroll its text selection to the top on Shift+Arrow, some
  // 30-100 ms after the key. Let that finish before returning to the room.
  await scrolled(page);
  await page.locator("#journal").evaluate(el => el.scrollIntoView({ behavior: "instant" }));
  await page.locator("#journal [data-stage]:not([data-busy], [inert])").waitFor();
  await lead.locator("button").click();
  assert.equal(page.url(), url, "the first press only unfolds the top sheet");
  const fan = await checkCentre(0);
  assert.ok(fan.slice(1).every(paper => Math.abs(paper.x) > 30), "other sheets fan out");
  assert.ok(Math.max(...fan.map(p => p.x)) - Math.min(...fan.map(p => p.x)) >
    Math.max(...pile.map(p => p.x)) - Math.min(...pile.map(p => p.x)) + 20, "the fan spans a larger arc");
  assert.ok(fan.at(-1).x < 0 && fan[1].x > 0);
  if (reduced) assert.equal(await desk.evaluate(el => el.getAnimations({ subtree: true }).length), 0);
  else {
    await checkShuffle(page, "next", () => page.keyboard.press("ArrowRight"));
    await checkCentre(1);
    await checkShuffle(page, "previous", () => page.keyboard.press("ArrowLeft"));
    await checkCentre(0);
    const rear = await paperTarget(page, 1);
    await page.mouse.move(rear.x - 3, rear.y);
    await page.mouse.move(rear.x, rear.y, { steps: 3 });
    await page.waitForTimeout(700);
    assert.equal(await desk.locator("[data-raised]").getAttribute("data-paper"), "1");
    await checkShuffle(page, "raised", async () => { await page.mouse.down(); await page.mouse.up(); });
    await checkCentre(1);
    await page.mouse.move(4, 5);
    await settle();
    // With 1 in front, the rear sheets of the fan are 0, 2 and 3.
    await checkHover(page, [await paperTarget(page, 0), await paperTarget(page, 2), await paperTarget(page, 3)]);
    await page.keyboard.press("ArrowLeft");
    await checkCentre(0);
  }
  await screenshot(reduced ? "mobile-fan" : "fan");
  await page.keyboard.press("Escape");
  await settle();
  assert.deepEqual(await geometry(), pile);
  assert.ok(await lead.locator("button").evaluate(el => el === document.activeElement));
  await page.locator("#journal header a").press("ArrowLeft");
  await checkCentre(3);
  for (const key of ["ArrowRight", "ArrowLeft", "ArrowRight"]) await page.keyboard.press(key);
  await checkCentre(0);
  await page.getByRole("button", { name: "上一篇文章" }).click();
  await checkCentre(3);
  await page.getByRole("button", { name: "下一篇文章" }).click();
  await checkCentre(0);
  const { width, height } = page.viewportSize();
  await page.mouse.move(width / 2, height / 2);
  await page.mouse.down();
  await page.mouse.move(width / 2 - 72, height / 2 + 2, { steps: 4 });
  await page.mouse.up();
  await checkCentre(1);
  assert.equal(page.url(), url);
  await page.keyboard.press("Escape");
  await settle();
  const target = await paperTarget(page, 1);
  if (reduced) await page.touchscreen.tap(target.x, target.y);
  else await page.mouse.click(target.x, target.y);
  await checkCentre(1);
  assert.equal(page.url(), url);
  assert.equal(await link.getAttribute("href"), "/posts/lenses");
  assert.equal(await lead.locator("img").count(), 0);
  assert.equal(await lead.locator("p").textContent(), "关于玻璃表面的反射。");
  const read = page.getByRole("link", { name: "阅读全文 镜片上的镀膜" });
  assert.equal(await read.getAttribute("href"), "/posts/lenses");
  await screenshot(reduced ? "mobile-selection" : "selection");
  const y = await page.evaluate(() => scrollY);
  if (reduced) await read.tap();
  else await link.click();
  await page.waitForURL(fixture.url + "/posts/lenses");
  await page.locator('h1[data-vt="title"]').first().waitFor();
  await page.goBack({ waitUntil: "networkidle" });
  await page.waitForFunction(y => document.readyState === "complete" && Math.abs(scrollY - y) < 2 &&
    document.activeElement.matches("[data-paper] a[aria-current]"), y);
  await page.locator('[data-desk="fan"] a[aria-current=true][href="/posts/lenses"]').waitFor();
  await settle();
  assert.equal(await lead.getAttribute("data-paper"), "1");
  if (!reduced) {
    for (const cut of (await intervals(page)).slice(2, 4)) {
      const t = cut.name === "journal" ? .75 : .25;
      await jump(page, cut.start + t * (cut.end - cut.start));
      const scale = await lead.evaluate(el => el.getBoundingClientRect().height / el.offsetHeight);
      assert.ok(scale > 1.05, "a coverless issue still drives the camera");
      await screenshot("coverless-" + cut.name);
    }
  }
}

async function paperMatrix(page, fixture, screenshot, visit) {
  const rows = fixture.collections.posts;
  const original = rows.slice();
  try {
    for (const count of [0, 1, 2, 3, 4]) {
      rows.splice(0, rows.length, ...original.slice(0, count).map(post => ({
        ...post, title: post.title + "长标题与MixedTypography".repeat(6),
        content: "这是导语。" + "摄影棚里用一支小灯，照亮桌面上的样张。".repeat(60),
      })));
      // A fresh history entry keeps the last article's Back state out of
      // these independent collection sizes, including in WebKit.
      await page.goto(fixture.url + "/?papers=" + count, { waitUntil: "networkidle" });
      for (const [width, height] of [[1440, 836], [390, 844], [320, 568]]) {
        await page.setViewportSize({ width, height });
        await visit("journal");
        const room = page.locator("#journal");
        const papers = room.locator("[data-paper]");
        assert.equal(await papers.count(), count);
        assert.equal(await room.locator("button").count(), count > 1 ? count + 2 : 0);
        if (!count) assert.ok(await room.getByText("暂无文章").isVisible());
        if (count) {
          assert.equal(await papers.first().locator("p").innerText(), "这是导语。");
          const copy = await papers.first().locator('[aria-hidden="true"]').last().textContent();
          assert.ok(copy.length <= 600 && copy.startsWith("摄影棚里"));
          assert.equal(await room.locator("[data-paper] a").count(), count === 1 ? 1 : 0);
          if (count === 1) assert.equal(await room.locator("[data-paper] a").getAttribute("href"), "/posts/fixture-post");
          for (let i = 0; i < count; i++) await paperTarget(page, i);
        }
        await screenshot("papers-" + count + "-" + width);
        if (count > 1) {
          await room.press("ArrowRight");
          await page.waitForTimeout(760);
          assert.equal(await room.locator('[data-front="true"] a').getAttribute("href"), "/posts/lenses");
          if (count === 2) assert.ok((await papers.first().boundingBox()).x > (await papers.last().boundingBox()).x);
          await screenshot("fan-" + count + "-" + width);
          await page.keyboard.press("Escape");
          await page.waitForTimeout(760);
        }
      }
    }
  } finally { rows.splice(0, rows.length, ...original); }
}

// Use the actual sticky travel and negative scroll margins so that tests
// exercise the same stops as fragments and PageDown at every viewport.
async function checkTransitions(page, screenshot) {
  const { width, height } = page.viewportSize();
  const peaks = {}, alignment = [], darkScenes = [];
  const cuts = await intervals(page);
  // The first scroll sends for the plates of every room. Wait for them, or one
  // position holds more layers on the way back than it did on the way there.
  await jump(page, cuts[0].end);
  await page.waitForFunction(() => [...document.querySelectorAll("[data-exhibition] > section")].every(room =>
    room.querySelector("[data-state]") && !room.querySelector("[data-state]:not([data-ready])")), null, { timeout: 15000 });
  const frame = () => page.evaluate(() => ({
    exposures: [...document.querySelectorAll("[data-state] img")].map(plate => getComputedStyle(plate).opacity),
    position: document.querySelector("[data-cut]")?.style.transform,
    cameras: [...document.querySelectorAll("[data-scene]")].map(node => node.style.transform),
    blends: [...document.querySelectorAll("[data-cut] img")].map(node => node.style.opacity),
    portal: getComputedStyle(document.querySelector("#profile [data-stage] > div")).clipPath,
    monitor: [...document.querySelectorAll("#laboratory [data-state] > picture")].map(node => node.style.transform),
  }));
  for (const cut of cuts) {
    const id = cut.name;
    const at = p => jump(page, cut.start + p * (cut.end - cut.start));
    await at(1);
    await page.waitForFunction(id => {
      const room = document.getElementById(id);
      const layers = room.querySelectorAll("[data-state]");
      return layers.length > 1 && [...layers].every(node => node.hasAttribute("data-ready")) &&
        !room.querySelector("[data-stage]").matches("[data-busy], [inert]") && Math.abs(Number(getComputedStyle(layers[layers.length - 1].querySelector("img")).opacity) - 1) < .001;
    }, id, { timeout: 6000 });
    if (id === "laboratory") {
      await page.locator('[data-live="true"]').waitFor();
      await page.locator('#laboratory [data-preview-state="unverified"]').waitFor();
      await checkLayout(page, 3);
    }
    const room = page.locator("#" + id);
    if (width < 800) {
      assert.ok(await room.locator("[data-scene] picture img").evaluateAll(images => images.every(img => /-1280\.(avif|webp)$/.test(img.currentSrc))),
        "phones select only 1280 plates in " + id);
    }
    if (id === "photography" || id === "cinema") {
      assert.ok(await room.locator("[data-frame], [data-scene] a").evaluateAll(frames => frames.every(frame => {
        const rect = frame.getBoundingClientRect();
        return rect.left >= 0 && rect.top >= 0 && rect.right <= innerWidth && rect.bottom <= innerHeight;
      })), "the complete frame or screen fits at " + width);
      await page.waitForFunction(id => {
        const layer = document.querySelector("#" + id + " [data-bounce]");
        return layer?.style.backgroundColor && layer.style.getPropertyValue("--mask");
      }, id, { timeout: 5000 });
      assert.ok(await room.locator("[data-bounce]").evaluate(node => {
        const style = getComputedStyle(node);
        return node.style.backgroundColor && style.mixBlendMode === "screen" && (style.maskImage || style.webkitMaskImage).includes("bounce");
      }), "reflected light has a decoded alpha mask in " + id);
    }
    let middle, previous, beforeBlend, peak = 0, band = 0, error = 0;
    // Measure every hundredth at the reference deployment size in each engine.
    // Other sizes retain the pixel, alignment, reverse and GPU checks.
    const steps = width === 1440 ? 100 : 20;
    for (let i = 0; i <= steps; i++) {
      const p = i / steps;
      await at(p);
      if (p > 0 && p < 1) {
        error = Math.max(error, await registration(page, id, p));
        if (p === .5) {
          if (id === "cinema" || id === "journal") await checkReels(page);
          middle = await frame();
          assert.ok(await page.locator("[data-exhibition] > section, [data-stage], [data-scene]").evaluateAll(nodes =>
            nodes.every(node => [null, "::before", "::after"].every(pseudo => {
              const style = getComputedStyle(node, pseudo);
              return !/gradient/.test([style.backgroundImage, style.maskImage, style.webkitMaskImage].join(""));
            }))), "no gradient or fog band at " + id);
        }
      }
      if (p === 1) {
        assert.ok(await room.locator("[data-stage]").evaluate(stage => !stage.matches("[data-busy], [inert]")));
        assert.ok(await room.locator("[data-scene]").evaluate(el => new DOMMatrix(getComputedStyle(el).transform).isIdentity), "no residual transform at rest");
        assert.equal(await page.locator("[data-cut]:visible").count(), 0);
      }
      const png = i % (steps / 10) === 0 ? await screenshot(width + "-" + id + "-" + Math.round(p * 100)) :
        await page.screenshot({ style: "nextjs-portal{display:none!important}" });
      const pixels = await sharp(png).removeAlpha().raw().toBuffer();
      const sample = exposure(pixels, previous, width, height);
      previous = pixels;
      if (steps === 100) {
        if (p === .4) beforeBlend = pixels;
        if (p === .6 && (id === "cinema" || id === "journal")) {
          assert.ok(exposure(pixels, beforeBlend, width, height).difference > 24, "a hard switch would fail in " + id);
        }
        peak = Math.max(peak, sample.difference);
        // At full resolution the moving type and blinds peak near 20.
        // Skipping the actual dissolve in this fixture measures 78–85.
        assert.ok(sample.difference < 24, "Hard cut " + JSON.stringify({ id, width, p, ...sample }));
      }
      if (p >= .05 && p <= .95) {
        band = Math.max(band, sample.band);
        assert.ok(sample.band <= .35, "Black band " + JSON.stringify({ id, width, p, ...sample }));
      }
    }
    // Trigger measurement in the middle of a projected frame, then approach
    // the same position from the opposite side. Neither path may compound zoom.
    await at(.62);
    await page.evaluate(() => window.dispatchEvent(new Event("resize")));
    await at(.5);
    assert.deepEqual(await frame(), middle, "reverse motion restores the same state at " + id);
    await screenshot("reverse-" + width + "-" + id);
    peaks[id] = { steps, peak: steps === 100 ? peak : undefined, band, error };
    if (id === "laboratory") {
      await at(.25);
      darkScenes.push(await checkMoonlight(page, screenshot));
    }
    if (id === "profile") {
      await at(.17);
      alignment.push(await checkMonitorPaint(page, screenshot, "paint-" + width));
      for (const p of [.05, .16, .185, .25, .35, .4, .5, .6, .7, .8, .86, .9, 1]) {
        await at(p);
        if ([.185, .25, .4, .5, .6, .7, .8].includes(p)) alignment.push({ e: p, ...await checkPortal(page) });
        const open = await room.evaluate(el => {
          const progress = el.getBoundingClientRect().top / parseFloat(getComputedStyle(el).scrollMarginTop);
          return el.hasAttribute("data-open") === (progress >= .87);
        });
        assert.ok(open, "studio releases only after the screen covers the viewport");
        if (p === .6 && width < height) {
          assert.ok(await page.locator("#profile header").evaluate(el => Number(getComputedStyle(el.parentElement).opacity) > .95),
            "portrait transition reveals the biography with the desk");
        }
        await screenshot("e-" + width + "-" + p);
      }
    }
    console.log("PASS", width, id, JSON.stringify(peaks[id]));
  }
  return { width, height, cuts, peaks, alignment, darkScenes };
}

async function checkSnap(page) {
  const landed = () => page.waitForFunction(() => {
    const room = document.getElementById("cinema");
    return room && !room.querySelector("[data-stage]").matches("[data-busy], [inert]") &&
      Math.abs(room.getBoundingClientRect().top - parseFloat(getComputedStyle(room).scrollMarginTop)) < 2;
  }, null, { timeout: 3000 });
  const middle = async () => {
    const cut = (await intervals(page))[1];
    await page.evaluate(y => scrollTo({ top: y, behavior: "instant" }), cut.start + .62 * (cut.end - cut.start));
    return page.evaluate(() => scrollY);
  };
  const paused = async label => {
    const y = await middle();
    await page.waitForTimeout(1450);
    assert.equal(await page.evaluate(() => scrollY), y, "snap blocked by " + label);
  };
  await page.keyboard.press("ArrowDown");
  await scrolled(page);
  await page.keyboard.press("Shift");
  await paused("keyboard");
  await page.evaluate(() => window.dispatchEvent(new Event("touchstart")));
  await page.locator("#cinema").evaluate(el => el.scrollIntoView({ behavior: "instant" }));
  await paused("active touch");
  // No scroll follows the last touchend when the finger stopped before
  // lifting. A remaining touch must still keep the stage stationary.
  const held = await page.evaluate(() => {
    window.dispatchEvent(Object.assign(new Event("touchend"), { touches: [{}] }));
    return scrollY;
  });
  await page.waitForTimeout(800);
  assert.equal(await page.evaluate(() => scrollY), held);
  await page.evaluate(() => window.dispatchEvent(Object.assign(new Event("touchend"), { touches: [] })));
  await landed();
  await page.evaluate(() => {
    const input = document.createElement("input");
    input.id = "snap-test";
    input.style.position = "fixed";
    document.body.appendChild(input);
    input.focus({ preventScroll: true });
  });
  await page.locator("#cinema").evaluate(el => el.scrollIntoView({ behavior: "instant" }));
  await paused("input");
  await page.locator("#snap-test").evaluate(node => node.remove());
  await page.evaluate(() => {
    const dialog = document.createElement("dialog");
    dialog.id = "snap-modal";
    document.body.appendChild(dialog);
    dialog.showModal();
  });
  await page.locator("#cinema").evaluate(el => el.scrollIntoView({ behavior: "instant" }));
  await paused("modal dialog");
  await page.locator("#snap-modal").evaluate(dialog => { dialog.close(); dialog.remove(); });
  await page.locator("#cinema").evaluate(el => el.scrollIntoView({ behavior: "instant" }));
  const start = await middle();
  await page.waitForTimeout(310);
  assert.equal(await page.evaluate(() => scrollY), start);
  await page.waitForFunction(y => scrollY > y + 4, start, { timeout: 1600 });
  await page.evaluate(() => window.dispatchEvent(new Event("touchstart")));
  const stopped = await page.evaluate(() => scrollY);
  await page.waitForTimeout(850);
  assert.equal(await page.evaluate(() => scrollY), stopped, "touch interrupts a running snap");
  await page.evaluate(() => window.dispatchEvent(Object.assign(new Event("touchcancel"), { touches: [] })));
  await landed();
  await middle();
  await landed();
}

// A mouse wheel moves the page in steps. The camera glides after it, without
// jumping at a step or stopping between two, and a cut left half-done finishes
// the way the visitor was going, even when the stop behind is nearer.
async function checkGlide(page) {
  const landed = id => page.waitForFunction(id => {
    const room = document.getElementById(id);
    return !room.querySelector("[data-stage]").matches("[data-busy], [inert]") &&
      Math.abs(room.getBoundingClientRect().top - parseFloat(getComputedStyle(room).scrollMarginTop)) < 2;
  }, id, { timeout: 4000 });
  const cut = (await intervals(page)).find(item => item.name === "cinema");
  await page.keyboard.press("Shift");
  await page.evaluate(y => scrollTo({ top: y, behavior: "instant" }), cut.start - 4);
  await page.waitForTimeout(900);
  await page.mouse.move(300, 300);
  const recording = page.evaluate(() => new Promise(resolve => {
    const scene = document.querySelector('[data-scene="gallery"]'), log = [], start = performance.now();
    // Each frame has a time of its own. Firefox rounds the clock, and two reads can agree.
    requestAnimationFrame(function tick(t) {
      log.push({ t, y: scrollY, scale: new DOMMatrix(getComputedStyle(scene).transform).a });
      if (performance.now() - start < 760) requestAnimationFrame(tick);
      else resolve(log);
    });
  }));
  for (let i = 0; i < 4; i++) {
    await page.mouse.wheel(0, 100);
    await page.waitForTimeout(110);
  }
  const log = await recording;
  assert.ok(log.at(-1).scale > 1.6, "the wheel drives the camera " + JSON.stringify(log.at(-1)));
  const speeds = log.slice(1).map((now, i) => Math.log(now.scale / log[i].scale) / (now.t - log[i].t) * 1000);
  // A step taken at once is worth 15-19 a second. Gliding peaks near 3.
  assert.ok(Math.max(...speeds) < 8, "the camera never jumps with a wheel step " + Math.max(...speeds));
  assert.ok(Math.min(...speeds) > -.05, "the camera never swings back " + Math.min(...speeds));
  await landed("cinema");
  await page.mouse.wheel(0, -300);
  await landed("photography");
  // A nudge that barely starts a cut is undone.
  await page.locator("#cinema").evaluate(el => el.scrollIntoView({ behavior: "instant" }));
  await page.waitForTimeout(300);
  const stop = await page.evaluate(() => scrollY);
  await page.mouse.wheel(0, -60);
  await page.waitForFunction(y => scrollY < y - 30, stop);
  await landed("cinema");
  // So is one off a home screen longer than the window. It goes back to its end, not to its top.
  const long = await page.addStyleTag({ content: "#home { min-height: 260vh !important; }" });
  const { start } = (await intervals(page))[0];
  await page.evaluate(y => scrollTo({ top: y, behavior: "instant" }), start);
  await page.waitForTimeout(300);
  await page.mouse.wheel(0, 40);
  await page.waitForFunction(y => scrollY > y + 20, start);
  await page.waitForTimeout(1300);
  await scrolled(page);
  assert.ok(start > 400 && Math.abs(await page.evaluate(() => scrollY) - start) < 2, "a long home screen stays where it was left");
  // A key leaves no direction to go on in. The nearer stop is still the end of the home screen.
  await page.keyboard.press("Shift");
  await page.waitForTimeout(900);
  await page.evaluate(y => scrollTo({ top: y, behavior: "instant" }), start + 60);
  await page.waitForTimeout(1500);
  await scrolled(page);
  assert.ok(Math.abs(await page.evaluate(() => scrollY) - start) < 2, "a small move without a direction returns there too");
  await long.evaluate(style => style.remove());
  await page.locator("#cinema").evaluate(el => el.scrollIntoView({ behavior: "instant" }));
  await landed("cinema");
  return Math.max(...speeds);
}

// The author's menu and the appearance button float over every room. No text or
// control may come close to them or to the room index, at any window size.
async function checkTools(browser, fixture, engine) {
  const context = await browser.newContext({ viewport: { width: 1512, height: 860 } });
  await context.addCookies([{ name: "author_device", value: "1", url: fixture.url }]);
  const page = await context.newPage();
  await page.goto(fixture.url, { waitUntil: "networkidle" });
  await page.locator(".author-menu-floating").waitFor();
  const pair = await page.locator(".author-menu-floating > button, .bg-control-floating > button").evaluateAll(tools =>
    tools.map(tool => { const { width, height, bottom } = tool.getBoundingClientRect(); return { width, height, bottom }; }));
  assert.deepEqual(pair, [pair[0], pair[0]], "both tools share one size and line");
  for (const [width, height] of [[1920, 1080], [1512, 860], [1280, 720], [1024, 768], [1000, 581], [844, 390], [820, 1180], [390, 844], [375, 667], [320, 568]]) {
    await page.setViewportSize({ width, height });
    for (const id of ["photography", "cinema", "journal", "laboratory", "profile"]) {
      await page.locator("#" + id).evaluate(el => el.scrollIntoView({ behavior: "instant" }));
      await page.locator("#" + id + " [data-stage]:not([data-busy])").waitFor();
      const crowded = await page.evaluate(id => {
        const box = el => {
          if (/^(A|BUTTON|IMG)$/.test(el.tagName)) return el.getBoundingClientRect();
          const range = document.createRange();
          range.selectNodeContents(el);
          return range.getBoundingClientRect();
        };
        const tools = [...document.querySelectorAll(".bg-control-floating > button, .author-menu-floating > button, nav[aria-label=首页展区]")]
          .map(el => el.getBoundingClientRect()).filter(rect => rect.width);
        return [...document.querySelectorAll("#" + id + " :is(a, button, h2, h3, p, strong)")]
          .filter(el => !el.closest("[data-scene], dialog, noscript") && el.checkVisibility({ visibilityProperty: true }))
          .filter(el => {
            const a = box(el);
            return a.width && a.bottom > 0 && a.top < innerHeight &&
              tools.some(b => Math.max(b.left - a.right, a.left - b.right, b.top - a.bottom, a.top - b.bottom) < 10);
          }).map(el => el.getAttribute("aria-label") ?? el.textContent.trim());
      }, id);
      assert.deepEqual(crowded, [], id + " keeps clear of the floating tools at " + width + "×" + height);
      if (width === 1512) await page.screenshot({ path: path.join(fixture.output, engine + "-tools-" + id + ".png") });
    }
  }
  // The arrows sit in the middle of their buttons, and the row on the tools' line.
  await page.setViewportSize({ width: 1512, height: 860 });
  await page.locator("#journal").evaluate(el => el.scrollIntoView({ behavior: "instant" }));
  const row = await page.locator("#journal [aria-label=上一篇文章], #journal [aria-label=下一篇文章]").evaluateAll(buttons => buttons.map(button => {
    const middle = rect => [rect.left + rect.width / 2, rect.top + rect.height / 2];
    const [x, y] = middle(button.getBoundingClientRect()), [cx, cy] = middle(button.querySelector("path").getBoundingClientRect());
    const tool = middle(document.querySelector(".bg-control-floating > button").getBoundingClientRect());
    return { x: Math.abs(x - cx), y: Math.abs(y - cy), line: Math.abs(y - tool[1]) };
  }));
  assert.ok(row.every(({ x, y, line }) => x < 1 && y < .6 && line < .6), "arrows are centred, in line with the tools " + JSON.stringify(row));
  await context.close();
}

async function main() {
  // HOME_ENGINE=firefox or webkit checks one engine, on ports of its own, so that
  // both can run side by side.
  const only = process.env.HOME_ENGINE;
  const offset = only === "webkit" ? 10 : 0;
  const fixture = await startFixture({ name: "home-exhibition" + (only ? "-" + only : ""),
    cmsPort: 18241 + offset, apiPort: 18242 + offset, webPort: 13241 + offset });
  const preview = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/html;charset=utf-8" });
    res.end(`<!doctype html><body style="margin:0;background:#101827;color:white;font:54px system-ui">
      <h1 style="margin:0;font-size:24px">色彩实验</h1><script>document.body.style.background="#32a87f"</script>`);
  });
  const data = fixture.collections;
  const report = [], transitions = [];
  try {
    await new Promise((resolve, reject) => preview.once("error", reject).listen(0, "127.0.0.1", resolve));
    const previewUrl = "http://127.0.0.1:" + preview.address().port;
    for (const [i, name] of ["studio", "cinema", "gallery"].entries()) {
      const bytes = await fs.readFile(path.join("apps/web/public/home", name, ["morning", "house", "lit"][i] + "-1280.webp"));
      const upload = new FormData();
      upload.append("file", new Blob([bytes], { type: "image/webp" }), name + ".webp");
      const file = (await (await fetch(fixture.cmsUrl + "/files", { method: "POST", body: upload })).json()).data;
      data.album_photos.push({ id: i + 1, album_id: 1, sdr_image: file.id, published: true, caption: ["午后的光", "镜片组", "展厅"][i] });
      data.video_projects.push({ id: i + 1, slug: name, published: true, title: ["窗外的光", "光路", "墙上的风景"][i], masters: [], cover_image: file.id });
      // The preview URL differs from both the public link and the blog origin.
      data.external_projects.push({ id: i + 1, url: fixture.url + "/" + name,
        title: ["色彩管理与显示变换的实时预览", "摄影镜头与景深的互动演示工具", "电影摄影机的动态范围测量指南"][i],
        group_name: "色彩与影像", description: "探索不同色域的边界。在多种显示设备上比较色彩和明暗变化。",
        open_mode: i === 2 ? "external" : "iframe", sort_order: i, published: true,
        preview_url: i ? null : previewUrl, preview_enabled: i === 0, cover_image: i ? file.id : null, created_at: "2026-11-0" + (i + 1) });
    }
    data.site_settings[0].home_portfolio = { albumIds: [1], minSeconds: 8, maxSeconds: 15, focus: {} };
    Object.assign(data.posts[0], { title: "当日光穿过百叶窗", cover_image: data.album_photos[0].sdr_image,
      content: "## 午后\n\n在工作室里，记录光线的变化。", category: "摄影", created_at: "2026-11-12" });
    data.posts.push({ id: 2, title: "镜片上的镀膜", slug: "lenses", published: true, content: "关于玻璃表面的反射。", category: "光学" });
    data.posts.push({ id: 3, title: "银幕上的夜色", slug: "cinema", published: true, content: "一次放映记录。" },
      { id: 4, title: "镜头与画幅", slug: "frame", published: true, content: "相同的景物，试一试不同的构图。", cover_image: data.album_photos[1].sdr_image });
    data.posts.forEach((post, i) => { post.sort_order = i + 1; });
    for (const [i, title] of ["穿过街巷", "夜幕降临"].entries()) {
      data.video_projects.push({ id: i + 4, title, slug: "film-" + i, published: true, cover_image: data.album_photos[i + 1].sdr_image });
      data.video_masters.push({ id: i + 20, project_id: i + 4, type: "sdr", hls_url: "/media/mock/playlist.m3u8",
        verification_status: "ready", resolution_height: 1080 });
    }
    for (const engine of [firefox, webkit].filter(engine => !only || engine.name() === only)) {
      const browser = await engine.launch({ headless: true });
      const page = await browser.newPage({ viewport: { width: 1280, height: 850 }, hasTouch: true });
      const errors = [];
      page.on("pageerror", error => errors.push(error.message));
      page.on("console", msg => {
        if (/Failed to compile|Failed to link|SHADER_INFO_LOG|hydration-mismatch|A tree hydrated/.test(msg.text())) errors.push(msg.text());
      });
      const screenshot = (name, css = "") => page.screenshot({ path: path.join(fixture.output, engine.name() + "-" + name + ".png"),
        style: "nextjs-portal { display:none!important } " + css });
      const visit = async id => {
        await page.locator("#" + id).evaluate(el => el.scrollIntoView({ behavior: "instant" }));
        await page.waitForTimeout(380);
      };
      try {
        const requests = [];
        page.on("request", request => requests.push(request.url()));
        await page.goto(fixture.url, { waitUntil: "networkidle" });
        assert.ok(!requests.some(url => url.endsWith(".glb")));
        assert.equal(await page.locator("#laboratory picture").count(), 0);
        await page.mouse.wheel(0, 200);
        await page.waitForFunction(() => scrollY > 0);
        assert.equal(await page.locator("dialog[open]").count(), 0);
        await page.evaluate(() => scrollTo({ top: 0, behavior: "instant" }));
        await visit("photography");
        const fits = async (locator, title) => {
          const rect = await locator.boundingBox();
          const { height, width } = page.viewportSize();
          assert.ok(rect && rect.y >= -1 && rect.y + rect.height <= height + 1 && rect.x >= -1 && rect.x + rect.width <= width + 1, title);
        };
        const fullscreen = page.getByRole("button", { name: "全屏", exact: true });
        await fits(fullscreen, "the first rest includes the controls");
        assert.equal(await page.locator("[data-cut]:visible").count(), 0);
        await page.evaluate(() => scrollTo({ top: 0, behavior: "instant" }));
        const navigation = page.getByRole("navigation", { name: "首页展区" });
        const boundaries = ["photography", "cinema", "journal", "laboratory", "profile"];
        assert.deepEqual(await page.locator("[data-exhibition] header > div > span[aria-hidden]").allTextContents(),
          ["01 摄影", "02 视频", "03 文章", "04 实验室", "05 简介"]);
        for (const [i, name] of ["全部相簿", "全部视频", "全部文章", "全部项目"].entries()) {
          const link = page.locator("#" + boundaries[i] + " header a");
          assert.equal(await link.textContent(), name + " →");
        }

        const landed = id => page.waitForFunction(id => {
          const room = document.getElementById(id);
          return room && Math.abs(room.getBoundingClientRect().top - parseFloat(getComputedStyle(room).scrollMarginTop)) < 2 &&
            !room.querySelector("[data-stage]").matches("[data-busy], [inert]");
        }, id);
        assert.ok(await page.locator("[data-exhibition] > section").evaluateAll(rooms =>
          rooms.every(room => parseFloat(getComputedStyle(room).scrollMarginTop) < 0)), "Each room has an entrance");
        await page.getByRole("link", { name: "往下看作品" }).click();
        await page.locator('[data-cut="photography"]:visible').waitFor();
        assert.equal(new URL(page.url()).hash, "#photography");
        await landed("photography");
        await page.keyboard.press("PageDown");
        await landed("cinema");
        await checkReels(page);
        assert.equal(await page.evaluate(() => document.activeElement.id), "cinema");
        assert.ok((await page.locator("#cinema").innerText()).includes("1080p / SDR"));
        assert.ok(!requests.some(url => url.includes("/media/mock/")), "a preview never starts the HLS player");
        // A long hop covers the instantaneous move. It must never scroll
        // quickly through the intervening room stops.
        const positions = await page.evaluateHandle(() => {
          const ys = [scrollY];
          const record = () => ys.push(scrollY);
          addEventListener("scroll", record);
          return () => { removeEventListener("scroll", record); return ys; };
        });
        await navigation.getByRole("link", { name: "简介" }).click();
        await page.waitForFunction(() => Number(document.querySelector("[data-shutter]").style.opacity) > .3);
        await landed("profile");
        await page.waitForFunction(() => Number(document.querySelector("[data-shutter]").style.opacity) === 0);
        const ys = await positions.evaluate(stop => stop());
        await positions.dispose();
        assert.equal(new Set(ys).size, 2, "long jumps skip the intermediate rooms");
        assert.equal(new URL(page.url()).hash, "#profile");
        await navigation.getByRole("link", { name: "视频" }).click();
        await landed("cinema");
        await navigation.getByRole("link", { name: "文章" }).click();
        await landed("journal");
        await page.keyboard.press("PageUp");
        await landed("cinema");
        await page.keyboard.press("PageUp");
        await landed("photography");
        await page.mouse.move(10, 10);
        await visit("photography");
        const photo = page.locator('#photography button[data-frame="0"]');
        await photo.waitFor();
        const tone = () => page.locator("#photography [data-bounce]").evaluate(el => el.style.backgroundColor);
        await page.waitForFunction(() => document.querySelector("#photography [data-bounce]")?.style.backgroundColor);
        const original = await tone();
        await screenshot("gallery");
        const firstTitle = await photo.getAttribute("aria-label");
        assert.equal(await page.evaluate(() => document.activeElement.id), "photography");
        await page.keyboard.press("ArrowRight");
        await page.waitForFunction(label => document.querySelector('#photography [data-frame="0"]').getAttribute("aria-label") !== label, firstTitle, { timeout: 2000 });
        await page.getByRole("button", { name: "下一张照片", exact: true }).press("ArrowLeft");
        assert.equal(await photo.getAttribute("aria-label"), firstTitle);
        await photo.hover();
        await page.mouse.wheel(67, 0);
        await page.waitForFunction(label => document.querySelector('#photography [data-frame="0"]').getAttribute("aria-label") !== label, firstTitle);
        await page.mouse.wheel(58, 0);
        await page.getByRole("button", { name: "上一张照片" }).click();
        assert.equal(await photo.getAttribute("aria-label"), firstTitle, "one lateral gesture advances a single work");
        await page.waitForFunction(color => document.querySelector("#photography [data-bounce]").style.backgroundColor === color, original);
        const width = (await photo.boundingBox()).width;
        await page.evaluate(() => scrollBy({ top: 150, behavior: "instant" }));
        await page.waitForTimeout(100);
        assert.equal((await photo.boundingBox()).width, width, "The wall does not zoom during the hold");
        await page.getByRole("button", { name: "下一张照片" }).click();
        await page.waitForFunction(color => document.querySelector("#photography [data-bounce]").style.backgroundColor !== color, original);
        await photo.click();
        await page.locator("dialog[open] img").waitFor();
        await page.keyboard.press("Escape");
        await page.locator("dialog[open]").waitFor({ state: "hidden" });
        const at = async (id, remaining) => {
          const cut = (await intervals(page)).find(item => item.name === id);
          await jump(page, cut.end - (cut.end - cut.start) * remaining);
        };
        for (const [fraction, label] of [[.74, "摄影"], [.58, "摄影"], [.42, "视频"], [.58, "摄影"]]) {
          await at("cinema", fraction);
          assert.equal(await navigation.locator("[aria-current]").getAttribute("aria-label"), label);
        }
        for (const [id, fraction] of [["photography", .72], ["cinema", .83], ["journal", .68]]) {
          await at(id, fraction);
          await page.locator('[data-cut="' + id + '"]:visible').waitFor({ timeout: 4000 });
          await screenshot("match-" + id);
        }
        await at("photography", .34);
        assert.ok(await page.locator('[data-cut="photography"]:visible').evaluate(layer => getComputedStyle(layer).pointerEvents === "none"));
        assert.equal(await page.locator("#photography [data-stage]").evaluate(stage => getComputedStyle(stage).pointerEvents), "none");
        await page.keyboard.press("Tab");
        assert.equal(await page.locator("#photography [data-stage]").evaluate(stage => stage.inert), true, "the keyboard finds nothing in a moving room");
        const screen = page.locator('#cinema [data-scene] a[aria-label^=观看]');
        await at("laboratory", .61);
        await screenshot("standby");
        await at("laboratory", .32);
        await screenshot("power-on");
        // Two large opposite inputs must cancel instead of replaying a queue
        // of partial reveals over the next room.
        await page.evaluate(() => {
          for (const id of ["journal", "photography", "profile", "cinema"]) {
            document.getElementById(id).scrollIntoView({ behavior: "instant" });
          }
        });
        await page.waitForTimeout(480);
        assert.equal(await navigation.locator("[aria-current]").getAttribute("aria-label"), "视频");
        assert.equal(await page.locator("[data-cut]:visible").count(), 0);
        await checkSnap(page);
        const glided = await checkGlide(page);
        // The stage can share its section with editing controls. Their native
        // arrow keys must keep working without advancing the playlist.
        await page.locator("#cinema header").evaluate(header => {
          const group = document.createElement("div");
          group.dataset.testEditors = "";
          group.style.position = "absolute";
          group.innerHTML = '<input value="test"><div role="slider" tabindex="0"></div><div contenteditable="true">test</div>';
          header.appendChild(group);
        });
        const editors = page.locator("[data-test-editors]");
        const originalVideo = await screen.getAttribute("href");
        for (const editor of ["input", "[role=slider]", "[contenteditable]"]) {
          await editors.locator(editor).press("ArrowRight");
          assert.equal(await screen.getAttribute("href"), originalVideo);
        }
        await editors.evaluate(group => group.remove());

        const checkSelection = async (id, title, href, unit) => {
          const room = page.locator("#" + id);
          const current = room.locator('[data-selected="true"] a[aria-current="true"]');
          const initial = await current.getAttribute("href");
          const choice = room.getByRole("button", { name: "切换到 " + title, exact: true });
          await choice.hover();
          await page.waitForTimeout(260);
          assert.equal(await current.getAttribute("href"), initial, "dwelling over a thumbnail does not select it");
          await choice.focus();
          await page.keyboard.press("Shift+ArrowRight");
          assert.equal(await current.getAttribute("href"), initial, "focus and modified keys leave the stage alone");
          // Firefox may move the document selection (and viewport) on
          // Shift+Arrow. Re-enter the hold for the next, unmodified key.
          await visit(id);
          const last = room.locator("[data-selected]").last();
          await room.locator("header a").press("ArrowLeft");
          assert.equal(await last.getAttribute("data-selected"), "true", "left wraps from the heading to the last work");
          await current.press("ArrowRight");
          assert.equal(await current.getAttribute("href"), initial);
          await page.keyboard.press("ArrowLeft");
          assert.equal(await last.getAttribute("data-selected"), "true");
          await page.keyboard.press("ArrowRight");
          assert.equal(await current.getAttribute("href"), initial, "keyboard navigation survives replacing a focused link");
          await room.getByRole("button", { name: "上一" + unit }).click();
          assert.equal(await last.getAttribute("data-selected"), "true");
          await room.getByRole("button", { name: "下一" + unit }).click();
          assert.equal(await current.getAttribute("href"), initial);

          const before = page.url();
          await choice.click();
          assert.equal(page.url(), before);
          assert.equal(await current.getAttribute("href"), href);
          assert.equal(await page.evaluate(() => document.activeElement.pathname), href, "the replacement stage accepts the next key");
          return current;
        };
        const href = "/videos/studio";
        const film = await checkSelection("cinema", "窗外的光", href, "部视频");
        assert.equal(await screen.getAttribute("href"), href);
        assert.equal(await page.locator("#cinema a", { hasText: "观看" }).getAttribute("href"), href);
        await screenshot("video");
        const before = await page.evaluate(() => scrollY);
        await film.click();
        await page.waitForURL(fixture.url + href);
        // The URL can change while Next is still fetching the destination
        // chunk. Returning then cancels hydration and races scroll restoration.
        await page.locator('h1[data-vt="title"]').first().waitFor();
        await page.goBack({ waitUntil: "networkidle" });
        await page.waitForFunction(y => document.getElementById("cinema") && Math.abs(scrollY - y) < 3, before);
        await page.waitForFunction(path => document.querySelector('#cinema [data-selected="true"] a')?.pathname === path, href);
        await visit("journal");
        await checkPapers(page, fixture, screenshot);
        await visit("laboratory");
        await page.locator("#laboratory").getByText(/探索不同色域的边界/).first().waitFor();
        const idle = await checkBench(page, fixture, screenshot, requests);
        await visit("laboratory");
        await page.mouse.move(110, 400);
        const labTop = await page.evaluate(() => scrollY);
        await page.mouse.wheel(0, -110);
        await page.waitForFunction(y => scrollY < y - 65, labTop);
        await page.waitForFunction(y => Math.abs(scrollY - y) < 2, labTop, { timeout: 3500 });
        await page.evaluate(() => scrollBy({ top: 300, behavior: "instant" }));
        await page.waitForTimeout(500);
        await screenshot("lab");
        const monitor = page.locator("#laboratory canvas");
        await page.mouse.wheel(0, 45);
        await page.waitForTimeout(350);
        assert.equal(await page.locator("[data-bench]").getAttribute("data-index"), "0", "scroll inside the hold preserves the work");
        await visit("profile");
        await page.locator("#laboratory iframe").waitFor({ state: "detached" });
        assert.ok(!requests.some(url => /playcanvas|home-optics|lens\.glb/i.test(url)));
        await screenshot("profile");
        await page.getByRole("link", { name: "回到顶部", exact: true }).click();
        await page.waitForFunction(() => scrollY < 2);
        for (const viewport of [{ width: 1920, height: 1080 }, { width: 1280, height: 720 }, { width: 1366, height: 768 }, { width: 1024, height: 640 },
          { width: 1050, height: 490 }, { width: 740, height: 375 }, { width: 640, height: 360 }]) {
          await page.setViewportSize(viewport);
          await page.mouse.move(10, 10);
          await page.waitForTimeout(490);
          await visit("photography");
          await fits(fullscreen, "photo commands fit at " + viewport.width);
          if (viewport.width / viewport.height <= 2) {
            const clearance = await page.locator("#photography").evaluate(room => {
              const plate = room.querySelector("[data-scene]").getBoundingClientRect();
              const heading = room.querySelector("header > div").getBoundingClientRect();
              const frame = room.querySelector('[data-frame="-1"]').getBoundingClientRect();
              // The lower lip of the track light is 8.6% down this plate.
              return Math.min(heading.top - plate.top - .086 * plate.height, frame.top - heading.bottom);
            });
            assert.ok(clearance > 0, "heading clears the track light and left print at " + viewport.width);
          }
          assert.ok(await fullscreen.evaluate(button => {
            const box = button.getBoundingClientRect();
            return [...document.querySelectorAll(".bg-control-floating button, .author-menu-floating button")].every(tool => {
              const rect = tool.getBoundingClientRect();
              return !rect.width || box.right <= rect.left || box.bottom <= rect.top || box.top >= rect.bottom;
            });
          }), "the full-screen button clears the floating tools at " + viewport.width);
          await screenshot("first-" + viewport.width);
          await visit("cinema");
          await fits(page.locator('#cinema [data-selected] :is(a, button):visible').last(), "last film fits at " + viewport.width);
          if (viewport.width >= 1280 && viewport.height >= 720) {
            const playlist = await page.locator("#cinema [data-selected]").first().evaluate(el =>
              el.parentElement.parentElement.getBoundingClientRect().top / innerHeight);
            assert.ok(playlist >= .68, "the grading desk is unobstructed at " + viewport.width);
          }
          await screenshot("cinema-" + viewport.width);
          await visit("journal");
          await fits(page.locator('#journal [data-front="true"]'), "central article fits at " + viewport.width);
          await fits(page.getByRole("button", { name: "下一篇文章" }), "article controls fit at " + viewport.width);
        }
        for (const [width, height] of [[640, 480], [700, 500]]) {
          await page.setViewportSize({ width, height });
          await visit("photography");
          const contrast = await page.locator("#photography [data-photo-key]").evaluate(caption => {
            function luminance(rgb) {
              const [r, g, b] = rgb.match(/\d+/g).map(channel => {
                const s = Number(channel) / 255;
                return s <= .04045 ? s / 12.92 : ((s + .055) / 1.055) ** 2.4;
              });
              return .2126 * r + .7152 * g + .0722 * b;
            }
            const background = luminance(getComputedStyle(caption).backgroundColor);
            return Math.min(...[...caption.querySelectorAll("a, button")].map(el => {
              const text = luminance(getComputedStyle(el).color);
              return (Math.max(text, background) + .05) / (Math.min(text, background) + .05);
            }));
          });
          assert.ok(contrast >= 4.5, "Readable photo caption and controls at " + width + "×" + height);
          await screenshot("contrast-" + width);
        }
        await paperMatrix(page, fixture, screenshot, visit);
        await layoutMatrix(page, fixture, screenshot, visit);
        await page.goto(fixture.url, { waitUntil: "networkidle" });
        for (const [width, height] of [[1440, 836], [1920, 1080], [768, 1024], [390, 844]]) {
          await page.setViewportSize({ width, height });
          await page.waitForTimeout(350);
          transitions.push({ engine: engine.name(), ...await checkTransitions(page, screenshot) });
        }
        await page.emulateMedia({ reducedMotion: "reduce" });
        const mobileRequests = requests.length;
        await page.setViewportSize({ width: 390, height: 844 });
        await page.reload({ waitUntil: "networkidle" });
        await page.evaluate(() => { location.hash = "profile"; });
        await landed("profile");
        await page.keyboard.press("PageUp");
        assert.ok(Math.abs((await page.locator("#laboratory").boundingBox()).y) < 2, "reduced-motion paging is instant");
        assert.equal(await page.evaluate(() => document.activeElement.id), "laboratory");
        // The section's keyboard outline crosses the pixels sampled by checkBoundary.
        await page.locator("#laboratory").blur();
        const paused = await page.locator("#journal").evaluate(async el => {
          const y = Math.round(el.getBoundingClientRect().top + scrollY - innerHeight / 2);
          scrollTo({ top: y, behavior: "instant" });
          // As in jump(), sample only after WebKit commits the scroll.
          for (let i = 0; i < 4; i++) await new Promise(requestAnimationFrame);
          return scrollY;
        });
        await page.waitForTimeout(1200);
        assert.equal(await page.evaluate(() => scrollY), paused, "No snapping with reduced motion");
        assert.equal(await page.locator("[data-bench][data-moving], [data-cut]:visible").count(), 0);
        for (const id of boundaries.toReversed()) await checkBoundary(page, id, () => screenshot("mobile-transition-" + id));
        for (const id of boundaries) {
          await visit(id);
          assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), id);
          assert.ok(await page.locator("#" + id + " :is(a, button):not([data-frame])").evaluateAll(links => links.every(a => {
            const rect = a.getBoundingClientRect();
            return rect.left >= -1 && rect.right <= innerWidth + 1;
          })), id + " links and controls fit");
          await screenshot("mobile-" + id);
        }
        const plates = requests.slice(mobileRequests).filter(url => /\/home\/[^/]+\/.*\.(avif|webp)$/.test(url));
        assert.ok(plates.length && plates.every(url => url.includes("-1280.")), "No larger mobile fallback download");
        for (const [viewport, deviceScaleFactor, tier] of [
          [{ width: 390, height: 844 }, 3, 1280], [{ width: 1440, height: 900 }, 2, 2560]]) {
          const dense = await browser.newPage({ viewport, deviceScaleFactor });
          await dense.goto(fixture.url, { waitUntil: "networkidle" });
          await dense.locator("#laboratory").evaluate(el => el.scrollIntoView({ behavior: "instant" }));
          await dense.locator('[data-bench] [data-state="signal"][data-ready]').waitFor();
          const sources = await dense.locator("[data-bench] picture img").evaluateAll(images => images.map(img => img.currentSrc));
          assert.equal(sources.length, 4);
          assert.ok(sources.every(url => url.includes("-" + tier + ".")), "responsive plates " + sources);
          await dense.close();
        }
        await visit("cinema");
        assert.equal(await page.locator("#cinema [data-selected] button:visible").count(), 4);
        const lastMobile = page.locator("#cinema [data-selected] button:visible").last();
        await fits(lastMobile, "all four secondary films are visible without scrolling horizontally");
        await page.getByRole("button", { name: "切换到 窗外的光" }).click();
        assert.equal(await page.locator("#cinema [data-selected] a:visible").count(), 0);
        assert.equal(await screen.getAttribute("href"), "/videos/studio");
        await screen.click();
        await page.waitForURL(fixture.url + "/videos/studio");
        await page.locator('h1[data-vt="title"]').first().waitFor();
        await page.goBack({ waitUntil: "networkidle" });
        // A fragment can pass through the correct position before WebKit
        // finishes restoring the document. Verify the final, settled stop.
        await page.waitForFunction(() => document.readyState === "complete" && history.state?.homeExhibit?.offset === null);
        await landed("cinema");
        await page.waitForFunction(() => document.querySelector('#cinema [data-selected="true"] a')?.pathname === "/videos/studio");
        await visit("journal");
        await checkPapers(page, fixture, screenshot, true);
        await page.locator("#laboratory").waitFor();
        assert.equal(await page.locator('#laboratory [data-live="true"]').count(), 0);
        assert.equal(await page.locator("[data-cut]:visible").count(), 0);
        await visit("laboratory");
        assert.equal(await page.locator("#laboratory iframe").count(), 0);
        assert.ok(!requests.slice(mobileRequests).some(url => url.endsWith("/lab/monitor.glb")));
        await page.locator("#laboratory").focus();
        await page.keyboard.press("ArrowRight");
        await page.locator('[data-bench][data-index="1"]').waitFor({ timeout: 500 });
        assert.equal(await page.locator("#profile [data-stage] > div").evaluate(n => getComputedStyle(n).clipPath), "none");
        await page.waitForFunction(() => {
          const bench = document.querySelector("[data-bench]");
          const cover = bench.querySelector("[data-picture] img");
          return bench.querySelector('[data-state="signal"][data-ready]') && cover?.naturalWidth > 0 &&
            getComputedStyle(bench.querySelector("[data-glass]")).opacity === "1";
        });
        await screenshot("reduced");
        await page.emulateMedia({ reducedMotion: "no-preference" });
        await visit("laboratory");
        await page.locator('[data-bench][data-live="true"]').waitFor({ timeout: 20000 });
        const extension = await monitor.evaluateHandle(canvas => canvas.getContext("webgl2").getExtension("WEBGL_lose_context"));
        if (await extension.evaluate(ext => Boolean(ext))) {
          const travel = await page.locator("#profile").evaluate(el => el.getBoundingClientRect().top + scrollY);
          await jump(page, travel + page.viewportSize().height * .17);
          await page.locator("[data-bench][data-moving]").waitFor();
          await extension.evaluate(ext => ext.loseContext());
          await page.locator('[data-bench][data-live="false"]').waitFor();
          await screenshot("context-lost");
          assert.equal(await page.locator("[data-picture] a").getAttribute("href"), "/project?project=2");
          await extension.evaluate(ext => ext.restoreContext());
          await page.locator('[data-bench][data-live="true"][data-moving]').waitFor();
          await checkMonitorPaint(page, screenshot, "context-restored");
        }
        await extension.dispose();
        await page.route("**/home/lab/monitor.glb", route => route.abort());
        await page.setViewportSize({ width: 320, height: 640 });
        await page.reload({ waitUntil: "networkidle" });
        await visit("laboratory");
        await page.locator('[data-bench][data-live="false"]').waitFor();
        assert.ok(await page.locator('#laboratory a[href^="/project?project="]').first().isVisible());
        await page.locator('[data-bench] [data-preview-state="unverified"]').waitFor();
        await screenshot("fallback");
        await page.unroute("**/home/lab/monitor.glb");
        // One of two lamps can fail to arrive. The other keeps the film and the projector.
        for (const lost of ["beam", "house"]) {
          await page.route("**/home/cinema/" + lost + "-projector-*", route => route.abort());
          await page.goto(fixture.url, { waitUntil: "networkidle" });
          await visit("cinema");
          const other = lost === "beam" ? "house" : "beam";
          await page.locator(`#cinema [data-state="${other}"][data-ready]`).waitFor({ state: "attached" });
          assert.equal(await page.locator(`#cinema [data-state="${lost}"][data-ready]`).count(), 0);
          const shown = await page.locator("#cinema [data-scene]").evaluate((scene, other) => {
            const seen = el => { const { visibility, opacity } = getComputedStyle(el); return visibility === "visible" && Number(opacity) > .99; };
            return { projector: seen(scene.querySelector(`[data-state="${other}"] > picture:last-child img`)),
              film: [...scene.querySelectorAll('[data-state] ~ [aria-hidden="true"] > div img')].some(seen) };
          }, other);
          assert.deepEqual(shown, { projector: true, film: true }, "the screening room without its " + lost + " plate");
          await screenshot("without-" + lost);
          await page.unroute("**/home/cinema/" + lost + "-projector-*");
        }
        // Last document only: emulate browsers without WebGL2, leaving 2D
        // canvas available for the print, reel and ambient-colour paths.
        await page.addInitScript(() => {
          const get = HTMLCanvasElement.prototype.getContext;
          HTMLCanvasElement.prototype.getContext = function(type, ...args) {
            return type === "webgl2" ? null : get.call(this, type, ...args);
          };
          addEventListener("pagehide", () => { HTMLCanvasElement.prototype.getContext = get; }, { once: true });
        });
        await page.goto(fixture.url, { waitUntil: "networkidle" });
        await visit("laboratory");
        await page.locator('[data-bench][data-live="false"] [data-preview-state="unverified"]').waitFor();
        await screenshot("no-webgl");
        // Stop the actual cover request, not the component. Its address and
        // link must be usable before the response and after a failed request.
        const coverUrl = i => fixture.url + "/api/assets/" + data.external_projects[i].cover_image + "?key=content-card";
        const gate = Promise.withResolvers();
        const signal = page.locator("[data-picture]").getByText(new URL(fixture.url).host, { exact: true });
        await page.route(coverUrl(1), async route => {
          await gate.promise;
          await route.continue();
        }, { times: 1 });
        try {
          await Promise.all([page.waitForRequest(coverUrl(1)), page.getByRole("button", { name: "下一个项目" }).click()]);
          await page.locator('[data-index="1"][data-bench]').waitFor({ timeout: 1500 });
          await signal.waitFor();
          assert.equal(await page.locator('[data-picture] a').getAttribute('href'), "/project?project=2");
          await page.locator("[data-picture]").evaluate(el => Promise.all(el.getAnimations().map(animation => animation.finished)));
          await screenshot("slow-cover");
        } finally { gate.resolve(); }
        await page.waitForFunction(() => document.querySelector("[data-picture] img")?.naturalWidth > 0);
        await signal.waitFor({ state: "detached" });
        await screenshot("no-webgl-second");
        await page.route(coverUrl(2), route => route.abort(), { times: 1 });
        await page.getByRole("button", { name: "下一个项目" }).click();
        await page.locator('[data-index="2"][data-bench]').waitFor();
        await page.waitForFunction(() => {
          const image = document.querySelector("[data-picture] img");
          return image?.complete && image.naturalWidth === 0;
        });
        await signal.waitFor();
        assert.equal(await page.locator('[data-picture] a').getAttribute('target'), "_blank");
        await jump(page, await page.locator("#profile").evaluate(el => el.getBoundingClientRect().top + scrollY + innerHeight * .55));
        assert.ok(await page.locator("#profile [data-stage] > div").evaluate(el => getComputedStyle(el).clipPath.startsWith("polygon")));
        await screenshot("no-webgl-portal");
        assert.deepEqual(errors, []);
        await checkTools(browser, fixture, engine.name());
        report.push({ engine: engine.name(), idle, glided });
        console.log("PASS", engine.name());
      } catch (error) {
        console.error(errors, await page.evaluate(() => ({
          path: location.pathname + location.hash, position: history.state?.homeExhibit, y: scrollY, cinema: document.getElementById("cinema")?.getBoundingClientRect().top,
          selection: document.querySelector('#cinema [data-selected="true"] a')?.pathname,
        })));
        await screenshot("failure");
        throw error;
      } finally { await browser.close(); }
    }
    await fs.writeFile(path.join(fixture.output, "report.json"), JSON.stringify({ passed: report, transitions }, null, 2));
  } finally { preview.close(); await fixture.close(); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
