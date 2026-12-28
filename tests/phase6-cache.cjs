const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const http = require("node:http");
const { webkit } = require("playwright");
const { spawn } = require("node:child_process");
const { startFixture } = require("./helpers/create-menu-fixture.cjs");

const root = path.resolve(__dirname, "..");
const output = path.join(root, "test-results/phase6-cache");
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

async function main() {
  let observeRead;
  const fixture = await startFixture({ name: "phase6-cache", cmsPort: 18059, apiPort: 18064, webPort: 13004,
    beforeCmsRead: url => observeRead?.(url) });
  let server;
  const report = { checks: [], passed: false };
  const pass = message => { report.checks.push(message); console.log(`PASS ${message}`); };
  const env = { ...process.env, CMS_RUNTIME_ONLY: "false", DIRECTUS_URL: fixture.cmsUrl, NEXT_PUBLIC_DIRECTUS_URL: fixture.cmsUrl,
    DIRECTUS_EMAIL: "", DIRECTUS_PASSWORD: "", DIRECTUS_REVALIDATE: "1", API_INTERNAL_URL: fixture.apiUrl,
    SITE_HOME_COLLECTION_POST_LABEL: "文章计数", REVALIDATE_SECRET: "isolated-cache-fixture",
    NEXT_DIST_DIR: "../../test-results/phase6-cache/build", NEXT_TSCONFIG_PATH: "../../test-results/phase6-cache/tsconfig.json" };
  async function run(command, args, logName) {
    const log = await fs.open(path.join(output, logName), "w");
    const child = spawn(command, args, { cwd: root, env, stdio: ["ignore", log.fd, log.fd] });
    await log.close();
    return child;
  }
  const origin = "http://127.0.0.1:13005";
  async function postCount() {
    const response = await fetch(origin, { signal: AbortSignal.timeout(15_000) });
    assert.equal(response.status, 200);
    const html = await response.text();
    const count = html.match(/<span>文章计数<\/span>(?:<!--\$-->)?<data value="(\d+)">\1<\/data>/);
    assert.ok(count, "Expected the labelled article count in the server-rendered collection link.");
    return Number(count[1]);
  }
  async function invalidate(collection, trigger = { event: "items.update", key: 1 }) {
    const response = await fetch(`${origin}/internal/revalidate`, { method: "POST", headers: { "Content-Type": "application/json", "x-revalidate-secret": env.REVALIDATE_SECRET }, body: JSON.stringify({ collection, ...trigger }) });
    assert.equal(response.status, 200);
  }
  try {
    // The ordinary runtime fixture is already warm. Hold the optional strip at the CMS
    // until the profile arrives, so the check does not depend on local network speed.
    const strip = Promise.withResolvers();
    const reads = [];
    observeRead = url => {
      reads.push(url);
      if (url.pathname === "/items/external_projects") return strip.promise;
    };
    const probe = await fetch(fixture.url + "/favicon.ico", { method: "HEAD" });
    assert.equal(probe.status, 200);
    assert.deepEqual(reads.filter(url => url.pathname.startsWith("/items/")), []);
    pass("the Web status probe answers without CMS content reads");
    try {
      const response = await fetch(fixture.url, { headers: { "cache-control": "no-cache" }, signal: AbortSignal.timeout(8000) });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("x-accel-buffering"), "no");
      let html = "";
      for await (const chunk of response.body) {
        html += Buffer.from(chunk).toString();
        if (html.includes('id="home-title"')) strip.resolve();
      }
      assert.ok(html.includes('id="home-title"') && html.includes('class="contact-frame"'));
      assert.ok(reads.some(url => url.pathname === "/items/external_projects"));
      const homeReads = reads.filter(url => url.searchParams.has("aggregate[count]") || url.searchParams.get("limit") === "200");
      assert.equal(homeReads.filter(url => url.searchParams.has("aggregate[count]")).length, 3);
      assert.ok(homeReads.slice(0, 3).every(url => url.searchParams.has("aggregate[count]")),
        "On low-2gb the first three home reads are the counts needed to render the profile.");
      assert.ok(!reads.some(url => url.pathname === "/items/album_photos"), "The strip does not need photo counts.");
      const videos = reads.find(url => url.pathname === "/items/video_projects" && url.searchParams.has("fields"));
      assert.ok(videos && !videos.searchParams.get("fields").includes("masters"), "The strip does not need playback data.");
    } finally { strip.resolve(); }
    pass("homepage streams the profile before the contact strip and skips gallery counts");

    reads.length = 0;
    const album = await fetch(fixture.url + "/albums/fixture-album", { headers: { "cache-control": "no-cache" } });
    assert.equal(album.status, 200);
    await album.text();
    assert.equal(reads.filter(url => url.pathname === "/items/albums").length, 1);
    assert.equal(reads.filter(url => url.pathname === "/items/album_photos").length, 1);
    observeRead = undefined;
    pass("metadata and page share the same request-scoped album load");

    const cold = { headers: { "cache-control": "no-cache" }, signal: AbortSignal.timeout(15000) };
    fixture.collections.video_projects.push({ id: 19, title: "视频样本", slug: "sample-video", published: true, masters: [] });
    reads.length = 0;
    observeRead = url => reads.push(url);
    const video = await fetch(fixture.url + "/videos/sample-video", cold);
    assert.ok((await video.text()).includes("视频样本"));
    assert.equal(reads.filter(url => url.searchParams.get("filter[slug][_eq]") === "sample-video").length, 1);
    fixture.collections.video_projects.pop();
    pass("uncached video metadata and player share a single CMS detail read");

    // Block both secondary queries until the corresponding main content is streamed.
    for (const [route, marker, secondary] of [
      ["/", 'id="home-title"', url => url.searchParams.has("aggregate[count]")],
      ["/posts/fixture-post", "post-reading article-shell", url => url.pathname === "/items/analytics_items" || url.searchParams.get("fields") === "id,title,slug"],
    ]) {
      const gate = Promise.withResolvers();
      const blocked = new Set();
      observeRead = url => {
        if (!secondary(url)) return;
        blocked.add(url.pathname);
        return gate.promise;
      };
      try {
        const response = await fetch(fixture.url + route, { ...cold, signal: AbortSignal.timeout(8000) });
        assert.equal(response.headers.get("x-accel-buffering"), "no");
        let html = "";
        for await (const chunk of response.body) {
          html += Buffer.from(chunk).toString();
          if (html.includes(marker)) gate.resolve();
        }
        assert.ok(html.includes(marker));
        assert.equal(blocked.size, route === "/" ? 3 : 2);
      } finally { gate.resolve(); }
    }
    pass("profile and article stream before counts and neighbours");

    reads.length = 0;
    observeRead = url => reads.push(url);
    fixture.unavailableCollections.add("posts");
    try {
      const failed = await fetch(fixture.url + "/posts", { headers: cold.headers });
      await failed.text();
      assert.equal(reads.filter(url => url.pathname === "/items/posts").length, 1);
    } finally { fixture.unavailableCollections.clear(); }
    pass("an unavailable list does not retry with a different sort");
    observeRead = undefined;

    await verifyStreamedStrip(fixture, read => { observeRead = read; });
    pass("the home stage stays still for populated, empty and failed strips; category links are available without JavaScript");

    // This fixture reuses a fixed origin, but its CMS starts empty on each
    // run. Keep compilation artifacts, not last run's published/deleted rows.
    await fs.rm(path.join(output, "build/cache/fetch-cache"), { recursive: true, force: true });
    const build = await run("npm", ["run", "build:web"], "build.log");
    assert.equal(await new Promise(resolve => build.on("exit", resolve)), 0);
    const manifest = JSON.parse(await fs.readFile(path.join(output, "build/prerender-manifest.json"), "utf8"));
    assert.ok(manifest.routes["/"]);
    report.homepage = manifest.routes["/"];
    server = await run(process.execPath, ["node_modules/next/dist/bin/next", "start", "apps/web", "-H", "127.0.0.1", "-p", "13005"], "server.log");
    for (let i = 0; i < 50; i++) {
      try { if ((await fetch(origin)).ok) break; } catch { /* Production server starting. */ }
      await delay(200);
    }
    assert.equal(await postCount(), 1);
    pass("production homepage remains statically cached with real counts");

    for (const collection of ["posts", "video_projects", "albums"]) fixture.unavailableCollections.add(collection);
    for (const collection of ["posts", "video_projects", "albums"]) await invalidate(collection);
    await delay(1200);
    for (let i = 0; i < 8; i++) {
      assert.equal(await postCount(), 1);
      await delay(400);
    }
    assert.ok(fixture.failedReads.get("posts") > 0);
    pass("failed CMS revalidation keeps the last good counts instead of caching zeros");

    fixture.unavailableCollections.clear();
    fixture.collections.posts.push({ id: 2, slug: "cache-second", title: "Second", published: true, content: "text" });
    await invalidate("posts");
    let recovered = false;
    for (let i = 0; i < 30; i++) {
      if (await postCount() === 2) { recovered = true; break; }
      await delay(300);
    }
    assert.ok(recovered);
    pass("post webhook invalidation and recovered CMS refresh the cached homepage counts");

    const marker = "WebhookFixtureSite";
    fixture.collections.external_projects.push({ id: 1, title: marker, url: "https://example.invalid/site",
      published: true, preview_enabled: false, open_mode: "external" });
    await invalidate("external_projects");
    assert.ok((await (await fetch(origin)).text()).includes(marker), "the first request sees the published project");
    fixture.collections.external_projects[0].published = false;
    await invalidate("external_projects");
    assert.ok(!(await (await fetch(origin)).text()).includes(marker), "the first request drops the withdrawn project");
    fixture.collections.external_projects.pop();
    pass("project events refresh the contact strip on the next request, including withdrawal");
    const videoRow = { id: 25, title: "OldVideoTitle", slug: "repaired-video", published: true, masters: [] };
    fixture.collections.video_projects.push(videoRow);
    const detail = async () => (await fetch(origin + "/videos/repaired-video")).text();
    const videoList = async () => (await fetch(origin + "/videos")).text();
    await invalidate("video_projects");
    assert.ok((await detail()).includes("还没有版本"));
    assert.ok((await videoList()).includes("OldVideoTitle"));
    const link = { id: 40, project_id: 25, type: "custom", label: "Web cut", status: "ready",
      verification_status: null, processing_mode: "bilibili", file_url: "https://www.bilibili.com/video/BV1B7411m7LV/?p=2" };
    fixture.collections.video_masters.push(link);
    await invalidate("video_masters", { event: "video_masters.items.create", key: link.id });
    assert.match(await detail(), /player\.bilibili\.com[^"]*p=2/);
    assert.ok((await videoList()).includes("Web cut"));
    // A nested Directus update may notify just video_projects, without a separate child event.
    link.file_url = link.file_url.replace("p=2", "p=3");
    videoRow.title = "ChangedVideoTitle";
    await invalidate("video_projects", { event: "video_projects.items.update", key: videoRow.id });
    const changedVideo = await detail();
    assert.ok(changedVideo.includes("ChangedVideoTitle"));
    assert.match(changedVideo, /player\.bilibili\.com[^"]*p=3/);
    assert.ok(!(await videoList()).includes("OldVideoTitle"));
    videoRow.published = false;
    await invalidate("video_projects", { event: "items.update", key: videoRow.id, payload: { published: false } });
    assert.doesNotMatch(await detail(), /ChangedVideoTitle|BV1B7411m7LV/);
    assert.ok(!(await videoList()).includes("ChangedVideoTitle"));
    fixture.collections.video_projects.pop();
    fixture.collections.video_masters.pop();
    pass("video webhooks refresh a previously empty player, nested source edits, titles and withdrawals immediately");


    const curationUrl = fixture.apiUrl + "/home-curation";
    const authorHeaders = { "X-Upload-Token": fixture.token, "Content-Type": "application/json" };
    const initial = await (await fetch(curationUrl, { headers: authorHeaders })).json();
    const curated = { ...initial.config, posts: { mode: "manual", ids: [1] },
      summaries: { 1: "PinnedArticleSummary" }, profile: { intro: "CuratedProfile" } };
    let revision = initial.revision;
    async function saveExhibit(config) {
      const saved = await fetch(curationUrl, { method: "PATCH", headers: { ...authorHeaders, "If-Match": revision }, body: JSON.stringify(config) });
      assert.equal(saved.status, 200, await saved.text());
      revision = saved.headers.get("etag");
      await invalidate("site_settings");
      return (await fetch(origin)).text();
    }
    const home = await saveExhibit(curated);
    assert.ok(home.includes("CuratedProfile") && home.includes("PinnedArticleSummary"));
    const restored = await saveExhibit(initial.config);
    assert.ok(!restored.includes("CuratedProfile") && !restored.includes("PinnedArticleSummary"));
    pass("site settings invalidate curated profile and article selections on the first production request");

    for (const event of ["posts.items.delete", "items.delete"]) {
      const slug = event === "items.delete" ? "generic-delete" : "scoped-delete";
      const post = { id: 3, slug, title: "Removed", published: true, content: "DeletedPostMarker" };
      fixture.collections.posts.push(post);
      const read = async () => (await fetch(origin + "/posts/" + slug)).text();
      assert.ok((await read()).includes(post.content));
      fixture.collections.posts.pop();
      await invalidate("posts", { event, keys: [post.id], payload: [post.id] });
      assert.ok(!(await read()).includes(post.content), event + " must expire the cached article immediately");
    }
    pass("collection-scoped and generic delete events remove the article on the first request");

    await verifyInsecureClipboard(origin);
    pass("real insecure HTTP origin reports missing Clipboard API without an uncaught error");
    report.passed = true;
  } catch (error) { report.error = error.stack; throw error; }
  finally {
    await fs.writeFile(path.join(output, "report.json"), JSON.stringify(report, null, 2));
    if (server) { server.kill("SIGTERM"); await new Promise(resolve => server.once("exit", resolve)); }
    await fixture.close();
  }
}

async function verifyStreamedStrip(fixture, observe) {
  const browser = await webkit.launch({ headless: true });
  const collections = fixture.collections;
  const originals = { posts: collections.posts, video_projects: collections.video_projects,
    albums: collections.albums, external_projects: collections.external_projects };
  const populated = { ...originals, video_projects: [{ id: 7, slug: "sample-film", title: "样片", published: true }],
    external_projects: ["iframe", "external"].map((open_mode, id) => ({
      id: id + 1, title: `网站 ${id + 1}`, url: `https://example.invalid/work-${id + 1}`,
      open_mode, preview_enabled: false, published: true,
    })) };
  try {
    for (const scenario of ["populated", "empty", "failed", "no-script"]) {
      const gate = Promise.withResolvers();
      observe(url => url.pathname === "/items/external_projects" ? gate.promise : undefined);
      Object.assign(collections, scenario === "empty" ? { posts: [], video_projects: [], albums: [], external_projects: [] } : populated);
      if (scenario === "failed") fixture.unavailableCollections.add("external_projects");
      const page = await browser.newPage({ javaScriptEnabled: scenario !== "no-script", reducedMotion: "reduce",
        viewport: { width: 1440, height: 1000 }, extraHTTPHeaders: { "cache-control": "no-cache" } });
      try {
        await page.goto(fixture.url, { waitUntil: "commit" });
        const categories = page.locator(".collection-links");
        await categories.waitFor({ state: "visible" });
        const positions = () => page.locator(".profile-hub, .home-action-row").evaluateAll(nodes =>
          nodes.map(node => node.getBoundingClientRect().top));
        const before = await positions();
        assert.equal(await page.locator(".home-contact-slot a:visible").count(), 0, "The timeline has no navigation placeholder.");
        if (scenario === "no-script") {
          const hrefs = await categories.locator("a:visible").evaluateAll(links => links.map(link => link.getAttribute("href")));
          for (const href of ["/posts", "/videos", "/albums"]) assert.ok(hrefs.includes(href));
          // The laboratory has its own entry beside the social links rather than a second one in the index.
          assert.equal(await page.locator(".home-action-row a[href='/project']:visible").count(), 1);
        }
        gate.resolve();
        await page.waitForLoadState("load");
        if (scenario === "populated") await page.locator(".contact-frame").first().waitFor();
        assert.deepEqual(await positions(), before, `${scenario}: profile and actions stay in place`);
        if (scenario !== "no-script") assert.equal(await page.locator(".contact-frame").count(), scenario === "populated" ? 5 : 0);
        if (scenario === "no-script") {
          await categories.locator('a[href="/posts"]').click();
          await page.waitForURL(`${fixture.url}/posts`);
        }
      } finally {
        gate.resolve();
        await page.close();
        fixture.unavailableCollections.delete("external_projects");
      }
    }
  } finally {
    observe(undefined);
    Object.assign(collections, originals);
    await browser.close();
  }
}

// Use the production build: Next's development client is not part of the HTTP
// clipboard contract. The proxy keeps all traffic local without changing DNS or
// replacing browser globals, while the document has a real insecure origin.
async function verifyInsecureClipboard(origin) {
  const proxy = http.createServer((req, res) => {
    const url = new URL(req.url, "http://insecure.test");
    if (url.hostname !== "insecure.test") { res.writeHead(404); res.end(); return; }
    const upstream = http.request(`${origin}${url.pathname}${url.search}`, {
      method: req.method, headers: { ...req.headers, host: new URL(origin).host, origin, referer: origin },
    }, response => { res.writeHead(response.statusCode, response.headers); response.pipe(res); });
    upstream.on("error", () => { res.writeHead(502); res.end(); });
    req.pipe(upstream);
  });
  let browser;
  try {
    await new Promise((resolve, reject) => { proxy.once("error", reject); proxy.listen(13007, "127.0.0.1", resolve); });
    browser = await webkit.launch({ headless: true });
    const context = await browser.newContext({ proxy: { server: "http://127.0.0.1:13007" } });
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    page.on("console", message => { if (message.type() === "error") console.log("HTTP browser:", message.text()); });
    await page.goto("http://insecure.test/posts/fixture-post", { waitUntil: "networkidle" });
    await page.waitForFunction(() => document.querySelector(".liquid-bg")?.dataset.liquidSpeed === "0.35");
    assert.equal(await page.evaluate(() => isSecureContext), false);
    assert.equal(await page.evaluate(() => navigator.clipboard), undefined);
    await page.getByRole("button", { name: "页面工具", exact: true }).click();
    await page.getByRole("button", { name: "复制本页链接", exact: true }).click();
    await page.getByText("复制失败，请从地址栏复制链接。", { exact: true }).waitFor();
    await page.screenshot({ path: path.join(output, "clipboard-fallback.png") });
    assert.deepEqual(errors, []);
  } finally {
    await browser?.close(); proxy.closeAllConnections(); await new Promise(resolve => proxy.close(resolve));
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
