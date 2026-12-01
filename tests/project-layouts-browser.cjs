const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const http = require("node:http");
const { webkit, firefox } = require(process.env.PLAYWRIGHT_MODULE || "playwright");
const { startFixture } = require("./helpers/create-menu-fixture.cjs");

async function main() {
  const engine = process.env.PROJECT_BROWSER === "firefox" ? firefox : webkit;
  const fixture = await startFixture({ name: `project-layouts-${engine.name()}`, cmsPort: 18127, apiPort: 18126, webPort: 13016 });
  const report = { browser: `headless ${engine.name()}`, checks: [], errors: [], passed: false };
  const pass = name => { report.checks.push(name); console.log(`PASS ${name}`); };
  const exhibit = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><html><head><style>body{margin:0;background:#171d27;color:#dce5ef;font:32px system-ui;display:grid;place-items:center;height:100vh}.shape{width:45vw;height:28vw;background:linear-gradient(130deg,#426674,#b3b19b);border-radius:50%}</style></head><body><div class="shape"></div><p>隔离网站预览 ${req.url}</p></body></html>`);
  });
  let browser, author, visitor;
  try {
    await new Promise((resolve, reject) => { exhibit.once("error", reject); exhibit.listen(18128, "127.0.0.1", resolve); });
    browser = await engine.launch({ headless: true });
    const context = await browser.newContext({ viewport: { width: 1280, height: 950 } });
    const publicContext = await browser.newContext({ viewport: { width: 1280, height: 950 } });
    author = await context.newPage(); visitor = await publicContext.newPage();
    for (const page of [author, visitor]) page.on("pageerror", error => report.errors.push(error.message));
    const login = await context.request.post(`${fixture.url}/api/author/session`, { headers: { Origin: fixture.url }, data: { token: fixture.token } });
    assert.equal(login.status(), 200);
    const session = await (await context.request.get(`${fixture.url}/api/author/session`)).json();
    const headers = { Origin: fixture.url, "X-Author-CSRF": session.csrf };
    const layoutEndpoint = `${fixture.url}/api/external-projects/layout`;
    assert.equal((await publicContext.request.patch(layoutEndpoint, { data: { layout: "dual" } })).status(), 401);
    assert.equal((await context.request.patch(layoutEndpoint, { data: { layout: "dual" } })).status(), 403);
    assert.equal((await context.request.patch(layoutEndpoint, { headers, data: { layout: "unknown" } })).status(), 400);
    assert.deepEqual(await (await publicContext.request.get(layoutEndpoint)).json(), { layout: "grid" });
    pass("layout read is public; writes require author session, CSRF and a valid template");

    await visitor.goto(`${fixture.url}/project`, { waitUntil: "networkidle" });
    await visitor.getByRole("heading", { name: "作品整理中" }).waitFor();
    const titles = ["光谱观察器", "胶片工作台", "色彩体积", "空间影像", "日常切片", "声音切面"];
    const groups = ["光与颜色", "影像与记录", "光与颜色", "空间与声音", "影像与记录", ""];
    const ids = [];
    for (let i = 0; i < titles.length; i++) {
      const response = await context.request.post(`${fixture.url}/api/external-projects`, { headers, data: {
        title: titles[i], description: i === 2 ? "颜色与空间的观察。".repeat(20) : "用于展示网站与页面的隔离实验。",
        url: `http://127.0.0.1:18128/${i}`, published: true, sort_order: i + 1, group_name: groups[i],
        open_mode: i === 5 ? "external" : "iframe",
      } });
      assert.equal(response.status(), 201); ids.push((await response.json()).project.id);
    }
    await context.request.post(`${fixture.url}/api/external-projects`, { headers, data: {
      title: "私有草稿", url: "http://127.0.0.1:18128/private", group_name: "私有分组", published: false, sort_order: 90,
    } });
    await author.goto(`${fixture.url}/project`, { waitUntil: "networkidle" });
    await author.getByRole("button", { name: "管理网站", exact: true }).click();
    // The layout controls live in 页面工具 → 展示布局, not on the page.
    const settings = author.getByRole("dialog", { name: "展示布局", exact: true });
    const tools = author.getByRole("button", { name: "页面工具", exact: true });
    async function openLayouts() {
      if (await settings.isVisible()) return;
      await tools.click();
      await author.getByRole("button", { name: "展示布局", exact: true }).click();
      await settings.waitFor();
    }
    await author.getByRole("button", { name: "管理私有草稿", exact: true }).waitFor();
    assert.equal(await author.locator("main").getByRole("radio").count(), 0, "No layout panel on the page itself.");
    await tools.click();
    const toolItems = author.locator(".create-menu .action-menu-item");
    assert.deepEqual((await toolItems.allTextContents()).slice(0, 2), ["展示布局自由网格", "回到顶部"].slice(0, await toolItems.count() > 1 ? 2 : 1));
    assert.equal(await toolItems.first().getAttribute("aria-description"), "当前：自由网格");
    await author.getByRole("button", { name: "展示布局", exact: true }).click();
    await settings.waitFor();
    assert.equal(await settings.locator("input[type=radio]").count(), 7);
    assert.equal(await settings.locator("input:checked").getAttribute("value"), "grid");
    assert.equal(await settings.locator("input:checked").evaluate(input => input === document.activeElement), true, "Focus lands on the layout in use.");
    await author.waitForTimeout(500); // Let the panel's entrance and the menu's exit finish.
    const panelBox = await settings.boundingBox();
    assert.ok(panelBox.width <= 320 && panelBox.height <= 480 && panelBox.x + panelBox.width <= 1280 && panelBox.y + panelBox.height <= 950, `A compact panel above 页面工具: ${JSON.stringify(panelBox)}`);
    await author.screenshot({ path: path.join(fixture.output, "layout-panel.png") });
    const selector = layout => settings.locator(`input[value="${layout}"]`);
    async function choose(layout) { await openLayouts(); await selector(layout).check(); }
    const publicLayout = () => visitor.locator("[data-project-layout]").getAttribute("data-project-layout");
    await choose("mosaic");
    assert.equal(await author.locator("[data-project-layout]").getAttribute("data-project-layout"), "mosaic", "Choosing previews at once.");
    await tools.click();
    assert.equal(await author.getByRole("button", { name: "展示布局", exact: true }).getAttribute("aria-description"), "当前：拼贴展墙");
    assert.equal(await settings.count(), 0, "Opening 页面工具 closes the panel.");
    await author.keyboard.press("Escape");
    await openLayouts();
    await visitor.reload({ waitUntil: "networkidle" });
    assert.equal(await publicLayout(), "grid");
    assert.equal(await visitor.locator('[name="project-layout"]').count(), 0);
    await settings.getByRole("button", { name: "取消预览", exact: true }).click();
    assert.equal(await author.locator("[data-project-layout]").getAttribute("data-project-layout"), "grid");
    await choose("dual");
    await author.route("**/api/external-projects/layout", route => route.request().method() === "PATCH"
      ? route.fulfill({ status: 503, contentType: "application/json", body: '{"error":"fixture unavailable"}' }) : route.continue());
    await settings.getByRole("button", { name: "保存布局", exact: true }).click();
    await settings.getByRole("alert").waitFor();
    assert.equal(await selector("dual").isChecked(), true);
    assert.deepEqual(await (await publicContext.request.get(layoutEndpoint)).json(), { layout: "grid" });
    await author.unroute("**/api/external-projects/layout");
    pass("unsaved previews stay author-local; cancel restores; failed saves preserve selection and public layout");

    {
      // 自由网格: drag a card's edges on the grid, snapping to the nearest line.
      await choose("grid");
      const editing = author.locator("ol[data-editing]");
      await editing.waitFor();
      const geometry = () => author.evaluate(() => {
        const list = document.querySelector("ol[data-editing]");
        const box = list.getBoundingClientRect();
        return { left: box.left, step: (list.clientWidth - 11 * 24) / 12 + 24, cell: (list.clientWidth - 11 * 24) / 12 };
      });
      const { step, cell } = await geometry();
      const card = id => author.locator(`li[data-sort-id="${id}"]`);
      const span = async id => {
        const box = await card(id).boundingBox();
        return { columns: Math.round((box.width + 24) / step), rows: Math.round((box.height + 24) / step) };
      };
      // Sizes are read after React has painted the latest one.
      async function expectSpan(id, expected, message) {
        let actual;
        for (let tries = 0; tries < 40; tries++) {
          actual = await span(id);
          if (actual.columns === expected.columns && actual.rows === expected.rows) return;
          await author.waitForTimeout(50);
        }
        assert.deepEqual(actual, expected, message);
      }
      const patched = id => author.waitForResponse(result => result.url().endsWith(`/api/external-projects/${id}`) && result.request().method() === "PATCH");
      async function dragGrip(id, axis, dx, dy, { release = true } = {}) {
        const grip = axis === "xy" ? card(id).locator("button[title='拖动边缘调整尺寸']") : card(id).locator(`[data-axis="${axis}"]`);
        await grip.evaluate(element => element.scrollIntoView({ block: "center", behavior: "instant" }));
        const box = await grip.boundingBox();
        const x = box.x + box.width / 2, y = box.y + box.height / 2;
        await author.mouse.move(x, y);
        await author.mouse.down();
        await author.mouse.move(x + dx, y + dy, { steps: 12 });
        if (release) await author.mouse.up();
      }
      await expectSpan(ids[0], { columns: 6, rows: 5 }, "A card starts as the old two-column card.");

      let saved = patched(ids[0]);
      await dragGrip(ids[0], "x", 2 * step, 0);
      assert.equal((await saved).status(), 200);
      await expectSpan(ids[0], { columns: 8, rows: 5 });

      // 1.4 cells down lands on the nearer line, one row; the readout names the size mid-drag.
      saved = patched(ids[0]);
      await dragGrip(ids[0], "y", 0, 1.4 * step, { release: false });
      await card(ids[0]).getByText("8 栏 × 6 行", { exact: true }).waitFor({ timeout: 3000 });
      assert.equal(await author.locator("ol[data-resizing]").count(), 1);
      await author.screenshot({ path: path.join(fixture.output, "grid-resizing.png") });
      await author.mouse.up();
      assert.equal((await saved).status(), 200);
      await expectSpan(ids[0], { columns: 8, rows: 6 });
      const stored = () => context.request.get(`${fixture.url}/api/external-projects/manage`, { headers }).then(response => response.json())
        .then(result => result.projects.map(project => [project.id, project.card_columns, project.card_rows]));
      assert.deepEqual((await stored()).find(([id]) => id === ids[0]), [ids[0], 8, 6]);

      // Escape puts a drag back and sends nothing.
      let requests = 0;
      const count = request => { if (request.method() === "PATCH" && /\/api\/external-projects\/\d+$/.test(request.url())) requests++; };
      author.on("request", count);
      // The last save refreshes the page; let it settle so nothing moves under the drag.
      await author.waitForLoadState("networkidle");
      await dragGrip(ids[0], "xy", -2 * step, 2 * step, { release: false });
      await expectSpan(ids[0], { columns: 6, rows: 8 });
      await author.keyboard.press("Escape");
      await author.mouse.up();
      await expectSpan(ids[0], { columns: 8, rows: 6 });
      assert.equal(await author.locator("ol[data-resizing]").count(), 0);

      // Arrow keys on the corner step one cell; a run of presses sends one save.
      const corner = author.getByRole("button", { name: new RegExp(`^调整“${titles[1]}”的尺寸`) });
      saved = patched(ids[1]);
      await corner.focus();
      await corner.press("ArrowLeft"); await corner.press("ArrowLeft");
      await expectSpan(ids[1], { columns: 4, rows: 5 });
      assert.equal((await saved).status(), 200);
      await author.waitForTimeout(300);
      assert.equal(requests, 1, "Held arrow keys send one request.");
      author.off("request", count);
      assert.equal(await author.locator("[role='status']", { hasText: `“${titles[1]}”宽 4 栏` }).count() + await author.getByText("尺寸已保存", { exact: true }).count() > 0, true);

      // A failed save returns the card to its saved size and says so.
      const route = `**/api/external-projects/${ids[1]}`;
      await author.route(route, request => request.request().method() === "PATCH"
        ? request.fulfill({ status: 503, contentType: "application/json", body: '{"error":"fixture unavailable"}' }) : request.continue());
      await corner.press("ArrowDown");
      await expectSpan(ids[1], { columns: 4, rows: 6 });
      await author.getByRole("alert").filter({ hasText: "已恢复之前的尺寸。" }).waitFor();
      await expectSpan(ids[1], { columns: 4, rows: 5 });
      await author.unroute(route);
      await author.screenshot({ path: path.join(fixture.output, "grid-editing.png"), fullPage: true });

      // Visitors get the sizes on wide screens, every edge on a grid line; narrower screens ignore them.
      await visitor.goto(`${fixture.url}/project`, { waitUntil: "networkidle" });
      assert.equal(await visitor.locator("ol[data-editing]").count(), 0);
      assert.equal(await visitor.locator("button[title='拖动边缘调整尺寸']").count(), 0);
      const edges = await visitor.evaluate(() => {
        const list = document.querySelector("[data-project-layout] ol");
        const origin = list.getBoundingClientRect();
        const step = (list.clientWidth - 11 * 24) / 12 + 24;
        return [...list.children].map(item => {
          const box = item.getBoundingClientRect();
          const off = value => Math.abs(value / step - Math.round(value / step)) * step;
          return { id: Number(item.dataset.sortId), left: off(box.left - origin.left), right: off(box.right + 24 - origin.left),
            top: off(box.top - origin.top), bottom: off(box.bottom + 24 - origin.top), width: box.width, height: box.height };
        });
      });
      for (const edge of edges) for (const side of ["left", "right", "top", "bottom"]) assert.ok(edge[side] < 1.5, `Edge ${side} of ${edge.id} sits on a grid line: ${JSON.stringify(edge)}`);
      const first = edges.find(edge => edge.id === ids[0]);
      assert.ok(Math.abs(first.width - (8 * cell + 7 * 24)) < 1.5 && Math.abs(first.height - (6 * cell + 5 * 24)) < 1.5);
      assert.ok(Math.abs(edges.find(edge => edge.id === ids[1]).width - (4 * cell + 3 * 24)) < 1.5);
      await visitor.screenshot({ path: path.join(fixture.output, "grid-sized-desktop.png"), fullPage: true });
      await visitor.setViewportSize({ width: 960, height: 950 });
      const [a, b] = await visitor.locator("[data-sort-id]").evaluateAll(items => items.slice(0, 2).map(item => item.getBoundingClientRect().width));
      assert.ok(Math.abs(a - b) < 1, "At 960px and below, cards keep the plain two columns.");
      await visitor.setViewportSize({ width: 1280, height: 950 });
      pass("自由网格: edges drag and snap to the nearest grid line, Escape cancels, keys step and save once, failures restore, visitors see sizes only on wide screens");
    }

    for (const layout of ["catalogue", "mosaic", "alternating", "masonry", "groups", "dual"]) {
      await choose(layout);
      await settings.getByRole("button", { name: "保存布局", exact: true }).click();
      await author.getByText("布局已保存，访客下次访问或刷新时生效。", { exact: true }).waitFor();
      await author.waitForFunction(() => [...document.querySelectorAll('[role="dialog"] button')].some(button => button.textContent === "保存布局" && button.disabled));
      await visitor.goto(`${fixture.url}/project?layout=grid`, { waitUntil: "networkidle" });
      assert.equal(await publicLayout(), layout);
      assert.equal(await visitor.getByRole("dialog", { name: "展示布局", exact: true }).count(), 0);
      assert.equal(await visitor.getByRole("button", { name: "页面工具", exact: true }).count(), 0, "Visitors at the top have no 页面工具.");
      assert.equal(await visitor.getByText("私有草稿", { exact: true }).count(), 0);
      assert.equal(await visitor.getByRole("region", { name: "私有分组", exact: true }).count(), 0);
      assert.ok(await visitor.locator("[data-project-layout] iframe").count() <= 3);
      if (layout === "catalogue") {
        await visitor.getByRole("button", { name: "预览色彩体积", exact: true }).focus();
        const directoryScroll = await visitor.evaluate(() => scrollY);
        await visitor.keyboard.press("Enter");
        await visitor.getByRole("button", { name: "查看色彩体积", exact: true }).waitFor();
        assert.equal(await visitor.getByRole("button", { name: "预览色彩体积", exact: true }).evaluate(element => element === document.activeElement), true);
        assert.equal(await visitor.evaluate(() => scrollY), directoryScroll);
        await visitor.locator("#project-exhibit iframe").waitFor();
        assert.equal(await visitor.locator("#project-exhibit iframe").count(), 1);
        await visitor.getByRole("button", { name: "查看色彩体积", exact: true }).click();
        await visitor.getByRole("dialog", { name: "色彩体积", exact: true }).getByRole("button", { name: "← 返回实验室", exact: true }).click();
        assert.equal(await visitor.getByRole("button", { name: "查看色彩体积", exact: true }).evaluate(element => element === document.activeElement), true);
        await visitor.getByRole("button", { name: "预览声音切面", exact: true }).click();
        assert.equal(await visitor.getByRole("link", { name: "独立打开声音切面（新标签页）", exact: true }).getAttribute("target"), "_blank");
      } else {
        assert.equal(await visitor.locator("[data-project-layout] .content-card").count(), 6);
      }
      if (layout === "mosaic") {
        const first = await visitor.locator("[data-sort-id]").nth(0).boundingBox();
        const second = await visitor.locator("[data-sort-id]").nth(1).boundingBox();
        assert.ok(first.width > second.width * 1.7);
      }
      if (layout === "alternating") {
        const card = visitor.locator("[data-sort-id]").nth(1);
        assert.ok((await card.locator(".content-card-media").boundingBox()).x > (await card.locator(".content-card-copy").boundingBox()).x);
      }
      if (layout === "masonry") {
        await visitor.locator("[data-masonry]").waitFor();
        const boxes = await visitor.locator("[data-sort-id]").evaluateAll(items => items.map(item => {
          const r = item.getBoundingClientRect(); return { x: r.x, y: r.y, right: r.right, bottom: r.bottom };
        }));
        for (let i = 0; i < boxes.length; i++) for (let j = i + 1; j < boxes.length; j++) {
          const a = boxes[i], b = boxes[j];
          assert.ok(a.right <= b.x + 1 || b.right <= a.x + 1 || a.bottom <= b.y + 1 || b.bottom <= a.y + 1, "Masonry cards must not overlap.");
        }
      }
      if (layout === "groups") {
        assert.deepEqual(await visitor.locator("[data-project-layout] > section > h2").allTextContents(), ["光与颜色", "影像与记录", "空间与声音", "其他作品"]);
      }
      await visitor.screenshot({ path: path.join(fixture.output, `${layout}-desktop.png`), fullPage: true });
      await visitor.setViewportSize({ width: 390, height: 844 });
      await visitor.evaluate(() => scrollTo(0, 0));
      assert.equal(await visitor.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      await visitor.emulateMedia({ reducedMotion: "reduce" });
      await visitor.waitForFunction(() => !document.querySelector("[data-project-layout] iframe"));
      await visitor.screenshot({ path: path.join(fixture.output, `${layout}-mobile.png`), fullPage: true });
      await visitor.emulateMedia({ reducedMotion: "no-preference" });
      await visitor.setViewportSize({ width: 1280, height: 950 });
      pass(`${layout}: persists across sessions, public controls absent, responsive preview and reduced motion`);
    }

    await choose("mosaic");
    const previewHandle = author.getByRole("button", { name: `调整“${titles[0]}”的顺序，使用方向键移动`, exact: true });
    await previewHandle.focus(); await previewHandle.press("ArrowRight");
    await author.getByText("顺序已保存", { exact: true }).waitFor();
    await author.waitForLoadState("networkidle");
    assert.equal(await author.locator("[data-project-layout]").getAttribute("data-project-layout"), "mosaic");
    assert.deepEqual(await (await publicContext.request.get(layoutEndpoint)).json(), { layout: "dual" });
    pass("sorting refresh preserves an unsaved author layout preview after a previous layout save");

    await author.getByRole("button", { name: "管理声音切面", exact: true }).click();
    await author.getByRole("button", { name: "编辑网站", exact: true }).click();
    const editor = author.getByRole("dialog", { name: "编辑网站", exact: true });
    await editor.getByLabel("展示分组", { exact: true }).fill("空间与声音");
    await editor.getByRole("button", { name: "保存更改", exact: true }).click();
    await editor.waitFor({ state: "hidden" });
    await author.waitForLoadState("networkidle");
    const saved = await (await context.request.get(`${fixture.url}/api/external-projects/manage`, { headers })).json();
    assert.equal(saved.projects.find(project => project.id === ids[5]).group_name, "空间与声音");
    // The same sorter works against the real API inside a group and a masonry grid.
    for (const layout of ["masonry", "groups"]) {
      await choose(layout);
      const handle = author.getByRole("button", { name: `调整“${titles[0]}”的顺序，使用方向键移动`, exact: true });
      await handle.focus(); await handle.press(layout === "groups" ? "Home" : "End");
      await author.getByText("顺序已保存", { exact: true }).waitFor();
      await author.waitForLoadState("networkidle");
    }
    pass("project groups save through the real editor; keyboard reordering works in masonry and grouped layouts");

    await author.setViewportSize({ width: 1280, height: 1800 });
    for (const layout of ["mosaic", "masonry"]) {
      await choose(layout);
      const handles = author.locator(".sort-handle");
      // Clear of the sticky header, which would take the pointer.
      await handles.first().evaluate(element => element.scrollIntoView({ block: "center", behavior: "instant" }));
      const firstId = await handles.first().evaluate(element => element.closest("li").dataset.sortId);
      const from = await handles.first().boundingBox();
      const to = await handles.nth(1).boundingBox();
      const response = author.waitForResponse(result => result.url().endsWith("/api/content-order/projects") && result.request().method() === "PATCH");
      await author.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
      await author.mouse.down();
      await author.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 10 });
      await author.waitForFunction(() => document.querySelector('[data-dragging]')?.style.order === "1");
      await author.mouse.up();
      assert.equal((await response).status(), 200);
      await author.waitForLoadState("networkidle");
      assert.notEqual(await author.locator("[data-sort-id]").first().getAttribute("data-sort-id"), firstId);
    }
    await author.setViewportSize({ width: 1280, height: 950 });
    pass("pointer reordering commits in both wide/narrow mosaic and measured masonry grids");

    for (let i = 0; i < 20; i++) await context.request.post(`${fixture.url}/api/external-projects`, { headers, data: {
      title: `后续网站 ${i}`, url: `http://127.0.0.1:18128/extra-${i}`, sort_order: 100 + i, published: true, preview_enabled: false,
    } });
    await author.reload({ waitUntil: "networkidle" });
    await author.getByRole("button", { name: "加载更多", exact: true }).click();
    await author.waitForFunction(() => document.querySelectorAll("[data-sort-id]").length === 26);
    await author.getByRole("button", { name: "管理网站", exact: true }).click();
    await author.getByRole("button", { name: "加载更多", exact: true }).click();
    await author.waitForFunction(() => document.querySelectorAll("[data-sort-id]").length === 27);
    await choose("catalogue");
    await settings.getByRole("button", { name: "保存布局", exact: true }).click();
    await author.waitForFunction(() => [...document.querySelectorAll('[role="dialog"] button')].some(button => button.textContent === "保存布局" && button.disabled));
    assert.equal(await author.locator("[data-sort-id]").count(), 27);
    const finalId = fixture.collections.external_projects.at(-1).id;
    await visitor.goto(`${fixture.url}/project?project=${finalId}`, { waitUntil: "networkidle" });
    const deepViewer = visitor.getByRole("dialog", { name: "后续网站 19", exact: true });
    await deepViewer.waitFor();
    await deepViewer.getByRole("button", { name: "← 返回实验室", exact: true }).click();
    await visitor.getByRole("button", { name: "加载更多", exact: true }).click();
    await visitor.waitForFunction(() => document.querySelectorAll("[data-sort-id]").length === 26);
    assert.equal(await visitor.locator(`[data-sort-id="${finalId}"]`).count(), 1);
    pass("layout saving preserves loaded pages; catalogue deep links and pagination deduplicate later rows");

    // Reuse the pagination fixture: a full directory places the exhibit off-screen.
    await visitor.setViewportSize({ width: 390, height: 844 });
    await visitor.emulateMedia({ reducedMotion: "reduce" });
    const choice = visitor.getByRole("button", { name: `预览${titles[0]}`, exact: true });
    await choice.click();
    await choice.focus(); await choice.press("Enter");
    assert.equal(await visitor.locator("#project-exhibit .content-card").evaluate(element => element === document.activeElement), true);
    assert.equal(await visitor.locator("#project-exhibit h2").textContent(), titles[0]);
    const selectedCard = await visitor.locator("#project-exhibit .content-card").boundingBox();
    assert.ok(selectedCard.y >= 0 && selectedCard.y + selectedCard.height <= 844);
    await visitor.screenshot({ path: path.join(fixture.output, "catalogue-selection-mobile.png") });
    await visitor.setViewportSize({ width: 1280, height: 950 });
    await visitor.emulateMedia({ reducedMotion: "no-preference" });
    pass("long mobile catalogue selection reveals and focuses its card, including repeated keyboard selection");

    const publications = fixture.collections.external_projects.map(project => project.published);
    fixture.collections.external_projects.forEach(project => { project.published = false; });
    for (const layout of ["catalogue", "masonry", "groups"]) {
      await context.request.patch(layoutEndpoint, { headers, data: { layout } });
      await visitor.goto(`${fixture.url}/project`, { waitUntil: "networkidle" });
      await visitor.getByRole("heading", { name: "作品整理中" }).waitFor();
      assert.equal(await publicLayout(), layout);
      fixture.collections.external_projects[0].published = true;
      await visitor.reload({ waitUntil: "networkidle" });
      assert.equal(await visitor.locator("[data-project-layout] .content-card").count(), 1);
      assert.equal(await visitor.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      fixture.collections.external_projects[0].published = false;
    }
    fixture.collections.external_projects.forEach((project, index) => { project.published = publications[index]; });
    pass("catalogue, flat and grouped renderers support empty and single-project collections");

    fixture.unavailableCollections.add("site_settings");
    await visitor.goto(`${fixture.url}/project`, { waitUntil: "networkidle" });
    assert.equal(await publicLayout(), "grid");
    assert.equal(await visitor.locator("[data-sort-id]").count(), 24);
    fixture.unavailableCollections.delete("site_settings");
    await context.request.delete(`${fixture.url}/api/author/session`, { headers });
    await author.reload({ waitUntil: "networkidle" });
    assert.equal(await author.getByRole("dialog", { name: "展示布局", exact: true }).count(), 0);
    // Restored scroll may still offer 回到顶部, but never 展示布局 without a session.
    if (await tools.count()) {
      await tools.click();
      await author.getByRole("button", { name: "回到顶部", exact: true }).waitFor();
      assert.equal(await author.getByRole("button", { name: "展示布局", exact: true }).count(), 0, "No 展示布局 entry without a session.");
      await author.keyboard.press("Escape");
    }
    assert.equal((await context.request.patch(layoutEndpoint, { headers, data: { layout: "grid" } })).status(), 401);
    pass("settings outage keeps public projects readable; expired authors lose layout controls and write authority");
    assert.deepEqual(report.errors, []);
    report.passed = true;
  } catch (error) {
    report.failure = error.stack || String(error);
    if (author) await author.screenshot({ path: path.join(fixture.output, "failure-author.png"), fullPage: true }).catch(() => {});
    if (visitor) await visitor.screenshot({ path: path.join(fixture.output, "failure-visitor.png"), fullPage: true }).catch(() => {});
    throw error;
  } finally {
    await fs.writeFile(path.join(fixture.output, "report.json"), JSON.stringify(report, null, 2));
    if (browser) await browser.close();
    exhibit.closeAllConnections(); await new Promise(resolve => exhibit.close(resolve));
    await fixture.close();
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
