// With --fixture the save check writes only to the disposable CMS. A supplied URL stays read-only.
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const { webkit } = require(process.env.PLAYWRIGHT_MODULE || "playwright");

const output = path.resolve(__dirname, "../test-results/article-preview-scroll/browser");
const content = "# 文章预览滚动测试\n\n" + Array.from({ length: 28 }, (_, index) =>
  `## 第 ${index + 1} 节\n\n在分栏中对照文章源码与排版。\n\n- 检查内容完整可读\n- 检查上下滚动\n\n`,
).join("") + "## 文章结束\n\n预览底部已到达。";

async function main(fixture) {
  await fs.mkdir(output, { recursive: true });
  const report = { browser: "headless WebKit", status: "running", checks: [], errors: [] };
  const browser = await webkit.launch({
    headless: true,
    executablePath: process.env.WEBKIT_EXECUTABLE_PATH || undefined,
  });
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  page.on("pageerror", error => report.errors.push(error.message));
  try {
    // Wait for the local client bundle before editing server-rendered form fields.
    await page.goto(`${fixture?.url || process.env.ARTICLE_EDITOR_BASE_URL || "http://127.0.0.1:3000"}/write`, { waitUntil: "networkidle" });
    // The textarea remains mounted but is hidden from the accessibility tree in preview mode.
    const editor = page.locator("#article-content");
    const preview = page.getByRole("region", { name: "文章预览", exact: true });

    const title = page.locator("#article-title");
    const slug = page.locator("#article-slug");
    const imported = "```sh\n# example\n```\n\n# Camera **Notes**\n\n正文";
    const file = { name: "camera.MARKDOWN", mimeType: "text/plain", buffer: Buffer.from("\uFEFF" + imported.replaceAll("\n", "\r\n")) };
    await chooseImport(page, "选择 Markdown 文件", file);
    await preview.getByRole("heading", { name: "Camera Notes" }).waitFor();
    assert.equal(await title.inputValue(), "Camera Notes");
    assert.equal(await slug.inputValue(), "camera-notes");
    assert.equal(await editor.inputValue(), imported);
    await editor.focus();
    await editor.evaluate(element => element.setSelectionRange(element.value.length, element.value.length));
    await page.keyboard.insertText("随输入更新");
    await preview.getByText("正文随输入更新", { exact: true }).waitFor();
    await page.getByRole("button", { name: /^粗体/ }).click();
    await preview.locator("strong").filter({ hasText: "粗体文本" }).waitFor();
    report.checks.push({ name: "file-picker-title-and-live-preview", status: "passed" });

    const original = await editor.inputValue();
    for (const [name, buffer, error] of [
      ["image.txt", Buffer.from("正文"), "请选择 .md 或 .markdown 文件。"],
      ["empty.md", Buffer.from("\n "), "Markdown 文件没有正文，请选择其他文件。"],
      ["malformed.md", Buffer.from([0xff]), "Markdown 读取失败，请选择 UTF-8 编码的文本文件。"],
      ["large.md", Buffer.alloc(2 * 1024 * 1024 + 1), "Markdown 文件不能超过 2 MiB。"],
    ]) {
      await chooseImport(page, "选择 Markdown 文件", { name, mimeType: "text/plain", buffer });
      await page.getByText(error, { exact: true }).waitFor();
      assert.equal(await editor.inputValue(), original);
    }
    await chooseImport(page, "选择 Markdown 文件", file);
    const confirm = page.getByRole("dialog", { name: "替换当前正文？" });
    await confirm.getByRole("button", { name: "取消" }).click();
    assert.equal(await editor.inputValue(), original);
    await title.fill("手填标题");
    await slug.fill("custom-slug");
    await editor.evaluate(element => {
      const transfer = new DataTransfer();
      transfer.items.add(new File(["## 拖入的章节\n\n新的正文"], "dropped.md"));
      element.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: transfer }));
    });
    await confirm.getByRole("button", { name: "替换正文" }).click();
    await preview.getByRole("heading", { name: "拖入的章节" }).waitFor();
    assert.equal(await editor.inputValue(), "## 拖入的章节\n\n新的正文");
    assert.equal(await title.inputValue(), "手填标题");
    assert.equal(await slug.inputValue(), "custom-slug");
    report.checks.push({ name: "import-validation-cancel-and-local-drop", status: "passed" });

    await editor.fill("");
    await title.fill("");
    await chooseImport(page, "选择 Markdown 文件", {
      name: "拍摄手记.md", mimeType: "text/markdown",
      buffer: Buffer.from("## 雨后的街道\n\n傍晚的路面积着水，反射出招牌的颜色。\n\n- 固定白平衡\n- 保留灯光在水面的倒影"),
    });
    await preview.getByRole("heading", { name: "雨后的街道" }).waitFor();
    assert.equal(await title.inputValue(), "拍摄手记");
    assert.equal(await slug.inputValue(), "custom-slug");
    await page.getByRole("region", { name: "Markdown 正文", exact: true }).screenshot({
      path: path.join(output, "markdown-import.png"),
    });
    report.checks.push({ name: "filename-title-and-custom-slug", status: "passed" });

    await verifyWritingTools(page, editor, preview);
    report.checks.push({ name: "writing-tools-selection-and-rendering", status: "passed" });

    await editor.fill(content);
    await preview.getByRole("heading", { name: "文章预览滚动测试", exact: true }).waitFor();
    await editor.focus();
    await editor.evaluate(element => element.setSelectionRange(element.value.length, element.value.length));
    await preview.evaluate(element => { element.scrollTop = element.scrollHeight / 2; });
    await settleScroll(preview);
    await preview.evaluate(element => { element.scrollTop = element.scrollHeight; });
    await settleScroll(preview);
    await page.keyboard.insertText("\n\n## 补记\n\n长文末尾继续写作。");
    await preview.getByRole("heading", { name: "补记" }).waitFor();
    await settleScroll(editor);
    await assertScrollFollows(editor, preview);
    await editor.fill(content);
    report.checks.push({ name: "resume-typing-after-preview-scroll", status: "passed" });

    const scenarios = [
      { name: "desktop-split", width: 1280, height: 900, mode: "分栏" },
      { name: "desktop-preview", width: 1280, height: 900, mode: "预览" },
      { name: "desktop-short", width: 761, height: 480, mode: "预览" },
      { name: "tablet-split", width: 700, height: 900, mode: "分栏" },
      { name: "tablet-preview", width: 760, height: 650, mode: "预览" },
      { name: "mobile-preview", width: 390, height: 844, mode: "预览" },
      { name: "mobile-short", width: 390, height: 520, mode: "预览", reducedMotion: true },
    ];

    for (const scenario of scenarios) {
      await page.setViewportSize({ width: scenario.width, height: scenario.height });
      await page.emulateMedia({ reducedMotion: scenario.reducedMotion ? "reduce" : "no-preference" });
      await page.getByRole("button", { name: scenario.mode, exact: true }).click();
      if (scenario.mode === "分栏") {
        await editor.evaluate(element => {
          element.scrollIntoView({ behavior: "instant", block: "center" });
          element.scrollTop = 0;
        });
        await editor.hover();
        await page.mouse.wheel(0, 640);
        await page.waitForFunction(() => document.querySelector("#article-content").scrollTop > 0);
        await settleScroll(editor);
        await assertScrollFollows(editor, preview);
        const top = await editor.evaluate(element => element.scrollTop);
        await page.mouse.wheel(0, -240);
        await page.waitForFunction(top => document.querySelector("#article-content").scrollTop < top, top);
        await settleScroll(editor);
        await assertScrollFollows(editor, preview);
      }
      // Settle initial document positioning without its CSS smooth-scroll animation.
      // The assertions below use actual wheel/keyboard input inside the preview.
      await preview.evaluate(element => {
        element.focus({ preventScroll: true });
        element.scrollIntoView({ behavior: "instant", block: "center" });
        element.scrollTop = 0;
      });
      await preview.hover();
      const dimensions = await preview.evaluate(element => ({
        clientHeight: element.clientHeight,
        scrollHeight: element.scrollHeight,
        paneHeight: element.parentElement.clientHeight,
      }));
      assert.ok(dimensions.clientHeight > 0 && dimensions.clientHeight < dimensions.paneHeight,
        `${scenario.name}: preview fits below its pane label`);
      assert.ok(dimensions.scrollHeight > dimensions.clientHeight,
        `${scenario.name}: long Markdown must overflow the preview`);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
        `${scenario.name}: no horizontal page overflow`);

      const documentTop = await page.evaluate(() => scrollY);
      const editorTop = await editor.evaluate(element => element.scrollTop);
      await page.mouse.wheel(0, 420);
      await page.waitForFunction(() => document.querySelector('[aria-label="文章预览"]').scrollTop > 0);
      await settleScroll(preview);
      if (scenario.mode === "分栏") await assertScrollFollows(preview, editor);
      assert.equal(await page.evaluate(() => scrollY), documentTop, `${scenario.name}: wheel down stays inside preview`);
      const afterDown = await preview.evaluate(element => element.scrollTop);
      await page.mouse.wheel(0, -180);
      await page.waitForFunction(top => document.querySelector('[aria-label="文章预览"]').scrollTop < top, afterDown);
      await settleScroll(preview);
      if (scenario.mode === "分栏") await assertScrollFollows(preview, editor);
      assert.equal(await page.evaluate(() => scrollY), documentTop, `${scenario.name}: wheel up stays inside preview`);
      const afterUp = await preview.evaluate(element => element.scrollTop);
      await preview.press("PageDown");
      await page.waitForFunction(top => document.querySelector('[aria-label="文章预览"]').scrollTop > top, afterUp);
      await settleScroll(preview);
      assert.ok(await preview.evaluate(element => element === document.activeElement),
        `${scenario.name}: preview supports keyboard focus`);

      await page.mouse.wheel(0, 100_000);
      await page.waitForFunction(() => {
        const element = document.querySelector('[aria-label="文章预览"]');
        return Math.abs(element.scrollHeight - element.clientHeight - element.scrollTop) <= 1;
      });
      await settleScroll(preview);
      if (scenario.mode === "分栏") await assertScrollFollows(preview, editor);
      assert.ok(await preview.getByText("预览底部已到达。", { exact: true }).isVisible());
      await page.screenshot({ path: path.join(output, `${scenario.name}.png`) });
      await page.mouse.wheel(0, -100_000);
      await page.waitForFunction(() => document.querySelector('[aria-label="文章预览"]').scrollTop === 0);
      await settleScroll(preview);
      assert.equal(await page.evaluate(() => scrollY), documentTop, `${scenario.name}: document stays still`);
      if (scenario.mode === "分栏") await assertScrollFollows(preview, editor);
      else assert.equal(await editor.evaluate(element => element.scrollTop), editorTop,
        `${scenario.name}: preview-only scrolling leaves the hidden editor alone`);
      assert.equal(await editor.inputValue(), content, `${scenario.name}: mode changes preserve Markdown`);
      report.checks.push({ name: scenario.name, ...dimensions, wheelDown: afterDown, wheelUp: afterUp });
    }

    await page.getByRole("button", { name: "编辑", exact: true }).click();
    await editor.fill("# 短文\n\n只有一小段正文。");
    await page.getByRole("button", { name: "预览", exact: true }).click();
    await preview.getByRole("heading", { name: "短文", exact: true }).waitFor();
    assert.equal(await preview.evaluate(element => element.scrollHeight), await preview.evaluate(element => element.clientHeight));
    await page.getByRole("button", { name: "编辑", exact: true }).click();
    await editor.fill("");
    await page.getByRole("button", { name: "预览", exact: true }).click();
    await preview.getByText("预览区等待内容", { exact: true }).waitFor();
    await page.screenshot({ path: path.join(output, "mobile-empty.png") });
    report.checks.push({ name: "short-and-empty-preview", status: "passed" });

    await page.getByRole("button", { name: "编辑", exact: true }).click();
    const fraction = String.raw`V=\frac{L^{1/2.4}-L_B^{1/2.4}}{L_W^{1/2.4}-L_B^{1/2.4}}`;
    const matrix = String.raw`\begin{bmatrix}1 & 0 \\ 0 & 1\end{bmatrix}`;
    const coefficients = String.raw`y'=0.2126R'+0.7152G'+0.0722B',\qquad c_b=\frac{B'-y'}{2(1-0.0722)},\qquad c_r=\frac{R'-y'}{2(1-0.2126)}`;
    await editor.fill([
      "黑位为 $L_B$。", `$$ ${fraction} $$`, `$$\n${matrix}\n$$`, `$$ ${coefficients} $$`,
      "源码 `$x$`，价格 \\$5。", "```text\n$$ original $$\n```", String.raw`$\frac{1}{$`, "后续段落。",
    ].join("\n\n"));
    await page.getByRole("button", { name: "预览", exact: true }).click();
    await preview.locator("math msub").first().waitFor({ state: "attached" });
    const displayMath = preview.locator(".katex-display");
    assert.equal(await displayMath.count(), 3);
    assert.equal(await displayMath.first().locator("math mfrac").count(), 1);
    assert.equal(await preview.locator(".katex-display math mtable").count(), 1);
    assert.ok(await displayMath.last().evaluate(element => {
      element.scrollLeft = element.scrollWidth;
      return element.scrollLeft > 0;
    }), "a wide equation can scroll inside the mobile preview");
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    assert.equal(await preview.locator("p code").textContent(), "$x$");
    assert.equal(await preview.locator("pre code").textContent(), "$$ original $$\n");
    assert.ok(await preview.getByText("源码 $x$，价格 $5。").isVisible());
    assert.equal(await preview.locator(".katex-error").count(), 1);
    assert.ok(await preview.getByText("后续段落。").isVisible());
    report.checks.push({ name: "inline-and-display-math", status: "passed" });
    if (fixture) {
      await verifyInferenceReport(page, editor, preview, report);
      await verifyFolderImport(page, fixture, report);
      report.checks.push({ name: "folder-import-recovery-preview-and-draft-save-with-library-checks", status: "passed" });
      // Reverse direction in the same production fixture: the other original
      // now exists only through the draft article, under its original filename.
      const album = fixture.collections.albums[0];
      // Album management uses the author sign-in; the album page no longer asks for a token.
      await page.goto(`${fixture.url}/albums/${album.slug}`, { waitUntil: "networkidle" });
      await page.keyboard.press("Control+Alt+Shift+L");
      const signIn = page.getByRole("dialog", { name: "作者登录", exact: true });
      await signIn.getByLabel("上传令牌", { exact: true }).fill(fixture.token);
      await signIn.getByRole("button", { name: "登录", exact: true }).click();
      await signIn.waitFor({ state: "hidden" });
      await page.goto(`${fixture.url}/albums/${album.slug}?action=upload`, { waitUntil: "networkidle" });
      const uploader = page.locator(".album-photo-uploader");
      const albumGallery = uploader.getByRole("region", { name: "远程图库" });
      await albumGallery.getByRole("img").first().waitFor();
      const bytes = await fs.readFile(path.join(fixture.temp, "图文稿", "hdr", "图 1.png"));
      await uploader.locator('input[type="file"]').first().setInputFiles({ name: "from-story.png", mimeType: "image/png", buffer: bytes });
      await uploader.getByRole("status", { name: "from-story.png 的图库核对结果" }).filter({ hasText: "图库已有相同原图" }).waitFor();
      await albumGallery.getByRole("img", { name: "相同原图 1" }).waitFor();
      await uploader.locator(".album-pair-list").screenshot({ path: path.join(output, "album-image-check.png") });
      const [saved] = await Promise.all([
        page.waitForResponse(response => response.url().endsWith(`/api/albums/${album.id}/photos`) && response.request().method() === "POST"),
        uploader.getByRole("button", { name: "验证并上传", exact: true }).click(),
      ]);
      assert.equal(saved.status(), 201, await saved.text());
      assert.deepEqual((await saved.json()).imageUsage, { created: 0, reused: 1 });
      assert.equal(fixture.collections.files.length, 2);
      report.checks.push({ name: "album-confirms-renamed-draft-article-image-before-upload", status: "passed" });

      const large = await require("sharp")({ create: { width: 2048, height: 1370, channels: 3, background: "#567986" } })
        .png({ compressionLevel: 0 }).toBuffer();
      assert.ok(large.length >= 8 * 1024 ** 2);
      const story = new FormData();
      story.set("slug", "large-cover"); story.set("title", "Large cover");
      story.append("cover", new Blob([large], { type: "image/png" }), "large-cover.png");
      const seeded = await fetch(fixture.apiUrl + "/articles", { method: "POST", headers: { Authorization: `Bearer ${fixture.token}` }, body: story });
      assert.equal(seeded.status, 201, await seeded.text());
      const probes = [];
      page.on("request", req => {
        if (req.url().endsWith("/api/albums/image-check") && req.postDataJSON()?.size === large.length) probes.push(req.postDataJSON());
      });
      await uploader.locator('input[type="file"]').first().setInputFiles({ name: "large-renamed.png", mimeType: "image/png", buffer: large });
      await uploader.getByRole("status", { name: "large-renamed.png 的图库核对结果" }).filter({ hasText: "图库已有相同原图" }).waitFor();
      const metadata = { size: large.length, mimeType: "image/png" };
      assert.deepEqual(probes, [metadata, { ...metadata, preview: true, sha256: require("node:crypto").createHash("sha256").update(large).digest("hex") }]);
      assert.equal(fixture.collections.files.length, 3);
      report.checks.push({ name: "large-image-match-requires-a-full-browser-digest-after-the-size-probe", status: "passed" });
      await verifyRemoteGallery(page, fixture);
      report.checks.push({ name: "browse-authorized-thumbnails-before-selection-and-pin-an-off-page-original", status: "passed" });
    }
    assert.deepEqual(report.errors, []);
    report.status = "passed";
    console.log(`Passed ${report.checks.length} article editor browser scenarios (headless WebKit).`);
  } catch (error) {
    report.status = "failed";
    report.failure = error.message;
    await page.screenshot({ path: path.join(output, "failure.png"), fullPage: true });
    throw error;
  } finally {
    await fs.writeFile(path.join(output, "report.json"), JSON.stringify(report, null, 2));
    await browser.close();
  }
}

