const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { execFileSync } = require("node:child_process");
const { webkit } = require("playwright");
const { startAuthFixture } = require("./helpers/manager-auth-fixture.cjs");

// Features live on sidebar pages. Narrow viewports open the drawer first.
async function show(page, name) {
  await page.locator("#managerApp").waitFor({ state: "attached" });
  if (await page.locator("#navToggle").isVisible()) await page.locator("#navToggle").click();
  await page.locator('.side-nav a[data-nav="' + name + '"]').click();
  await page.locator('[data-view="' + name + '"]').waitFor();
}

async function checkLayouts(browser, desktop, root, output, report, scenario, button) {
  // Reuse only the isolated fixture session. Touch emulation is fixed at context creation.
  const mobile = await browser.newPage({
    storageState: await desktop.context().storageState(), isMobile: true, hasTouch: true,
    viewport: { width: 360, height: 900 }
  });
  mobile.on("pageerror", error => report.errors.push(error.message));
  try {
    await mobile.goto(root + "#updates");
    await mobile.getByRole("button", { name: button, exact: true }).waitFor();
    for (const page of [desktop, mobile]) {
      const panel = page.locator("#repoPanel");
      const plan = page.locator("#actionDialog");
      const size = page.viewportSize().width;
      const pull = panel.locator('[data-repo="pull"]');
      // The fetch notice can arrive before the final service status unlocks the actions.
      await panel.locator('[data-repo="pull"]:enabled').waitFor();
      for (const colorScheme of ["light", "dark"]) {
        await page.emulateMedia({ colorScheme });
        await panel.evaluate(element => element.scrollIntoView({ block: "center", behavior: "instant" }));
        assert.equal(await panel.evaluate(element => {
          const [check, pull] = element.querySelectorAll(".repo-actions button");
          return check.offsetTop === pull.offsetTop;
        }), true);
        if (scenario === "guard") {
          const card = page.locator('[data-card="api"]');
          const reason = await card.locator("[data-launch-block]").textContent();
          assert.match(reason, /CMS migration incomplete.*Retry update/);
          // The overview names the same reason beside the whole-stack controls.
          assert.equal(await page.locator(".ov-services [data-launch-block]").textContent(), reason);
          for (const control of await page.locator('[data-id="api"][data-action="start"], [data-id="web"][data-action="rebuild-restart"], [data-web-mode], [data-stack="restart-all"], #saveTokensButton').all()) {
            assert.equal(await control.isDisabled(), true);
            assert.equal(await control.getAttribute("title"), reason);
          }
          assert.equal(await page.locator('#cards [data-id="cms"][data-action="restart"]').isEnabled(), true);
          await card.evaluate(element => element.scrollIntoView({ block: "center", behavior: "instant" }));
        } else if (scenario !== "retry") {
          await pull.click();
          await plan.waitFor();
          assert.equal(await plan.evaluate(element => element.scrollWidth <= element.clientWidth), true);
          if (scenario === "release-schema") {
            assert.equal(await plan.locator("fieldset").count(), 0);
            assert.match(await plan.innerText(), /Deploy release units with/);
            assert.doesNotMatch(await plan.innerText(), /schema upgrades before API|Nothing else/);
          } else if (scenario.startsWith("supersede")) {
            const newer = plan.getByRole("radio", { name: scenario === "supersede" ? /^Update to / : /^Pull .* only$/ });
            assert.equal(await plan.getByRole("radio", { name: /^Retry update to / }).isChecked(), true);
            if (scenario === "supersede-mixed") await newer.check();
            else assert.equal(await newer.isEnabled(), true);
          } else {
            const combined = plan.locator('[value="pull-update"][type="radio"]');
            assert.equal(await combined.isChecked(), scenario === "schema");
            assert.equal(await combined.isDisabled(), scenario === "mixed");
          }
        } else {
          assert.equal(await pull.evaluate(button => {
            const rect = button.getBoundingClientRect();
            return document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2) === button;
          }), true, "An expanded failure report must not cover Retry update");
        }
        await page.screenshot({ path: path.join(output, scenario + "-" + size + "-" + colorScheme + ".png"), animations: "disabled" });
        if (scenario === "retry" || scenario === "guard") continue;
        await plan.getByRole("button", { name: "Cancel" }).click();
        await plan.waitFor({ state: "hidden" });
      }
    }
    await mobile.setViewportSize({ width: 320, height: 720 });
    await mobile.locator(".repo-foot summary").click();
    assert.equal(await mobile.evaluate(() => innerWidth === 320 && document.documentElement.scrollWidth <= innerWidth), true);
    assert.equal(await mobile.evaluate(() => {
      const [check, pull] = document.querySelectorAll(".repo-actions button");
      return check.offsetTop < pull.offsetTop;
    }), true);
    await mobile.locator('[data-repo="pull"]').click();
    await mobile.locator("#actionDialog").waitFor();
    assert.equal(await mobile.evaluate(() => matchMedia("(pointer: coarse)").matches
      && [...document.querySelectorAll("#repoPanel button, #actionDialog button, .dlg-choices label")].filter(button => !button.hidden).every(button => button.offsetHeight >= 42)), true);
    assert.equal(await mobile.evaluate(() => [...document.querySelectorAll("#repoPanel, #actionDialog, .dlg-content")]
      .every(element => element.scrollWidth <= element.clientWidth)), true);
    report.checks.push(scenario + " fits desktop and 360px light/dark touch screens with stacked actions and 42px touch targets at 320px");
  } catch (error) {
    await mobile.screenshot({ path: path.join(output, "failure-mobile.png") }).catch(() => {});
    throw error;
  } finally {
    await mobile.close();
    await desktop.emulateMedia({ colorScheme: "light" });
  }
}

