import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { renderArticleMarkdown } from "../components/MarkdownContent";
import { articleAsIs, articleTitle, setArticleAsIs } from "./article-presentation";
import { hasArticleBody } from "../../../../shared/article-reading-directive.cjs";

function read(children: string, title = "") {
  const result = renderArticleMarkdown({ children }, false, undefined, title);
  return { ...result, html: renderToStaticMarkup(result.body), kinds: result.changes.map(change => change.kind) };
}
const code = (lines: number, lang = "js") => ["```" + lang, ...Array.from({length: lines}, (_, i) => "line " + (i + 1)), "```"].join("\n");
const rows = "| Français | English |\n|---|---|\n" + Array(5).fill("| pomme | apple |").join("\n");
const toc = "- [One](#one)\n- [Two](#two)\n\n## One\n\n## Two";
describe("reversible reading presentation", () => {
  it("removes balanced title formatting and preserves literal punctuation", () => {
    const title = "*How the **edit** works* · `a_b` · 2 * 3 · raw_id · ~approx";
    expect(articleTitle(title, false)).toBe("How the edit works · a_b · 2 * 3 · raw_id · ~approx");
    expect(articleTitle(title, true)).toBe(title);
    expect(articleTitle("a_b, 3 * 2, **unclosed", false)).toBe("a_b, 3 * 2, **unclosed");
  });
  it("round-trips the first-line directive and ignores examples", () => {
    const source = "\n# Example\r\n\n```html\n<!-- reading: as-is -->\n```";
    expect(articleAsIs(source)).toBe(false);
    expect(setArticleAsIs(setArticleAsIs(source, true), false)).toBe(source);
    expect(setArticleAsIs("<!-- reading: as-is -->\r\n# Title", false)).toBe("# Title");
  });
  it("checks the publishable body independently of the leading reading directive", () => {
    const directive = "\uFEFF<!-- reading: as-is -->\r\n";
    expect(hasArticleBody(directive + " \n\t")).toBe(false);
    expect(hasArticleBody(directive + "![照片](/a.jpg)")).toBe(true);
    expect(hasArticleBody("    <!-- reading: as-is -->")).toBe(true); // Indented code is article content.
    for (const source of ["<!-- keep -->", directive + "  <!-- keep -->\r\n\r\n<!-- keep -->"]) expect(hasArticleBody(source)).toBe(false);
    for (const source of ["    <!-- keep -->", "```html\n<!-- keep -->\n```", "<!-- keep -->\n正文"]) expect(hasArticleBody(source)).toBe(true);
  });
  it("keeps the original bilingual title anchor and exact outline, hiding only the first duplicate", () => {
    const headings = "# 海岸 / The Shore\n\n## The Shore";
    const unconfirmed = read(headings, "*the shore*");
    expect(unconfirmed.kinds).toEqual(["title"]);
    expect(unconfirmed.items).toEqual(read(setArticleAsIs(headings, true), "*the shore*").items);
    const source = headings + "\n\n" +
      Array(5).fill('<p lang="en">The coast.</p>\n<p lang="zh">海边。</p>').join("\n\n");
    const normal = read(source, "*the shore*");
    const raw = read(setArticleAsIs(source, true), "*the shore*");
    expect(normal.kinds).toEqual(["title", "duplicate-title"]);
    expect(raw.kinds).toEqual([]);
    // As-is has no single-language reading times. Every navigation field stays identical.
    expect(normal.items.map(({ languageMinutes: _minutes, ...item }) => item)).toEqual(raw.items);
    expect(normal.translatedTitle?.texts).toEqual({ en: "The Shore", zh: "海岸" });
    expect(normal.html.match(/id="[^"]+"/g)).toEqual(raw.html.match(/id="[^"]+"/g));
    expect(read(source, "Sea").kinds).toEqual([]);
    expect(read("<!-- keep -->\n" + source, "The Shore").kinds).toEqual([]);
    const comparison = read("导语。\n\n## RAW / JPEG\n\n分别比较两种格式。", "RAW");
    expect(comparison.html).not.toContain("data-duplicate-title");
    expect(comparison.html).toContain(">RAW / JPEG</h2>");
  });
  it("keeps excerpt order without a confirmed pair and includes tight and nested lists", () => {
    const introduction = "The library opens its reading room to the public.";
    const aside = "这是一条用来补充说明建筑名称历史由来的中文旁注。";
    expect(read(introduction + "\n\n" + aside).description).toBe(introduction + " " + aside);
    expect(read("- 灯**塔**\n  - 海岸\n- Sunrise").description).toBe("灯塔 海岸 Sunrise");
  });
  it("uses real chapters under a document title and preserves links to the title and subheadings", () => {
    const doc = read("# Book\n\n## First\n\n### Detail\n\n## Second", "Book");
    expect(doc.items.map(item => item.id)).toEqual(["book", "first", "detail", "second"]);
    expect(doc.items.map(item => item.chapter)).toEqual(["first", "first", "first", "second"]);
    expect(doc.items.filter(item => item.id === item.chapter).map(item => item.id)).toEqual(["first", "second"]);
  });
  it("only removes layout for genuinely blank paragraphs, preserving images and named anchors", () => {
    const source = '<p>&nbsp; </p><p> </p><p><strong><span>&nbsp;</span></strong></p><p><img src="/picture"></p><p><a id="here"></a></p>';
    expect(read(source).html.match(/data-empty-paragraph/g)).toHaveLength(3);
    expect(read(setArticleAsIs(source, true)).html).not.toContain("data-empty-paragraph");
    expect(read("<!-- keep -->\n<p>&nbsp;</p>").kinds).toEqual([]);
  });
  it("folds code at 41 lines, retaining one exact code payload, and exempts 3DGS and kept code", () => {
    expect(read(code(40)).kinds).toEqual([]);
    const large = read(code(41));
    expect(large.html).toContain('line 15<span data-code-tail="true">\nline 16');
    expect(large.html).toContain("代码 · 共 41 行");
    for (const source of [code(41, "3dgs"), "<!-- keep -->\n" + code(41), setArticleAsIs(code(41), true)]) expect(read(source).kinds).toEqual([]);
  });
  it("requires an opening directory pointing to distinct generated heading destinations", () => {
    expect(read(toc).kinds).toEqual(["manual-toc"]);
    for (const source of [toc.replace("#one", "/one"), toc.replaceAll("](#", "](https://example.test/"),
      "Intro\n\n" + toc, "<!-- keep -->\n" + toc, toc.replace("#two", "#one")]) expect(read(source).kinds).toEqual([]);
  });
  it("folds a complete language-column table only when it directly accompanies an image", () => {
    const image = "![diagram](/diagram.svg)\n\n";
    expect(read(image + rows).kinds).toEqual(["figure-table"]);
    expect(read(image + rows).html.match(/<th [^>]*data-pair-role/g)).toHaveLength(2);
    // Short figure labels may sit between the image and its text table (real translated posts do this).
    expect(read(image + "**FIG C / 图 C**\n\n**图中文字对照 / Text in the figure**\n\n" + rows).kinds).toEqual(["figure-table"]);
    for (const source of [rows, image + "This paragraph is ordinary prose that explains the figure in a full sentence.\n\n" + rows,
      image + "A\n\nB\n\nC\n\n" + rows, image + rows.replace("English", "Prices"),
      image + "<!-- keep -->\n" + rows, setArticleAsIs(image + rows, true)]) expect(read(source).kinds).toEqual([]);
  });
  it("counts shared prose in both estimates and rolls nested section times up to the chapter", () => {
    const pairs = Array(5).fill('<p lang="en">' + "words ".repeat(110) + '</p>\n<p lang="fr">le quai</p>').join("\n");
    const result = read("# Book\n\n## Part\n\n" + pairs + "\n\n" + "共有".repeat(210));
    expect(result.languageMinutes).toEqual({en: 4, fr: 2});
    expect(result.items.map(item => item.languageMinutes)).toEqual([{en: 4, fr: 2}, {en: 4, fr: 2}]);
    expect(result.description).toContain("le quai");
    expect(read(setArticleAsIs(pairs, true)).languageMinutes).toEqual({});
  });
});

it("keeps a marked paragraph and its partner visible in either language", () => {
  const pair = '<p lang="sw">maneno</p>\n<p lang="fi">sanat</p>';
  const result = read("<!-- keep -->\n" + Array(5).fill(pair).join("\n"));
  const kept = result.html.match(/<p\b[^>]*data-reading-keep[^>]*>/g);
  expect(kept).toHaveLength(2);
  expect(kept?.join(" ")).toMatch(/lang="sw"[\s\S]*lang="fi"/);
  expect(result.html.match(/<button[^>]*data-show-pair/g)).toHaveLength(4);
});