async function verifyInferenceReport(page, editor, preview, report) {
  const manuscript = name => fs.readFile(path.join(__dirname, "../apps/web/src/lib/__fixtures__/messy-articles", name + ".md"), "utf8");
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.getByRole("button", { name: "分栏", exact: true }).click();
  const body = await manuscript("coastal-translation");
  const code = "```js\n" + Array.from({ length: 45 }, (_, i) => "line " + i).join("\n") + "\n```";
  const source = body + "\n\n" + code;
  await editor.fill(source);
  const panel = preview.locator("[data-inference-report]");
  const toggle = panel.locator(":scope > summary");
  const section = label => panel.locator("details").filter({ has: page.locator("summary", { hasText: label }) });
  const capture = name => preview.screenshot({ path: path.join(output, "report-" + name + ".png") });
  await preview.locator("details[data-reading-fold=code]").waitFor();
  await toggle.scrollIntoViewIfNeeded();
  assert.equal(await panel.getAttribute("open"), null);
  await capture("collapsed");
  await toggle.focus();
  await toggle.press("Enter");
  await section("双语配对").locator("summary").click();
  await section("双语配对").getByRole("button").first().waitFor();
  await capture("bilingual");
  await toggle.press("Space");
  await page.waitForFunction(() => !document.querySelector("[data-inference-report]").open);
  await toggle.click();
  await section("内容折叠").locator("summary").click();
  const row = section("内容折叠").locator("li", { hasText: "长代码" });
  await row.getByRole("button", { name: /长代码/ }).click();
  assert.equal(await editor.evaluate(el => el.selectionStart), source.indexOf(code));
  assert.ok(await preview.locator("pre[data-report-highlight]").isVisible());
  await row.getByRole("button", { name: "保持原样", exact: true }).click();
  await preview.locator("details[data-reading-fold=code]").waitFor({ state: "detached" });
  assert.equal(await editor.inputValue(), source.replace(code, "<!-- keep -->\n" + code));
  await section("已保持原样").locator("summary").click();
  await section("已保持原样").getByRole("button", { name: "取消保持原样" }).click();
  await preview.locator("details[data-reading-fold=code]").waitFor();
  assert.equal(await editor.inputValue(), source);
  await page.setViewportSize({ width: 820, height: 780 });
  await toggle.scrollIntoViewIfNeeded();
  await page.getByRole("region", { name: "Markdown 正文", exact: true }).screenshot({ path: path.join(output, "report-narrow-split.png") });
  await page.getByRole("button", { name: "预览", exact: true }).click();
  await editor.evaluate(el => el.setSelectionRange(0, 0));
  if (!await section("内容折叠").evaluate(el => el.open)) await section("内容折叠").locator("summary").click();
  await row.getByRole("button", { name: /长代码/ }).click();
  await page.waitForFunction(() => document.activeElement?.matches("pre[data-report-highlight]"));
  assert.equal(await editor.evaluate(el => el.selectionStart), 0);
  await row.getByRole("button", { name: "保持原样", exact: true }).click();
  await preview.locator("details[data-reading-fold=code]").waitFor({ state: "detached" });
  assert.equal(await editor.inputValue(), source.replace(code, "<!-- keep -->\n" + code));
  await page.getByRole("button", { name: "分栏", exact: true }).click();
  await editor.focus();
  await editor.press(process.platform === "darwin" ? "Meta+z" : "Control+z");
  await preview.locator("details[data-reading-fold=code]").waitFor();
  assert.equal(await editor.inputValue(), source, "preview-only override participates in textarea undo");
  const raw = page.getByRole("checkbox", { name: "原样显示" });
  await raw.check();
  await panel.getByText(/原样显示中，折叠、修正和语言模式均已关闭/).first().waitFor();
  assert.equal(await preview.locator("details[data-reading-fold=code]").count(), 0);
  assert.ok(await section("目录与标题").isVisible());
  await raw.uncheck();
  await editor.fill(await manuscript("html-heavy"));
  await section("已移除的 HTML").locator("summary").click();
  await section("已移除的 HTML").getByRole("button", { name: /iframe/ }).waitFor();
  await toggle.scrollIntoViewIfNeeded();
  await capture("html-heavy");
  await section("已移除的 HTML").getByRole("button", { name: /iframe/ }).click();
  assert.ok(await preview.locator("[data-removed-html=iframe][data-report-highlight]").isVisible());
  await toggle.click();
  report.checks.push({ name: "inference-report-disclosure-jumps-override-undo-and-as-is", status: "passed" });
}

