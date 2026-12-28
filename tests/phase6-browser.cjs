const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const { execFile, execFileSync } = require("node:child_process");
const runFile = require("node:util").promisify(execFile);
const { createHash } = require("node:crypto");
const { webkit, firefox } = require("playwright");
const { startFixture } = require("./helpers/create-menu-fixture.cjs");
const { loadServer } = require("../apps/api/test/helpers/imf-server.cjs");

// Pointer activity anywhere restarts the player's 2.5 s timer, as a real tap would.
const wake = p => p.evaluate(() => document.dispatchEvent(new PointerEvent("pointermove", { bubbles: true })));

async function checkPhoneContents(page, fixture) {
  const headings = ["## 拍摄与参考", "### 建立参考白", "### 校验曝光", "## 数字中间片", "### 还原暗部的纹理",
    "### 比较不同曝光下的高光过渡与暗部纹理", "## 放映与交付", "### 选择输出色域", "### 校验曝光"];
  const paragraph = "在相同的观察环境下对照参考画面，检查灰阶过渡和暗部层次。".repeat(30);
  fixture.collections.posts.push(
    { id: 41, slug: "reading-contents", title: "从底片到放映", published: true, content: headings.map(h => h + "\n\n" + paragraph).join("\n\n") },
    { id: 42, slug: "reading-note", title: "一页手记", published: true, content: "记录一次放映。" },
  );
  await page.goto(`${fixture.url}/posts/reading-contents`, { waitUntil: "networkidle" });
  await page.locator("article h2").last().evaluate(h => h.scrollIntoView({ block: "start", behavior: "instant" }));
  // Chapter links now include reading time. Check focus and selection against
  // the heading ID, independently of the duration displayed beside its title.
  const chapter = await page.locator("article h2").last().getAttribute("id");
  await page.waitForFunction(id => document.querySelector('.article-toc a[aria-current="location"]')?.dataset.tocId === id, chapter);
  const readingY = await page.evaluate(() => scrollY);
  const tools = page.getByRole("button", { name: "页面工具", exact: true });
  const toc = page.getByRole("navigation", { name: "本页目录", exact: true });
  const backToTop = page.getByRole("button", { name: "回到顶部", exact: true });
  const copy = page.getByRole("button", { name: "复制本页链接", exact: true });
  async function checkFootprint() {
    const viewport = page.viewportSize();
    const [panel, back, share] = await Promise.all([
      page.getByRole("group", { name: "页面工具", exact: true }).boundingBox(),
      backToTop.boundingBox(), copy.boundingBox(),
    ]);
    assert.ok(panel.width * panel.height <= viewport.width * viewport.height / 4, "At least three quarters of the screen stays clear of the directory.");
    if (viewport.height > viewport.width) assert.ok(panel.y >= viewport.height / 2, "The upper half of the reading page stays clear in portrait.");
    assert.ok(Math.abs(back.y - share.y) < 1 && back.x + back.width <= share.x + 1, "Both actions share one row.");
    assert.ok(back.height >= 44 && share.height >= 44);
    assert.ok(await toc.getByRole("link").evaluateAll(links => links.every(link =>
      link.getBoundingClientRect().height >= 44 && link.scrollWidth <= link.clientWidth + 1)));
    return { viewport, panel };
  }
  await tools.tap();
  await toc.waitFor();
  const labels = await toc.getByRole("link").allTextContents();
  assert.deepEqual(labels.map(text => text.replace(/ \d+ 分钟$/, "")), headings.map(h => h.slice(h.indexOf(" ") + 1)));
  assert.equal(labels.filter(text => / \d+ 分钟$/.test(text)).length, 3);
  await page.waitForFunction(id => document.activeElement?.dataset.tocId === id && document.activeElement.matches('.page-tools-toc a[aria-current="location"]'), chapter);
  const current = toc.locator('[aria-current="location"]');
  assert.ok(await current.evaluate(link => {
    const list = link.parentElement;
    const row = link.getBoundingClientRect(), bounds = list.getBoundingClientRect();
    return list.scrollHeight > list.clientHeight && row.top >= bounds.top - 1 && row.bottom <= bounds.bottom + 1;
  }));
  assert.equal(await page.evaluate(() => scrollY), readingY);
  const layouts = [await checkFootprint()];
  await page.screenshot({ path: path.join(fixture.output, "mobile-article-contents.png"),
    animations: "disabled", style: "nextjs-portal { visibility: hidden !important; }" });
  await toc.getByRole("link").first().evaluate(link => { link.parentElement.scrollTop = 0; });
  await page.keyboard.press("Escape");
  assert.equal(await page.evaluate(() => scrollY), readingY);
  assert.ok(await tools.evaluate(button => button === document.activeElement));

  await tools.tap();
  const target = page.locator("article h3").last();
  const id = await target.getAttribute("id");
  const entries = await page.evaluate(() => history.length);
  await toc.getByRole("link", { name: "校验曝光", exact: true }).last().tap();
  await page.waitForFunction(id => document.activeElement?.id === id && decodeURIComponent(location.hash.slice(1)) === id, id);
  assert.equal(await tools.getAttribute("aria-expanded"), "false");
  assert.equal(await page.evaluate(() => history.length), entries);
  assert.ok(await target.evaluate(el => Math.abs(el.getBoundingClientRect().top - parseFloat(getComputedStyle(el).scrollMarginTop)) < 2));

  await page.setViewportSize({ width: 390, height: 844 });
  await tools.tap();
  await toc.waitFor();
  layouts.push(await checkFootprint());
  await page.keyboard.press("Escape");
  await page.setViewportSize({ width: 844, height: 390 });
  await tools.tap();
  await toc.waitFor();
  layouts.push(await checkFootprint());
  assert.ok(await copy.evaluate(button => button.getBoundingClientRect().bottom <= innerHeight));
  await backToTop.tap();
  await page.waitForFunction(() => scrollY === 0);
  assert.equal(await tools.getAttribute("aria-expanded"), "false");
  await tools.tap();
  await toc.waitFor();
  await page.setViewportSize({ width: 1024, height: 768 });
  await page.waitForFunction(() => document.activeElement?.matches('.create-menu button[aria-expanded="false"]'));
  await page.setViewportSize({ width: 320, height: 568 });
  await page.getByRole("link", { name: "返回文章", exact: true }).tap();
  await page.waitForURL("**/posts");
  await page.getByRole("link", { name: "一页手记", exact: true }).tap();
  await page.waitForURL("**/posts/reading-note");
  await tools.tap();
  await copy.waitFor();
  assert.equal(await toc.count(), 0, "An article without headings has no stale chapter links.");
  return layouts;
}

