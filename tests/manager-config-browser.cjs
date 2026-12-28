const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const { webkit, firefox } = require(process.env.PLAYWRIGHT_MODULE || "playwright");
const { startAuthFixture } = require("./helpers/manager-auth-fixture.cjs");

// Features live on sidebar pages. Narrow viewports open the drawer first.
async function show(page, name) {
  await page.locator("#managerApp").waitFor({ state: "attached" });
  if (await page.locator("#navToggle").isVisible()) await page.locator("#navToggle").click();
  await page.locator('.side-nav a[data-nav="' + name + '"]').click();
  await page.locator('[data-view="' + name + '"]').waitFor();
}

(async () => {
  const fixtures = [];
  let browser;
  try {
    const engine = process.env.MANAGER_BROWSER === "firefox" ? firefox : webkit;
    browser = await engine.launch({ headless: true });
    const pages = [];
    for (const value of ["source-secret", "target-secret"]) {
      const fixture = await startAuthFixture({ platform: fixtures.length ? "darwin" : "win32" });
      fixtures.push(fixture);
      const dir = path.resolve(fixture.context.__dirname, "..");
      await fs.writeFile(path.join(dir, ".env"), "TOKEN=" + value + "\r\n");
      const page = await browser.newPage();
      pages.push(page);
      await page.goto(fixture.url + fixture.basePath);
      await page.locator("#username").fill("admin");
      await page.locator("#password").fill(fixture.password);
      await page.locator("#password").press("Enter");
      await show(page, "backup");
      await page.locator("#backupPassword").fill("fixture backup passphrase");
    }
    const [source, target] = pages;
    const downloading = source.waitForEvent("download");
    await source.locator("#backupExport").click();
    const download = await downloading;
    const filename = await download.path();
    assert.ok(!(await fs.readFile(filename, "utf8")).includes("source-secret"));
    await target.locator("#backupFile").setInputFiles(filename);
    // Import uses the Manager's HTML confirmation dialog, not window.confirm.
    const confirmImport = target.getByRole("dialog").getByRole("button", { name: "Import backup", exact: true });
    const file = path.resolve(fixtures[1].context.__dirname, "../.env");
    await target.locator("#backupPassword").fill("incorrect password");
    await target.locator("#backupImport").click();
    await confirmImport.click();
    await target.getByText("Incorrect backup password or damaged backup.", { exact: true }).waitFor();
    assert.equal(await fs.readFile(file, "utf8"), "TOKEN=target-secret\r\n");
    await target.locator("#backupPassword").fill("fixture backup passphrase");
    await target.locator("#backupImport").click();
    await confirmImport.click();
    await target.getByText(/^Imported: /).waitFor();
    assert.equal(await fs.readFile(file, "utf8"), "TOKEN=source-secret\r\n");
    const output = path.resolve("test-results/manager-config");
    await fs.mkdir(output, { recursive: true });
    await target.locator('section[aria-label="Configuration backup"]').screenshot({ path: path.join(output, "import.png") });
    console.log("PASS encrypted export, rejected incorrect password and cross-server import in headless " + engine.name());

    // A deployment may change the source between two ordinary status polls.
    await target.route("**/api/status", async route => {
      const response = await route.fetch();
      const data = await response.json();
      data.uploadTokens = { path: "/etc/video-blog/api.env", blocked: "Service configuration is read-only.", tokens: [] };
      await route.fulfill({ response, json: data });
    });
    await target.locator("#refreshButton").click();
    await show(target, "credentials");
    await target.getByText("Service configuration is read-only.", { exact: true }).waitFor();
    assert.equal(await target.locator("#tokenPath").textContent(), "/etc/video-blog/api.env");
    assert.equal(await target.locator("#tokenForm :enabled").count(), 0);
    assert.equal(await target.locator("#backupExport").isEnabled(), true);
    await target.locator('section[aria-label="Publishing credentials"]').screenshot({ path: path.join(output, "external-config.png") });
    console.log("PASS a read-only API configuration disables only publishing credential edits");

    const dir = path.resolve(fixtures[1].context.__dirname, "../apps/api");
    await fs.mkdir(dir, { recursive: true });
    const api = path.join(dir, ".env");
    const original = "# fixture\r\nVIDEO_UPLOAD_MAX_BYTES='8589934592'\r\nDIRECTUS_PASSWORD=fixture-only-hidden\r\n"
      + "PUBLIC_MEDIA_FILES='<img src=x onerror=alert(1)>'\r\nTRUST_PROXY=true\r\n";
    await fs.writeFile(api, original);
    const center = target.locator("#envCenter");
    await show(target, "env");
    await target.locator("#envSearch").fill("VIDEO_UPLOAD_MAX_BYTES");
    const field = target.locator("#field-VIDEO_UPLOAD_MAX_BYTES");
    await field.waitFor({ state: "visible" });
    assert.equal(await field.inputValue(), "8");
    const unit = center.getByLabel("VIDEO_UPLOAD_MAX_BYTES 单位");
    assert.equal(await unit.inputValue(), "GiB");
    await unit.selectOption("MiB");
    assert.equal(await field.inputValue(), "8192");
    assert.equal(await target.locator("#envPreview").isDisabled(), true);
    await unit.selectOption("GiB");
    await field.fill("8.00000000000000000001");
    assert.equal(await target.locator("#envPreview").isEnabled(), false);
    assert.match(await center.getByRole("alert").filter({ hasText: "换算" }).innerText(), /整数/);
    await field.fill("10");
    const canLeave = () => target.evaluate(() => window.dispatchEvent(new Event("beforeunload", { cancelable: true })));
    assert.equal(await canLeave(), false);
    await target.locator("#envFile").selectOption("cms");
    await target.locator("#actionDialog").press("Escape");
    await target.waitForFunction(() => document.getElementById("envFile").value === "api");
    assert.equal(await field.inputValue(), "10");
    await target.locator("#envSearch").fill("DIRECTUS_PASSWORD");
    await center.getByRole("button", { name: "替换" }).click();
    await target.locator("#field-DIRECTUS_PASSWORD").fill("replacement-only-hidden");
    assert.match(await target.locator("#envCount").textContent(), /2/);
    await center.getByRole("button", { name: "原文" }).click();
    assert.doesNotMatch(await target.locator("#envRaw").textContent(), /fixture-only-hidden/);
    assert.match(await target.locator("#envRaw").textContent(), /<img src=x/);
    assert.equal(await center.locator("img").count(), 0);
    await center.getByRole("button", { name: "参数" }).click();
    await target.locator("#envSearch").fill("VIDEO_UPLOAD_MAX_BYTES");
    await center.screenshot({ path: path.join(output, engine.name() + "-env.png") });
    await target.setViewportSize({ width: 375, height: 812 });
    assert.ok(await center.evaluate(node => node.scrollWidth <= node.clientWidth + 1));
    await center.screenshot({ path: path.join(output, engine.name() + "-env-mobile.png") });
    await target.locator("#envPreview").click();
    const dialog = target.locator("#envDialog");
    await dialog.waitFor({ state: "visible" });
    assert.match(await dialog.innerText(), /10737418240/);
    assert.match(await dialog.innerText(), /••• \(changed\)/);
    assert.doesNotMatch(await dialog.innerText(), /only-hidden/);
    assert.equal(await target.locator("#envApply").isVisible(), false);
    assert.ok(await dialog.evaluate(node => node.scrollWidth <= node.clientWidth + 1));
    await dialog.screenshot({ path: path.join(output, engine.name() + "-env-preview.png") });
    await target.locator("#envCancel").click();
    assert.equal(await fs.readFile(api, "utf8"), original);
    await target.locator("#envPreview").click();
    await target.locator("#envSave").click();
    await target.locator("#envMessage").filter({ hasText: "已保存" }).waitFor();
    assert.equal(await canLeave(), true);
    assert.equal(await fs.readFile(api, "utf8"), original.replace("8589934592", "10737418240").replace("fixture-only-hidden", "replacement-only-hidden"));
    await center.getByRole("button", { name: "历史" }).click();
    await center.getByRole("button", { name: "预览恢复" }).click();
    await dialog.waitFor();
    assert.doesNotMatch(await dialog.innerText(), /only-hidden/);
    await target.locator("#envSave").click();
    await dialog.waitFor({ state: "hidden" });
    assert.equal(await fs.readFile(api, "utf8"), original);
    await target.locator("#envSearch").fill("TRUST_PROXY");
    await target.locator("#field-TRUST_PROXY").selectOption("");
    await target.locator("#envPreview").click();
    await dialog.waitFor();
    assert.match(await dialog.innerText(), /移除\s+TRUST_PROXY/);
    await target.locator("#envCancel").click();
    await target.locator("#envDiscard").click();
    assert.equal(await canLeave(), true);
    console.log("PASS masked preview, exact units, escaped markup, unsaved changes, mobile layout, cancel, save and version restore");
    await target.locator("#envSearch").fill("VIDEO_WORKER_ORIGINS");
    const workerOrigins = target.locator("#field-VIDEO_WORKER_ORIGINS");
    const allowedServers = "https://gpu.example.com,http://127.0.0.1:18061";
    await workerOrigins.fill(allowedServers);
    await target.locator("#envPreview").click();
    await dialog.waitFor();
    assert.ok((await dialog.innerText()).includes(allowedServers));
    await target.locator("#envSave").click();
    await dialog.waitFor({ state: "hidden" });
    const env = require("node:util").parseEnv(await fs.readFile(api, "utf8"));
    assert.equal(env.VIDEO_WORKER_ORIGINS, allowedServers);
    assert.equal(env.VIDEO_WORKER_TOKEN, undefined);
    await center.screenshot({ path: path.join(output, engine.name() + "-worker-origins.png") });
    console.log("PASS Manager saves multiple allowed processing origins without storing a node token in api.env");

    // Linux services launched from a checkout may have no EnvironmentFile.
    const apiUnit = { LoadState: "loaded", User: "admin", EnvironmentFiles: "" };
    const linux = await startAuthFixture({ platform: "linux", readUnit: async () => apiUnit });
    fixtures.push(linux);
    apiUnit.WorkingDirectory = path.resolve(linux.context.__dirname, "..");
    const apiFolder = path.join(apiUnit.WorkingDirectory, "apps/api");
    await fs.mkdir(apiFolder, { recursive: true });
    await fs.writeFile(path.join(apiFolder, ".env"), "VIDEO_WORKER_ORIGINS=https://node.example:8443\n");
    const checkout = await browser.newPage();
    await checkout.goto(linux.url + linux.basePath);
    await checkout.locator("#username").fill("admin");
    await checkout.locator("#password").fill(linux.password);
    await checkout.locator("#password").press("Enter");
    await show(checkout, "env");
    await checkout.locator("#envPath").filter({ hasText: "apps/api/.env" }).waitFor();
    await checkout.locator("#envSearch").fill("VIDEO_WORKER_ORIGINS");
    const origins = checkout.locator("#field-VIDEO_WORKER_ORIGINS");
    assert.equal(await origins.inputValue(), "https://node.example:8443");
    assert.ok(await origins.isEnabled());
    await checkout.locator("#envCenter").screenshot({ path: path.join(output, engine.name() + "-linux-project.png") });
    await checkout.close();
    console.log("PASS Linux checkout displays editable API settings without a systemd EnvironmentFile");

    // Exercise real admission, journal polling, and recovery without launching
    // services. No upload token is configured, so activity is unknown.
    const controlled = fixtures[0];
    const folder = path.resolve(controlled.context.__dirname, "../apps/api");
    await fs.mkdir(folder, { recursive: true });
    const controlledApi = path.join(folder, ".env");
    await fs.writeFile(controlledApi, "TRUST_PROXY=false\n");
    const attempts = [];
    controlled.context.handleAction = async (service, verb) => {
      attempts.push([service, verb, await fs.readFile(controlledApi, "utf8")]);
      if (attempts.length === 1) throw new Error("fixture-only-private-diagnostic");
    };
    await show(source, "env");
    await source.locator("#envSearch").fill("TRUST_PROXY");
    await source.locator("#field-TRUST_PROXY").selectOption("true");
    await source.locator("#envPreview").click();
    await source.locator("#envForce").waitFor();
    assert.equal(await source.locator("#envApply").isEnabled(), false);
    await source.locator("#envForce").check();
    await source.locator("#envApply").click();
    await source.locator("#envMessage").filter({ hasText: "已自动还原" }).waitFor();
    assert.deepEqual(attempts, [["api", "restart", "TRUST_PROXY=true\n"], ["api", "restart", "TRUST_PROXY=false\n"]]);
    assert.equal(await fs.readFile(controlledApi, "utf8"), "TRUST_PROXY=false\n");
    assert.doesNotMatch(await source.locator("body").innerText(), /fixture-only-private-diagnostic/);
    console.log("PASS explicit force, asynchronous failure reporting and automatic rollback");

    const windows = process.platform === "win32";
    const worker = await startAuthFixture({ platform: windows ? "win32" : "darwin", env: { MANAGER_SERVER_ROLE: "worker" } });
    fixtures.push(worker);
    const tools = path.resolve(worker.context.__dirname, "../media tools");
    await fs.mkdir(path.resolve(tools, "../deployment/video-worker"), { recursive: true });
    await fs.mkdir(tools);
    const ffmpeg = path.join(tools, windows ? "ffmpeg.exe" : "ffmpeg");
    const ffprobe = path.join(tools, windows ? "ffprobe.exe" : "ffprobe");
    for (const file of [ffmpeg, ffprobe]) await fs.writeFile(file, "", { mode: 0o700 });
    worker.context.process.env.PATH = tools;
    const page = await browser.newPage({ viewport: { width: 375, height: 812 }, colorScheme: "dark" });
    const url = worker.url + worker.basePath;
    const route = "/api/env/worker-tools?source=local";
    assert.equal((await page.request.get(url + route)).status(), 401);
    assert.equal((await source.request.get(fixtures[0].url + fixtures[0].basePath + route)).status(), 409);
    await page.goto(url);
    await page.locator("#username").fill("admin");
    await page.locator("#password").fill(worker.password);
    await page.locator("#password").press("Enter");
    await show(page, "nodes");
    await page.getByRole("button", { name: "快速配置" }).click();
    assert.equal((await page.request.get(url + "/api/env/worker-tools")).status(), 409);
    const discover = page.getByRole("button", { name: "自动查找 FFmpeg 和 FFprobe" });
    await discover.click();
    await page.locator("#envMessage").filter({ hasText: "已自动填入 2 项" }).waitFor();
    assert.equal(await page.locator("#field-FFMPEG_PATH").inputValue(), ffmpeg);
    assert.equal(await page.locator("#field-FFPROBE_PATH").inputValue(), ffprobe);
    assert.equal(await page.locator("#envCount").textContent(), "未保存 2 项");
    const setup = page.locator("#envSetup");
    assert.ok(await setup.evaluate(node => node.scrollWidth <= node.clientWidth + 1));
    await setup.screenshot({ path: path.join(output, engine.name() + "-worker-tools.png") });
    await page.locator("#envFull").click();
    await page.locator("#envDiscard").click();
    await page.locator("#field-FFMPEG_PATH").fill("manual");
    await page.locator("#field-FFPROBE_PATH").fill("ffprobe.exe");
    await discover.click();
    await page.locator("#envMessage").filter({ hasText: "已自动填入 1 项" }).waitFor();
    assert.equal(await page.locator("#field-FFMPEG_PATH").inputValue(), "manual");
    assert.equal(await page.locator("#field-FFPROBE_PATH").inputValue(), ffprobe);
    // Model a Windows installation missing FFprobe, independent of host tools.
    await page.locator("#envDiscard").click();
    await page.route(url + route, request => request.fulfill({
      json: { ok: true, paths: { FFMPEG_PATH: "D:/ffmpeg/bin/ffmpeg.exe" } }
    }), { times: 1 });
    await discover.click();
    await page.locator("#envMessage").filter({ hasText: "请手动填写 FFprobe" }).waitFor();
    assert.equal(await page.locator("#field-FFMPEG_PATH").inputValue(), "D:/ffmpeg/bin/ffmpeg.exe");
    assert.equal(await page.locator("#field-FFPROBE_PATH").inputValue(), "");
    await assert.rejects(fs.access(path.resolve(tools, "../deployment/video-worker/worker.env")), { code: "ENOENT" });
    console.log("PASS worker-only discovery fills quick and full editor drafts, keeps manual paths and never saves automatically");
  } finally {
    await browser?.close();
    await Promise.all(fixtures.map(fixture => fixture.close()));
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