async function verifyRemoteGallery(page, fixture) {
  const original = fixture.collections.files.find(file => file.filename_download === "album-original.png");
  const bytes = await fs.readFile(path.join(fixture.temp, "图文稿", "sdr", "图 1.png"));
  const form = new FormData();
  const photos = [];
  for (let index = 0; index < 8; index++) {
    const key = `gallery-fixture-${index}`;
    photos.push({ key, published: false });
    const png = await require("sharp")({ create: { width: 100 + index * 8, height: 100, channels: 3,
      background: { r: 60 + index * 18, g: 110, b: 150 - index * 13 } } }).png().toBuffer();
    form.append("sdrFiles", new Blob([png], { type: "image/png" }), key + ".png");
  }
  form.set("manifest", JSON.stringify({ photos }));
  const seed = await fetch(fixture.apiUrl + `/albums/${fixture.collections.albums[0].id}/photos`, {
    method: "POST", headers: { Authorization: `Bearer ${fixture.token}` }, body: form
  });
  assert.equal(seed.status, 201, await seed.text());
  // The preceding album scenario signs in. This scenario starts as an anonymous
  // reader and then checks each authorization path against the same fixture media.
  await page.context().clearCookies();
  await page.goto(fixture.url + "/write", { waitUntil: "networkidle" });
  const gallery = page.getByRole("region", { name: "远程图库" });
  assert.equal(await gallery.count(), 0);
  const token = page.locator("#article-token");
  const navigate = async (cursor, action) => {
    const [response] = await Promise.all([page.waitForResponse(r => {
      const url = new URL(r.url());
      return url.pathname === "/api/articles/image-library" && url.searchParams.get("cursor") === cursor;
    }), action()]);
    assert.equal(response.status(), 200);
    const data = await response.json();
    await gallery.getByRole("list", { name: "可浏览的远程图片" }).getByRole("img").first().waitFor();
    return data;
  };
  const first = await navigate(null, () => token.fill(fixture.token));
  assert.equal(first.ids.length, 8);
  assert.ok(first.nextCursor);
  assert.ok(!first.ids.includes(original.id));
  await page.getByRole("link", { name: "浏览远程图库", exact: true }).click();
  assert.ok(await gallery.evaluate(element => element === document.activeElement));
  const nextPage = () => gallery.getByRole("button", { name: "下一页远程图片" }).click();
  const second = await navigate(first.nextCursor, nextPage);
  assert.ok(second.ids.includes(original.id));
  assert.ok(second.ids.every(id => !first.ids.includes(id)));
  assert.deepEqual(await navigate(null, () => gallery.getByRole("button", { name: "上一页远程图片" }).click()), first);

  const remoteBytes = page.waitForResponse(r => r.url().endsWith(`/api/assets/${original.id}?key=album-thumb-sm`) && r.status() === 200);
  await chooseCover("renamed-selection.png");
  const match = gallery.getByRole("img", { name: "相同原图 1" });
  await match.scrollIntoViewIfNeeded();
  assert.match((await remoteBytes).headers()["content-type"], /image\/webp/);
  await page.waitForFunction(() => {
    const image = document.querySelector("li[data-matched] img");
    return image?.complete && image.currentSrc.startsWith("blob:") && image.naturalWidth === 180;
  });
  assert.equal(await gallery.getByRole("img").first().getAttribute("alt"), "相同原图 1");
  assert.doesNotMatch(await gallery.innerText(), /\.png|\.webp|MiB|SHA-256/i);
  await gallery.screenshot({ path: path.join(output, "remote-gallery-desktop.png") });
  await page.setViewportSize({ width: 390, height: 844 });
  await gallery.screenshot({ path: path.join(output, "remote-gallery-mobile.png") });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await navigate(first.nextCursor, nextPage);
  assert.equal(await gallery.getByRole("img").count(), second.ids.length, "a pinned match also on the page appears only once");
  await fixture.restartApi({ ARTICLE_API_TOKEN: "changed-gallery-fixture-token" });
  await gallery.getByRole("button", { name: "上一页远程图片" }).click();
  await gallery.getByText("请检查登录状态或令牌").waitFor();
  assert.equal(await gallery.locator("img").count(), 0, "a rejected manual credential releases even mounted pinned previews");
  await fixture.restartApi({ ARTICLE_API_TOKEN: "" });
  await gallery.getByRole("button", { name: "重试", exact: true }).click();
  await match.waitFor();
  await page.getByRole("button", { name: "移除", exact: true }).click();
  await match.waitFor({ state: "detached" });
  await chooseCover("existing-cover.png");
  await page.locator("#article-title").fill("Gallery draft");
  await page.locator("#article-slug").fill("gallery-text-update");
  const save = async name => {
    const [response] = await Promise.all([page.waitForResponse(r => r.url().endsWith("/api/articles") && r.request().method() === "POST"),
      page.getByRole("button", { name }).click()]);
    assert.ok(response.ok(), await response.text());
  };
  await Promise.all([page.waitForResponse(r => r.url().endsWith("/api/articles/image-library")), save(/^保存草稿/)]);
  await navigate(first.nextCursor, nextPage);
  await page.locator("#article-title").fill("Text edit only");
  await save(/^更新草稿/);
  await page.waitForLoadState("networkidle");
  assert.ok(await gallery.getByRole("button", { name: "上一页远程图片" }).isEnabled(), "a text-only save preserves the current gallery page");
  await token.fill("invalid-fixture-token");
  await gallery.getByText("请检查登录状态或令牌").waitFor();
  assert.equal(await gallery.getByRole("img").count(), 0);
  await token.fill("");
  await gallery.waitFor({ state: "detached" });
  const login = await page.request.post(fixture.url + "/api/author/session", {
    headers: { Origin: fixture.url }, data: { token: fixture.token },
  });
  assert.equal(login.status(), 200);
  const [sessionPage] = await Promise.all([page.waitForResponse(r => r.url().endsWith("/api/articles/image-library")),
    page.reload({ waitUntil: "networkidle" })]);
  assert.equal(sessionPage.status(), 200);
  assert.ok(sessionPage.request().headers()["x-author-csrf"]);
  await gallery.getByRole("img").first().waitFor();

  async function chooseCover(name) {
    const [picker] = await Promise.all([page.waitForEvent("filechooser"), page.getByRole("button", { name: /选择或拖入封面/ }).click()]);
    await picker.setFiles({ name, mimeType: "image/png", buffer: bytes });
  }
}

