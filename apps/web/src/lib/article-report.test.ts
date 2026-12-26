import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { renderArticleMarkdown } from "../components/MarkdownContent";
import { keepEdit, type ReportEntry } from "./article-report";

const fixture = (name: string) => readFileSync(new URL("./__fixtures__/messy-articles/" + name + ".md", import.meta.url), "utf8");
const read = (source: string, title = "") => renderArticleMarkdown({ children: source }, true, undefined, title).report!.details();
const longCode = "```js\n" + "example\n".repeat(41) + "```";
const labels = (entries: ReportEntry[]) => entries.map(entry => entry.label).join("\n");

describe("preview inference report", () => {
  it("shares the actual outline, confidence, virtual anchors and authored heading levels", () => {
    const outline = read("**First**\n\nText.\n\n第二章 归来\n\nText.\n\nText.\n\n# Book\n\n### End");
    expect(outline.outlineSummary).toBe("2 个正式标题 · 2 个推断标题（1 个来自粗体）· 0 个虚拟分段");
    expect(labels(outline.sections.outline)).toMatch(/粗体推断 · 80%[\s\S]+序号推断 · 95%[\s\S]+H3（从 H1 跳级）/);
    const virtual = read("海".repeat(400) + "岸".repeat(600)).sections.outline;
    expect(virtual.length).toBeGreaterThan(1);
    expect(virtual[1].offset).toBe(400);
    expect(virtual.every(item => item.id && item.offset !== undefined && item.label.startsWith("虚拟分段"))).toBe(true);
    expect(renderArticleMarkdown({ children: "plain" }).report).toBeUndefined();
  });
  it("lists unpaired originals even below the display threshold, without listing isolated translations", () => {
    const source = fixture("partial-translation");
    const result = read(source);
    expect(result.sections.unpaired).toHaveLength(1);
    expect(result.sections.unpaired[0].offset).toBe(source.indexOf("> The harbour"));
    expect(result.modes).toBe("语言模式已启用");
    expect(result.sections.mismatch).toEqual([]);
    const extra = Array(12).fill("这是一段独立附加的中文译者笔记，记录下当天的天气状况。").join("\n\n");
    const sparse = read(source + "\n\n" + extra);
    expect(sparse.modes).toMatch(/覆盖 .*未达 60%/);
    expect(sparse.sections.unpaired).toHaveLength(1);
    expect(sparse.sections.languages.length).toBeGreaterThan(15);
    const wrong = read(source + "\n\n> We carried the tripod to the edge of the pier.\n\nThe camera was still attached when it started to rain.");
    expect(wrong.sections.mismatch).toHaveLength(1);
    expect(wrong.sections.mismatch[0].label).toContain("通常是中文，识别为英语");
    const reversed = read(source + "\n\n## Appendix\n\n> 这次我们沿着海边的小路慢慢走到了灯塔，在那里拍下了一张照片。\n\nWe walked along the coast until we reached the lighthouse and took a picture.");
    expect(reversed.sections.mismatch.map(entry => entry.line)).toHaveLength(2);
    expect(read("A single short paragraph.").modes).toMatch(/未达 5 对/);
  });
  it("flags the text in the wrong language column, but abstains for short labels", () => {
    const source = "| English | 中文 |\n|---|---|\n" + "| shore | 海岸 |\n".repeat(4) +
      "| the harbour is full of fishing boats | We walked to the beach and watched the boats come in. |";
    const result = read(source);
    expect(result.sections.mismatch).toHaveLength(1);
    expect(result.sections.mismatch[0].label).toContain("通常是中文，识别为英语");
    expect(source.slice(result.sections.mismatch[0].offset)).toContain("We walked");
    const wrongCell = '<td lang="zh">We walked to the beach and watched the boats come in.</td>';
    const html = "<table><tr><th>English</th><th>中文</th></tr>" + "<tr><td>shore</td><td>海岸</td></tr>".repeat(4) +
      "<tr><td>boats</td>" + wrongCell + "</tr></table>";
    expect(read(html).sections.mismatch).toMatchObject([{ offset: html.indexOf(wrongCell), label: expect.stringContaining("通常是中文，识别为英语") }]);
  });
  it("shows the location of every applied change and records removed tags from the sanitizer", () => {
    const source = "# Book\n\n- [One](#one)\n- [Two](#two)\n\n## One\n\n" + longCode +
      "\n\n## Two\n\n![](/figure.svg)\n\n| English | 中文 |\n|---|---|\n" + "| day | 日 |\n".repeat(5) +
      "\n<p>&nbsp;</p>\n\n<iframe></iframe>";
    const result = read(source, "**Book**");
    expect(result.sections.folds.map(entry => entry.offset)).toEqual(["- [One]", "```js", "| English"].map(text => source.indexOf(text)));
    expect(result.sections.fixes.map(entry => entry.label)).toEqual(["标题标记显示为文字", "隐藏重复标题", "隐藏空段"]);
    expect(result.sections.removed).toMatchObject([{ label: "<iframe>", offset: source.indexOf("<iframe>") }]);
    const raw = read("<!-- reading: as-is -->\n" + source, "**Book**");
    expect(raw.modes).toContain("折叠、修正和语言模式均已关闭");
    expect(raw.sections.folds).toEqual([]);
    expect(raw.sections.fixes).toEqual([]);
    expect(raw.sections.outline.length).toBe(3);
    expect(raw.sections.removed.length).toBe(1);
    expect(labels(raw.sections.hints)).toMatch(/Markdown 标记[\s\S]*标题重复/);
  });
  it("distinguishes missing author metadata from valid headers, indented code and code examples", () => {
    const source = '# Other\n\n## raw_id\n\n![alt](/a) ![](/b)\n\n<table><tr><th scope="row">Key</th><td>2</td></tr></table>\n\n' +
      '| Header | Value |\n|---|---|\n| A | B |\n\n    indented code\n\n```md\n![](/sample)\n```\n\n> ~~~\n> x\n> ~~~';
    const result = read(source + '\n\n<table><thead><tr><td>Key</td><td>Value</td></tr></thead></table>' +
      '\n\n<table><tr><td></td><th>A</th><th>B</th></tr></table>', "raw_id");
    expect(result.sections.hints.map(entry => entry.label)).toEqual(["图片缺少替代文字", "表格缺少表头行", "代码围栏未注明语言"]);
    expect(result.sections.hints.map(entry => entry.offset)).toEqual(["![](/b)", "<table>", "~~~"].map(text => source.indexOf(text)));
  });
  it("only suggests headings past 15 minutes, with an uninterrupted section longer than eight minutes", () => {
    const text = "海".repeat(3150);
    expect(labels(read(text).sections.hints)).not.toContain("建议");
    expect(labels(read(text + text).sections.hints)).toContain("尚无正式标题");
    expect(labels(read("# Book\n\n" + text + text).sections.hints)).toContain("建议添加小标题");
    expect(labels(read("# Book\n\n" + text + "\n\n## Part two\n\n" + text).sections.hints)).not.toContain("建议");
    const bilingual = Array(5).fill('<p lang="en">' + "word ".repeat(650) + '</p>\n<p lang="zh">短句</p>').join("\n");
    expect(read(bilingual).sections.hints.filter(entry => entry.label.includes("建议")).map(entry => entry.viewport)).toEqual(["wide"]);
  });
});

