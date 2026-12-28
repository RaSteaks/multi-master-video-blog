const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const esbuild = require("esbuild");
const { webkit } = require(process.env.PLAYWRIGHT_MODULE || "playwright");

const root = path.resolve(__dirname, "..");
const web = path.join(root, "apps/web");
const output = path.join(root, "test-results/article-layout");
const build = path.join(output, "build");
const sources = {
  long: [
    "沿着海岸记录清晨到黄昏的光线变化。",
    "![潮线与堤岸](/api/assets/shore)",
    ...Array.from({ length: 12 }, (_, index) => [
      "## 观察记录 " + (index + 1),
      "风停后，堤岸上的水痕露出一道新的边线。我们回到同一机位，让石阶和远处的灯塔留在画面里。".repeat(5),
      "### 回看素材",
      "比较相邻画面的潮位，记下亮部仍能辨认的纹理。",
    ].join("\n\n")),
    "| 机位 | 时段 | 观察记录 |\n|---|---|---|\n| 灯塔 | 黄昏 | 水线退到石阶下方 |",
  ].join("\n\n"),
  bilingual: fs.readFileSync(path.join(web, "src/lib/__fixtures__/messy-articles/coastal-translation.md"), "utf8"),
};
const report = { browser: "headless WebKit", checks: [], errors: [] };
let browser;

// Use the production renderer, CSS and reader components with a deterministic
// local substitute for the CMS asset response. Only the preview URL resolver is stubbed.
const view = `
import { ArticleToc } from "./src/components/ArticleToc";
import { ArticleSidenotes } from "./src/components/ArticleSidenotes";
import { MarkdownTable } from "./src/components/MarkdownTable";
import { markdownImageComponent } from "./src/components/MarkdownImage";
import { CodeBlock } from "./src/components/CodeBlock";
import { renderArticleMarkdown } from "./src/components/MarkdownContent";
function Page({source}) {
  const sizes = new Map(Array.from(source.matchAll(/\\/api\\/assets\\/([a-zA-Z0-9-]+)/g), ([,id]) => [id, {width:1200, height:800}]));
  const {body, items, hasFootnotes} = renderArticleMarkdown({children:source, components:{
    img:markdownImageComponent(sizes), table:MarkdownTable, pre:({node,...props}) => <CodeBlock {...props}/>
  }}, false, sizes);
  return <><header className="site-header"><span className="brand">影像手记</span></header>
    <main className="shell post-reading article-shell article-shell-with-toc"><div className="article-content-grid">
      <aside className="article-toc" data-collapsible="true"><ArticleToc label="目录" items={items} collapsible/></aside>
      <div className="content-glass"><header className="page-header article-header"><h1>{source.startsWith("#") ? "海边的观察手记" : "沿着海岸的一天"}</h1></header>
      <article className="markdown-body" data-has-footnotes={hasFootnotes || undefined}>{body}{hasFootnotes && <ArticleSidenotes/>}</article>
      </div></div></main></>;
}`;
async function bundle(platform, entry, name) {
  await esbuild.build({
    stdin: { contents: view + entry, resolveDir: web, loader: "tsx" },
    jsx: "automatic", bundle: true, platform, format: platform === "node" ? "cjs" : "iife",
    outfile: path.join(build, name), tsconfig: path.join(web, "tsconfig.json"),
    define: { "process.env.NODE_ENV": '"production"' },
    loader: { ".woff": "file", ".woff2": "file", ".ttf": "file" },
    plugins: [{ name: "local-assets", setup(api) {
      api.onResolve({ filter: /^@\/lib\/directus$/ }, () => ({ path: "asset", namespace: "fixture" }));
      api.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({ contents: "export const previewAssetUrl = src => src" }));
    } }],
  });
}