async function chooseImport(page, label, files) {
  await page.getByRole("button", { name: "导入文件", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "导入文件", exact: true });
  const [chooser] = await Promise.all([
    page.waitForEvent("filechooser"),
    dialog.getByRole("button", { name: label, exact: true }).click(),
  ]);
  await chooser.setFiles(files);
  await dialog.waitFor({ state: "hidden" });
}

async function verifyWritingTools(page, editor, preview) {
  async function format(label, source, start, end) {
    await editor.fill(source);
    await editor.evaluate((element, range) => element.setSelectionRange(...range), [start, end]);
    await page.getByRole("button", { name: label, exact: true }).click();
  }

  for (const [label, source, end, markdown, selector, rendered] of [
    ["三级标题", "", 0, "### 标题", "h3", "标题"],
    ["删除线", "删除此字", 2, "~~删除~~此字", "del", "删除"],
    ["任务列表", "剪辑", 2, "- [ ] 剪辑", "li input[type=checkbox]", ""],
    ["代码块", "```\n示例\n```", 10, "````\n```\n示例\n```\n````", "pre > code", "```\n示例\n```"],
  ]) {
    await format(label, source, 0, end);
    await preview.locator(selector).waitFor();
    assert.equal(await editor.inputValue(), markdown);
    assert.equal((await preview.locator(selector).textContent()).trim(), rendered);
    if (label === "三级标题") {
      await page.keyboard.insertText("剪辑笔记");
      await preview.getByRole("heading", { name: "剪辑笔记", level: 3 }).waitFor();
    }
  }

  const selectedLines = "拍摄\n \t\n剪辑\n";
  for (const [label, markdown, list] of [
    ["有序列表", "1. 拍摄\n \t\n2. 剪辑", "ol"],
    ["任务列表", "- [ ] 拍摄\n \t\n- [ ] 剪辑", "ul"],
    ["无序列表", "- 拍摄\n \t\n- 剪辑", "ul"],
  ]) {
    await format(label, selectedLines + "结束", 0, selectedLines.length);
    assert.equal(await editor.inputValue(), markdown + "\n\n结束");
    await preview.locator(`article > ${list} + p`).filter({ hasText: /^结束$/ }).waitFor();
    assert.deepEqual((await preview.locator(`${list} > li`).allTextContents()).map(text => text.trim()), ["拍摄", "剪辑"]);
  }

  await format("三级标题", "拍摄\n\n剪辑", 0, 6);
  assert.equal(await editor.inputValue(), "### 拍摄\n\n### 剪辑");
  await preview.getByRole("heading", { name: "剪辑", level: 3 }).waitFor();

  await format("有序列表", "拍摄\n\n结束", 0, 2);
  assert.equal(await editor.inputValue(), "1. 拍摄\n\n结束");
  await format("有序列表", "拍摄\n2. 剪辑", 0, 2);
  assert.equal(await editor.inputValue(), "1. 拍摄\n2. 剪辑");

  await format("删除线", "keep old text next", 4, 14);
  assert.equal(await editor.inputValue(), "keep ~~old text~~ next");
  await preview.locator("del").filter({ hasText: /^old text$/ }).waitFor();
  assert.equal(await editor.evaluate(el => el.value.slice(el.selectionStart, el.selectionEnd)), "old text");
  await format("删除线", "keep  next", 4, 6);
  assert.equal(await editor.inputValue(), "keep  next");

  await editor.fill("ab");
  await editor.evaluate(el => el.setSelectionRange(1, 1));
  await editor.press("Tab");
  assert.equal(await editor.inputValue(), "a  b");
}