async function prepareHdrPresentation(fixture) {
  const root = path.join(fixture.temp, "media");
  const cameraFile = process.env.HDR_P84_CAMERA_FILE;
  const sourceFile = cameraFile ? "source/camera.mov" : "source/clip.mp4";
  const source = path.join(root, "phase6-hdr", sourceFile);
  const dir = path.join(root, "phase6-hdr/dolby/v1");
  await fs.mkdir(path.dirname(source), { recursive: true });
  await fs.mkdir(dir, { recursive: true });
  const ffmpeg = process.env.FFMPEG_PATH || "ffmpeg";
  const ffprobe = process.env.FFPROBE_PATH || "ffprobe";
  const api = loadServer(root, ffmpeg, ffprobe);
  // The clip carries real P8.4 RPUs and amve. Add an audible track so the
  // comparison also exercises track continuity on the actual player.
  if (cameraFile) await fs.copyFile(cameraFile, source);
  else execFileSync(ffmpeg, ["-v", "error", "-stream_loop", "7", "-i", path.join(__dirname, "../apps/api/test/fixtures/dolby-p84-amve.mp4"),
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000", "-t", "4", "-map", "0:v:0", "-map", "1:a:0",
    "-c:v", "copy", "-tag:v", "hvc1", "-strict", "unofficial", "-c:a", "aac", source]);
  const metadata = { masterType: "dolby_vision", mode: "copy" };
  const probe = await api.probeVideo(source, metadata.masterType);
  const contract = api.buildColorContract(probe, metadata);
  assert.equal(contract.dolbyMetadata.profile, "8.4");
  assert.deepEqual([...api.validateColorContract(metadata, contract)], []);
  const packaged = await api.generateHls(source, dir, metadata, probe);
  const final = await api.finalizeHlsOutput(packaged, metadata, contract, {}, probe);
  await fs.copyFile(path.join(dir, "color-verification.json"), path.join(fixture.output, "p84-color-verification.json"));
  async function signals(file) {
    const options = { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 };
    const packetData = await runFile(ffprobe, ["-v", "error", "-select_streams", "v:0", "-show_packets",
      "-show_entries", "packet=pts_time,data_hash", "-show_data_hash", "sha256", "-of", "json", file], options);
    // Decode without a display transform, at a common time base. Compare the
    // samples separately from PTS so a temporal mismatch is distinguishable.
    const frameData = await runFile(ffmpeg, ["-v", "error", "-xerror", "-noautorotate", "-copyts", "-i", file, "-map", "0:v:0",
      "-vf", "select=not(mod(n\\,30))", "-fps_mode", "passthrough", "-enc_time_base", "1:1000000",
      "-pix_fmt", "yuv420p10le", "-f", "framehash", "-"], options);
    const frames = frameData.stdout.split("\n").filter(line => line.startsWith("0,"))
      .map(line => { const fields = line.split(","); return { ptsUs: Number(fields[2]), sha256: fields[5].trim() }; });
    return { packets: JSON.parse(packetData.stdout).packets, frames };
  }
  const url = "/media/phase6-hdr/dolby/v1/master.m3u8";
  const master = { id: 53, project_id: 53, type: "dolby_vision", label: "P8.4", verification_status: "ready", status: "ready",
    hls_url: url, file_url: "/media/phase6-hdr/" + sourceFile, codec: "HEVC", bit_depth: contract.bitDepth, color_primaries: contract.colorPrimaries,
    resolution_width: contract.width, resolution_height: contract.height, color_transfer: contract.colorTransfer, hls_video_range: contract.hlsVideoRange,
    matrix_coefficients: contract.matrixCoefficients, color_range: contract.colorRange, pixel_format: contract.pixelFormat,
    chroma_location: contract.chromaLocation, display_gamut: contract.displayGamut, color_space: contract.colorPrimariesLabel, processing_mode: "copy",
    dolby_profile: contract.dolbyMetadata.profile, dolby_level: contract.dolbyMetadata.level, dolby_compatibility_id: "4",
    dolby_rpu_present: contract.dolbyMetadata.rpuPresent, dolby_bl_present: contract.dolbyMetadata.blPresent, dolby_el_present: contract.dolbyMetadata.elPresent };
  fixture.collections.video_masters.push(master);
  fixture.collections.video_projects.push({ id: 53, slug: "phase6-hdr", title: "HDR 呈现", published: true });
  // Native HLS can fetch outside Playwright. Decode the served master and all
  // its fragments before attributing any browser failure to decoder support.
  const original = await signals(source);
  const delivery = await signals(fixture.url + url);
  assert.ok(original.frames.length && original.packets.length);
  assert.deepEqual(delivery.packets.map(p => p.data_hash), original.packets.map(p => p.data_hash));
  assert.deepEqual(delivery.frames.map(f => f.sha256), original.frames.map(f => f.sha256));
  const packetDeltaUs = delivery.packets.reduce((max, p, i) =>
    Math.max(max, Math.abs(Math.round((Number(p.pts_time) - Number(original.packets[i].pts_time)) * 1e6))), 0);
  const frameDeltaUs = delivery.frames.reduce((max, f, i) => Math.max(max, Math.abs(f.ptsUs - original.frames[i].ptsUs)), 0);
  const signalReport = { sourceSha256: createHash("sha256").update(await fs.readFile(source)).digest("hex"),
    videoPackets: original.packets.length, sampledFrames: original.frames.length, packetHashesMatch: true, frameHashesMatch: true,
    maxPacketPtsDifferenceUs: packetDeltaUs, maxSampledFramePtsDifferenceUs: frameDeltaUs,
    sourceRpuCount: contract.dolbyMetadata.rpuCount, outputRpuCount: final.outputContract.dolbyMetadata.rpuCount,
    rpuSha256: final.outputContract.dolbyMetadata.rpuSha256, source: contract.colorEvidence.container, output: final.outputContract.colorEvidence.container };
  await fs.writeFile(path.join(fixture.output, "p84-signal-check.json"), JSON.stringify(signalReport, null, 2));
  assert.ok(packetDeltaUs <= 1 && frameDeltaUs <= 1, "The test clips' video presentation timestamps are preserved to printable microsecond precision.");
  const packageUrl = new URL(".", fixture.url + url).href;
  for (const file of ["master.m3u8", "media.m3u8", "init.mp4"]) {
    const whole = await fetch(new URL(file, packageUrl));
    assert.equal(whole.status, 200, file);
    assert.deepEqual(Buffer.from(await whole.arrayBuffer()), await fs.readFile(path.join(dir, file)), file);
  }
  const range = await fetch(new URL("init.mp4", packageUrl), { headers: { Range: "bytes=0-15" } });
  assert.equal(range.status, 206);
  assert.deepEqual(Buffer.from(await range.arrayBuffer()), (await fs.readFile(path.join(dir, "init.mp4"))).subarray(0, 16));
  const attributes = final.verification.hlsVariants[0].attributes;
  const baseCodec = attributes.CODECS.split(",")[0];
  assert.match(baseCodec, /^(?:hvc1|hev1)\./);
  return { output: final.outputContract, original: fixture.url + master.file_url, player: fixture.url + "/videos/phase6-hdr?t=1",
    packageUrl, codecs: [baseCodec, attributes["SUPPLEMENTAL-CODECS"].split("/")[0]] };
}

