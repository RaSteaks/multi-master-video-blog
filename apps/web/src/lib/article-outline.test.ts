import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { renderArticleMarkdown } from "../components/MarkdownContent";
import { blockFingerprint, detectBlockLanguage } from "./article-outline";
import { parseReadingPosition, resolveReadingPosition } from "./reading-position";

function render(children: string, preview = false) {
  const { body, ...outline } = renderArticleMarkdown({ children }, preview);
  return { ...outline, html: renderToStaticMarkup(body) };
}

describe("article reading outline and body", () => {
  it("compresses skipped levels and starts a fresh branch at each H1 without changing tags", () => {
    const doc = render("# 第一章\n\n## A\n\n#### B\n\n###### C\n\n### D\n\n# 第二章");
    expect(doc.items.map(i => i.depth)).toEqual([0, 1, 2, 3, 2, 0]);
    expect(doc.items.map(i => i.branch)).toEqual(["第一章", "a", "a", "a", "a", "第二章"]);
    expect(doc.html).toContain('<h4 id="b"');
    expect(doc.html).toContain('<h6 id="c"');
  });

  it("uses existing render IDs for Markdown formatting, math, image-only and duplicate headings", () => {
    const source = "## **Hello**, [WORLD](/)\n\n## Hello world\n\n## $x^2$ 公式\n\n## ![海报](/p.png)\n\nSetext\n---\n\n<h2 id='anchor'>自定</h2>";
    const doc = render(source);
    expect(doc.items.map(i => i.id)).toEqual(["hello-world", "hello-world-2", "x2-公式", "heading-2", "setext", "user-content-anchor"]);
    for (const item of doc.items) expect(doc.html).toContain(`id="${item.id}"`);
    expect(render(source, true).items).toEqual(doc.items);
  });

  it("retains even colliding legacy heading ids while giving the TOC independent targets", () => {
    const doc = render("# A\n\n# A-2\n\n# A");
    expect(doc.html.match(/<h1 id="a-2"/g)).toHaveLength(2);
    expect(doc.items.map(item => item.id)).toEqual(["a", "a-2", "section-a-2"]);
    expect(doc.html).toContain('<span id="section-a-2"');
  });

  it("indexes real headings inside mixed-content HTML and quotes, without promoting quoted paragraphs", () => {
    const doc = render("<div>前言<h1>章节</h1>内容<h3>细节</h3>结尾</div>\n\n> ## 引文标题\n>\n> **引文里的加粗**");
    expect(doc.items.map(item => item.text)).toEqual(["章节", "细节", "引文标题"]);
  });

  it("infers repeated standalone short titles only in navigation, including nested HTML exports", () => {
    const doc = render("<div>\n<p><strong>起点</strong></p>\n<p>介绍。</p>\n<p>二、沿途</p>\n<p>记录。</p>\n<p>第三章 归来</p>\n</div>");
    expect(doc.items.map(i => [i.text, i.depth, i.kind, i.confidence])).toEqual([
      ["起点", 0, "inferred", 0.8], ["二、沿途", 0, "inferred", 0.95], ["第三章 归来", 0, "inferred", 0.95],
    ]);
    expect(render("第一章开端\n\n正文。\n\n第二章归来").items.map(i => i.text)).toEqual(["第一章开端", "第二章归来"]);
    expect(doc.html).not.toMatch(/<h[1-6]/);
    for (const item of doc.items) expect(doc.html).toContain(`<p id="${item.id}"`);
  });

  it("rejects nested, isolated, redundant, sentence-like and mixed-format candidates", () => {
    const body = "# Title\n\n**Redundant**\n\nParagraph.\n\n- **List item**\n\n> 一、引用\n\n| 表 |\n|---|\n| **单元格** |\n\n**Only** part bold\n\n**A sentence.**\n\n**One candidate**";
    expect(render(body).items.map(i => i.text)).toEqual(["Title"]);
    expect(render("**孤立**\n\n正文。").items).toEqual([]);
    expect(render("这是一篇没有标题的短文。\n\n---\n\n结束。").items).toEqual([]);
  });

  it("creates stable virtual destinations at natural breaks and at paragraph boundaries", () => {
    const first = "起点。正文".repeat(110);
    const middle = "途中。正文".repeat(110);
    const final = "归来。";
    const doc = render([first, middle, "---", final].join("\n\n"));
    expect(doc.long).toBe(true);
    expect(doc.items.map(i => [i.kind, i.text])).toEqual([["segment", "起点。"], ["segment", "途中。"], ["segment", final]]);
    expect(doc.items[0].minutes).toBe(2);
    const edited = render([first, "独立加入的一段。", middle, "---", final].join("\n\n"));
    for (const id of doc.items.map(i => i.id)) expect(edited.html).toContain(`id="${id}"`);
    expect(render("同一段。\n\n同一段。").html).toContain(`id="p-${blockFingerprint("同一段。")}-2"`);
  });

  it("provides intermediate destinations in a single long paragraph while preserving all text and inline emphasis", () => {
    const prefix = "我们沿着河岸继续走。".repeat(75);
    const suffix = "读到了这一段才看见远处的桥。".repeat(80);
    const doc = render(prefix + "**桥头**" + suffix);
    expect(doc.items.length).toBeGreaterThan(2);
    expect(doc.html.match(/<p /g)).toHaveLength(1);
    expect(doc.html.replace(/<[^>]*>/g, "")).toBe(prefix + "桥头" + suffix);
    expect(doc.html).toContain("<strong>桥头</strong>");
    for (const item of doc.items) expect(doc.html).toContain(`id="${item.id}"`);
  });

  it("provides one translated destination per generated section without losing either paragraph anchor", () => {
    const source = Array.from({ length: 5 }, (_, i) =>
      `<p lang="en-US" id="en-${i}">Route ${i}. ${"word ".repeat(410)}</p>\n<p id="zh-${i}">路线${i}。${"海岸".repeat(210)}</p>`).join("\n");
    const doc = render(source);
    expect(doc.items).toHaveLength(5);
    expect(doc.items[1]).toMatchObject({
      kind: "segment", texts: { en: "Route 1.", zh: "路线1。" },
      targets: { en: "user-content-en-1", zh: "user-content-zh-1" }, languageMinutes: { en: 3, zh: 2 },
    });
    expect(doc.html).toContain('id="segment-');
    expect(doc.html).toMatch(/<p id="user-content-zh-1"[^>]*tabindex="-1"/);
    expect(render(source, true).items).toEqual(doc.items);
  });

  it("counts a bilingual inferred heading once and accepts its second paragraph's numbering", () => {
    const source = Array.from({ length: 5 }, (_, i) =>
      `<p lang="en">Part ${i}</p>\n<p lang="zh">第${i}章 旅程</p>`).join("\n");
    const doc = render(source);
    expect(doc.items).toHaveLength(5);
    expect(doc.items[2]).toMatchObject({ kind: "inferred", texts: { en: "Part 2", zh: "第2章 旅程" } });
  });

  it("keeps copy controls textless and preserves explicit or inherited block language", () => {
    const doc = render("<div lang='fr'>\n<p>This is the entire introduction to our book.</p>\n</div>\n\nThis is the final paragraph of the article.");
    expect(doc.html).toContain('lang="fr"');
    expect(doc.html.match(/lang="en"/g)).toHaveLength(1);
    expect(doc.html.match(/class="paragraph-link"[^>]*><\/a>/g)).toHaveLength(2);
  });
});

