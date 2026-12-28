import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import type { Root, RootContent } from "mdast";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { describe, expect, it } from "vitest";
import { articleExcerpt, MarkdownContent, renderArticleMarkdown } from "../components/MarkdownContent";
import { setArticleAsIs } from "./article-presentation";
import { REMOVED_HTML_TAGS } from "./markdown-html";

const FIXTURES = path.join(__dirname, "__fixtures__", "messy-articles");
const fixtures = readdirSync(FIXTURES).filter(name => name.endsWith(".md")).sort();
const read = (name: string) => readFileSync(path.join(FIXTURES, name), "utf8");

function render(markdown: string, urlTransform?: (url: string) => string) {
  return renderToStaticMarkup(createElement(MarkdownContent, { children: markdown, urlTransform }));
}

function decode(text: string) {
  return text
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec: string) => String.fromCodePoint(Number(dec)))
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, "\"").replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&");
}

const squash = (text: string) => text.replace(/\s+/g, "");
const removedPattern = new RegExp(`<(${REMOVED_HTML_TAGS.join("|")})\\b[\\s\\S]*?(?:</\\1>|/>|$)`, "gi");

/** Visible text of a raw HTML fragment: tags, comments and removed elements dropped. */
function htmlText(html: string) {
  return decode(html.replace(/<!--[\s\S]*?-->/g, "").replace(removedPattern, "").replace(/<[^>]*>/g, ""));
}

// Literal expectations for the dialect examples. Running the renderer's own
// transforms here would also erase a lost word or delimiter from the expectation.
const dialectLeaves = new Map([
  ["[!IMPORTANT]\n重要提示。", "重要 重要提示。"],
  ["[!CAUTION]\n危险操作前请备份。", "小心 危险操作前请备份。"],
  ["[!NOTE]\n这是一条 GitHub 风格的备注。", "备注 这是一条 GitHub 风格的备注。"],
  ["[!tip] 自定义标题\n提示框的正文，第二行\n继续正文。", "自定义标题 提示框的正文，第二行继续正文。"],
  ["[!warning]- 默认收起的警告\n收起后仍然可以展开阅读。", "默认收起的警告 收起后仍然可以展开阅读。"],
  ["[!faq]+ 默认展开的问答\n问：能折叠吗？答：可以。", "默认展开的问答 问：能折叠吗？答：可以。"],
  ["[!custom-type]\n未知类型也要显示成提示框。", "custom-type 未知类型也要显示成提示框。"],
  ["这里有 ==高亮的文字== 和普通文字，a == b 这种比较不应被当成高亮。", "这里有 高亮的文字 和普通文字，a == b 这种比较不应被当成高亮。"],
  ["链接到 [[另一篇笔记]]，带别名的 [[色彩科学|色彩那篇]]，以及 [[文章#某个小节]]。", "链接到 另一篇笔记，带别名的 色彩那篇，以及 文章 › 某个小节。"],
]);

function sourceLeaves(markdown: string) {
  const processor = unified().use(remarkParse).use(remarkGfm).use(remarkMath);
  const tree = processor.runSync(processor.parse(markdown)) as Root;
  const leaves: string[] = [];
  const walk = (node: RootContent | Root) => {
    if (node.type === "html") leaves.push(htmlText(node.value));
    else if (node.type === "text") leaves.push(dialectLeaves.get(node.value) ?? node.value);
    else if ("value" in node && typeof node.value === "string") leaves.push(node.value);
    if ("children" in node) for (const child of node.children) walk(child as RootContent);
  };
  walk(tree);
  return leaves.map(squash).filter(Boolean);
}

/** Text a reader can see (or a screen reader reach), in page order. */
function pageText(markup: string) {
  return squash(decode(markup.replace(/<[^>]*>/g, "")));
}