async function main() {
  const linux = process.argv.includes("--linux");
  const output = path.resolve(linux ? "test-results/manager-repo-linux" : "test-results/manager-repo");
  await fs.mkdir(output, { recursive: true });
  // Real Git, authentication, HTTP dispatch and journal against local repositories.
  // Service, npm, CMS schema and restart effects are simulated.
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "manager-repo-browser-"));
  const globalConfig = path.join(dir, "gitconfig");
  await fs.writeFile(globalConfig, "[user]\n\tname = Fixture\n\temail = fixture@example.invalid\n[init]\n\tdefaultBranch = main\n");
  const env = { ...process.env, GIT_CONFIG_GLOBAL: globalConfig, GIT_CONFIG_NOSYSTEM: "1", MANAGER_WEB_MODE: linux ? "production" : "development" };
  const git = (cwd, ...args) => execFileSync("git", args, { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const remote = path.join(dir, "origin.git"), author = path.join(dir, "author"), checkout = path.join(dir, "checkout");
  const write = async (root, file, content) => {
    await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await fs.writeFile(path.join(root, file), content);
  };
  const publish = async (files, message) => {
    for (const [file, content] of Object.entries(files)) await write(author, file, content);
    git(author, "add", ".");
    git(author, "commit", "--quiet", "-m", message);
    git(author, "push", "--quiet", "origin", "HEAD:main");
    return git(author, "rev-parse", "HEAD");
  };
  git(dir, "init", "--bare", "--quiet", remote);
  git(dir, "clone", "--quiet", remote, author);
  for (const file of [...require("../scripts/manager-repo.cjs").SCHEMA_FILES, "scripts/manager-repo.cjs"]) {
    await write(author, file, await fs.readFile(path.resolve(__dirname, "..", file), "utf8"));
  }
  const lock = { lockfileVersion: 3, packages: {
    "": {}, "apps/api": {}, "apps/web": { dependencies: { shared: "^1" } },
    "apps/cms/directus": { dependencies: { shared: "^1" } }, "node_modules/shared": { version: "1.0.0" }
  } };
  await publish({ "package.json": "{}\n", "package-lock.json": JSON.stringify(lock),
    "apps/api/src/server.cjs": "v1\n", "apps/web/src/page.tsx": "v1\n", "scripts/manager-dashboard.cjs": "v1\n", "deployment/docker/compose.yaml": "v1\n" }, "Initial");
  git(dir, "clone", "--quiet", remote, checkout);

  const cmsEnv = path.join(dir, "cms.env");
  await fs.writeFile(cmsEnv, "ADMIN_EMAIL=fixture@example.invalid\nADMIN_PASSWORD=fixture\n");
  env.CMS_ENV_FILE = cmsEnv;
  const fixtureOptions = { root: checkout, env, platform: linux ? "linux" : "win32" };
  let fixture = await startAuthFixture(fixtureOptions);
  const report = { browser: "headless WebKit", checks: [], errors: [], passed: false };
  let browser, page;
  try {
    fixture.context.process.execPath = process.execPath;
    vm.runInContext(`
      var calls = [], managerChanged = [], fixtureStatus = allStatus, stopped = new Set();
      var supervisor = { kind: "windows-process", canRestart: true };
      // The vm fixture has no require.cache; mark the file a real Manager loads.
      loadedCode.set("scripts/manager-dashboard.cjs", {});
      allStatus = async () => {
        const status = await fixtureStatus();
        for (const service of status.services) if (stopped.has(service.id)) service.running = service.healthy = false;
        status.services.find(service => service.id === "web").mode = process.env.MANAGER_WEB_MODE;
        return { ...status, operation: await operationJournal.read(),
          manager: { host: "127.0.0.1", port: 8070, pid: 4321, uptime: 3725, node: "v22-fixture", rss: 73400320,
            eventLoop: { p99Ms: 2.4, maxMs: 9 }, changedCode: managerChanged, restart: managerRestart, activeOperation,
            supervisor } };
      };
      handleAction = module.exports.handleAction;
      handleStackAction = module.exports.handleStackAction;
      stopProcessService = async service => { calls.push(service.id + ":stop"); stopped.add(service.id); return { message: "Stopped" }; };
      startProcessService = async service => { calls.push(service.id + ":start"); stopped.delete(service.id); return { message: "Healthy" }; };
      installAppDependencies = async () => { calls.push("install"); return { message: "Dependencies installed" }; };
      buildWeb = async () => { calls.push("build"); };
      const realPrepare = repoUpdater.prepare, realFastForward = repoUpdater.fastForward;
      repoUpdater.prepare = target => { calls.push("verify"); return realPrepare(target); };
      repoUpdater.fastForward = plan => { calls.push("pull"); return realFastForward(plan); };
      var schemaFails = false;
      upgradeCmsSchema = async () => { calls.push("schema"); if (schemaFails) throw new Error("fixture schema failure"); return { message:"Schema applied" }; };
      getProcessServiceStatus = async service => ({ running: !stopped.has(service.id), healthy: !stopped.has(service.id) });
      waitForProcessHealth = async () => { calls.push("health"); };
      fetch = async url => {
        if (url === "http://127.0.0.1:8055/auth/login") return { ok: true, json: async () => ({ data: { access_token: "fixture" } }) };
        if (url === "http://127.0.0.1:8055/policies/me/globals") return { ok: true, json: async () => ({ data: { admin_access: true } }) };
        throw Error("Unexpected fixture request");
      };
    `, fixture.context);
    if (linux) vm.runInContext(`
      readUnit = async () => ({ LoadState:"loaded", ActiveState:"active", WorkingDirectory:ROOT, User:"fixture", ExecStart:"npm run start:web" });
      controlSystemd = async (service, action) => { calls.push(service.id + ":" + action); };
      checkWebBuildUnit = async () => { calls.push("check-build"); };
      buildSystemdWeb = async () => { calls.push("build"); };
      waitForProcessHealth = async () => {};
    `, fixture.context);
    const seedSchema = () => vm.runInContext('readSchemaUpdate().then(state => saveSchemaUpdate(state.signature, null))', fixture.context);
    if (linux) await seedSchema();
    const calls = () => vm.runInContext('calls.splice(0).join(",")', fixture.context);
    const waitForNotice = text => page.waitForFunction(value => document.querySelector("#repoNotice").textContent.includes(value), text);
    const waitForResult = text => page.waitForFunction(value => document.querySelector("#operationSummary").textContent.includes(value), text);

    browser = await webkit.launch({ headless: true });
    page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    page.on("pageerror", error => report.errors.push(error.message));
    page.on("dialog", dialog => { report.errors.push("Unexpected native dialog: " + dialog.message()); dialog.dismiss(); });
    const root = fixture.url + fixture.basePath;
    await page.goto(root);
    await page.getByLabel("账号", { exact: true }).fill("admin");
    await page.locator("#password").fill(fixture.password);
    await page.getByRole("button", { name: "登录", exact: true }).click();
    await page.waitForURL(root);
    await show(page, "updates");
    const panel = page.locator("#repoPanel");
    const check = page.getByRole("button", { name: "Check for updates", exact: true });
    const pull = page.locator('[data-repo="pull"]');
    const plan = page.locator("#actionDialog");
    const dialog = plan.locator("#actionDialogMessage");
    const confirm = plan.locator("#actionDialogConfirm");
    const cancel = plan.getByRole("button", { name: "Cancel" });
    const update = plan.getByRole("radio", { name: "Pull and update API + Web", exact: true });
    const pullOnly = plan.getByRole("radio", { name: "Pull only", exact: true });
    const steps = plan.locator("ol li");
    const pullRequests = [];
    page.on("request", request => {
      const pathname = new URL(request.url()).pathname;
      if (request.method() === "POST" && /\/(pull|pull-update)$/.test(pathname)) {
        pullRequests.push({ pathname, body: request.postDataJSON() });
      }
    });
    const assertPull = (endpoint, target, options = {}) => {
      assert.deepEqual(pullRequests.splice(0), [{ pathname: fixture.basePath + endpoint, body: { target, ...options } }]);
    };
    const openPlan = async title => {
      await pull.click();
      await dialog.waitFor();
      assert.equal(await plan.locator("h2").innerText(), title);
      assert.equal(await cancel.evaluate(button => button === document.activeElement), true);
      if (linux) {
        assert.equal(await plan.locator("fieldset, input[type=radio]").count(), 0);
        assert.equal(await confirm.innerText(), title.startsWith("Pull ") ? "Pull" : title);
      }
    };
    const restartOption = plan.locator('input[name="restartManager"]');
    async function checkHandoff() {
      // Keep real admission, HTTP and sessions. The first unauthorized probe
      // reaches the old Manager. A fresh server then takes over the same port.
      vm.runInContext(`
        verifyManagerRestart = async () => {};
        launchManagerRestart = async () => { await releaseManagerRestartLock(); };
      `, fixture.context);
      const probe = page.waitForResponse(response => response.url().endsWith("/api/manager/status") && response.ok());
      await confirm.click();
      assert.equal((await (await probe).json()).restart.state, "pending");
      vm.runInContext("managerAuth.hasSession = () => false", fixture.context);
      await page.waitForResponse(response => response.url().endsWith("/api/manager/status") && response.status() === 401);
      // A second probe proves that session expiry alone did not end polling.
      await page.waitForResponse(response => response.url().endsWith("/api/manager/status"), { timeout: 7000 });
      assert.equal(page.url().split("#")[0], root);
      // Commands stay locked on every page, including ones not shown.
      assert.equal(await page.locator('[data-repo="fetch"]').isDisabled(), true);
      const port = Number(new URL(fixture.url).port);
      await fixture.close();
      fixture = await startAuthFixture({ ...fixtureOptions, port });
      await page.waitForURL(url => url.pathname.endsWith("/login") && url.searchParams.get("restarted") === "1", { timeout: 20000 });
      await page.getByText("Manager 已重启，请重新登录。", { exact: true }).waitFor();
      await page.screenshot({ path: path.join(output, "restarted-login.png"), fullPage: true });
      report.checks.push("Only a fresh Manager instance confirms a restart, even when the previous session has expired");
    }
    if (!linux) {
      await waitForNotice("schema is unconfirmed");
      await openPlan("Apply schema");
      assert.match(await dialog.innerText(), /one-time upgrade.*rewrite tables/);
      assert.equal(await confirm.innerText(), "Apply schema");
      await cancel.click();
      assert.deepEqual(pullRequests, []);
      await seedSchema();
      vm.runInContext("repoStatusCache = null", fixture.context);
      await page.reload();
      report.checks.push("First use discloses a one-time schema upgrade and Cancel leaves the checkout and services untouched");
    }
    await waitForNotice("main matches origin/main");
    assert.deepEqual(await panel.locator(".repo-actions button").allTextContents(), ["Check for updates", "Up to date"]);
    assert.equal(await page.locator('[data-repo="pull-update"]').count(), 0);
    assert.equal(await pull.isDisabled(), true);
    assert.match(await pull.getAttribute("title"), /Nothing to pull/);
    assert.equal(await panel.locator(".repo-foot summary").innerText(), "Checkout and commands");
    await panel.getByRole("button", { name: "Git output" }).click();
    assert.equal(await page.locator('#outputMonitor [data-log="repo"]').getAttribute("aria-pressed"), "true");
    assert.equal(new URL(page.url()).hash, "#logs/repo");
    await page.goBack();
    await page.locator('[data-view="updates"]').waitFor();
    report.checks.push("Two repository actions, disabled Up to date with a reason and a separate Git output link");

    // A server customization of a tracked file survives an unrelated update.
    await write(checkout, "deployment/docker/compose.yaml", "server customization\n");
    const first = await publish({ "apps/api/src/server.cjs": "v2\n", "scripts/manager-dashboard.cjs": "v2\n" }, "Retry uploads <img src=x onerror=alert(1)>");
    await check.click();
    await waitForResult("Completed");
    await waitForNotice("1 new commit on origin/main. 1 local modification will be kept.");
    assert.equal(await page.locator("#repoIncoming img").count(), 0);
    assert.match(await page.locator("#repoIncoming").innerText(), /Retry uploads <img src=x onerror=alert\(1\)>/);
    assert.equal(await pull.innerText(), "Pull 1 commit");
    assert.deepEqual(await panel.locator(".touches b").allTextContents(), ["API", "Manager"]);
    assert.deepEqual(await panel.locator(".afterwards b").allTextContents(), ["Restart Manager"]);
    assert.equal(await panel.evaluate(element => {
      const neutral = getComputedStyle(element.querySelector(".touches b"));
      const warning = getComputedStyle(element.querySelector(".afterwards b"));
      return neutral.color === getComputedStyle(element.querySelector(".touches")).color
        && neutral.color !== warning.color && neutral.backgroundColor !== warning.backgroundColor;
    }), true);
    assert.equal(calls(), "");
    await page.screenshot({ path: path.join(output, "update-available.png"), fullPage: true });
    report.checks.push("Check for updates fetches, lists escaped commit subjects and the affected parts");

    const firstTitle = "Pull 1 commit to " + first.slice(0, 7);
    await openPlan(firstTitle);
    assert.equal(await restartOption.isChecked(), false);
    assert.equal(await plan.locator("fieldset [name=restartManager]").count(), 0);
    await restartOption.check();
    assert.deepEqual(await steps.allTextContents(), []);
    await plan.screenshot({ path: path.join(output, "restart-option.png") });
    await cancel.click();
    await plan.waitFor({ state: "hidden" });
    await openPlan(firstTitle);
    assert.equal(await restartOption.isChecked(), false);
    await page.keyboard.press("Escape");
    await plan.waitFor({ state: "hidden" });
    assert.deepEqual(pullRequests, []);
    assert.equal(calls(), "");
    report.checks.push("Cancel and Escape dismiss the plan without a pull request or service calls");

    await openPlan(firstTitle);
    assert.match(await dialog.innerText(), new RegExp("Fast-forward main from \\w{7} to " + first.slice(0, 7) + " \\(1 commit from origin/main\\)\\? 1 local modification will be kept\\."));
    assert.deepEqual(await steps.allTextContents(), ["Restart Manager"]);
    if (linux) {
      assert.match(await dialog.innerText(), /restart affected running checkout services \(api\).*Active uploads and conversions may be interrupted/);
    } else {
      assert.equal(await plan.locator("fieldset legend").innerText(), "Update method");
      assert.equal(await update.isChecked(), true);
      assert.equal(await plan.locator("label:has(input:checked) small").innerText(), "Recommended");
      assert.equal(await confirm.innerText(), "Pull and update");
      assert.match(await confirm.getAttribute("class"), /\bwarn\b/);
      assert.match(await plan.locator("fieldset").innerText(), /stops Web and API.*stay stopped.*Development Web may hot-reload/s);
      await pullOnly.check();
      assert.equal(await confirm.innerText(), "Pull only");
      assert.match(await confirm.getAttribute("class"), /\bprimary\b/);
      assert.deepEqual(await steps.allTextContents(), ["Run Update API + Web (应用更新)", "Restart Manager"]);
    }
    await confirm.click();
    await waitForResult("Completed · Fast-forwarded main");
    assertPull("/api/repo/pull", first);
    assert.match(await page.locator("#operationSummary").innerText(), linux ? /Restarted and verified healthy in order: api\. Restart Manager/ : /Run Update API \+ Web.*Restart Manager/);
    assert.equal(git(checkout, "rev-parse", "HEAD"), first);
    assert.equal(await fs.readFile(path.join(checkout, "deployment/docker/compose.yaml"), "utf8"), "server customization\n");
    assert.equal(calls(), linux ? "verify,pull,api:stop,api:start" : "verify,pull");
    await waitForNotice("main matches origin/main");
    report.checks.push("Pull fast-forwards to the confirmed commit, keeps local edits and reports service actions");

    const second = await publish({ "apps/web/src/page.tsx": "v2\n" }, "Refresh home page");
    await check.click();
    await waitForNotice("1 new commit on origin/main");
    await openPlan("Pull 1 commit to " + second.slice(0, 7));
    assert.equal(await restartOption.count(), 0);
    if (linux) {
      assert.match(await dialog.innerText(), /restart affected running checkout services \(web\).*Rebuild Production Web/);
      await confirm.click();
      await waitForResult("Rebuilt production Web. Restarted and verified healthy in order: web.");
      assertPull("/api/repo/pull", second);
      assert.equal(git(checkout, "rev-parse", "HEAD"), second);
      assert.equal(calls(), "verify,check-build,pull,web:stop,build,web:start");
      await page.screenshot({ path: path.join(output, "production-web-updated.png"), fullPage: true });
      report.checks.push("Linux checkout Pull restarts only API, then rebuilds and restarts only production Web for the next commit");
      await show(page, "services");
      await page.locator('[data-action="rebuild-restart"][data-id="web"]').click();
      await confirm.click();
      await show(page, "tasks");
      await page.getByText("Build and restart Web", { exact: true }).waitFor();
      await waitForResult("Completed");
      await show(page, "updates");
      assert.equal(calls(), "check-build,web:stop,build,web:start");
      report.checks.push("Production Web can also be rebuilt and restarted without another Git update");
      const schema = await publish({ "shared/project-layouts.cjs": "// fixture new layout schema\n" }, "Upgrade project schema");
      vm.runInContext('schemaFails=true', fixture.context);
      await check.click();
      await waitForNotice("1 new commit on origin/main");
      assert.equal(await panel.locator(".afterwards").count(), 0);
      await openPlan("Pull 1 commit to " + schema.slice(0, 7));
      assert.match(await dialog.innerText(), /schema upgrades before API\/Web start/);
      await confirm.click();
      await waitForResult("fixture schema failure");
      await waitForNotice("previous update is incomplete");
      assertPull("/api/repo/pull", schema);
      assert.equal(calls(), "verify,check-build,pull,web:stop,api:stop,schema");
      assert.equal(await pull.textContent(), "Retry update");
      await page.screenshot({ path: path.join(output, "schema-failed.png"), fullPage: true });
      await checkLayouts(browser, page, root, output, report, "retry", "Retry update");
      vm.runInContext('schemaFails=false', fixture.context);
      await openPlan("Retry update");
      await confirm.click();
      await waitForResult("Applied required CMS schema upgrades");
      await waitForNotice("main matches origin/main");
      assertPull("/api/repo/pull", schema);
      assert.equal(calls(), "verify,check-build,web:stop,api:stop,schema,api:start,build,web:start");
      assert.equal(await pull.isDisabled(), true);
      await page.screenshot({ path: path.join(output, "schema-completed.png"), fullPage: true });
      report.checks.push("Schema runs before API/Web and a failed migration retries from the up-to-date checkout without another commit");

      await vm.runInContext("saveSchemaUpdate(undefined, null)", fixture.context);
      await check.click();
      await waitForNotice("schema upgrades are pending");
      assert.equal(await pull.innerText(), "Apply schema");
      await openPlan("Apply schema");
      await confirm.click();
      await panel.locator('#schemaFeedback[data-tone="ok"]').filter({ hasText: "Applied required CMS schema upgrades." }).waitFor();
      await waitForNotice("main matches origin/main");
      assertPull("/api/repo/pull", schema);
      assert.equal(calls(), "verify,check-build,web:stop,api:stop,schema,api:start,build,web:start");
      report.checks.push("Apply schema reports completion in the repository panel for a current Linux checkout");

      // Release units use the reviewed revision after pulling, even while the
      // checkout reference below the panel still describes the old HEAD.
      vm.runInContext('readUnit = async () => ({ LoadState: "loaded", WorkingDirectory: path.dirname(ROOT) })', fixture.context);
      const releaseSchema = await publish({ "scripts/directus-asset-presets.cjs": "// release schema\n" }, "Release schema only");
      await check.click();
      await waitForNotice("1 new commit on origin/main");
      assert.deepEqual(await panel.locator(".afterwards b").allTextContents(), ["Deploy release units"]);
      await checkLayouts(browser, page, root, output, report, "release-schema", "Pull 1 commit");
      await openPlan("Pull 1 commit to " + releaseSchema.slice(0, 7));
      assert.match(await steps.locator("code").textContent(), new RegExp("update-native\\.sh.* " + releaseSchema + " --upgrade-schema$"));
      await confirm.click();
      await waitForResult("Deploy release units with");
      assert.ok((await page.locator("#operationSummary").innerText()).includes(releaseSchema + " --upgrade-schema"));
      assertPull("/api/repo/pull", releaseSchema);
      assert.equal(calls(), "verify,pull");
      await waitForNotice("main matches origin/main");
      report.checks.push("Release-only schema plan and result require the reviewed deployment command and never migrate");
      const release = await publish({ "apps/web/src/page.tsx": "v3\n" }, "Update release Web");
      await check.click();
      await waitForNotice("1 new commit on origin/main");
      assert.deepEqual(await panel.locator(".afterwards b").allTextContents(), ["Deploy release units"]);
      await openPlan("Pull 1 commit to " + release.slice(0, 7));
      assert.match(await dialog.innerText(), /Services outside this checkout need a separate deployment/);
      assert.match(await steps.locator("code").textContent(), new RegExp("update-native\\.sh.* " + release + "$"));
      await cancel.click();
      assert.deepEqual(pullRequests, []);
      assert.equal(calls(), "");
      report.checks.push("Apply schema and outside release plans have no radio group and point to the reviewed revision");
      const controller = await publish({ "scripts/manager-dashboard.cjs": "v3\n" }, "Update controller");
      await check.click();
      await waitForNotice("2 new commits on origin/main");
      await openPlan("Pull 2 commits to " + controller.slice(0, 7));
      await restartOption.check();
      await checkHandoff();
      assert.deepEqual(pullRequests, [{ pathname: fixture.basePath + "/api/repo/pull", body: { target: controller, restartManager: true } }]);
      assert.equal(git(checkout, "rev-parse", "HEAD"), controller);
      report.checks.push("Opt-in restart follows successful Linux pull and leaves release units alone");
      assert.deepEqual(report.errors, []);
      report.passed = true;
      return;
    }
    await pullOnly.check();
    assert.deepEqual(await steps.allTextContents(), ["Run Update API + Web (应用更新)"]);
    await update.check();
    assert.equal(await confirm.innerText(), "Pull and update");
    assert.match(await confirm.getAttribute("class"), /\bwarn\b/);
    assert.equal(await plan.locator(".dlg-after").innerText(), "Nothing else to do afterwards.");
    await confirm.click();
    await waitForResult("Completed · Pulled 1 commit to " + second.slice(0, 7) + " and updated API + Web.");
    assertPull("/api/stack/pull-update", second);
    assert.equal(await page.locator("#operationTitle").innerText(), "Pull and update API + Web");
    assert.equal(calls(), "verify,web:stop,api:stop,pull,install,api:start,web:start");
    assert.equal(git(checkout, "rev-parse", "HEAD"), second);
    await waitForNotice("main matches origin/main");
    report.checks.push("Pull and update API + Web verifies before stopping and updates the checkout only after both stop");

    lock.packages["node_modules/shared"].version = "1.1.0";
    const shared = await publish({ "package-lock.json": JSON.stringify(lock) }, "Update a shared Web and CMS dependency");
    await check.click();
    await waitForNotice("1 new commit on origin/main");
    const maintenance = ["Verify root/CMS dependencies and install any remaining changes before restarting CMS.", "Restart Directus CMS"];
    assert.deepEqual(await panel.locator(".touches b").allTextContents(), ["Web", "Dependencies", "CMS"]);
    assert.deepEqual(await panel.locator(".afterwards b").allTextContents(), maintenance);
    await openPlan("Pull 1 commit to " + shared.slice(0, 7));
    assert.equal(await update.isEnabled(), true);
    assert.equal(await update.isChecked(), true);
    assert.equal(await confirm.innerText(), "Pull and update");
    assert.deepEqual(await steps.allTextContents(), maintenance);
    await plan.screenshot({ path: path.join(output, "cms-maintenance.png") });
    await pullOnly.check();
    assert.deepEqual(await steps.allTextContents(), [...maintenance, "Run Update API + Web (应用更新)"]);
    await update.check();
    await confirm.click();
    await waitForResult("Verify root/CMS dependencies and install any remaining changes before restarting CMS. Restart Directus CMS.");
    assertPull("/api/stack/pull-update", shared);
    assert.equal(calls(), "verify,web:stop,api:stop,pull,install,api:start,web:start");
    await waitForNotice("main matches origin/main");
    report.checks.push("A shared CMS dependency without schema changes keeps the combined default and lists separate maintenance before CMS restart");

    vm.runInContext('process.env.MANAGER_WEB_MODE = "production"', fixture.context);
    const supported = await publish({ "scripts/directus-asset-presets.cjs": "// fixture updated presets\n" }, "Upgrade CMS media presets");
    await check.click();
    await waitForNotice("1 new commit on origin/main");
    assert.deepEqual(await panel.locator(".touches b").allTextContents(), ["CMS schema"]);
    assert.equal(await panel.locator(".afterwards").count(), 0);
    vm.runInContext('process.platform = "darwin"; repoStatusCache = null', fixture.context);
    await page.reload();
    await waitForNotice("1 new commit on origin/main");
    await openPlan("Pull 1 commit to " + supported.slice(0, 7));
    assert.equal(await update.isDisabled(), true);
    assert.equal(await pullOnly.isChecked(), true);
    assert.match(await plan.locator(".dlg-warning").innerText(), /Windows PowerShell and npm.cmd/);
    assert.equal(await steps.first().locator("code").innerText(), "node scripts/setup-directus-schema.cjs --upgrade-only");
    assert.match(await steps.last().innerText(), /restart API, then Web/);
    assert.doesNotMatch(await panel.textContent(), /stack pull-update/);
    await cancel.click();
    vm.runInContext('process.platform = "win32"; repoStatusCache = null', fixture.context);
    await page.reload();
    await waitForNotice("1 new commit on origin/main");
    report.checks.push("macOS disables the Windows method, omits its CLI and lists the manual schema command before API/Web");
    await checkLayouts(browser, page, root, output, report, "schema", "Pull 1 commit");
    await openPlan("Pull 1 commit to " + supported.slice(0, 7));
    assert.equal(await update.isChecked(), true);
    assert.equal(await confirm.innerText(), "Pull and update");
    assert.match(await plan.locator(".dlg-warning").innerText(), /offline.*rewrite tables.*Active uploads and conversions are interrupted/);
    assert.match(await plan.locator("fieldset").innerText(), /upgrades the CMS schema, rebuilds Production Web/);
    await pullOnly.check();
    assert.match(await steps.first().innerText(), /Apply schema/);
    await update.check();
    assert.equal(await steps.count(), 0);
    vm.runInContext("schemaFails = true", fixture.context);
    await confirm.click();
    await waitForResult("fixture schema failure");
    await waitForNotice("is incomplete");
    assertPull("/api/stack/pull-update", supported);
    assert.equal(calls(), "verify,web:stop,api:stop,pull,install,health,schema");
    assert.equal(await pull.innerText(), "Retry update");
    assert.equal(await page.locator('[data-stack="refresh-app"]').isDisabled(), true);
    await checkLayouts(browser, page, root, output, report, "retry", "Retry update");
    await checkLayouts(browser, page, root, output, report, "guard", "Retry update");
    // A real fetch can advance the tracking ref while the rollout is paused.
    // The pending button and its POST must still refer to the reviewed commit.
    const newer = await publish({ "shared/project-layouts.cjs": "// fixture new layout schema\n" }, "Upgrade project layouts");
    await check.click();
    await panel.locator("#repoMeta").getByText(new RegExp(newer.slice(0, 7))).waitFor();
    await checkLayouts(browser, page, root, output, report, "supersede", "Retry update");
    await openPlan("Retry update");
    assert.equal(await plan.getByRole("radio", { name: "Retry update to " + supported.slice(0, 7) }).isChecked(), true);
    assert.equal(await plan.getByRole("radio", { name: "Update to " + newer.slice(0, 7) + " (1 commit)" }).isEnabled(), true);
    assert.match(await plan.locator("fieldset").innerText(), /Resume the update.*rewrite tables/);
    assert.match(await panel.locator("#repoIncoming").innerText(), /Upgrade project layouts/);
    assert.ok((await dialog.innerText()).includes(supported.slice(0, 7)));
    vm.runInContext("schemaFails = false", fixture.context);
    await confirm.click();
    await waitForResult("Applied required CMS schema upgrades.");
    assert.doesNotMatch(await page.locator("#operationSummary").innerText(), /Choose Apply schema|--upgrade-only/);
    assertPull("/api/stack/pull-update", supported);
    assert.equal(calls(), "health,schema,build,api:start,web:start");
    assert.equal(git(checkout, "rev-parse", "HEAD"), supported);
    await waitForNotice("1 new commit on origin/main");
    report.checks.push("Schema-only updates retry migration at the reviewed commit even when another fetch has moved upstream");

    const schema = await publish({
      "config/directus-runtime.json": "{}\n", "scripts/manager-dashboard.cjs": "v3\n", "deployment/linux/layout.conf": "v2\n"
    }, "Refresh CMS and deployment settings");
    await check.click();
    await waitForNotice("2 new commits on origin/main");
    assert.equal(await pull.innerText(), "Pull 2 commits");
    assert.deepEqual(await panel.locator(".touches b").allTextContents(), ["API", "Web", "CMS", "CMS schema", "Manager", "Deployment files"]);
    assert.deepEqual(await panel.locator(".afterwards b").allTextContents(), ["Restart Directus CMS", "Upgrade CMS schema", "Restart Manager", "Review deployment files"]);
    await checkLayouts(browser, page, root, output, report, "mixed", "Pull 2 commits");
    await openPlan("Pull 2 commits to " + schema.slice(0, 7));
    assert.equal(await pullOnly.isChecked(), true);
    assert.equal(await update.isDisabled(), true);
    assert.doesNotMatch(await plan.locator("fieldset").innerText(), /hot-reload/);
    assert.equal(await plan.locator("fieldset label:has(input:checked) small").innerText(), "Recommended");
    assert.match(await plan.locator(".dlg-warning").innerText(), /CMS runtime.*Pull only.*restart CMS.*Apply schema/);
    assert.equal(await confirm.innerText(), "Pull only");
    assert.match(await confirm.getAttribute("class"), /\bprimary\b/);
    assert.deepEqual(await steps.allInnerTexts(), [
      "Restart Directus CMS", "Choose Apply schema to upgrade the CMS schema and update API + Web",
      "Restart Manager", "Review the changed deployment files"
    ]);
    await confirm.click();
    await waitForResult("Choose Apply schema");
    assert.match(await page.locator("#operationSummary").innerText(), /Restart Directus CMS.*Choose Apply schema/s);
    assertPull("/api/repo/pull", schema);
    assert.equal(calls(), "verify,pull");
    await waitForNotice("schema upgrades are pending");
    await openPlan("Apply schema");
    assert.equal(await plan.locator("fieldset").count(), 0);
    assert.match(await dialog.innerText(), /rewrite tables/);
    const feedback = panel.locator("#schemaFeedback");
    // Hold the real operation at CMS preflight, then fail before any shutdown.
    vm.runInContext(`
      var realPreflight = preflightLocalSchema, rejectPreflight;
      preflightLocalSchema = () => new Promise((_, reject) => { rejectPreflight = reject; });
    `, fixture.context);
    await confirm.click();
    await feedback.filter({ hasText: "Check CMS health and admin access" }).waitFor();
    assert.equal(await pull.isDisabled(), true);
    await panel.screenshot({ path: path.join(output, "apply-schema-running.png") });
    vm.runInContext('preflightLocalSchema = realPreflight; rejectPreflight(new Error("CMS unavailable in fixture"))', fixture.context);
    await feedback.filter({ hasText: "CMS unavailable in fixture" }).waitFor();
    assert.equal(await feedback.getAttribute("data-tone"), "bad");
    assertPull("/api/stack/pull-update", schema, { applySchema: true });
    assert.equal(calls(), "");
    await panel.screenshot({ path: path.join(output, "apply-schema-failed.png") });
    await openPlan("Apply schema");
    await confirm.click();
    await waitForResult("Applied required CMS schema upgrades.");
    await feedback.filter({ hasText: "Applied required CMS schema upgrades." }).waitFor();
    assert.equal(await feedback.getAttribute("data-tone"), "ok");
    report.checks.push("Apply schema shows progress, preflight failure and successful retry beside the repository actions");
    assertPull("/api/stack/pull-update", schema, { applySchema: true });
    assert.equal(calls(), "web:stop,api:stop,install,health,schema,build,api:start,web:start");
    await waitForNotice("main matches origin/main");
    report.checks.push("Mixed updates disable the combined action, require CMS maintenance first and offer Apply schema after Pull only");

    // Break a migration, supersede it, then fail only the optional Manager
    // check. The successful app results must survive and leave the page usable.
    const failUpdate = async version => {
      const commit = await publish({ "scripts/directus-asset-presets.cjs": "// " + version + "\n" }, "Require migration " + version);
      await check.click();
      await waitForNotice("1 new commit on origin/main");
      await openPlan("Pull 1 commit to " + commit.slice(0, 7));
      vm.runInContext("schemaFails = true", fixture.context);
      await confirm.click();
      await waitForResult("fixture schema failure");
      await waitForNotice("is incomplete");
      assertPull("/api/stack/pull-update", commit);
      assert.equal(calls(), "verify,web:stop,api:stop,pull,install,health,schema");
      return commit;
    };
    const broken = await failUpdate("v4");
    const fix = await publish({ "scripts/manager-dashboard.cjs": "v4\n", "apps/web/src/page.tsx": "v4\n" }, "Fix the rollout");
    await check.click();
    await panel.locator("#repoIncoming").getByText("Fix the rollout").waitFor();
    await openPlan("Retry update");
    const retryRadio = plan.getByRole("radio", { name: /^Retry update to / });
    const newerRadio = plan.getByRole("radio", { name: /^Update to / });
    assert.equal(await restartOption.isVisible(), false);
    await newerRadio.check();
    assert.equal(await restartOption.isChecked(), false);
    await restartOption.check();
    await retryRadio.check();
    assert.equal(await restartOption.isVisible(), false);
    await newerRadio.check();
    assert.equal(await restartOption.isChecked(), false, "Consent must never transfer across plans");
    await restartOption.check();
    const probes = [];
    page.on("request", request => { if (request.url().endsWith("/api/manager/status")) probes.push(request.method()); });
    vm.runInContext('schemaFails = false; verifyManagerRestart = async () => { throw conflict("Invalid Manager configuration."); }', fixture.context);
    await confirm.click();
    await waitForResult("Completed · Applications updated. Manager restart failed: Invalid Manager configuration.");
    await waitForNotice("main matches origin/main");
    assertPull("/api/stack/pull-update", fix, { supersedeTarget: broken, restartManager: true });
    assert.equal(calls(), "verify,web:stop,api:stop,pull,install,health,schema,build,api:start,web:start");
    assert.equal(git(checkout, "rev-parse", "HEAD"), fix);
    const journal = await vm.runInContext("operationJournal.read()", fixture.context);
    assert.equal(journal.state, "succeeded");
    assert.ok(journal.results.some(result => result.ok && result.serviceId === "web" && result.action === "start"));
    assert.equal(journal.steps.at(-1).state, "failed");
    assert.equal(await page.evaluate(() => managerRestartPending), null);
    assert.deepEqual(probes, []);
    report.checks.push("Superseding updates require fresh restart consent and keep app success without reconnect on restart preflight failure");

    const failedSchema = await failUpdate("v5");
    const mixed = await publish({ "config/directus-runtime.json": "{ \"version\": 2 }\n" }, "New CMS runtime");
    await check.click();
    await panel.locator("#repoIncoming").getByText("New CMS runtime").waitFor();
    await checkLayouts(browser, page, root, output, report, "supersede-mixed", "Retry update");
    await openPlan("Retry update");
    await plan.getByRole("radio", { name: "Pull " + mixed.slice(0, 7) + " only" }).check();
    assert.deepEqual(await steps.allTextContents(), ["Restart Directus CMS", "Choose Apply schema to upgrade the CMS schema and update API + Web"]);
    await confirm.click();
    await waitForResult("Choose Apply schema");
    assertPull("/api/repo/pull", mixed, { supersedeTarget: failedSchema });
    assert.equal(calls(), "verify,pull");
    await waitForNotice("schema upgrades are pending");
    await show(page, "services");
    await page.locator('#cards [data-id="cms"][data-action="restart"]').click();
    await confirm.click();
    await waitForResult("Completed · Healthy");
    await show(page, "updates");
    assert.equal(calls(), "cms:stop,cms:start");
    vm.runInContext("schemaFails = false", fixture.context);
    await openPlan("Apply schema");
    await confirm.click();
    await waitForResult("Applied required CMS schema upgrades.");
    assertPull("/api/stack/pull-update", mixed, { applySchema: true });
    assert.equal(calls(), "web:stop,api:stop,install,health,schema,build,api:start,web:start");
    await waitForNotice("main matches origin/main");
    report.checks.push("Mixed Pull only supersedes the failed target, followed by a CMS restart and Apply schema without Git");

    const docs = await publish({ "docs/guide.md": "v1\n" }, "Edit the guide");
    await check.click();
    await waitForNotice("1 new commit on origin/main");
    assert.equal(await panel.locator(".impact").innerText(), "No service code changes");
    await openPlan("Pull 1 commit to " + docs.slice(0, 7));
    assert.equal(await plan.locator("fieldset, input[type=radio]").count(), 0);
    assert.equal(await confirm.innerText(), "Pull");
    assert.equal(await plan.locator(".dlg-after").innerText(), "Nothing else to do afterwards.");
    await page.keyboard.press("Escape");
    await plan.waitFor({ state: "hidden" });
    assert.deepEqual(pullRequests, []);
    report.checks.push("Files without service impact use a single Pull plan, and Escape cannot reuse a previous confirmation");

    await publish({ "deployment/docker/compose.yaml": "upstream compose\n" }, "Change compose");
    await check.click();
    await waitForNotice("Local changes to deployment/docker/compose.yaml conflict with the update");
    assert.equal(await pull.isDisabled(), true);
    assert.equal(await pull.innerText(), "Pull");
    await page.waitForFunction(() => document.querySelector('[data-repo="pull"]').title.includes("conflict"));
    assert.equal(git(checkout, "rev-parse", "HEAD"), mixed);
    assert.equal(calls(), "");
    await page.screenshot({ path: path.join(output, "local-conflict.png"), fullPage: true });
    report.checks.push("A conflicting local edit disables Pull with the reason before any change");

    await show(page, "system");
    const managerPanel = page.locator("#managerPanel");
    const restart = page.getByRole("button", { name: "Restart Manager", exact: true });
    assert.match(await managerPanel.innerText(), /Running[\s\S]*1h 2m[\s\S]*70\.0 MiB[\s\S]*2\.4 ms[\s\S]*Node\.js \(Windows\)/);
    vm.runInContext(`
      managerChanged = ["scripts/manager-dashboard.cjs"];
      supervisor = { kind: "systemd", unit: "video-blog-manager.service", unitState: "active", canRestart: false,
        reason: "Cannot confirm this Manager belongs to video-blog-manager.service. Restart it where it was started." };
    `, fixture.context);
    await page.waitForFunction(() => document.querySelector("#managerBadge").textContent === "Restart needed");
    assert.match(await page.locator("#managerIssue").innerText(), /differs from the running copy \(scripts\/manager-dashboard\.cjs\)/);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.emulateMedia({ colorScheme: "dark" });
    assert.equal(await restart.isDisabled(), true);
    assert.match(await page.locator("#managerIssue").innerText(), /Restart it where it was started/);
    await managerPanel.screenshot({ path: path.join(output, "manager-restart-blocked.png"), animations: "disabled" });
    vm.runInContext('supervisor.canRestart = true; delete supervisor.reason; activeOperation = "api:restart"', fixture.context);
    await page.getByText(/differs from the running copy.*Wait for the running operation/).waitFor();
    assert.equal(await restart.isDisabled(), true);
    vm.runInContext('activeOperation = null', fixture.context);
    await page.waitForFunction(() => !document.querySelector('[data-manager="restart"]').disabled);
    assert.match(await page.locator("#managerIssue").innerText(), /Restart Manager to load it/);
    // The button transitions to its warning color after the operation unlocks.
    await page.waitForFunction(() => getComputedStyle(document.querySelector('[data-manager="restart"]')).backgroundColor
      === getComputedStyle(document.querySelector("#managerBadge")).color);
    report.checks.push("Changed Manager code highlights an available restart and shows the reason for a blocked restart");
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await show(page, "updates");
    await page.locator("#repoPanel").screenshot({ path: path.join(output, "repository-mobile-dark.png") });
    await show(page, "system");
    await managerPanel.screenshot({ path: path.join(output, "manager-mobile-dark.png") });
    report.checks.push("Manager panel reports runtime facts and code that changed on disk; narrow dark layout fits");

    await restart.click();
    await dialog.waitFor();
    assert.equal(await plan.locator("h2").innerText(), "Confirm service operation");
    assert.equal(await plan.locator("fieldset, ol").count(), 0);
    assert.equal(await confirm.innerText(), "Restart Manager");
    assert.match(await dialog.innerText(), /keep running.*checks that its code on disk loads.*sign in again/s);
    vm.runInContext('verifyManagerRestart = async () => { throw conflict("Invalid Manager configuration."); }', fixture.context);
    await confirm.click();
    await managerPanel.getByText("Invalid Manager configuration.", { exact: true }).waitFor();
    assert.equal(await restart.isEnabled(), true);
    await managerPanel.screenshot({ path: path.join(output, "preflight-failed.png") });
    report.checks.push("Rejected preflight leaves Manager online with the error and retry control in its own panel");

    // Drop the response after the real handler accepted the POST.
    const attempts = [];
    await page.route("**/api/manager/restart", async route => {
      const response = await route.fetch();
      attempts.push(response.status());
      await route.abort();
    });
    await restart.click();
    await checkHandoff();
    assert.deepEqual(attempts, [202]);
    report.checks.push("Restart Manager recovers from a lost acknowledgement without sending a second restart");
    assert.deepEqual(report.errors, []);
    report.passed = true;
  } catch (error) {
    report.error = error.stack;
    await page?.screenshot({ path: path.join(output, "failure.png"), fullPage: true }).catch(() => {});
    throw error;
  } finally {
    await fs.writeFile(path.join(output, "browser-report.json"), JSON.stringify(report, null, 2));
    await browser?.close();
    await fixture.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
