// Real Manager HTTP/session, worker process, FFmpeg, journals and configuration.
// Model Windows Task Scheduler, an incoming Git revision and host service
// status. The Git integration suite exercises the actual pull and retry paths.
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { execFile } = require("node:child_process");
const fs = require("node:fs/promises");
const { once } = require("node:events");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { promisify } = require("node:util");
const { webkit, firefox } = require("playwright");
const { startAuthFixture } = require("./helpers/manager-auth-fixture.cjs");
const { startFixture } = require("./helpers/video-upload-fixture.cjs");
const { workerControl } = require("../apps/api/src/video-worker-control.cjs");

async function freePort() {
  const server = net.createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}

async function main() {
  const engine = process.env.MANAGER_BROWSER === "firefox" ? firefox : webkit;
  const output = path.resolve("test-results/manager-worker", engine.name());
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "manager worker-"));
  const report = { browser: engine.name(), checks: [], errors: [], passed: false };
  const pass = msg => { console.log("PASS", msg); report.checks.push(msg); };
  await fs.mkdir(output, { recursive: true });
  let browser, page, fixture, task, api, tunnel;
  const scheduled = new Set();
  const config = path.join(root, "deployment/video-worker/worker.env");
  const secret = crypto.randomBytes(32).toString("hex");
  try {
    for (const dir of ["config", "shared", "apps/api/src"]) await fs.cp(dir, path.join(root, dir), { recursive: true });
    const buildFile = path.join(root, "apps/api/worker-build.json");
    await fs.writeFile(buildFile, JSON.stringify({ commit: "b".repeat(40), version: "1.2.3", modified: false }));
    await fs.symlink(path.resolve("node_modules"), path.join(root, "node_modules"), "junction");
    await fs.mkdir(path.dirname(config), { recursive: true });
    await fs.mkdir(path.join(root, "logs"));
    // Simulate a reboot with an abandoned descriptor whose old PID is live.
    await fs.writeFile(path.join(root, "logs/worker-control.json"), JSON.stringify({
      pid: process.pid, port: 9, key: crypto.randomBytes(32).toString("hex")
    }), { mode: 0o600 });
    const apiEnv = path.join(root, "apps/api/.env");
    const siteConfig = "VIDEO_WORKER_ORIGINS=https://previous.example.test\r\n"
      + "FFMPEG_PATH=D:/ffmpeg/bin/ffmpeg.exe\r\nFFPROBE_PATH=D:/ffmpeg/bin/ffprobe.exe\r\n";
    await fs.writeFile(apiEnv, siteConfig.replace("D:/ffmpeg/bin/ffmpeg.exe", "./tools/ffmpeg.exe"));
    const env = Object.fromEntries(["PATH", "HOME", "SYSTEMROOT", "WINDIR", "TMP", "TEMP", "TMPDIR",
      "DYLD_FALLBACK_LIBRARY_PATH", "VK_ICD_FILENAMES", "VK_DRIVER_FILES"]
      .filter(key => process.env[key]).map(key => [key, process.env[key]]));
    fixture = await startAuthFixture({ root, env, platform: "win32", workerExecute: async (file, args, options) => {
      if (file !== "powershell.exe") return promisify(execFile)(file, args, options);
      assert.equal(args[args.indexOf("-File") + 1], path.join(root, "deployment/windows/managed-startup.ps1"));
      const action = args[args.indexOf("-Action") + 1];
      const target = args[args.indexOf("-Target") + 1];
      if (action === "enable") scheduled.add(target);
      if (action === "disable") scheduled.delete(target);
      return { stdout: JSON.stringify({ enabled: scheduled.has(target) }) };
    } });
    fixture.context.process.uptime = process.uptime;
    fixture.context.process.execPath = process.execPath;
    // Model the CRLF that Function.toString() can preserve on Windows.
    // Have the browser enforce the real response's CSP on the parsed scripts.
    const render = fixture.context.html;
    fixture.context.html = (...args) => render(...args).replace(/\r?\n/g, "\r\n");
    vm.runInContext([
      "allStatus=module.exports.allStatus;handleAction=module.exports.handleAction;handleStackAction=module.exports.handleStackAction;",
      "managerRuntime=async()=>({});",
      "getDatabaseStatus=async()=>{if(serverRole==='worker')throw Error('Unexpected DB request');return {healthy:true}};",
      "getServiceStatus=async s=>s.id==='worker'?workerManager.status():({...s,running:true,healthy:true,mode:'development'});",
      "var revision={hash:'b'.repeat(40),short:'bbbbbbb',author:'Fixture',subject:'Video processing update',date:new Date().toISOString()};",
      "repoStatus=async()=>({available:true,mode:'windows',root:ROOT,branch:'main',upstream:'origin/main',behind:1,conflicts:[],",
      "head:{...revision,hash:'a'.repeat(40),short:'aaaaaaa',subject:'Local test checkout'},upstreamHead:revision,",
      "incoming:[revision],impact:roleImpact({api:true}),lastFetchedAt:revision.date});"
    ].join("\n"), fixture.context);
    browser = await engine.launch({ headless: true });
    page = await browser.newPage({ viewport: { width: 1360, height: 970 }, reducedMotion: "reduce" });
    page.on("pageerror", e => report.errors.push(e.message));
    const url = fixture.url + fixture.basePath;
    const confirm = page.locator("#actionDialogConfirm");
    // Features live on sidebar pages. Narrow viewports open the drawer first.
    const show = async name => {
      await page.locator("#managerApp").waitFor({ state: "attached" });
      if (await page.locator("#navToggle").isVisible()) await page.locator("#navToggle").click();
      await page.locator('.side-nav a[data-nav="' + name + '"]').click();
      await page.locator('[data-view="' + name + '"]').waitFor();
    };
    const role = async id => {
      await show("system");
      await page.locator('[data-role="' + id + '"]').click();
      await confirm.click();
      await page.locator('[data-role="' + id + '"][aria-pressed=true]:enabled').waitFor();
    };
    const checkPlan = async label => {
      await show("updates");
      await page.locator('[data-repo="pull"]').click();
      const dialog = page.locator("#actionDialog");
      await dialog.waitFor();
      assert.ok(await dialog.getByRole("radio", { name: label, exact: true }).isChecked());
      await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
      await dialog.waitFor({ state: "hidden" });
    };
    await page.goto(url);
    await page.locator("#username").fill("admin");
    await page.locator("#password").fill(fixture.password);
    await page.locator("#password").press("Enter");
    await page.waitForSelector("#cards [data-card]", { state: "attached" });
    assert.equal(await page.locator("[data-card]").count(), 4);
    assert.equal((await page.request.get(url + "/api/env/worker-tools")).status(), 409);
    await role("combined");
    assert.equal(await page.locator("[data-card]").count(), 5);
    await checkPlan("Pull and update API + Web + Worker");
    assert.equal(await page.getByRole("button", { name: "Update API + Web + Worker", exact: true }).count(), 1);
    await show("system");
    await page.locator("#bootTasks > summary").click();
    for (const label of ["开启 Manager 自启", "开启主站自启", "关闭主站自启"]) {
      await page.getByRole("button", { name: label, exact: true }).click();
      await confirm.click();
      await page.getByRole("button", { name: label, exact: true }).waitFor({ state: "detached" });
    }
    assert.deepEqual([...scheduled], ["manager"]);
    pass("Windows server and Manager boot tasks are independent of the media node");
    const card = page.locator('[data-card="worker"]');
    // Quick setup, GPU test, startup and pairing live on the 处理节点 page.
    const node = page.locator("#nodeLocal");
    const configure = node.getByRole("button", { name: "快速配置" });
    const setup = page.getByRole("dialog", { name: "节点快速配置" });
    const key = page.locator("#field-VIDEO_WORKER_TOKEN");
    const reload = setup.getByRole("button", { name: "重新读取" });
    await show("nodes");
    await node.getByRole("button", { name: "检测 GPU" }).click();
    await page.locator("#taskStripText").filter({ hasText: "检测 GPU失败" }).waitFor();
    await page.locator("#operationSteps").filter({ hasText: /VIDEO_WORKER_TOKEN.*快速配置/ }).waitFor({ state: "attached" });
    await configure.click();
    await key.waitFor();
    await page.emulateMedia({ colorScheme: "dark" });
    await page.waitForFunction(() => {
      const label = getComputedStyle(document.querySelector("#envSetup label")).color;
      return matchMedia("(prefers-color-scheme: dark)").matches && label === getComputedStyle(document.querySelector("#envSetupTitle")).color
        && Number(label.match(/\d+/)[0]) > 170;
    });
    await setup.screenshot({ path: path.join(output, "quick-setup.png") });
    await setup.getByRole("button", { name: "从主站补全工具路径" }).click();
    await setup.getByText(/手动填写 FFmpeg 的绝对路径/).waitFor();
    assert.equal(await setup.getByLabel("FFmpeg 可执行文件").inputValue(), "");
    assert.equal(await setup.getByLabel("FFprobe 可执行文件").inputValue(), "D:/ffmpeg/bin/ffprobe.exe");
    await setup.getByRole("button", { name: "撤销全部" }).click();
    await fs.writeFile(apiEnv, siteConfig);
    await setup.getByLabel("FFmpeg 可执行文件").fill("D:/Studio/ffmpeg.exe");
    await setup.getByRole("button", { name: "从主站补全工具路径" }).click();
    await setup.getByText(/已从主站补全 1 项/).waitFor();
    assert.equal(await setup.getByLabel("FFmpeg 可执行文件").inputValue(), "D:/Studio/ffmpeg.exe");
    assert.equal(await setup.getByLabel("FFprobe 可执行文件").inputValue(), "D:/ffmpeg/bin/ffprobe.exe");
    await setup.getByRole("button", { name: "预览改动" }).click();
    await setup.getByText(/VIDEO_WORKER_TOKEN.*快速配置/).waitFor();
    await page.setViewportSize({ width: 375, height: 812 });
    assert.ok(await setup.evaluate(node => node.scrollWidth <= node.clientWidth + 1));
    await setup.screenshot({ path: path.join(output, "quick-setup-mobile.png") });
    await setup.getByRole("button", { name: "完整配置与历史" }).click();
    const center = page.locator("#envCenter");
    await center.getByLabel("FFprobe 可执行文件").waitFor();
    assert.equal(await center.getByLabel("FFprobe 可执行文件").inputValue(), "D:/ffmpeg/bin/ffprobe.exe");
    await center.getByRole("button", { name: "生成令牌" }).click();
    const draft = await key.inputValue();
    await center.getByRole("button", { name: "显示新令牌" }).click();
    assert.equal(await key.getAttribute("type"), "text");
    // Leaving the configuration page masks a revealed token; the draft stays.
    await show("nodes");
    await page.waitForFunction(() => document.querySelector("#field-VIDEO_WORKER_TOKEN").type === "password");
    await show("env");
    assert.equal(await key.inputValue(), draft);
    await center.getByRole("button", { name: "显示新令牌" }).click();
    await show("nodes");
    await configure.click();
    await setup.waitFor();
    assert.equal(await key.getAttribute("type"), "password");
    await reload.click();
    await page.locator("#actionDialog").press("Escape");
    assert.ok(await key.inputValue() === draft);
    await setup.getByRole("button", { name: "完整配置与历史" }).click();
    await center.getByRole("button", { name: "撤销全部" }).click();
    await assert.rejects(fs.access(config), { code: "ENOENT" });
    await page.setViewportSize({ width: 1360, height: 970 });
    await page.emulateMedia({ colorScheme: "light" });
    pass("CRLF scripts support quick setup, skipping relative tools and preserving typed paths");
    pass("Closing the configuration center and opening setup mask the shared token. Cancelling a reload keeps the draft");
    await show("nodes");
    await node.getByRole("button", { name: "主站连接设置" }).click();
    await page.locator("#field-VIDEO_WORKER_ORIGINS").waitFor();
    await role("worker");
    await checkPlan("Pull and update Video Worker");
    pass("The Git review dialog targets the correct processes in both node roles");
    assert.equal(await page.locator("[data-card]").count(), 1);
    assert.equal(await page.getByRole("heading", { name: "Database" }).count(), 0);
    assert.equal(await page.locator('[aria-label="Database"]').isHidden(), true);
    // The worker role has no publishing credentials page.
    assert.equal(await page.locator('.side-nav a[data-nav="credentials"]').count(), 0);
    assert.equal(await page.locator("#envFile option").count(), 2);
    assert.equal((await page.request.get(url + "/api/env/worker-tools")).status(), 409);
    pass("Four, five and one service, active-role configuration and no database access on the worker");
    const start = card.locator('[data-action="start"]');
    const stop = card.locator('[data-action="stop"]');
    const restart = card.locator('[data-action="restart"]');
    const summary = page.locator("#operationSummary");
    const startReady = async () => {
      await page.locator('[data-card="worker"].ok [data-action="restart"]:enabled').waitFor({ state: "attached", timeout: 45000 });
    };
    await show("nodes");
    await configure.click();
    await key.waitFor();
    assert.equal(await setup.getByRole("button", { name: "从主站补全工具路径" }).count(), 0);
    await page.getByRole("button", { name: "生成令牌", exact: true }).click();
    assert.match(await key.inputValue(), /^[0-9a-f]{64}$/);
    await setup.getByRole("button", { name: "显示新令牌" }).click();
    await setup.getByRole("button", { name: "关闭" }).click();
    await page.locator("#envCenter #envEditor").waitFor({ state: "attached" });
    assert.equal(await key.getAttribute("type"), "password");
    await configure.click();
    await setup.waitFor();
    assert.match(await key.inputValue(), /^[0-9a-f]{64}$/);
    await key.fill(secret);
    const port = await freePort();
    await setup.locator("summary").filter({ hasText: "监听地址" }).click();
    await page.locator("#field-VIDEO_WORKER_PORT").fill(String(port));
    await page.locator("#field-VIDEO_WORKER_ROOT").fill(path.join(root, "worker data"));
    await page.locator("#field-FFMPEG_PATH").fill(process.env.FFMPEG_PATH);
    await page.locator("#field-FFPROBE_PATH").fill(process.env.FFPROBE_PATH);
    // Delay a valid preview until the operator has already left the dialog.
    const gate = Promise.withResolvers();
    const pending = page.waitForRequest(request => request.url().endsWith("/api/env/preview"));
    await page.route("**/api/env/preview", async route => {
      const response = await route.fetch();
      await gate.promise;
      await route.fulfill({ response });
    }, { times: 1 });
    try {
      await page.locator("#envPreview").click();
      await pending;
      await setup.getByRole("button", { name: "关闭" }).click();
      await page.locator("#envCenter #envEditor").waitFor({ state: "attached" });
    } finally { gate.resolve(); }
    await page.locator("#envReload:enabled").waitFor({ state: "attached" });
    assert.ok(await page.locator("#envDialog").isHidden());
    await assert.rejects(fs.access(config), { code: "ENOENT" });
    await configure.click();
    await setup.waitFor();
    assert.ok(await key.inputValue() === secret);
    pass("Leaving quick setup cancels a pending preview without losing edits or writing a file");
    await page.locator("#envPreview").click();
    await page.locator("#envDialog").waitFor();
    assert.ok(!(await page.locator("#envDiff").innerText()).includes(secret));
    let writes = 0;
    const countSave = request => { if (request.url().endsWith("/api/env/save")) writes++; };
    page.on("request", countSave);
    const failRead = route => route.fulfill({ status: 503, json: { error: "临时读取故障" } });
    // Fail the post-apply read and the automatic retry on first reopen.
    await page.route("**/api/env?file=worker", failRead, { times: 2 });
    await page.locator("#envApply").click();
    await setup.waitFor({ state: "hidden" });
    await startReady();
    const first = await workerControl(root);
    assert.equal(first.port, port);
    assert.notEqual(first.pid, process.pid);
    assert.equal((await fetch("http://127.0.0.1:" + port + "/v1/health")).status, 401);
    assert.equal((await fs.stat(config)).isFile(), true);
    await page.locator("#envMessage").filter({ hasText: "临时读取故障" }).waitFor({ state: "attached" });
    await configure.click();
    await setup.getByText(/重新读取.*临时读取故障/).waitFor();
    await setup.screenshot({ path: path.join(output, "quick-setup-retry.png") });
    await reload.click();
    await setup.getByLabel("工作目录").waitFor();
    assert.equal(await setup.getByLabel("工作目录").inputValue(), path.join(root, "worker data"));
    assert.ok(await key.isHidden());
    assert.equal(await key.inputValue(), "");
    assert.equal(await setup.getByRole("button", { name: "预览改动" }).isDisabled(), true);
    assert.equal(writes, 1);
    // A save without restart must also recover on reopen using only GET.
    await setup.locator("summary").filter({ hasText: "监听地址" }).click();
    await page.locator("#field-VIDEO_WORKER_HOST").fill("127.0.0.1");
    await page.locator("#envPreview").click();
    await page.route("**/api/env?file=worker", failRead, { times: 1 });
    await page.locator("#envSave").click();
    await page.locator("#envMessage").filter({ hasText: "临时读取故障" }).waitFor({ state: "attached" });
    await configure.click();
    await setup.getByLabel("工作目录").waitFor();
    assert.equal(await page.locator("#field-VIDEO_WORKER_HOST").inputValue(), "127.0.0.1");
    assert.equal(writes, 2);
    page.off("request", countSave);
    assert.equal((await workerControl(root)).pid, first.pid);
    pass("Apply and save-only recover failed configuration reads without repeating writes or restarts");
    await setup.getByRole("button", { name: "关闭" }).click();
    await node.getByRole("button", { name: "检测 GPU" }).click();
    await summary.filter({ hasText: "Vulkan + libplacebo 测试通过" }).waitFor({ state: "attached" });
    await startReady();
    assert.ok(first.capabilities.vulkan && first.capabilities.libplacebo);
    assert.ok(!(await page.content()).includes(secret));
    assert.ok(!(await fs.readFile(path.join(root, "logs/service-operation.json"), "utf8")).includes(secret));
    await page.locator("#nodeLocalPanel").screenshot({ path: path.join(output, "worker.png") });
    assert.ok(await page.locator("#linkInviteResult").isHidden());
    await page.locator("#linkInvite").click();
    await page.locator("#linkInviteResult").waitFor();
    assert.equal(await page.locator("#linkForm").count(), 0);
    assert.equal(await page.locator("#linkCode").getAttribute("type"), "password");
    assert.equal((await page.request.get(url + "/api/worker/connections")).status(), 409);
    // Leaving the page clears a revealed pairing code.
    await show("overview");
    await page.waitForFunction(() => !document.querySelector("#linkCode").value);
    await show("nodes");
    pass("Masked preview, save and start, private health, real Vulkan probe, no pairing credentials echoed");
    const command = async label => {
      await node.getByRole("button", { name: label, exact: true }).click();
      await confirm.click();
    };
    await command("开启开机自启");
    await node.getByRole("button", { name: "关闭开机自启", exact: true }).waitFor();
    assert.deepEqual([...scheduled], ["manager", "worker"]);
    await command("关闭开机自启");
    await node.getByRole("button", { name: "开启开机自启", exact: true }).waitFor();
    assert.deepEqual([...scheduled], ["manager"]);
    assert.equal((await workerControl(root)).pid, first.pid);
    pass("Task Scheduler adapter updates the displayed startup state without disturbing the worker");
    const headers = { Authorization: "Bearer " + secret, "Content-Type": "application/json" };
    const base = "http://127.0.0.1:" + port + "/v1/jobs";
    const reservation = await fetch(base, { method: "POST", headers, body: JSON.stringify({
      protocol: "video-blog/1", sourceKind: "embedded", masterType: "sdr", mode: "copy", clip: "", generateSdr: false,
      files: [{ field: "video", name: "cut.mp4", size: 1 }] }) });
    assert.equal(reservation.status, 201);
    task = { url: base + "/" + (await reservation.json()).id, headers, method: "DELETE" };
    await node.getByText(/接收素材/).waitFor();
    assert.ok(await stop.isDisabled() && await restart.isDisabled());
    await assert.rejects(workerControl(root, "stop"), { statusCode: 409 });
    await fetch(task.url, task); task = undefined;
    await startReady();
    await show("services");
    await restart.click();
    await confirm.click();
    await page.waitForFunction(pid => !document.querySelector('[data-card="worker"]').textContent.includes(String(pid)), first.pid);
    await startReady();
    assert.notEqual((await workerControl(root)).pid, first.pid);
    pass("Live job refuses stop, idle restart obtains a fresh PID");
    await role("combined");
    await startReady();
    // Start a real primary API with the allowlist produced by the dashboard.
    // It has no media tools and shares no storage directory with the worker.
    await show("nodes");
    await node.getByRole("button", { name: "主站连接设置" }).click();
    const origins = page.locator("#field-VIDEO_WORKER_ORIGINS");
    await origins.waitFor();
    const localOrigins = "https://previous.example.test,http://127.0.0.1:" + port;
    assert.equal(await origins.inputValue(), localOrigins);
    // A second loopback port models the primary side of a reverse tunnel.
    // Exercise actual HTTP through it, without an SSH server or real keys.
    tunnel = net.createServer(client => {
      const upstream = net.connect(port, "127.0.0.1");
      client.on("error", () => upstream.destroy());
      upstream.on("error", () => client.destroy());
      client.pipe(upstream).pipe(client);
    });
    tunnel.listen(0, "127.0.0.1");
    await once(tunnel, "listening");
    const address = "http://127.0.0.1:" + tunnel.address().port;
    await show("nodes");
    await page.locator("#linkOrigin").fill(address);
    await page.locator("#linkAllow").click();
    const expected = localOrigins + "," + address;
    await page.waitForFunction(value => document.querySelector("#field-VIDEO_WORKER_ORIGINS").value === value, expected);
    assert.ok(!(await fs.readFile(apiEnv, "utf8")).includes("127.0.0.1"));
    await page.locator("#envPreview").click();
    await page.locator("#envSave").click();
    await page.locator("#envMessage").filter({ hasText: "已保存" }).waitFor();
    const { parseEnv } = require("node:util");
    const saved = parseEnv(await fs.readFile(apiEnv, "utf8")).VIDEO_WORKER_ORIGINS;
    assert.equal(saved, expected);
    api = await startFixture({ managedOrigins: saved });
    await fs.appendFile(apiEnv, "UPLOAD_API_TOKEN=" + api.token + "\n");
    vm.runInContext("serviceMap.get('api').healthUrl='http://127.0.0.1:18060/health'", fixture.context);
    const auth = { Authorization: "Bearer " + api.token };
    let pairedId;
    await show("nodes");
    for (const attempt of [1, 2]) {
      const accepted = page.waitForResponse(r => r.url().endsWith("/api/worker/pair"));
      await command("配对并设为本站默认");
      const { operation } = await (await accepted).json();
      await page.waitForFunction(id => state.operation?.id === id && state.operation?.state === "succeeded", operation.id);
      const settings = await (await fetch(api.url + "/uploads/video-targets", { headers: auth })).json();
      assert.equal(settings.workers.servers.length, 1);
      if (attempt === 1) pairedId = settings.workers.servers[0].id;
      assert.equal(settings.workers.defaultId, pairedId);
    }
    const form = new FormData();
    Object.entries({ sourceKind: "embedded", masterType: "dolby_vision", mode: "copy", title: "Managed", slug: "managed", published: "true" })
      .forEach(([key, value]) => form.set(key, value));
    form.append("video", new Blob([await fs.readFile("apps/api/test/fixtures/dolby-p84-amve.mp4")]), "camera.mp4");
    const response = await fetch(api.url + "/uploads/videos", { method: "POST", headers: auth, body: form });
    const video = await response.json();
    assert.equal(response.status, 201, video.error);
    assert.equal(video.processingServerId, pairedId);
    assert.equal(video.sdrDerivative.status, "ready");
    assert.equal((await fetch(new URL(video.hlsUrl, api.url))).status, 200);
    assert.ok(!(await page.content()).includes(secret));
    pass("Manager applies a local default twice with one ID, then the separate API publishes real Dolby Vision and SDR without local FFmpeg");
    const links = page.locator("#workerLinks");
    await page.locator("#linkReload").click();
    await page.locator("#linkDefault").filter({ hasText: "本机视频节点" }).waitFor();
    await page.locator("#linkInvite").click();
    await page.locator("#linkInviteResult").waitFor();
    const code = await page.locator("#linkCode").inputValue();
    assert.ok(code.startsWith("join_") && !code.includes(secret));
    await page.locator("#linkOrigin").fill(address);
    await page.locator("#linkName").fill("工作室 GPU");
    await page.locator("#linkSecret").fill(code);
    await page.locator("#linkSubmit").click();
    await confirm.click();
    const row = links.locator(".link-row").filter({ hasText: "工作室 GPU" });
    await row.waitFor();
    assert.equal(await page.locator("#linkSecret").inputValue(), "");
    assert.ok((await page.locator("#linkDefault").innerText()).includes("本机视频节点"));
    await row.getByText("更新配对").click();
    await page.locator("#linkSecret").fill(code);
    await page.locator("#linkSubmit").click();
    await confirm.click();
    await page.locator('#linkMessage[data-tone="bad"]').filter({ hasText: "已使用" }).waitFor();
    assert.equal(await page.locator("#linkSecret").inputValue(), "");
    await row.getByText("测试连接").click();
    await page.locator("#linkMessage").filter({ hasText: /连接正常.*ms.*任务 0\/1/ }).waitFor();
    await row.locator(".link-report summary").filter({ hasText: /完全兼容.*bbbbbbbb.*已是上游版本/ }).waitFor();
    await row.getByText("设为默认").click();
    await confirm.click();
    await page.locator("#linkDefault").filter({ hasText: "工作室 GPU" }).waitFor();
    await show("overview");
    await page.waitForFunction(() => !document.querySelector("#linkCode").value);
    await show("nodes");
    assert.ok(await page.locator("#linkInviteResult").isHidden());
    await row.getByText("测试连接").click();
    await page.locator("#linkMessage").filter({ hasText: "连接正常" }).waitFor();
    // Simulate a pull-only update. The running worker must still report its
    // original revision until the actual process is restarted.
    await fs.writeFile(buildFile, JSON.stringify({ commit: "c".repeat(40), version: "1.2.4", modified: false }));
    await links.getByRole("button", { name: "检查全部节点" }).click();
    await page.locator("#linkMessage").filter({ hasText: "已检查 2 个节点" }).waitFor();
    assert.equal(await links.locator(".link-report summary").filter({ hasText: /完全兼容.*bbbbbbbb/ }).count(), 2);
    await row.locator(".link-report summary").click();
    await row.locator("dl").filter({ hasText: /video-blog\/1.*多音轨保留支持.*内容校验支持/ }).waitFor();
    await row.locator("dl").filter({ hasText: /FFmpeg \/ FFprobe\d+\.\d+.*fMP4 分片时间戳通过/ }).waitFor();
    pass("All nodes report the running package revision and verified media capabilities after a disk-only update");
    const publicData = await (await page.request.get(url + "/api/worker/connections")).text();
    const history = await fs.readFile(path.join(root, "logs/service-operation.json"), "utf8");
    const storage = await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]));
    for (const value of [secret, code, api.token, "vb1_"]) {
      for (const output of [history, publicData, storage]) assert.ok(!output.includes(value));
    }
    await links.screenshot({ path: path.join(output, "connections.png") });
    pass("A one-use code pairs the tunnel separately, tests latency and changes the default without exposing credentials");
    // The test API's token was appended after the original configuration
    // draft. Reload the current version before editing the routing map.
    await show("env");
    await page.locator("#envReload").click();
    await page.locator("#envReload:enabled").waitFor();
    await show("nodes");
    await row.getByText("配置直收").click();
    const uploadEndpoint = row.getByLabel("浏览器可直接访问的节点地址");
    const fillDirect = row.getByText("填写直收配置");
    await uploadEndpoint.fill("http://worker.example.test");
    assert.equal(await fillDirect.isDisabled(), true);
    await uploadEndpoint.fill("https://worker.example.test/");
    await links.screenshot({ path: path.join(output, "direct-address.png") });
    await fillDirect.click();
    const mapping = address + "=https://worker.example.test";
    const mapped = page.locator("#field-VIDEO_WORKER_DIRECT_ORIGINS");
    await mapped.waitFor();
    assert.equal(await mapped.inputValue(), mapping);
    await page.locator("#envPreview").click();
    await page.locator("#envDiff").filter({ hasText: mapping }).waitFor();
    await page.locator("#envSave").click();
    await page.locator("#envMessage").filter({ hasText: "已保存" }).waitFor();
    const stored = parseEnv(await fs.readFile(apiEnv, "utf8"));
    assert.equal(stored.VIDEO_WORKER_DIRECT_ORIGINS, mapping);
    assert.equal(stored.VIDEO_WORKER_ORIGINS, expected);
    assert.ok(stored.UPLOAD_API_TOKEN === api.token);
    pass("A private control tunnel can use a different browser ingress, preserving credentials and other origins");
    await show("services");
    await startReady();
    await card.screenshot({ path: path.join(output, "combined-worker.png") });
    await show("system");
    await page.locator(".server-role").screenshot({ path: path.join(output, "role.png") });
    await show("overview");
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.screenshot({ path: path.join(output, "combined.png"), fullPage: true });
    await page.setViewportSize({ width: 375, height: 860 });
    await page.emulateMedia({ colorScheme: "dark" });
    await page.waitForFunction(() => {
      const card = document.querySelector('[data-card="worker"]');
      const value = getComputedStyle(card.querySelector("dd")).color;
      return matchMedia("(prefers-color-scheme: dark)").matches && value === getComputedStyle(card.querySelector("h3")).color
        && Number(value.match(/\d+/)[0]) > 170;
    });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await show("services");
    await card.screenshot({ path: path.join(output, "worker-mobile.png") });
    await show("nodes");
    await links.screenshot({ path: path.join(output, "connections-mobile.png") });
    await page.locator("#linkReset").click();
    await confirm.click();
    await page.locator("#linkDefault").filter({ hasText: "主服务器" }).waitFor();
    await row.getByText("移除").click();
    await confirm.click();
    await row.waitFor({ state: "detached" });
    await page.locator("#linkLocal").click();
    assert.ok(await page.locator("#linkSecret").isDisabled());
    await page.locator("#linkPreferred").check();
    await page.locator("#linkSubmit").click();
    await confirm.click();
    await page.locator("#linkDefault").filter({ hasText: "本机视频节点" }).waitFor();
    assert.equal((await (await fetch(api.url + "/uploads/video-targets", { headers: auth })).json()).workers.defaultId, pairedId);
    await show("services");
    await stop.click();
    await confirm.click();
    await page.locator('[data-card="worker"] [data-action="start"]:enabled').waitFor();
    assert.equal(await workerControl(root), null);
    await start.click();
    await startReady();
    assert.equal((await workerControl(root)).build.commit, "c".repeat(40));
    await card.getByText("cccccccc", { exact: true }).waitFor();
    await stop.click();
    await confirm.click();
    await page.locator('[data-card="worker"] [data-action="start"]:enabled').waitFor();
    await role("primary");
    await show("nodes");
    await page.locator("#linkDefault").filter({ hasText: "本机视频节点" }).waitFor();
    assert.equal(await page.locator("#linkInvite, #linkLocal").count(), 0);
    assert.equal(await card.count(), 0);
    assert.equal(await page.locator("[data-card]").count(), 4);
    assert.deepEqual(report.errors, []);
    pass("Combined-mode narrow screen, real worker stop/start and primary restoration");
    report.passed = true;
  } catch (error) {
    report.error = error.stack.replaceAll(secret, "[hidden]");
    if (page) {
      report.message = await page.locator("#actionReadout, #operationSummary, #envMessage, #envDialogError").allTextContents();
      await page.screenshot({ path: path.join(output, "failure.png"), fullPage: true,
        mask: [page.locator("input")] }).catch(() => {});
    }
    throw error;
  } finally {
    await fs.writeFile(path.join(output, "report.json"), JSON.stringify(report, null, 2));
    await browser?.close();
    await fixture?.close();
    await api?.close();
    tunnel?.close();
    if (task) await fetch(task.url, task);
    if (await workerControl(root)) await workerControl(root, "stop");
    for (let i = 0; i < 100 && await workerControl(root); i++) await new Promise(resolve => setTimeout(resolve, 50));
    await fs.rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