async function checkHdrPresentation(fixture, page, clip) {
  const loadFailures = [];
  const onResponse = response => {
    if (response.url().startsWith(clip.packageUrl) && response.status() >= 400) {
      loadFailures.push({ url: response.url(), status: response.status() });
    }
  };
  const onRequestFailed = request => {
    if (!request.url().startsWith(clip.packageUrl)) return;
    const error = request.failure()?.errorText ?? "request failed";
    loadFailures.push({ url: request.url(), error, cancelled: /^(?:cancelled|canceled|NS_BINDING_ABORTED|net::ERR_ABORTED)$/i.test(error) });
  };
  page.on("response", onResponse);
  page.on("requestfailed", onRequestFailed);
  try {
    await page.goto(clip.player, { waitUntil: "networkidle" });
    await page.waitForFunction(() => document.querySelector("video")?.readyState >= 2 || document.querySelector(".player-error"));
  } finally {
    page.off("response", onResponse);
    page.off("requestfailed", onRequestFailed);
  }
  const playerFailed = await page.locator(".player-error").count() > 0;
  // Seeking a native HLS picture cancels superseded range reads. They are
  // expected only when the player actually obtained the picture.
  assert.deepEqual(loadFailures.filter(failure => playerFailed || !failure.cancelled), [], "HLS delivery failed during playback.");
  const video = page.locator("video");
  assert.ok(await video.count(), "A single verified HDR master is loaded even without confirmed HDR capabilities.");
  if (playerFailed) {
    const details = (await page.locator(".player-error-detail").innerText()).trim();
    const decoder = await video.evaluate((v, codecs) => ({
      mediaError: v.error?.code,
      advertised: codecs.filter(codec => {
        const type = `video/mp4; codecs="${codec}"`;
        return (v.canPlayType("application/vnd.apple.mpegurl") && v.canPlayType(type)) ||
          window.MediaSource?.isTypeSupported(type) || window.ManagedMediaSource?.isTypeSupported(type);
      })
    }), clip.codecs);
    // Shaka 4032 identifies unsupported content. 3016 wraps the native
    // MediaError, whose decode (3) and unsupported-source (4) codes apply here.
    const shakaCode = details.match(/Shaka (?:Error|错误) (\d+)/)?.[1];
    const nativeDecodeError = [3, 4].includes(decoder.mediaError);
    const codecFailure = shakaCode === "4032" && (!decoder.mediaError || nativeDecodeError);
    assert.ok(details && (codecFailure || (nativeDecodeError && (!shakaCode || shakaCode === "3016"))),
      `Unexpected HLS playback error: ${details} (MediaError ${decoder.mediaError ?? "absent"}).`);
    assert.deepEqual(decoder.advertised, [], `A device advertising the HEVC base layer or Dolby decoder should play the fixture: ${details}`);
    return { path: "device decode error", details, codecs: clip.codecs };
  }
  async function openInfoAtTarget(p) {
    await p.waitForFunction(() => {
      const v = document.querySelector("video");
      return v && v.paused && !v.seeking && Math.abs(v.currentTime - 1) < 0.15 && document.querySelector(".player-frame").dataset.state === "ready";
    });
    await p.getByRole("button", { name: "播放信息", exact: true }).click();
  }
  await openInfoAtTarget(page);
  const mode = await page.getByText("加载路径", { exact: true }).locator("..").locator("dd").innerText();
  assert.ok(["原生 HLS", "Shaka / MSE"].includes(mode));
  const pictureSize = v => [v.videoWidth, v.videoHeight];
  const displayedSize = await video.evaluate(pictureSize);
  const reference = await page.context().newPage();
  try {
    // Embed the original in the same browser and origin; some hosts download
    // a top-level QuickTime MOV instead of opening their standalone viewer.
    await reference.goto(fixture.url + "/server/hdr-reference");
    await reference.waitForFunction(() => document.querySelector("video")?.readyState >= 1);
    await reference.locator("video").evaluate(v => { v.currentTime = 1; });
    await reference.waitForFunction(() => {
      const v = document.querySelector("video");
      return v && v.readyState >= 2 && !v.seeking && Math.abs(v.currentTime - 1) < 0.15;
    });
    assert.deepEqual(await reference.locator("video").evaluate(pictureSize), displayedSize);
  } finally { await reference.close(); }
  const supported = await page.evaluate(() => CSS.supports("dynamic-range-limit", "standard") && CSS.supports("dynamic-range-limit", "no-limit"));
  let comparison = page;
  if (!supported) {
    assert.equal(await page.getByRole("combobox", { name: "页面显示上限" }).count(), 0);
    await page.getByText("系统动态范围（同片对照不可用）", { exact: true }).waitFor();
    // Some headless builds disable the WebKit HDR display feature. Exercise just the
    // control's lifecycle in a fresh page, keeping the real media pipeline and CSS engine.
    comparison = await page.context().newPage();
    await comparison.addInitScript(() => {
      const supports = CSS.supports.bind(CSS);
      CSS.supports = (...args) => (args[0] === "dynamic-range-limit" && ["standard", "no-limit"].includes(args[1])) || supports(...args);
    });
    await comparison.goto(page.url(), { waitUntil: "networkidle" });
    await openInfoAtTarget(comparison);
  }
  const sample = await comparison.locator("video").elementHandle();
  const before = await sample.evaluate(v => {
    v.dataset.presentationReloads = "0";
    // Count native media lifecycle events, including reloading the very same URL.
    for (const name of ["emptied", "loadstart", "seeking", "play"]) v.addEventListener(name, () => {
      v.dataset.presentationReloads = String(Number(v.dataset.presentationReloads) + 1);
    });
    return { url: v.currentSrc, time: v.currentTime, audio: v.audioTracks?.length ?? null,
      enabledAudio: v.audioTracks ? Array.from(v.audioTracks, t => t.enabled) : null };
  });
  const select = comparison.getByRole("combobox", { name: "页面显示上限" });
  try {
    for (const limit of ["standard", "no-limit"]) {
      await select.selectOption(limit);
      await comparison.waitForFunction(expected => document.querySelector("video").dataset.rangeLimit === expected, limit);
      if (supported) await comparison.waitForFunction(expected => getComputedStyle(document.querySelector("video")).getPropertyValue("dynamic-range-limit").trim() === expected, limit);
      const observed = await sample.evaluate(v => ({ same: document.querySelector("video") === v, paused: v.paused,
        reloads: v.dataset.presentationReloads, url: v.currentSrc, time: v.currentTime, audio: v.audioTracks?.length ?? null,
        enabledAudio: v.audioTracks ? Array.from(v.audioTracks, t => t.enabled) : null }));
      assert.deepEqual(observed, { ...before, same: true, paused: true, reloads: "0" });
    }
    await comparison.screenshot({ path: path.join(fixture.output, "hdr-presentation.png") });
    await sample.evaluate(async v => { v.muted = true; await v.play(); });
    await select.selectOption("standard");
    await comparison.waitForFunction(() => document.querySelector("video").dataset.rangeLimit === "standard");
    assert.ok(await sample.evaluate(v => !v.paused && v === document.querySelector("video") && v.dataset.presentationReloads === "1"),
      "A running picture keeps playing across a display-limit change.");
    await sample.evaluate(v => v.pause());
  } finally {
    await sample.dispose();
    if (comparison !== page) await comparison.close();
  }
  return { path: mode, rangeControl: supported, comparison: supported ? "native computed CSS" : "controlled capability, playback continuity only",
    time: before.time, audioTracks: before.audio, sourceAndHlsDisplaySize: displayedSize,
    rpuCount: clip.output.dolbyMetadata.rpuCount, amve: clip.output.colorEvidence.container[0].amve };
}