async function checkFixture(kind, width, js = true) {
  const source = sources[kind];
  const height = width === 390 ? 844 : 980;
  const ctx = await browser.newContext({ viewport: { width, height }, javaScriptEnabled: js, reducedMotion: "reduce" });
  const page = await ctx.newPage();
  page.on("pageerror", error => report.errors.push(error.message));
  const { render } = require(path.join(build, "ssr.cjs"));
  const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
    <link rel="stylesheet" href="/globals.css"><link rel="stylesheet" href="/client.css"></head><body><div id="root">${render(source)}</div>
    <script>window.source=${JSON.stringify(source).replace(/</g, "\\u003c")}</script><script src="/client.js"></script></body></html>`;
  let release;
  const imageGate = new Promise(resolve => { release = resolve; });
  await ctx.route("**/*", async route => {
    const url = new URL(route.request().url()).pathname;
    if (url === "/") return route.fulfill({ contentType: "text/html; charset=utf-8", body: html });
    if (url === "/globals.css") return route.fulfill({ path: path.join(web, "src/app/globals.css"), contentType: "text/css" });
    if (url.startsWith("/api/assets/") || url.endsWith(".svg")) {
      await imageGate;
      const w = url.includes("west") ? 1600 : 1200;
      return route.fulfill({ contentType: "image/svg+xml", body: `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="800"><rect width="100%" height="100%" fill="#404f54"/></svg>` });
    }
    const file = path.join(build, path.basename(url));
    if (!fs.existsSync(file)) return route.abort();
    return route.fulfill({ path: file, contentType: url.endsWith(".css") ? "text/css" : url.endsWith(".js") ? "text/javascript" : "font/woff2" });
  });
  try {
    // With scripting disabled WebKit loads lazy images eagerly before fonts.ready.
    if (!js) release();
    await page.goto("http://fixture.test/", { waitUntil: "domcontentloaded" });
    if (js) await page.waitForFunction(() => document.body.hasAttribute("data-ready"));
    await page.evaluate(() => document.fonts.ready);
    const img = page.locator("article img").first();
    await img.scrollIntoViewIfNeeded();
    const geometry = () => img.evaluate(el => {
      const r = el.getBoundingClientRect();
      return [r.width, r.height, r.y + scrollY, document.querySelector("article").offsetHeight];
    });
    const before = await geometry();
    assert.ok(before[0] > 0 && before[1] > 0, "image reserves both axes before response");
    release();
    await page.waitForFunction(() => document.querySelector("article img").naturalWidth > 0);
    const after = await geometry();
    assert.ok(before.every((n, i) => Math.abs(n - after[i]) <= 1), `image geometry changed: ${before} -> ${after}`);
    await page.evaluate(() => scrollTo({ top: 0, behavior: "instant" }));
    const state = await page.evaluate(() => {
      const article = document.querySelector("article");
      const rect = el => {
        const { top, left, bottom, right, width } = el.getBoundingClientRect();
        return { top, left, bottom, right, width };
      };
      const q = selector => [...article.querySelectorAll(selector)];
      const box = document.createElement("span");
      box.style.cssText = "display:block;width:1ch;height:0;position:absolute";
      const measures = q("p[data-width=text], [data-pair-layout=blocks] p").filter(el => !el.closest(".article-sidenotes")).map(p => {
        p.append(box);
        const ch = rect(box).width;
        box.remove();
        return { width: rect(p).width, ch, em: parseFloat(getComputedStyle(p).fontSize), latin: p.matches(":lang(en), :lang(fr)") };
      });
      const row = q("[data-image-row]")[0];
      const pairs = q("[data-pair-layout=blocks]").map(el => [...el.children].map(rect));
      const notes = q(".article-sidenote").map(rect);
      return {
        overflow: document.documentElement.scrollWidth - innerWidth, measures, pairs, notes,
        refs: q("sup > [data-footnote-ref]").map(rect), toc: rect(document.querySelector(".article-toc")),
        wide: q(".markdown-table-frame, .code-block, [data-image-row]").map(rect),
        imgs: row ? [...row.querySelectorAll("img")].map(rect) : [],
        tables: q(".markdown-table").map(region => ({ overflow: region.scrollWidth > region.clientWidth + 1,
          hint: getComputedStyle(region.nextElementSibling).display !== "none",
          stickyHeader: getComputedStyle(region.querySelector("th")).position,
          stickyFirst: getComputedStyle(region.querySelector("td")).position })),
      };
    });
    assert.ok(state.overflow <= 1, "page overflow " + state.overflow);
    assert.ok(state.measures.length > 0);
    assert.ok(state.measures.every(p => p.width <= (p.latin ? 75*p.ch : 43*p.em) + 1), "prose measure");
    if (width >= 1440) {
      assert.ok(state.wide.length > 0 && state.wide.every(r => r.left > state.toc.right));
      assert.ok(state.wide.some(r => r.width > Math.max(...state.measures.map(p => p.width)) + 50), "spare width goes to wide content");
    }
    if (kind === "bilingual") {
      assert.equal(await page.locator("section[data-footnotes] li[id]").count(), 2);
      assert.equal(await page.locator(".article-sidenotes [id]").count(), 0);
      assert.ok(state.pairs.length >= 5);
      for (const [a,b] of state.pairs) {
        if (width >= 1440) assert.ok(Math.abs(a.top-b.top) < 2 && b.left >= a.right, "parallel pair");
        else assert.ok(b.top >= a.bottom, "stacked pair");
      }
      const [first,second] = state.imgs;
      assert.ok(width >= 1440 ? Math.abs(first.top-second.top) < 2 && second.left >= first.right :
        second.top >= first.bottom, "image placement");
      if (width >= 1800 && js) {
        assert.equal(state.notes.length, state.refs.length);
        for (const [i,note] of state.notes.entries()) {
          const expected = Math.max(state.refs[i].top, i ? state.notes[i-1].bottom + 12 : 0);
          assert.ok(Math.abs(note.top - expected) < 2, "margin note follows reference or previous note");
          assert.ok(state.wide.every(r => r.right + 2 < note.left), "wide blocks clear margin");
        }
      } else assert.equal(state.notes.length, 0);
      assert.ok(state.tables.length > 0);
      if (js) assert.ok(state.tables.every(t => t.hint === t.overflow), "hint follows actual overflow");
      if (width === 390) {
        assert.ok(state.tables.some(t => t.overflow && t.stickyHeader === "sticky" && t.stickyFirst === "sticky"));
        const delta = await page.locator(".markdown-table").evaluate(region => {
          const cell = region.querySelector("td");
          const start = cell.getBoundingClientRect().left;
          region.scrollLeft = 100;
          return { scrolled: region.scrollLeft, shift: cell.getBoundingClientRect().left - start };
        });
        assert.ok(delta.scrolled > 50 && Math.abs(delta.shift) < 2, "first column stays pinned while scrolling");
      }
    }
    if (js) await page.screenshot({ path: path.join(output, kind + "-" + width + ".png") });
    const result = { kind, width, js, pageOverflow: state.overflow, maxProsePx: Math.round(Math.max(...state.measures.map(p => p.width))),
      maxWidePx: Math.round(Math.max(...state.wide.map(r => r.width))), notes: state.notes.length, pairs: state.pairs.length,
      imageSizeBefore: before.slice(0,2), imageSizeAfter: after.slice(0,2) };
    report.checks.push(result);
    console.log("ok", JSON.stringify(result));
  } finally { release(); await ctx.close(); }
}

(async () => {
  fs.mkdirSync(build, { recursive: true });
  await bundle("node", 'import {renderToString} from "react-dom/server";export const render=source=>renderToString(<Page source={source}/>);', "ssr.cjs");
  await bundle("browser", 'import {hydrateRoot} from "react-dom/client";import {useEffect} from "react";function App(){useEffect(()=>{document.body.dataset.ready="true"},[]);return <Page source={window.source}/>};hydrateRoot(document.getElementById("root"),<App/>);', "client.js");
  browser = await webkit.launch({ headless: true, ...(process.env.WEBKIT_EXECUTABLE ? { executablePath: process.env.WEBKIT_EXECUTABLE } : {}) });
  for (const kind of Object.keys(sources)) for (const width of [1440, 1920, 390]) await checkFixture(kind, width);
  await checkFixture("bilingual", 1920, false);
  assert.deepEqual(report.errors, []);
})().catch(error => { report.errors.push(error.stack); console.error(error); process.exitCode = 1; })
  .finally(async () => { await browser?.close(); fs.writeFileSync(path.join(output, "report.json"), JSON.stringify(report, null, 2)); });