describe("structure fidelity across messy manuscripts", () => {
  it.each(fixtures)("%s keeps every piece of text, in order", name => {
    const markdown = read(name);
    const page = pageText(render(markdown));
    let cursor = 0;
    for (const leaf of sourceLeaves(markdown)) {
      const found = page.indexOf(leaf, cursor);
      expect(found, `missing or out of order in ${name}: ${leaf.slice(0, 60)}`).toBeGreaterThanOrEqual(0);
      cursor = found + leaf.length;
    }
  });

  it.each(fixtures)("%s has the same text and author heading tags with reading aids enabled", name => {
    const source = read(name);
    const before = render(source);
    const after = renderToStaticMarkup(renderArticleMarkdown({ children: source }).body);
    expect(pageText(after)).toBe(pageText(before));
    // The editor receives the Phase B tree; its IDs must remain byte-for-byte
    // identical to the reading page, including when pairs and figures gain wrappers.
    const preview = renderToStaticMarkup(renderArticleMarkdown({ children: source }, true).body);
    expect(after.match(/ id="[^"]*"/g)).toEqual(preview.match(/ id="[^"]*"/g));
    expect(after.match(/<h[1-6]\b/g)).toEqual(before.match(/<h[1-6]\b/g));
  });

  it.each(fixtures)("%s retains each author's leaf, heading level and anchor when as-is is toggled", name => {
    const source = read(name);
    const normal = renderToStaticMarkup(renderArticleMarkdown({ children: source }).body);
    const raw = renderToStaticMarkup(renderArticleMarkdown({ children: setArticleAsIs(source, true) }).body);
    expect(raw.match(/ id="[^"]*"/g)).toEqual(normal.match(/ id="[^"]*"/g));
    expect(raw.match(/<h[1-6]\b/g)).toEqual(normal.match(/<h[1-6]\b/g));
    for (const markup of [normal, raw]) {
      const text = pageText(markup);
      let cursor = 0;
      for (const leaf of sourceLeaves(source)) {
        const found = text.indexOf(leaf, cursor);
        expect(found, leaf.slice(0, 50)).toBeGreaterThanOrEqual(0);
        cursor = found + leaf.length;
      }
    }
  });

  it.each(fixtures)("%s shows no escaped tags or stray dialect markers outside code", name => {
    const markup = render(read(name)).replace(/<(pre|code)\b[\s\S]*?<\/\1>/g, "");
    expect(markup).not.toMatch(/&lt;\/?[a-z][\w-]*[\s/&]/i);
    expect(markup).not.toMatch(/\[![\w-]+\]/);
  });

  it.each(fixtures)("%s never emits active content", name => {
    const markup = render(read(name));
    expect(markup).not.toMatch(/<(script|style|iframe|object|embed|svg)\b/i);
    expect(markup).not.toMatch(/\son[a-z]+=/i);
    expect(markup).not.toMatch(/javascript:/i);
  });
});

describe("raw HTML", () => {
  it("uses only reader-visible prose in home excerpts, including imported HTML and manual headings", () => {
    const source = '<style>.exported { color: navy; }</style>\n\n# Title\n\n正文包含**粗体**。\n\n<iframe>hidden fallback</iframe>\n\n下一段。';
    expect(articleExcerpt(source)).toBe("正文包含粗体。 下一段。");
    expect(renderArticleMarkdown({ children: source }).description).toBe(articleExcerpt(source));
  });
  it("renders structural HTML instead of escaping it", () => {
    const markup = render(read("github-readme.md"));
    expect(markup).toContain("<details>");
    expect(markup).toContain("<summary>点击展开安装步骤</summary>");
    expect(markup).toContain("<kbd>⌘</kbd>");
    expect(markup).toContain("H<sub>2</sub>O");
    expect(markup).toMatch(/<p align="center">/);
  });

  it("keeps figures, media, captions and table structure", () => {
    const markup = render(read("html-heavy.md"));
    expect(markup).toContain("<figcaption>图 1：带说明的插图</figcaption>");
    expect(markup).toMatch(/<video[^>]*controls=""[^>]*>/);
    expect(markup).toContain("<caption>表格标题</caption>");
    expect(markup).toMatch(/<abbr title="High Dynamic Range">HDR<\/abbr>/);
  });

  it("leaves a placeholder for each removed element", () => {
    const markup = render(read("html-heavy.md"));
    for (const tag of ["iframe", "script", "style", "svg"]) {
      expect(markup).toContain(`data-removed-html="${tag}"`);
    }
  });

  it("strips attributes that could run code or restyle the page", () => {
    const markup = render(read("word-pandoc.md"));
    expect(markup).toContain("<span>带类名的 span</span>");
    expect(markup).not.toMatch(/style=|class="underline"/);
  });

  it("turns <br> inside table cells into line breaks", () => {
    const markup = render(read("bilingual-translation.md"));
    expect(markup).toContain("Risk<br/>风险");
  });

  it("points in-page links at the prefixed ids and keeps footnotes linked", () => {
    const html = render(read("html-heavy.md"));
    expect(html).toContain("id=\"user-content-section-a\"");
    expect(html).toContain("href=\"#user-content-section-a\"");
    const notes = render(read("github-readme.md"));
    expect(notes).toContain("href=\"#user-content-fn-note\"");
    expect(notes).toContain("id=\"user-content-fn-note\"");
    expect(notes).not.toContain("user-content-user-content-");
    expect(notes).toContain(">脚注</h2>");
    const anchors = render('<p id="anchor">First</p>\n<p id="user-content-anchor">Second</p>\n\n[one](#anchor) [two](#user-content-anchor)');
    expect(anchors).toContain('id="user-content-user-content-anchor">Second');
    expect(anchors).toContain('href="#user-content-anchor">one');
    expect(anchors).toContain('href="#user-content-user-content-anchor">two');
  });

  it("keeps math, code languages and the 3DGS fence", () => {
    const markup = render(read("math-and-code.md"));
    expect(markup).toContain("class=\"katex\"");
    expect(markup).toContain("katex-display");
    expect(markup).toContain("language-ts");
    expect(markup).toContain("language-3dgs");
    expect(markup).toContain("&lt;div&gt;代码里的 HTML 保持原样&lt;/div&gt;");
  });

  it("lets draft image URLs through to the editor preview's own URL transform", () => {
    const markup = render("![草稿](article-image://abc)", url => url);
    expect(markup).toContain("src=\"article-image://abc\"");
  });
});