async function verifyAttachmentNavigation(page, editor, preview, report) {
  const original = await editor.inputValue();
  const [day, dusk, repeat] = original.split("\n\n").filter(block => block.startsWith("!["));
  const duskAngled = dusk.replace(/article-image:\/\/[\w.-]+/, "<$&>");
  const example = ["> ```md", "> " + day.replace("日光", "示例日光"), "> " + dusk.replace("暮色", "示例暮色"), "> ```"].join("\n");
  // The two originals share a filename. The first also has a second reference with different alt text.
  const notes = "在不同光线下记录阴影和高光，比较曝光与色温。".repeat(180);
  const manuscript = ["# 拍摄记录", example, notes, "## 日光", day, notes, "## 暮色", duskAngled, notes, repeat, notes].join("\n\n");
  const tray = page.getByRole("region", { name: "正文图片", exact: true });
  await editor.fill(manuscript);
  await preview.getByRole("heading", { name: "暮色" }).waitFor();

  for (const sample of [
    { mode: "分栏", width: 1280, height: 800, reference: day, alt: "日光" },
    { mode: "编辑", width: 375, height: 760, reference: duskAngled, alt: "暮色" },
    { mode: "预览", width: 375, height: 760, reference: day, alt: "日光" },
  ]) {
    await page.setViewportSize({ width: sample.width, height: sample.height });
    const mode = page.getByRole("button", { name: sample.mode, exact: true });
    await mode.click();
    // Leave the first row near the viewport bottom, where the floating save bar used to cover it.
    await tray.evaluate(el => window.scrollBy({ top: el.getBoundingClientRect().top - innerHeight + 110, behavior: "instant" }));
    assert.ok(await tray.evaluate(el => document.querySelector("form footer").getBoundingClientRect().top >= el.getBoundingClientRect().bottom),
      "Save and publish sit below the attachments");
    if (sample.mode === "分栏") {
      assert.ok(await editor.evaluate(el => document.querySelector('[aria-label="Markdown 格式工具"]').getBoundingClientRect().bottom <= el.getBoundingClientRect().top),
        "Formatting controls scroll above the manuscript");
      await tray.evaluate(el => el.scrollIntoView({ block: "end", behavior: "instant" }));
      await page.screenshot({ path: path.join(output, "attachment-tray-desktop.png") });
    }
    const jump = tray.getByRole("button", { name: `定位正文中的图片「${sample.alt}」`, exact: true });
    if (sample.mode === "分栏") await jump.click();
    else await jump.press("Enter");
    await settleScroll(sample.mode === "预览" ? preview : editor);
    assert.equal(await mode.getAttribute("aria-pressed"), "true");
    assert.equal(await editor.inputValue(), manuscript);
    if (sample.mode !== "编辑") {
      const target = preview.getByRole("img", { name: sample.alt, exact: true });
      assert.ok(await target.evaluate(img => {
        const box = img.getBoundingClientRect();
        return document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2) === img;
      }), "The intended occurrence is onscreen and unobstructed");
      if (sample.mode === "预览") assert.ok(await target.evaluate(img => img === document.activeElement));
    }
    if (sample.mode !== "预览") {
      assert.deepEqual(await editor.evaluate(el => [el === document.activeElement, el.selectionStart, el.value.slice(el.selectionStart, el.selectionEnd)]),
        [true, manuscript.indexOf(sample.reference), sample.reference]);
      const top = await editor.evaluate(el => el.scrollTop);
      assert.ok(top > 0, "The editor scrolled beyond the wrapped lead paragraph");
      await page.screenshot({ path: path.join(output, sample.mode === "分栏" ? "image-jump-split.png" : "image-jump-mobile.png") });
      await page.keyboard.press("Shift+Tab");
      assert.equal(await editor.inputValue(), manuscript, "Leaving the selected reference keeps its source intact");
      assert.ok(await editor.evaluate(el => document.activeElement !== el), "Shift+Tab moves focus out of the source");
      // Moving the caret to the selected start should not need to scroll the line into view.
      await editor.press("ArrowLeft");
      await settleScroll(editor);
      assert.ok(Math.abs(await editor.evaluate(el => el.scrollTop) - top) < 2);
    }
    if (sample.mode === "分栏") {
      await preview.evaluate(el => { el.scrollTop += 120; });
      await settleScroll(preview);
      await assertScrollFollows(preview, editor);
    }
    report.checks.push({ name: `attachment-jump-${sample.mode}`, status: "passed" });
  }

  await page.setViewportSize({ width: 1280, height: 900 });
  await page.getByRole("button", { name: "分栏", exact: true }).click();
  await editor.fill(manuscript.replace(duskAngled, ""));
  await tray.getByRole("button", { name: "插入", exact: true }).waitFor();
  assert.ok(await tray.getByRole("button", { name: "定位正文中的图片「暮色」" }).isDisabled());
  assert.ok(await tray.getByRole("button", { name: "插入", exact: true }).isEnabled());
  const footnote = "脚注草稿。\n\n[^aside]: " + duskAngled;
  await editor.fill(footnote);
  await preview.getByText("脚注草稿。", { exact: true }).waitFor();
  await page.getByRole("button", { name: "预览", exact: true }).click();
  assert.equal(await preview.getByRole("img").count(), 0);
  await tray.getByRole("button", { name: "定位正文中的图片「暮色」" }).press("Enter");
  await editor.waitFor({ state: "visible" });
  assert.equal(await page.getByRole("button", { name: "编辑", exact: true }).getAttribute("aria-pressed"), "true");
  assert.deepEqual(await editor.evaluate(el => [document.activeElement === el, el.value.slice(el.selectionStart, el.selectionEnd)]), [true, duskAngled]);
  report.checks.push({ name: "unreferenced-footnote-jump-selects-source", status: "passed" });

  // The source-only view updates attachment membership in a worker while the preview is unmounted.
  const longDraft = (notes + "\n\n").repeat(32) + example;
  await editor.fill(longDraft + "\n\n" + day);
  const dayRow = tray.locator("article").filter({ has: page.getByRole("button", { name: "定位正文中的图片「日光」" }) });
  const duskRow = tray.locator("article").filter({ has: page.getByRole("button", { name: "定位正文中的图片「暮色」" }) });
  await dayRow.getByText("正文已引用", { exact: true }).waitFor();
  await duskRow.getByText("未引用", { exact: true }).waitFor();
  assert.ok(page.workers().length > 0, "The source view created its attachment index worker");
  assert.equal(await preview.locator("article").count(), 0);
  await editor.fill(longDraft + "\n\n" + duskAngled);
  await duskRow.getByText("正文已引用", { exact: true }).waitFor();
  await dayRow.getByText("未引用", { exact: true }).waitFor();
  report.checks.push({ name: "long-source-worker-refresh", bytes: Buffer.byteLength(longDraft), status: "passed" });

  await page.getByRole("button", { name: "分栏", exact: true }).click();
  // The thumbnail and its link use one definition. Upload should replace only its URL.
  const dayUrl = day.match(/article-image:\/\/[\w.-]+/)[0];
  await editor.fill([original.replace(dusk, duskAngled).replace(repeat, "[![对照][day-photo]][day-photo]"),
    `[day-photo]: <${dayUrl}>`, example].join("\n\n"));
  const originalLink = preview.locator('a:has(img[alt="对照"])');
  await originalLink.waitFor();
  assert.equal(await originalLink.getAttribute("href"), await originalLink.locator("img").getAttribute("src"));
  return example;
}