describe("source-relative keep edits", () => {
  function apply(source: string, entry: ReportEntry, enabled: boolean) {
    const edit = keepEdit(source, entry.keep!, enabled);
    return edit ? source.slice(0, edit.start) + edit.text + source.slice(edit.end) : source;
  }
  it("round-trips one selected occurrence including CRLF and the author's blank lines", () => {
    const code = longCode.replaceAll("\n", "\r\n");
    const source = ["相同的例子", code, code].join("\r\n\r\n");
    const entry = read(source).sections.folds[1];
    expect(entry.offset).toBe(source.lastIndexOf(code));
    expect(apply(source, entry, false)).toBe(source);
    const kept = apply(source, entry, true);
    expect(kept).toBe(source.slice(0, source.lastIndexOf(code)) + "<!-- keep -->\r\n" + code);
    const report = read(kept);
    expect(report.sections.folds).toHaveLength(1);
    expect(apply(kept, report.sections.kept[0], true)).toBe(kept);
    expect(apply(kept, report.sections.kept[0], false)).toBe(source);
    const raw = "<!-- reading: as-is -->\r\n" + kept;
    expect(apply(raw, read(raw).sections.kept[0], false)).toBe("<!-- reading: as-is -->\r\n" + source);
    const spaced = kept.replace("<!-- keep -->\r\n", "<!--  keep -->  \r\n\r\n");
    expect(apply(spaced, read(spaced).sections.kept[0], false)).toBe(kept.replace("<!-- keep -->", ""));
  });
  it.each(["> ", "  "])("declines edits inside nested Markdown containers (%s)", prefix => {
    const source = (prefix === "  " ? "- example\n\n" : "") + longCode.split("\n").map(line => prefix + line).join("\n");
    const entry = read(source).sections.folds[0];
    expect(entry.offset).toBe(source.indexOf("```js"));
    expect(entry.keep?.safe).toBe(false);
    expect(apply(source, entry, true)).toBe(source);
  });
  it("ignores markers inside fenced examples", () => {
    const result = read("```html\n<!-- keep -->\n```\n\n" + longCode);
    expect(result.sections.kept).toEqual([]);
    expect(result.sections.folds[0].keep?.marker).toBeUndefined();
  });
});
