const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs/promises");
const http = require("node:http");
const { firefox, webkit } = require("playwright");
const sharp = require("sharp");
const { startFixture } = require("./helpers/create-menu-fixture.cjs");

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
      [data-bench] [data-state] > picture:last-of-type { visibility: ${still} !important }`;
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
      await page.locator(`[data-bench][data-count="${count}"]`).waitFor();
      for (const [width, height] of viewports) {
        await page.setViewportSize({ width, height });
        await visit("laboratory");
        await page.waitForFunction(() => {
          const bench = document.querySelector("[data-bench]");
          return !bench.closest("[inert]") && bench.querySelector('[data-state="signal"][data-ready]') &&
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

// Measure the rendered seam, including subpixel offsets on Safari. A solid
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
  // Keep the complete frame. Exclude the travelling print and embedded
  // website only when measuring the background across a virtual seam.
  const frame = await screenshot();
  const overlays = ["[data-cut]"];
  if (id === "profile") overlays.push("#laboratory [data-picture]");
  const background = id === "laboratory" || id === "profile" || await page.locator("[data-cut]:visible").count()
    ? await page.screenshot({ style: overlays.join(",") + " { opacity: 0 !important; }" }) : frame;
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

// A dark matte can be entirely between the sampled rows of a room seam.
// Look for two opposite vertical steps in the rendered scene. Compare over
// 3 px for subpixel edges and require flat fields on either side, so a roll
// of light, wood grain or a narrow highlight does not count as a panel.
function darkRectangle(pixels, width, height, top) {
  const edges = [];
  const minHeight = Math.ceil(height * .1);
  for (let x = 8; x < width - 11; x++) {
    let run = 0, tone = 0, step = 0;
    for (let y = top; y < height; y++) {
      const i = y * width + x;
      const left = pixels[i], right = pixels[i + 3];
      const delta = right - left;
      if (Math.max(left, right) > 38 || Math.abs(delta) < 4 ||
          Math.abs(pixels[i - 8] - left) > 1 || Math.abs(pixels[i + 11] - right) > 1) {
        run = 0;
        continue;
      }
      if (!run || Math.abs(left - tone) > 1 || Math.abs(delta - step) > 1) {
        tone = left;
        step = delta;
        run = 0;
      }
      run++;
      if (run === minHeight) edges.push({ x, start: y - run + 1, end: y, left, right, step });
      if (run > minHeight) edges.at(-1).end = y;
    }
  }
  for (const a of edges) {
    const b = edges.find(edge => edge.x - a.x >= width * .12 && edge.step * a.step < 0 &&
      Math.abs(a.right - edge.left) <= 2 && Math.min(a.end, edge.end) - Math.max(a.start, edge.start) + 1 >= minHeight);
    if (b) return { left: a.x, right: b.x, top: Math.max(a.start, b.start), bottom: Math.min(a.end, b.end), step: a.step };
  }
  return null;
}

async function checkDarkScene(page, id, p, checkPaper = id === "journal" && p >= .5) {
  const { width, height } = page.viewportSize();
  const top = Math.max(0, Math.ceil((await page.locator("[data-exhibition]").boundingBox()).y));
  const label = width + " / " + id + " / " + p;
  // Remove the moving artwork and navigation only. Keep the plates and all
  // mounts, screen backgrounds and stages exactly as composited in the page.
  const scene = await page.screenshot({ style: `
    [data-cut], [data-exhibition] > nav,
    [data-glass] { opacity: 0 !important; }
  ` });
  const pixels = await sharp(scene).removeAlpha().greyscale().raw().toBuffer();
  const panel = darkRectangle(pixels, width, height, top);
  assert.equal(panel, null, "Hard-edged dark rectangle at " + label + ": " + JSON.stringify(panel));
  if (id === "cinema") {
    // Both fixture images are 16:9. Their containing frames are wider or
    // taller, so the clear corners must not paint an extra travelling matte.
    const alpha = await page.locator('[data-cut="cinema"]:visible canvas').evaluate(canvas =>
      canvas.getContext("2d").getImageData(1, 1, 1, 1).data[3]);
    assert.equal(alpha, 0, "Opaque travelling matte at " + label);
  }
  if (checkPaper) {
    // Follow an actual printed heading as the sheet scrolls off the top.
    const box = await page.locator("#journal h2, #journal h3, #journal [data-selected] span").evaluateAll(nodes => {
      const text = document.createRange();
      for (const node of nodes) {
        text.selectNodeContents(node);
        const rect = text.getBoundingClientRect();
        if (rect.width && rect.top >= 0 && rect.bottom <= innerHeight) return rect.toJSON();
      }
    });
    assert.ok(box, "Moonlit sheet has a visible heading at " + label);
    const ink = await sharp(scene).extract({ left: Math.ceil(box.x), top: Math.ceil(box.y),
      width: Math.floor(box.width), height: Math.floor(box.height) }).removeAlpha().raw().toBuffer();
    const red = ink.filter((_, i) => i % 3 === 0).sort();
    const blue = ink.filter((_, i) => i % 3 === 2).sort();
    const paper = red[Math.floor(red.length * .9)];
    const contrast = paper - red[Math.floor(red.length * .05)];
    const cool = blue[Math.floor(blue.length * .9)] - paper;
    assert.ok(paper >= 65 && cool >= 12 && contrast >= 35,
      "Moonlit paper, colour and ink at " + label + ": " + JSON.stringify({ paper, cool, contrast }));
    return { paper, cool, contrast };
  }
}

// Use the actual sticky travel and negative scroll margins so that tests
// exercise the same stops as fragments and PageDown at every viewport.
async function checkTransitions(page, screenshot) {
  const { width, height } = page.viewportSize();
  const peaks = {}, alignment = [], darkScenes = [];
  const cuts = await page.locator("[data-exhibition] > section").evaluateAll(rooms => rooms.map((room, i) => {
    const top = room.getBoundingClientRect().top + scrollY;
    const previous = rooms[i - 1];
    const start = previous
      ? previous.getBoundingClientRect().top + scrollY + parseFloat(getComputedStyle(previous.lastElementChild).height)
      : top - innerHeight;
    return { name: room.id, start, end: top - parseFloat(getComputedStyle(room).scrollMarginTop) };
  }));
  const frame = () => page.evaluate(() => ({
    exposures: [...document.querySelectorAll("[data-state]")].map(layer => getComputedStyle(layer).opacity),
    position: document.querySelector("[data-cut]:not([hidden])")?.style.transform,
    portal: getComputedStyle(document.querySelector("#profile [data-stage] > div")).clipPath,
    monitor: document.querySelector("#laboratory").style.getPropertyValue("--zoom"),
  }));
  for (const cut of cuts) {
    const id = cut.name;
    const at = p => jump(page, cut.start + p * (cut.end - cut.start));
    await at(1);
    await page.waitForFunction(id => {
      const room = document.getElementById(id);
      const layers = room.querySelectorAll("[data-state]");
      return layers.length > 1 && [...layers].every(node => node.hasAttribute("data-ready")) &&
        !room.querySelector("[data-stage]").inert && Math.abs(Number(getComputedStyle(layers[layers.length - 1]).opacity) - 1) < .001;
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
    let middle;
    for (const p of [0, .25, .5, .75, 1]) {
      await at(p);
      if (p > 0 && p < 1) {
        assert.ok(await room.locator("[data-stage]").evaluate(node => node.inert));
        assert.ok(await page.locator("[data-exhibition] > section, [data-stage], [data-scene]").evaluateAll(nodes =>
          nodes.every(node => [null, "::before", "::after"].every(pseudo => {
            const style = getComputedStyle(node, pseudo);
            return !/gradient/.test([style.backgroundImage, style.maskImage, style.webkitMaskImage].join(""));
          }))), "no gradient or fog band at " + id + " " + p);
      }
      if (p === .5) middle = await frame();
      if (p === 1) assert.ok(await room.locator("[data-stage]").evaluate(stage => !stage.inert));
      if (width === 1440 || width === 390) await screenshot(width + "-" + id + "-" + p * 100);
      if (p > 0 && p < 1) {
        const paper = await checkDarkScene(page, id, p);
        darkScenes.push({ id, progress: p, paper });
      }
    }
    // Loading the next room can refresh geometry at a different scroll
    // offset. Re-enter the cut after that measurement and compare exactly.
    await page.evaluate(() => window.dispatchEvent(new Event("resize")));
    await at(.5);
    assert.deepEqual(await frame(), middle, "reverse motion restores the same state at " + id);
    await screenshot("reverse-" + width + "-" + id);
    if (id === "laboratory") {
      // Follow the moonlit ink until the next room covers the heading.
      for (const fraction of [.90, .48]) {
        const y = await room.evaluate((el, ratio) => el.getBoundingClientRect().top + scrollY - ratio * innerHeight, fraction);
        const p = (y - cut.start) / (cut.end - cut.start);
        await jump(page, y);
        darkScenes.push({ id, progress: p, paper: await checkDarkScene(page, id, p, true) });
      }
      for (const p of [.32, .62, .7, .8, .9, .95, 1]) {
        await at(p);
        await screenshot("d-" + width + "-" + p);
      }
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
    // In addition to the scripted progress above, put the physical seam
    // under the sample window at each quarter of a viewport.
    peaks[id] = [];
    for (const p of [.25, .5, .75]) {
      const peak = await checkBoundary(page, id, () => screenshot("seam-" + width + "-" + id + "-" + p * 100), height * p);
      peaks[id].push(peak);
    }
    console.log("PASS", width, id);
  }
  return { width, height, cuts, peaks, alignment, darkScenes };
}

async function checkSnap(page) {
  const landed = () => page.waitForFunction(() => {
    const room = document.getElementById("cinema");
    return room && !room.querySelector("[data-stage]").inert &&
      Math.abs(room.getBoundingClientRect().top - parseFloat(getComputedStyle(room).scrollMarginTop)) < 2;
  }, null, { timeout: 3000 });
  const middle = async () => {
    await page.locator("#cinema").evaluate(node => scrollBy({ top: node.getBoundingClientRect().top - innerHeight * .3, behavior: "instant" }));
    return page.evaluate(() => scrollY);
  };
  const paused = async label => {
    const y = await middle();
    await page.waitForTimeout(1450);
    assert.equal(await page.evaluate(() => scrollY), y, "snap blocked by " + label);
  };
  await page.keyboard.press("ArrowDown");
  await page.waitForTimeout(300);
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

async function main() {
  const fixture = await startFixture({ name: "home-exhibition", cmsPort: 18241, apiPort: 18242, webPort: 13241 });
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
      const bytes = await fs.readFile(path.join("apps/web/public/home", name + ".webp"));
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
    for (const [i, title] of ["穿过街巷", "夜幕降临"].entries()) {
      data.video_projects.push({ id: i + 4, title, slug: "film-" + i, published: true, cover_image: data.album_photos[i + 1].sdr_image });
      data.video_masters.push({ id: i + 20, project_id: i + 4, type: "sdr", hls_url: "/media/mock/playlist.m3u8",
        verification_status: "ready", resolution_height: 1080 });
    }
    for (const engine of [firefox, webkit]) {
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
            !room.querySelector("[data-stage]").inert;
        }, id);
        assert.ok(await page.locator("[data-exhibition] > section").evaluateAll(rooms =>
          rooms.every(room => parseFloat(getComputedStyle(room).scrollMarginTop) < 0)), "Each room has an entrance");
        await page.getByRole("link", { name: "往下看作品" }).click();
        await landed("photography");
        await page.keyboard.press("PageDown");
        await landed("cinema");
        assert.equal(await page.evaluate(() => document.activeElement.id), "cinema");
        assert.ok((await page.locator("#cinema").innerText()).includes("1080p / SDR"));
        assert.ok(!requests.some(url => url.includes("/media/mock/")), "a preview never starts the HLS player");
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
        for (const id of boundaries) await checkBoundary(page, id, () => screenshot("transition-" + id));
        for (const inset of [6, 18, 42]) {
          await checkBoundary(page, "laboratory", () => screenshot("early-" + inset), inset);
        }
        const at = async (id, fraction) => {
          await page.locator("#" + id).evaluate(async (el, ratio) => {
            scrollBy({ top: el.getBoundingClientRect().top - innerHeight * ratio, behavior: "instant" });
            // As in jump(), wait for the scroll and React's index update even
            // when software WebGL takes longer than a fixed time between frames.
            for (let i = 0; i < 4; i++) await new Promise(requestAnimationFrame);
          }, fraction);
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
        assert.equal(await page.locator("#photography [data-stage]").evaluate(stage => stage.inert), true);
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
        const entry = await checkSelection("journal", "镜片上的镀膜", "/posts/lenses", "篇文章");
        await page.getByText("关于玻璃表面的反射。").waitFor();
        assert.equal(await page.getByRole("link", { name: "阅读全文 镜片上的镀膜" }).getAttribute("href"), "/posts/lenses");
        await entry.click();
        await page.waitForURL(fixture.url + "/posts/lenses");
        await page.locator('h1[data-vt="title"]').first().waitFor();
        await page.goBack({ waitUntil: "networkidle" });
        await visit("journal");
        await page.locator('#journal [aria-current="true"][href="/posts/lenses"]').waitFor();
        await page.getByRole("button", { name: "切换到 当日光穿过百叶窗" }).click();
        await page.waitForTimeout(650);
        await screenshot("journal");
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
        assert.equal(await page.locator("#laboratory iframe").count(), 0);
        assert.ok(!requests.some(url => /playcanvas|home-optics|lens\.glb/i.test(url)));
        await screenshot("profile");
        await page.getByRole("link", { name: "回到顶部", exact: true }).click();
        await page.waitForFunction(() => scrollY < 2);
        for (const viewport of [{ width: 1920, height: 1080 }, { width: 1366, height: 768 }, { width: 1024, height: 640 },
          { width: 1050, height: 490 }, { width: 740, height: 375 }, { width: 640, height: 360 }]) {
          await page.setViewportSize(viewport);
          await page.mouse.move(10, 10);
          await page.waitForTimeout(490);
          await visit("photography");
          await fits(fullscreen, "photo commands fit at " + viewport.width);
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
          await screenshot("cinema-" + viewport.width);
          await visit("journal");
          await fits(page.locator('#journal [data-selected] :is(a, button):visible').last(), "all article titles fit at " + viewport.width);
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
        await layoutMatrix(page, fixture, screenshot, visit);
        await page.goto(fixture.url, { waitUntil: "networkidle" });
        for (const [width, height] of [[1440, 900], [1920, 1080], [768, 1024], [390, 844]]) {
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
        await at("journal", .5);
        const paused = await page.evaluate(() => scrollY);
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
        await landed("cinema");
        await page.waitForFunction(() => document.querySelector('#cinema [data-selected="true"] a')?.pathname === "/videos/studio");
        await visit("journal");
        const row = page.locator("#journal [data-selected] button:visible").last();
        assert.equal(await page.locator("#journal [data-selected] button:visible").count(), 3);
        await fits(row, "three articles plus the lead are visible");
        await page.getByRole("button", { name: "切换到 镜片上的镀膜" }).click();
        assert.equal(await page.locator("#journal [data-selected] a:visible").count(), 0);
        await page.getByRole("link", { name: "阅读全文 镜片上的镀膜" }).click();
        await page.waitForURL(fixture.url + "/posts/lenses");
        await page.locator('h1[data-vt="title"]').first().waitFor();
        await page.goBack({ waitUntil: "networkidle" });
        await landed("journal");
        await page.waitForFunction(() => document.querySelector('#journal [data-selected="true"] a')?.pathname === "/posts/lenses");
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
        report.push({ engine: engine.name(), idle });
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