async function main() {
  const engine = process.env.PHASE6_BROWSER === "firefox" ? firefox : webkit;
  const preview = process.argv.includes("--hdr-preview");
  const suite = preview ? "hdr-preview" : `phase6-${engine.name()}${process.env.HDR_P84_CAMERA_FILE ? "-camera" : ""}`;
  let originalPath;
  const fixture = await startFixture({ name: suite, cmsPort: 18058, apiPort: 18063, webPort: 13003,
    beforeCmsRead(url, res) {
      if (url.pathname !== "/server/hdr-reference" || !originalPath) return;
      // The Next /server rewrite keeps the reference player and the HLS page
      // on the same origin, including during manual front-of-screen checks.
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      res.end(`<!doctype html><html lang="zh"><meta name="viewport" content="width=device-width, initial-scale=1"><title>P8.4 原片</title>
        <body style="background:black;margin:0"><video aria-label="P8.4 原片" style="width:100%;height:100vh;object-fit:contain"
        controls playsinline preload="auto" src="${originalPath}#t=1"></video></body></html>`);
    } });
  const report = { browser: `headless ${engine.name()}`, checks: [], errors: [], passed: false };
  const pass = name => { report.checks.push(name); console.log(`PASS ${name}`); };
  let browser;
  let page;
  try {
    const clip = await prepareHdrPresentation(fixture);
    originalPath = new URL(clip.original).pathname;
    if (preview) {
      console.log(`HDR player: ${clip.player}\nOriginal player: ${fixture.url}/server/hdr-reference\nPress Ctrl+C to close the isolated preview.`);
      await new Promise(resolve => { process.once("SIGINT", resolve); process.once("SIGTERM", resolve); });
      return;
    }
    const media = path.join(fixture.temp, "playback");
    await fs.mkdir(media);
    execFileSync(process.env.FFMPEG_PATH || "/opt/homebrew/bin/ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=320x180:r=24", "-t", "12", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-g", "24", "-hls_time", "1", "-hls_list_size", "0", path.join(media, "master.m3u8")]);
    const masters = [1, 2].map(id => ({ id, project_id: 50, label: `SDR ${id}`, type: "sdr", verification_status: "ready", is_default: id === 1, sort_order: id,
      hls_url: `/media/phase6/master.m3u8?master=${id}`, resolution_width: 320, resolution_height: 180, codec: "H.264 / AVC", hls_video_range: "SDR", status: "published" }));
    fixture.collections.video_projects.push(
      { id: 50, title: "观看体验验收", slug: "phase6-video", published: true, description: "母版切换与时间点链接。" },
      { id: 51, title: "手动恢复", slug: "phase6-manual", published: true },
      { id: 52, title: "加载重试", slug: "phase6-retry", published: true },
    );
    fixture.collections.video_masters.push(...masters,
      ...masters.map((master, i) => ({ ...master, id: i + 3, project_id: 51,
        label: i ? "另一母版" : "手动母版", type: "hdr10", hls_video_range: "PQ" })),
      { ...masters[0], id: 5, project_id: 52, hls_url: "/media/phase6/master.m3u8?retry=1" },
    );
    for (const slug of ["phase6-video", "phase6-manual", "phase6-retry"]) await fetch(`${fixture.url}/videos/${slug}`);
    browser = await engine.launch({ headless: true });
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    let failRetry = true;
    await context.route("**/media/phase6/**", async route => {
      if (failRetry && route.request().url().includes("retry=1")) return route.fulfill({ status: 503, body: "Fixture temporary failure" });
      const file = path.basename(new URL(route.request().url()).pathname);
      await route.fulfill({ path: path.join(media, file), contentType: file.endsWith("m3u8") ? "application/vnd.apple.mpegurl" : "video/mp2t" });
    });
    page = await context.newPage();
    page.on("pageerror", error => report.errors.push(error.message));
    report.hdrPresentation = await checkHdrPresentation(fixture, page, clip);
    pass("single P8.4 package preserves color metadata and serves identical full/range bytes; actual device presentation recorded");
    await page.goto(`${fixture.url}/posts/fixture-post`, { waitUntil: "networkidle" });
    const tools = page.getByRole("button", { name: "页面工具", exact: true });
    await tools.click();
    assert.deepEqual(await page.locator(".create-menu .action-menu-item").allTextContents(), ["本页目录", "复制本页链接"]);
    assert.equal(await page.locator(".author-menu").count(), 0);
    await page.waitForFunction(() => getComputedStyle(document.querySelectorAll(".page-tools-swatches rect")[1]).fill === "rgb(226, 232, 238)");
    const fill = await page.locator(".page-tools-swatches rect").nth(1).evaluate(element => getComputedStyle(element).fill);
    assert.equal(fill, "rgb(226, 232, 238)");
    await page.getByRole("button", { name: "本页目录", exact: true }).click();
    await page.waitForFunction(() => document.activeElement === document.querySelector(".article-toc nav"));
    await page.evaluate(() => scrollTo({ top: innerHeight + 50, behavior: "instant" }));
    await tools.click();
    await page.getByRole("button", { name: "回到顶部", exact: true }).waitFor();
    assert.equal(await page.locator(".liquid-bg").first().getAttribute("data-liquid-speed"), "0.35");
    const blur = await page.locator(".site-header").evaluate(element => getComputedStyle(element).getPropertyValue("backdrop-filter"));
    assert.ok(blur.includes("blur(24px)"));
    await page.screenshot({ path: path.join(fixture.output, "article-tools.png") });
    pass("guest page tools, clockwise tones, scroll threshold, detail speed and header glass");

    for (const next of ["/albums", "https://example.com", "//example.com", "/.//evil.com", "/%2e//evil.com"]) {
      await page.goto(`${fixture.url}/studio?next=${encodeURIComponent(next)}`, { waitUntil: "networkidle" });
      assert.ok((await page.locator('meta[name="robots"]').getAttribute("content")).includes("noindex"));
      const dialog = page.getByRole("dialog", { name: "作者登录", exact: true });
      await dialog.getByLabel("上传令牌", { exact: true }).fill(fixture.token);
      await dialog.getByRole("button", { name: "登录", exact: true }).click();
      await page.waitForURL(`${fixture.url}${next === "/albums" ? next : "/"}`);
      // The route skeleton is also a <main>; wait for the page itself.
      await page.locator(next === "/albums" ? "main:not([data-route-loading])" : ".orbital-home").waitFor();
      await page.waitForLoadState("networkidle");
    }
    await context.route("**/api/author/session", route => route.abort());
    await page.reload({ waitUntil: "networkidle" });
    await page.getByRole("button", { name: "工具", exact: true }).waitFor();
    await context.unroute("**/api/author/session");
    await page.reload({ waitUntil: "networkidle" });
    await page.setViewportSize({ width: 360, height: 800 });
    await page.getByRole("button", { name: "工具", exact: true }).click();
    await page.locator(".author-menu .action-menu-panel").evaluate(async element => {
      await Promise.all(element.getAnimations().map(animation => animation.finished.catch(() => {})));
    });
    const authorBox = await page.locator(".author-menu .action-menu-panel").boundingBox();
    assert.ok(authorBox.x >= 0 && authorBox.x + authorBox.width <= 360);
    await page.screenshot({ path: path.join(fixture.output, "author-home-360.png") });
    await page.keyboard.press("Escape");
    await page.setViewportSize({ width: 1440, height: 900 });
    const html = await (await context.request.get(`${fixture.url}/`)).text();
    assert.equal(/class="author-menu/.test(html), false);
    await page.getByRole("button", { name: "工具", exact: true }).click();
    await page.getByRole("button", { name: "退出并忘记此设备", exact: true }).click();
    await page.locator(".author-menu").waitFor({ state: "detached" });
    assert.equal((await context.cookies()).some(cookie => cookie.name === "author_device"), false);
    await page.goto(`${fixture.url}/albums/fixture-album`, { waitUntil: "networkidle" });
    assert.equal(await page.getByRole("button", { name: "管理", exact: true }).count(), 0);
    pass("studio login/local redirect, external redirects rejected, server HTML excludes author controls, forget-device and guest management");

    for (const width of [1440, 1100, 900, 700, 390, 360]) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(`${fixture.url}/`, { waitUntil: "networkidle" });
      assert.equal(await page.locator(".home-action-row > .home-free-widget").count(), 3);
      assert.equal(await page.locator(".orbit-lab-entry").count(), 1);
      assert.equal(await page.locator(".orbit-lab-entry").getAttribute("href"), "/project");
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `home overflows at ${width}`);
      await page.screenshot({ path: path.join(fixture.output, `home-${width}.png`) });
    }
    await page.locator(".orbit-lab-entry").click();
    await page.waitForURL(`${fixture.url}/project`);
    pass("home has one laboratory entry beside the social links at all six widths");

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${fixture.url}/videos/phase6-video?t=4`, { waitUntil: "networkidle" });
    await page.waitForFunction(() => { const video = document.querySelector("video"); return video && video.readyState >= 2 && Math.abs(video.currentTime - 4) < 0.5; }, null, { timeout: 30000 });
    assert.equal(await page.locator(".master-add").count(), 0);
    const saveNotice = page.getByRole("dialog", { name: "前面的区域以后再来探索吧", exact: true });
    await page.locator("video").click({ button: "right" });
    await saveNotice.waitFor();
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("Escape");
    await saveNotice.waitFor({ state: "detached" });
    assert.ok(await page.locator("video").evaluate(video => video.paused && Math.abs(video.currentTime - 4) < 0.5));
    await page.locator("video").focus();
    await page.keyboard.press("Control+s");
    await saveNotice.getByRole("button", { name: "知道了" }).click();
    pass("guest video save gestures show the notice and preserve playback position");
    await page.locator("video").evaluate(video => { video.muted = true; video.loop = true; });
    await page.locator("video").click();
    await page.waitForFunction(() => !document.querySelector("video").paused);
    // Keep the pointer modality but make native-control focus deterministic
    // across engines; this is the focus that previously prevented all fading.
    await page.locator("video").focus();
    assert.ok(await page.evaluate(() => document.activeElement === document.querySelector("video")));
    // The real click can scroll the player into view; measure the subsequent fade.
    const before = await page.locator(".player-frame").boundingBox();
    await page.waitForFunction(() => document.documentElement.dataset.watching === "idle");
    assert.deepEqual(await page.locator(".player-frame").boundingBox(), before);
    await page.waitForFunction(() => getComputedStyle(document.querySelector(".video-title")).opacity === "0");
    await page.mouse.move(300, 200);
    await page.waitForFunction(() => document.documentElement.dataset.watching === "active");
    await page.locator(".player-version-trigger").focus();
    // Safari's OS keyboard-navigation setting may skip buttons on Tab. Exercise
    // a real key interaction on the focused control without leaving the player.
    await page.keyboard.press("ArrowRight");
    assert.ok(await page.evaluate(() => Boolean(document.activeElement?.closest(".player-shell"))));
    await page.waitForTimeout(2800);
    assert.equal(await page.locator("html").getAttribute("data-watching"), "active");
    await page.keyboard.press("f");
    await page.waitForFunction(() => document.documentElement.dataset.watching === "fullscreen");
    assert.equal(await page.locator(".liquid-bg").first().getAttribute("data-liquid-speed"), "0");
    await page.locator("video").click({ button: "right" });
    await saveNotice.getByRole("button", { name: "知道了" }).click();
    assert.equal(await page.locator(".player-shell").getAttribute("data-player-fullscreen"), "true");
    await page.mouse.move(700, 500);
    await page.locator(".player-version-trigger").click();
    await page.locator(".master-option").nth(1).click();
    await page.waitForFunction(() => document.querySelectorAll(".master-option")[1]?.getAttribute("aria-pressed") === "true");
    await page.waitForFunction(() => document.querySelector(".player-frame").dataset.state !== "loading" && document.querySelector("video").readyState >= 2);
    assert.equal(await page.locator(".master-option").nth(1).getAttribute("aria-pressed"), "true");
    assert.ok(await page.getByRole("button", { name: "退出全屏", exact: true }).evaluate(element => element.getBoundingClientRect().bottom <= innerHeight));
    await page.screenshot({ path: path.join(fixture.output, "whole-player-fullscreen.png") });
    await page.waitForFunction(() => document.querySelector(".player-shell").dataset.controlsIdle === "true");
    await page.waitForFunction(() => getComputedStyle(document.querySelector(".player-controls")).opacity === "0");
    await page.mouse.move(320, 180);
    await page.waitForFunction(() => document.querySelector(".player-shell").dataset.controlsIdle === "false");
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => document.documentElement.dataset.watching !== "fullscreen");
    assert.equal(await page.locator(".liquid-bg").first().getAttribute("data-liquid-speed"), "0.35");
    await page.evaluate(() => document.querySelector("video").pause());
    await page.waitForFunction(() => !document.documentElement.dataset.watching);
    await page.locator("video").dblclick();
    await page.waitForFunction(() => document.documentElement.dataset.watching === "fullscreen");
    await page.getByRole("button", { name: "退出全屏", exact: true }).click();
    await page.waitForFunction(() => document.documentElement.dataset.watching !== "fullscreen");
    pass("real pointer playback idles despite video focus; keyboard focus stays visible; fullscreen toolbar fades and exits");

    await page.goto(`${fixture.url}/videos/phase6-manual`, { waitUntil: "networkidle" });
    await page.getByText("没有确认到这台设备能直接播放的母版，请手动选择一个版本。", { exact: true }).waitFor();
    await page.getByRole("button", { name: "手动母版", exact: true }).click();
    await page.waitForFunction(() => document.querySelector("video")?.readyState >= 2);
    await page.locator("video").evaluate(video => { video.muted = true; video.loop = true; });
    await page.locator("video").click();
    await page.waitForFunction(() => document.querySelector(".player-shell").dataset.playing === "true");
    await page.waitForFunction(() => document.documentElement.dataset.watching === "idle");
    pass("manual selection after capability rejection rebinds the viewing listeners");

    await page.goto(`${fixture.url}/videos/phase6-retry?t=4`, { waitUntil: "networkidle" });
    await page.getByRole("button", { name: "重试播放", exact: true }).waitFor();
    failRetry = false;
    await page.getByRole("button", { name: "重试播放", exact: true }).click();
    await page.waitForFunction(() => { const video = document.querySelector("video"); return video?.readyState >= 2 && Math.abs(video.currentTime - 4) < 0.5; });
    pass("initial load failure and explicit retry retain the timestamp link");

    const stopped = await browser.newContext();
    await stopped.addInitScript(() => localStorage.setItem("mm-liquid-background-v1", JSON.stringify({ version: 1, speed: 0, color: { kind: "gray" }, slots: [] })));
    const still = await stopped.newPage();
    await still.goto(`${fixture.url}/posts/fixture-post`, { waitUntil: "networkidle" });
    assert.equal(await still.locator(".liquid-bg").first().getAttribute("data-liquid-speed"), "0");
    assert.equal(await still.locator(".blob").first().evaluate(element => getComputedStyle(element).animationPlayState), "paused");
    assert.equal(await still.evaluate(() => JSON.parse(localStorage.getItem("mm-liquid-background-v1")).speed), 0);
    await stopped.close();
    pass("saved zero speed stays paused in the renderer and CSS fallback without rewriting preferences");

    // Fresh mobile context exercises page immersion and coarse-pointer orientation,
    // without claiming to certify a physical phone's native fullscreen implementation.
    const mobile = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: engine === webkit,
      userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1" });
    await mobile.route("**/media/phase6/**", async route => {
      const file = path.basename(new URL(route.request().url()).pathname);
      await route.fulfill({ path: path.join(media, file), contentType: file.endsWith("m3u8") ? "application/vnd.apple.mpegurl" : "video/mp2t" });
    });
    const phone = await mobile.newPage();
    await phone.emulateMedia({ reducedMotion: "reduce" });
    await phone.setViewportSize({ width: 320, height: 568 });
    report.phoneContents = await checkPhoneContents(phone, fixture);
    pass("phone article tools show the current chapter in place, navigate duplicate titles, and clear on the next article");
    await phone.emulateMedia({ reducedMotion: "no-preference" });
    await phone.setViewportSize({ width: 390, height: 844 });
    await phone.goto(`${fixture.url}/videos/phase6-video`, { waitUntil: "networkidle" });
    await phone.waitForFunction(() => document.querySelector("video")?.readyState >= 2);
    await phone.evaluate(async () => { const video = document.querySelector("video"); video.muted = true; video.loop = true; await video.play(); });
    assert.equal(await phone.locator(".player-frame").evaluate(element => getComputedStyle(element).position), "sticky");
    await phone.setViewportSize({ width: 844, height: 390 });
    await phone.locator(".player-immersive").waitFor();
    await phone.waitForFunction(() => document.documentElement.dataset.watching === "fullscreen" && getComputedStyle(document.querySelector(".site-header")).opacity === "0");
    assert.ok(await phone.getByRole("button", { name: "退出全屏", exact: true }).evaluate(element => element.getBoundingClientRect().bottom <= innerHeight));
    await phone.screenshot({ path: path.join(fixture.output, "mobile-landscape.png") });
    await wake(phone);
    for (const selector of [".player-info", ".player-version-trigger", ".player-fullscreen-button"]) {
      assert.ok(await phone.locator(selector).first().evaluate(element => element.getBoundingClientRect().height >= 44));
    }
    await phone.getByRole("button", { name: "退出全屏", exact: true }).click();
    await phone.locator(".player-immersive").waitFor({ state: "detached" });
    await phone.setViewportSize({ width: 844, height: 400 });
    await phone.evaluate(async () => { const video = document.querySelector("video"); video.pause(); await video.play(); });
    await phone.waitForTimeout(500);
    assert.equal(await phone.locator(".player-immersive").count(), 0);
    await phone.setViewportSize({ width: 390, height: 844 });
    // Deliver the portrait resize before issuing a separate physical rotation.
    await phone.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await phone.setViewportSize({ width: 844, height: 390 });
    await phone.locator(".player-immersive").waitFor();
    await phone.setViewportSize({ width: 390, height: 844 });
    await phone.locator(".player-immersive").waitFor({ state: "detached" });
    assert.notEqual(await phone.evaluate(() => document.body.style.overflow), "hidden");
    await phone.screenshot({ path: path.join(fixture.output, "mobile-portrait.png") });
    await phone.setViewportSize({ width: 1024, height: 768 });
    await phone.evaluate(async () => { const video = document.querySelector("video"); video.pause(); await video.play(); });
    await phone.waitForTimeout(500);
    assert.equal(await phone.locator(".player-immersive").count(), 0);
    await phone.setViewportSize({ width: 390, height: 844 });
    await phone.locator("video").evaluate(video => video.pause());
    const authorLogin = await mobile.request.post(`${fixture.url}/api/author/session`, { headers: { Origin: fixture.url }, data: { token: fixture.token } });
    assert.ok(authorLogin.ok());
    await phone.reload({ waitUntil: "networkidle" });
    await phone.locator(".player-version-trigger").click();
    await phone.locator(".master-add").waitFor();
    assert.ok(await phone.locator(".master-add").evaluate(element => element.getBoundingClientRect().height >= 44));
    await phone.evaluate(() => scrollTo({ top: 150, behavior: "instant" }));
    await phone.waitForFunction(() => scrollY > 0);
    await phone.setViewportSize({ width: 844, height: 390 });
    await phone.evaluate(async () => { const video = document.querySelector("video"); video.muted = true; await video.play(); });
    await phone.locator(".player-immersive").waitFor();
    // Entering fullscreen closes the menu; open it again inside the immersive player.
    await wake(phone);
    await phone.locator(".player-version-trigger").click();
    await phone.locator(".master-add").click();
    await phone.waitForURL(/\/upload\?projectId=50$/);
    await phone.locator("form.upload-form").waitFor();
    await phone.waitForLoadState("networkidle");
    assert.equal(await phone.evaluate(() => scrollY), 0);
    await mobile.close();
    pass("manual exit survives resize/replay, portrait resets it, tablets stay inline, touch targets are 44px and navigation starts at top");

    const navigation = await browser.newContext({ viewport: { width: 1280, height: 600 } });
    await navigation.route("**/media/phase6/**", route => {
      const file = path.basename(new URL(route.request().url()).pathname);
      return route.fulfill({ path: path.join(media, file), contentType: file.endsWith("m3u8") ? "application/vnd.apple.mpegurl" : "video/mp2t" });
    });
    const navigationLogin = await navigation.request.post(`${fixture.url}/api/author/session`, { headers: { Origin: fixture.url }, data: { token: fixture.token } });
    assert.ok(navigationLogin.ok());
    const fullPage = await navigation.newPage();
    await fullPage.goto(`${fixture.url}/videos/phase6-video`, { waitUntil: "networkidle" });
    await fullPage.waitForFunction(() => document.querySelector("video")?.readyState >= 2);
    await fullPage.locator(".player-fullscreen-button").click();
    await fullPage.waitForFunction(() => document.documentElement.dataset.watching === "fullscreen");
    await fullPage.locator(".player-version-trigger").click();
    await fullPage.locator(".master-add").click();
    await fullPage.waitForURL(/\/upload\?projectId=50$/);
    await fullPage.locator("form.upload-form").waitFor();
    await fullPage.waitForLoadState("networkidle");
    // The browser restores the pre-fullscreen position after fullscreenchange; it must not stick.
    await fullPage.waitForFunction(() => scrollY === 0, null, { timeout: 2000 });
    await fullPage.waitForTimeout(500);
    assert.equal(await fullPage.evaluate(() => scrollY), 0);
    assert.equal(await fullPage.evaluate(() => document.documentElement.dataset.watching || null), null);
    await navigation.close();
    pass("leaving native whole-player fullscreen does not restore the previous page's scroll");

    fixture.collections.albums = [];
    await page.goto(`${fixture.url}/albums`, { waitUntil: "networkidle" });
    assert.equal(await page.getByText(/点右下角/).count(), 0);
    await page.getByText("相簿整理中，照片将在这里陆续展出。", { exact: true }).waitFor();
    pass("empty album uses neutral visitor copy");
    assert.deepEqual(report.errors, []);
    report.passed = true;
  } catch (error) {
    report.error = error.stack;
    await page?.screenshot({ path: path.join(fixture.output, "failure.png"), fullPage: true }).catch(() => {});
    throw error;
  } finally {
    if (!preview || report.error) await fs.writeFile(path.join(fixture.output, "report.json"), JSON.stringify(report, null, 2));
    await browser?.close(); await fixture.close();
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