describe("block language and fingerprint", () => {
  it("leaves short, ambiguous, mixed, and other-language blocks alone", () => {
    for (const text of ["Hi!", "读者可以阅读 the bilingual version of this document 在这里继续阅读中文部分。",
      "Fünf kräftige Menschen betrachten bunte Landschaften."]) {
      expect(detectBlockLanguage(text)).toBeUndefined();
    }
    expect(detectBlockLanguage("我们沿着河边走了很久，直到看见远处的桥和桥上的灯光。")?.lang).toBe("zh-CN");
    expect(detectBlockLanguage("日本語の文章なので中国語として読ませてはいけません。")?.lang).toBe("ja");
    expect(detectBlockLanguage("이 문장은 한국어로 작성된 조금 더 긴 예시 문장입니다.")?.lang).toBe("ko");
    expect(detectBlockLanguage("Une belle journée pour découvrir notre nouvelle exposition.")?.lang).toBe("fr");
    expect(detectBlockLanguage("Here is the story of our journey through the city.")?.lang).toBe("en");
  });

  it("normalizes whitespace and Unicode composition, while distinguishing edited prose", () => {
    expect(blockFingerprint(" Le cafe\u0301\n est ouvert. ")).toBe(blockFingerprint("Le café est ouvert."));
    expect(blockFingerprint("Le café")).not.toBe(blockFingerprint("Le livre"));
  });
});

describe("stored reading position", () => {
  const blocks = [
    { sectionId: "chapter", id: "chapter", fingerprint: "title" },
    { sectionId: "chapter", id: "new-id", fingerprint: "survives" },
    { sectionId: "two", id: "other", fingerprint: "repeated" },
    { sectionId: "chapter", id: "p", fingerprint: "repeated" },
  ];
  const saved = { sectionId: "chapter", fingerprint: "survives", fraction: 0.6 };
  it("restores a fraction within the matching block, including after a chapter rename", () => {
    expect(resolveReadingPosition(saved, blocks)).toEqual({ id: "new-id", sectionId: "chapter", fraction: 0.6 });
    expect(resolveReadingPosition({ ...saved, sectionId: "old-name" }, blocks)?.id).toBe("new-id");
    expect(resolveReadingPosition({ ...saved, fingerprint: "repeated" }, blocks)?.id).toBe("p");
  });
  it("falls back to the section start for edited or ambiguous blocks", () => {
    expect(resolveReadingPosition({ ...saved, fingerprint: "edited" }, blocks)).toEqual({ id: "chapter", sectionId: "chapter", fraction: 0 });
    expect(resolveReadingPosition(saved, [...blocks, { ...blocks[1], id: "another-copy" }])?.id).toBe("chapter");
    expect(resolveReadingPosition(saved, [])).toBeNull();
  });
  it("rejects corrupt storage and out-of-range fractions", () => {
    for (const raw of [null, "{", "[]", JSON.stringify({ ...saved, fraction: 2 })]) expect(parseReadingPosition(raw)).toBeNull();
    expect(parseReadingPosition(JSON.stringify(saved))).toEqual(saved);
  });
});

describe("CJK detection with embedded Latin terms", () => {
  it("reads translated tech prose with product names as Chinese", () => {
    expect(detectBlockLanguage("我们之前提到过，Claude Code 大约 90% 的代码由 Claude 编写。那么，面对这样的规模，我们如何进行代码审查？")?.lang).toBe("zh-CN");
    expect(detectBlockLanguage("在我们的单体代码仓库（monorepo）中，每天合并的拉取请求（PR）数量从今年 5 月的大约 2,500 次增长到了 30,000 多次。")?.lang).toBe("zh-CN");
  });

  it("keeps Latin-heavy text with a few Chinese words undecided or Latin", () => {
    expect(detectBlockLanguage("Claude Code review pipeline runs tests 测试 before merge queue and feature flags")?.lang).not.toBe("zh-CN");
  });
});