async function verifyFolderImport(page, fixture, report) {
  const sharp = require("sharp");
  const root = path.join(fixture.temp, "图文稿");
  for (const dir of ["notes", "sdr", "hdr"]) await fs.mkdir(path.join(root, dir), { recursive: true });
  for (const [dir, width, background] of [["sdr", 180, "#5b8c9e"], ["hdr", 240, "#be7e50"]]) {
    await sharp({ create: { width, height: 80, channels: 3, background } }).png().toFile(path.join(root, dir, "图 1.png"));
  }
  await fs.copyFile(path.join(root, "sdr", "图 1.png"), path.join(root, "unused.png"));
  const doc = path.join(root, "notes", "色彩笔记.md");
  const original = [
    "# 色彩笔记", '![日光](<../sdr/图 1.png> "原图")', "![暮色][hdr]", "![对照](../sdr/图%201.png)",
    '[hdr]: <../hdr/图 1.png>', "`![示例](example.png)`", '> 引用里的控件 <button>不显示',
    '<img width="180" src="../sdr/图%201.png" alt="HTML 配图">',
    '<button><img src="../unused.png"></button>',
  ].join("\n\n");
  await fs.writeFile(doc, original);
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.getByRole("button", { name: "分栏", exact: true }).click();
  const editor = page.locator("#article-content");
  await editor.fill("保留到确认替换");
  async function chooseFolder(button) {
    const [chooser] = await Promise.all([page.waitForEvent("filechooser"), button.click()]);
    await chooser.setFiles(root);
  }
  await chooseImport(page, "选择文件夹", root);
  const confirm = page.getByRole("dialog", { name: "替换当前正文？" });
  await confirm.getByRole("button", { name: "取消" }).click();
  assert.equal(await editor.inputValue(), "保留到确认替换");
  assert.equal(await page.getByText("正文已引用", { exact: true }).count(), 0);
  await chooseImport(page, "选择 Markdown 文件", doc);
  const missing = page.getByRole("dialog", { name: "未找到引用的本地图片" });
  await missing.getByText("../hdr/图 1.png", { exact: true }).waitFor();
  await chooseFolder(missing.getByRole("button", { name: "选择文章和图片所在文件夹" }));
  await confirm.getByRole("button", { name: "替换正文" }).click();
  const preview = page.getByRole("region", { name: "文章预览", exact: true });
  const images = preview.getByRole("img");
  await images.nth(3).waitFor();
  assert.deepEqual(await images.evaluateAll(async imgs => Promise.all(imgs.map(async img => {
    await img.decode();
    return [img.alt, img.naturalWidth, img.src.startsWith("blob:")];
  }))), [["日光", 180, true], ["暮色", 240, true], ["对照", 180, true], ["HTML 配图", 180, true]]);
  assert.equal(await page.getByText("正文已引用", { exact: true }).count(), 2);
  assert.equal(await images.first().getAttribute("title"), "原图");
  assert.equal(fixture.collections.files.length, 0);
  await page.getByRole("region", { name: "Markdown 正文", exact: true }).screenshot({ path: path.join(output, "local-image-preview.png") });
  const literalExample = await verifyAttachmentNavigation(page, editor, preview, report);

  await page.locator("#article-slug").fill("folder-photo-test");
  // One of the two selected originals already belongs to an album under a different name.
  const firstBytes = await fs.readFile(path.join(root, "sdr", "图 1.png"));
  const albumForm = new FormData();
  albumForm.set("manifest", JSON.stringify({ photos: [{ key: "album-original", published: false }] }));
  albumForm.append("sdrFiles", new Blob([firstBytes], { type: "image/png" }), "album-original.png");
  const seeded = await fetch(fixture.apiUrl + `/albums/${fixture.collections.albums[0].id}/photos`, {
    method: "POST", headers: { Authorization: `Bearer ${fixture.token}` }, body: albumForm
  });
  assert.equal(seeded.status, 201, await seeded.text());
  const tray = page.getByRole("region", { name: "正文图片", exact: true });
  assert.equal(await tray.getByText("登录或填写令牌后可核对图库").count(), 2);
  const firstHash = require("node:crypto").createHash("sha256").update(firstBytes).digest("hex");
  let interruptCheck = true;
  await page.route("**/api/articles/image-check", route => {
    const body = route.request().postDataJSON();
    assert.deepEqual(Object.keys(body).sort(), ["mimeType", "preview", "sha256", "size"]);
    if (body.sha256 === firstHash && interruptCheck) {
      interruptCheck = false;
      return route.fulfill({ status: 503, body: "temporarily unavailable" });
    }
    return route.continue();
  });
  await page.locator("#article-token").fill(fixture.token);
  await tray.getByText("暂未确认，提交时会再核对").waitFor();
  await tray.getByText("图库暂无相同原图").waitFor();
  assert.equal(await page.getByRole("button", { name: /^保存草稿/ }).isEnabled(), true);
  await tray.getByRole("button", { name: "重新核对" }).focus();
  await page.keyboard.press("Enter");
  await tray.getByText("图库已有相同原图").waitFor();
  assert.equal(fixture.collections.files.length, 1, "preflight creates no CMS files");
  await page.setViewportSize({ width: 390, height: 844 });
  await tray.screenshot({ path: path.join(output, "image-check-mobile.png") });
  await page.setViewportSize({ width: 1280, height: 900 });
  await tray.screenshot({ path: path.join(output, "image-check-desktop.png") });
  // The narrow editor switches split view to write mode.
  await page.getByRole("button", { name: "分栏", exact: true }).click();
  const [coverPicker] = await Promise.all([
    page.waitForEvent("filechooser"), page.getByRole("button", { name: /选择或拖入封面/ }).click(),
  ]);
  await coverPicker.setFiles({ name: "renamed-cover.png", mimeType: "image/png", buffer: firstBytes });
  await page.getByRole("status", { name: "renamed-cover.png 的图库核对结果" }).filter({ hasText: "图库已有相同原图" }).waitFor();
  const [response] = await Promise.all([
    page.waitForResponse(res => res.url().endsWith("/api/articles") && res.request().method() === "POST"),
    page.getByRole("button", { name: /^保存草稿/ }).click(),
  ]);
  assert.ok(response.ok(), `Save returned ${response.status()}: ${await response.text()}`);
  assert.deepEqual((await response.json()).imageUsage, { created: 1, reused: 2 });
  await page.getByText(/新增 1 份原图，复用 2 次/).first().waitFor();
  const post = fixture.collections.posts.find(row => row.slug === "folder-photo-test");
  assert.equal(post.published, false);
  assert.equal(fixture.collections.files.length, 2);
  const persisted = Array.from(post.content.matchAll(/\/api\/assets\/([\w-]+)/g), match => match[1]);
  assert.equal(persisted.length, 4);
  assert.equal(persisted[0], persisted[2]);
  assert.equal(persisted[0], persisted[3]);
  assert.ok(post.content.includes(`<img width="180" src="/api/assets/${persisted[0]}" alt="HTML 配图">`));
  assert.ok(post.content.includes('<button><img src="../unused.png"></button>'), "discarded HTML never creates an attachment");
  assert.notEqual(persisted[0], persisted[1]);
  assert.ok(post.content.includes("原图") && post.content.includes("`![示例](example.png)`"));
  assert.ok(post.content.replace(/\r\n/g, "\n").includes(literalExample), "Saving keeps attachment examples literal");
  assert.ok(post.content.includes("[![对照][day-photo]][day-photo]"));
  assert.ok(post.content.includes(`[day-photo]: </api/assets/${persisted[0]}>`));
  assert.equal(await preview.locator('a:has(img[alt="对照"])').getAttribute("href"), "/api/assets/" + persisted[0]);
  await page.getByText("内容已保存", { exact: true }).waitFor();
  // Multipart text fields travel with CRLF; textarea.value exposes LF.
  assert.equal(await editor.inputValue(), post.content.replace(/\r\n/g, "\n"));
  await page.waitForFunction(() => {
    const imgs = document.querySelectorAll('[aria-label="文章预览"] img');
    return imgs.length === 4 && [...imgs].every(img => img.complete && img.naturalWidth > 0);
  });
  const exampleDraft = new FormData();
  exampleDraft.set("title", "附件代码示例");
  exampleDraft.set("slug", "quoted-sample");
  exampleDraft.set("published", "false");
  exampleDraft.set("content", literalExample);
  const save = () => fetch(fixture.apiUrl + "/articles", {
    method: "POST", headers: { Authorization: `Bearer ${fixture.token}` }, body: exampleDraft,
  });
  const saved = await save();
  assert.equal(saved.status, 201, await saved.text());
  assert.equal(fixture.collections.posts.find(item => item.slug === "quoted-sample").content.replace(/\r\n/g, "\n"), literalExample);
  exampleDraft.set("slug", "standalone-image-link");
  exampleDraft.set("content", "[原图][only]\n\n[only]: article-image://one");
  assert.equal((await save()).status, 400, "A standalone link cannot claim an attachment");
  exampleDraft.set("content", "![missing](article-image://unknown)");
  assert.equal((await save()).status, 400, "An actual image still needs a manifest entry");
  exampleDraft.set("content", literalExample);
  exampleDraft.append("inlineImages", new Blob([firstBytes], { type: "image/png" }), "unused.png");
  exampleDraft.set("inlineImageManifest", JSON.stringify([{ key: "unused", name: "unused.png" }]));
  assert.equal((await save()).status, 400, "A code example cannot authorize an unused attachment");
  report.checks.push({ name: "shared-original-and-quoted-only-draft-round-trip", status: "passed" });
}

