const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const { webkit } = require(process.env.PLAYWRIGHT_MODULE || "playwright");
const { startFixture } = require("./helpers/manager-task-fixture.cjs");

(async () => {
  // Headless WebKit uses a disposable context, with no personal browser profile.
  const output = path.resolve("test-results/manager-tasks");
  await fs.mkdir(output, { recursive: true });
  const fixture = await startFixture();
  const report = { browser: "headless WebKit", checks: [], errors: [] };
  let browser;
  try {
    browser = await webkit.launch({ headless: true, executablePath: process.env.WEBKIT_EXECUTABLE_PATH || undefined });
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    page.on("pageerror", error => report.errors.push(error.message));
    // Every feature lives on a sidebar page; the address keeps the page across reloads.
    const show = async name => {
      await page.locator('.side-nav a[data-nav="' + name + '"]').click();
      await page.locator('[data-view="' + name + '"]').waitFor();
    };
    await page.goto(fixture.url);
    await page.getByText("当前没有正在执行的任务", { exact: true }).waitFor();
    report.checks.push("Empty state");
    await show("system");
    const copyManager = page.locator('[data-copy-error="manager"]');
    await copyManager.click();
    await page.locator("#toast").filter({ hasText: "当前没有可复制的 Manager 错误日志" }).waitFor();
    fixture.manager.supervisor = { kind: "windows-process", canRestart: true };
    fixture.manager.restart = { state: "failed", message: "Manager restart failed: Manager is still running after 60 s." };
    fixture.managerLog = "[manager.restart.log]\nChecking listener\n[manager.err.log]\nFixture error";
    await page.locator("#managerBadge").filter({ hasText: "Restart failed" }).waitFor();
    await copyManager.click();
    await page.locator("#toast").filter({ hasText: "已复制 Manager 错误日志" }).waitFor({ timeout: 5000 });
    // Capture the clipboard payload only in this disposable page, until reload.
    await page.evaluate(() => {
      Object.defineProperty(navigator, "clipboard", { value: {
        writeText: async text => { document.body.dataset.copied = text; }
      } });
    });
    await copyManager.focus();
    await page.keyboard.press("Enter");
    await page.locator("#toast").filter({ hasText: "已复制 Manager 错误日志" }).waitFor();
    assert.equal(await page.locator("body").getAttribute("data-copied"),
      "Service Manager · PID 123\n\n" + fixture.manager.restart.message + "\n\n" + fixture.managerLog);
    assert.equal(await page.locator('#outputMonitor [data-log="web"]').getAttribute("aria-pressed"), "true");
    await page.locator("#managerPanel").screenshot({ path: path.join(output, "manager-copy-error.png") });
    delete fixture.manager.restart;
    report.checks.push("Manager copy handles empty logs and includes the restart failure, launcher and stderr without changing the live source");
    Object.assign(fixture.web, { kind: "systemd", serviceName: "video-blog-web.service",
      unitState: "active", subState: "running", mode: "development", modeSwitchAvailable: false });
    await page.reload();
    await show("services");
    const production = page.getByRole("button", { name: "Production", exact: true });
    await page.getByText(/To enable mode switching/).waitFor();
    assert.equal(await production.isDisabled(), true);
    fixture.web.modeSwitchAvailable = true;
    await page.reload();
    await production.focus();
    await page.keyboard.press("Enter");
    await page.locator("#actionDialogConfirm").click();
    // Pages without the task card show the running work in the task strip.
    const strip = page.locator("#taskStripText");
    await strip.filter({ hasText: "正在执行 · 切换 web 至生产模式" }).waitFor();
    assert.equal(await production.isDisabled(), true);
    assert.equal(fixture.operation.label, "web-mode:production");
    await page.reload();
    await strip.filter({ hasText: "正在执行 · 切换 web 至生产模式" }).waitFor();
    fixture.web.mode = "production";
    fixture.operation.state = "succeeded";
    await page.waitForFunction(() => document.querySelector('[data-web-mode="production"]')?.getAttribute("aria-pressed") === "true");
    assert.equal(await production.isDisabled(), true);
    await page.locator('[data-card="web"]').screenshot({ path: path.join(output, "linux-web-production.png") });
    await page.getByRole("button", { name: "Development", exact: true }).click();
    await page.locator("#actionDialogConfirm").click();
    await strip.filter({ hasText: "正在执行 · 切换 web 至开发模式" }).waitFor();
    fixture.operation.state = "failed";
    fixture.operation.message = "Web restarted in its previous mode.";
    await strip.filter({ hasText: "需要处理 · 切换 web 至开发模式失败" }).waitFor();
    await page.locator('#taskStrip a[href="#tasks"]').click();
    await page.locator("#operationSummary").filter({ hasText: fixture.operation.message }).waitFor();
    assert.equal(await page.locator('[data-web-mode="production"]').getAttribute("aria-pressed"), "true");
    report.checks.push("Linux legacy setup, keyboard mode switch, pending state after reload, selected production mode and failed switch feedback");
    for (const [id, name] of [["postgres", "PostgreSQL"], ["cms", "CMS"], ["api", "API"], ["web", "web"]]) {
      const service = fixture.services.find(service => service.id === id);
      service.healthy = false; service.error = id + ': fixture error <details> "quoted"';
      await show("services");
      const copy = page.locator('[data-copy-error="' + id + '"]');
      await copy.waitFor();
      await copy.focus(); await page.keyboard.press("Enter");
      await page.locator("#toast").filter({ hasText: "已复制 " + service.name + " 错误。" }).waitFor();
      assert.equal(await copy.isDisabled(), false);
      await page.locator('[data-card="' + id + '"]').screenshot({ path: path.join(output, id + "-copy-error.png") });
      service.healthy = true; delete service.error;
      await copy.waitFor({ state: "detached" });
      report.checks.push(id + ": keyboard error copy, success feedback and hidden control after recovery");
      const restart = page.locator('#cards [data-id="' + id + '"][data-action="restart"]');
      await restart.click();
      await page.locator("#actionDialogConfirm").click();
      await strip.filter({ hasText: "正在执行 · 重启" + name }).waitFor();
      assert.equal(await restart.isDisabled(), true);
      // The overview table shares the busy lock with the cards.
      assert.equal(await page.locator('#serviceRows [data-id="' + id + '"][data-action="restart"]').isDisabled(), true);
      await show("tasks");
      await page.getByText("当前正在重启" + name, { exact: true }).waitFor();
      fixture.operation.steps = [{ serviceId: id, phase: "start", state: "running" }];
      await page.reload();
      await page.getByText(name + " · 启动并检查健康状态", { exact: true }).waitFor();
      await page.screenshot({ path: path.join(output, id + "-running.png"), fullPage: true });
      fixture.operation.state = "succeeded"; fixture.operation.message = "Fixture completed";
      await page.getByText("当前没有正在执行的任务", { exact: true }).waitFor();
      report.checks.push(id + ": restart, duplicate prevention, phase polling, reload and completion");
    }
    fixture.begin("restart-all");
    fixture.operation.steps = [{ serviceId: "cms", phase: "stop", state: "running" }];
    await page.reload();
    await page.getByText("当前正在重启全部服务", { exact: true }).waitFor();
    await page.getByText("CMS · 停止并等待退出", { exact: true }).waitFor();
    fixture.offline = true;
    await page.locator("#taskConnectionStatus").filter({ hasText: /无法|尚未确认/ }).waitFor();
    assert.equal(await page.getByText("当前正在重启全部服务", { exact: true }).isVisible(), true);
    fixture.offline = false;
    await page.locator("#refreshButton").focus();
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => document.getElementById("taskConnectionStatus").textContent === "");
    report.checks.push("Batch phase, disconnect warning and keyboard refresh recovery");
    await page.setViewportSize({ width: 390, height: 844 });
    await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
    // Wait for WebKit's style update before capturing the emulated theme.
    await page.waitForFunction(() => getComputedStyle(document.documentElement).getPropertyValue("--bg").trim() === "#0d1015"
      && matchMedia("(prefers-reduced-motion: reduce)").matches);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await page.screenshot({ path: path.join(output, "mobile-dark.png"), fullPage: true });
    await page.locator(".current-tasks").screenshot({ path: path.join(output, "current-tasks.png") });
    report.checks.push("390px dark/reduced-motion layout has no horizontal overflow");
    for (const state of ["failed", "interrupted"]) {
      fixture.begin("api:restart"); fixture.operation.state = state; fixture.operation.message = "Fixture " + state;
      await page.reload();
      await page.getByText("当前没有正在执行的任务", { exact: true }).waitFor();
      await page.locator("#operationSummary").filter({ hasText: "Fixture " + state }).waitFor();
      report.checks.push(state + ": cleared from current tasks, retained in details");
    }
    assert.deepEqual(report.errors, []);
  } catch (error) { report.failure = error.stack; process.exitCode = 1; }
  finally {
    if (browser) await browser.close();
    await fixture.close();
    await fs.writeFile(path.join(output, "browser-report.json"), JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report, null, 2));
  }
})();