describe("callouts", () => {
  const markup = render(read("obsidian-notes.md"));

  it("maps GitHub and Obsidian types to tones with Chinese default titles", () => {
    expect(markup).toMatch(/<div class="callout callout-note">\s*<p class="callout-title">备注<\/p>/);
    expect(markup).toMatch(/<div class="callout callout-note">\s*<p class="callout-title">custom-type<\/p>\s*<p>未知类型/);
    expect(render(read("github-readme.md"))).toContain("<p class=\"callout-title\">重要</p>");
  });

  it("uses a custom title and keeps the body", () => {
    expect(markup).toMatch(/<div class="callout callout-tip">\s*<p class="callout-title">自定义标题<\/p>\s*<p>提示框的正文，第二行继续正文。<\/p>/);
  });

  it("makes +/- callouts foldable", () => {
    expect(markup).toMatch(/<details class="callout callout-warning">\s*<summary class="callout-title">默认收起的警告<\/summary>/);
    expect(markup).toMatch(/<details class="callout callout-important" open="">/);
  });

  it("leaves ordinary blockquotes alone", () => {
    expect(render("> 普通引用")).toBe("<blockquote>\n<p>普通引用</p>\n</blockquote>");
  });
});

describe("inline marks", () => {
  const markup = render(read("obsidian-notes.md"));
  it("keeps escaped delimiters and raw inline code literal alongside active marks", () => {
    expect(render(String.raw`\[\[附录\]\] / \=\=示例\=\= / ==真的高亮== / [[笔记|别名]]`))
      .toBe("<p>[[附录]] / ==示例== / <mark>真的高亮</mark> / 别名</p>");
    expect(render("Use <code>[[Page]] ==sample==</code>, then ==mark==."))
      .toBe("<p>Use <code>[[Page]] ==sample==</code>, then <mark>mark</mark>.</p>");
    expect(render("示例 <code>中\n文</code> 后面\n照常排版")).toBe("<p>示例 <code>中\n文</code> 后面照常排版</p>");
    expect(render("&#91;&#91;example&#93;&#93;")).toBe("<p>[[example]]</p>");
  });

  it("highlights ==text== but not comparisons or code", () => {
    expect(markup).toContain("<mark>高亮的文字</mark>");
    expect(markup).toContain("a == b");
    expect(markup).toContain("<code>==代码里的等号==</code>");
  });

  it("shows wiki links as their visible text", () => {
    expect(markup).toContain("链接到 另一篇笔记，带别名的 色彩那篇，以及 文章 › 某个小节。");
    expect(markup).toContain("<code>[[代码里的双链]]</code>");
  });
});

describe("CJK soft line breaks", () => {
  const markup = render(read("typora-hardwrap.md"));

  it("joins wraps between Chinese characters", () => {
    expect(markup).toContain("这是一段在 Typora 里按固定宽度手动换行的中文正文，每一行结尾都有一个换行符，浏览器会把它当成空格，于是汉字之间出现多余的空隙。");
  });

  it("keeps the space beside Latin text and in Korean", () => {
    expect(markup).toContain("Claude\nCode");
    expect(markup).toContain("단어 사이에\n공백이");
  });

  it("joins across quotes and inline formatting", () => {
    expect(markup).toContain("“这是一句被折开的引语”");
    expect(markup).toContain("<strong>粗体结尾</strong>紧跟下一行的中文");
  });

  it("keeps the same text and paragraph link after multipart submission changes LF to CRLF", () => {
    const source = "我在海边\n看见了**潮汐**\n**灯塔**\n又亮了\n**一盏灯**。  \n下一行。";
    const preview = renderToStaticMarkup(renderArticleMarkdown({ children: source }).body);
    const saved = renderToStaticMarkup(renderArticleMarkdown({ children: source.replaceAll("\n", "\r\n") }).body);
    expect(preview).toContain("我在海边看见了<strong>潮汐</strong><strong>灯塔</strong>又亮了<strong>一盏灯</strong>。<br/>");
    expect(saved).toBe(preview);
  });

  it("keeps explicit hard breaks", () => {
    expect(markup).toContain("第一行<br/>\n第二行");
  });
});