async function assertScrollFollows(source, target) {
  const progress = await source.evaluate(element => element.scrollTop / (element.scrollHeight - element.clientHeight));
  const error = await target.evaluate((element, progress) =>
    Math.abs(element.scrollTop - progress * (element.scrollHeight - element.clientHeight)), progress);
  assert.ok(error <= 1, `Split panes follow each other within one pixel (difference ${error})`);
}

async function settleScroll(preview) {
  // Native keyboard/wheel scrolling can keep animating after the first scroll event.
  await preview.evaluate(element => new Promise(resolve => {
    let previous = element.scrollTop;
    let stableFrames = 0;
    function check() {
      stableFrames = element.scrollTop === previous ? stableFrames + 1 : 0;
      previous = element.scrollTop;
      if (stableFrames >= 6) resolve();
      else requestAnimationFrame(check);
    }
    requestAnimationFrame(check);
  }));
}

async function run() {
  if (!process.argv.includes("--fixture")) return main();
  const { startFixture } = require("./helpers/create-menu-fixture.cjs");
  const fixture = await startFixture({ name: "article-local-images", cmsPort: 18355, apiPort: 18360, webPort: 13366, production: true });
  try { await main(fixture); } finally { await fixture.close(); }
}

run().catch(error => { console.error(error); process.exitCode = 1; });
