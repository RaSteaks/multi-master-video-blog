import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Root } from "hast";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { renderArticleMarkdown } from "../components/MarkdownContent";
import { articleImageSize, imageRowTracks } from "./article-media";
import { detectArticlePairs } from "./article-pairs";

const en = "We left the train at the last station and waited for the next boat.";
const zh = "我们在最后一站下了火车，走到码头，等候下一艘进港的小船。";
const ja = "私たちは最後の駅で電車を降りて、次の船が来るまで港で待ちました。";
const repeated = (value: string, count = 5) => Array(count).fill(value).join("\n\n");
const fixture = (name: string) => readFileSync(join(__dirname, "__fixtures__/messy-articles", name), "utf8");
function render(children: string) {
  const { body, pairing } = renderArticleMarkdown({ children });
  return { html: renderToStaticMarkup(body), ...pairing };
}

describe("parallel reading", () => {
  it("keeps short bilingual titles paired when a glossary and prose use different Chinese locale tags", () => {
    const source = "# 海岸 / The Shore\n\n" + repeated(en + "\n\n" + zh) +
      "\n\n| English | 中文 |\n|---|---|\n| coast | 海岸 |";
    const result = renderArticleMarkdown({ children: source }, false, undefined, "海岸");
    expect(result.pairing.pairCount).toBe(6);
    expect(result.translatedTitle?.texts).toEqual({ zh: "海岸", en: "The Shore" });
    expect(result.duplicate).toBe(true);
  });

  it("finds quote, list, heading and short bilingual labels without moving the heading or br", () => {
    const source = fixture("coastal-translation.md");
    const result = render(source);
    expect(result.confidence).toBeGreaterThanOrEqual(.9);
    expect(result.html).toMatch(/<li\b[^>]*>\s*<div data-pair-layout="blocks"/);
    expect(result.html).toContain('data-pair-layout="heading"');
    expect(result.html).toContain('data-pair-layout="cell"');
    expect(result.html).toContain("<br/>");
    expect(result.html).toContain(" / ");
    expect(result.html).toContain('data-image-row="true"');
    expect(result.languages).toEqual(["en", "zh"]);
  });

  it("distinguishes English and French from their words and keeps ambiguous Latin text unpaired", () => {
    const result = render(fixture("english-french.md"));
    expect(result.pairCount).toBe(5);
    expect(result.confidence).toBe(.9);
    expect(result.languages).toEqual(["en", "fr"]);
    expect(render(repeated("Paris central.\n\nParis centre.")).html).not.toContain("data-pair=");
  });

  it("lets Japanese be the first language and the quotation be the translation", () => {
    const result = render(repeated(ja + "\n\n> " + zh));
    expect(result.languages).toEqual(["ja", "zh"]);
    expect(result.html).toMatch(/<blockquote[^>]*data-pair-role="translation"/);
  });

  it("accepts explicit language tags for other pairs, including language-labelled tables", () => {
    expect(render(repeated('<p lang="sw">Leo.</p>\n<p lang="fi">Tänään.</p>')).confidence).toBe(1);
    const result = render("| Français | English |\n| --- | --- |\n" + Array(5).fill("| gare | station |").join("\n"));
    expect(result.languages).toEqual(["fr", "en"]);
    expect(result.html.match(/<td[^>]*data-pair-role=/g)).toHaveLength(10);
    expect(result.html).not.toContain('data-pair-layout="blocks"');
    expect(render("| Suomi | Svenska |\n| --- | --- |\n" + Array(5).fill("| talo | hus |").join("\n")).languages).toEqual(["fi", "sv"]);
  });

  it("keeps all columns when a single row cannot follow the header mapping", () => {
    const header = "<thead><tr><th>English</th><th>中文</th></tr></thead>";
    const complete = "<tr><td>coast</td><td>海岸</td></tr>".repeat(5);
    for (const row of [
      "<tr><td>tide</td><td></td></tr>",
      "<tr><td colspan='2'>Shared note</td></tr>",
      "<tr><td lang='zh'>海岸</td><td lang='en'>coast</td></tr>",
      "<tr><td lang='en'>Harbour</td><td lang='zh'>This is another observation about the tide on the coast.</td></tr>",
      "<tr><!-- keep --><td>wave</td><td>波浪</td></tr>",
    ]) {
      const source = "<table>" + header + "<tbody>" + complete + row + "</tbody></table>";
      const result = render(repeated(en + "\n\n" + zh, 12) + "\n\n" + source);
      expect(result.confidence).toBeGreaterThanOrEqual(.9);
      const table = result.html.slice(result.html.indexOf("<table"));
      expect(table).toContain("<th>English");
      expect(table).toContain("<th>中文</th>");
      expect(table).not.toContain("data-pair-role");
    }
  });

  it("requires sustained coverage and at least five pairs, including unknown prose in the denominator", () => {
    for (const source of [
      "> " + en + "\n\n" + zh,
      "| ID | No |\n| --- | --- |\n" + Array(5).fill("| item | 420 |").join("\n"),
      repeated(zh, 16) + "\n\n" + repeated("> " + en + "\n\n" + zh, 3),
      repeated(en + "\n\n" + zh, 4),
      repeated(en + "\n\n" + zh) + "\n\n" + repeated("未翻译。", 8),
    ]) {
      expect(render(source).confidence).toBe(0);
      expect(render(source).html).not.toContain("data-pair=");
    }
  });

  it("can analyse a frozen source tree without altering it", () => {
    const tree: Root = { type: "root", children: Array.from({ length: 10 }, (_, i) => ({
      type: "element", tagName: "p", properties: {}, children: [{ type: "text", value: i % 2 ? zh : en }],
    })) };
    const original = JSON.stringify(tree);
    expect(detectArticlePairs(Object.freeze(tree)).summary.pairCount).toBe(5);
    expect(JSON.stringify(tree)).toBe(original);
  });
});

describe("intrinsic image rows", () => {
  it("sizes tracks in proportion and rejects unknown geometry, extreme ratios and runs over four", () => {
    expect(imageRowTracks([1.5, 2])).toBe("minmax(0, 1.5000fr) minmax(0, 2.0000fr)");
    for (const ratios of [[1], [1, 0], [1, NaN], [1, 5], [.5, 2, 2, 2], [1, 1, 1, 1, 1]]) {
      expect(imageRowTracks(ratios)).toBeUndefined();
    }
  });
  it("uses uncropped CMS dimensions and preserves the author's geometry", () => {
    const sizes = new Map([["photo", { width: 1200, height: 800 }]]);
    expect(articleImageSize("/api/assets/photo", 300, undefined, sizes)).toEqual({ width: 300, height: 200 });
    expect(articleImageSize("/api/assets/photo", 300, 400, sizes)).toEqual({ width: 300, height: 400 });
    expect(articleImageSize("/api/assets/photo", "50%", undefined, sizes)).toBeUndefined();
    expect(articleImageSize("/api/assets/photo?key=crop", undefined, undefined, sizes)).toBeUndefined();
  });
  it("keeps interrupted images stacked and preserves preview image positions inside a row", () => {
    const image = '<img width="320" height="200" src="/land.jpg" alt="山">';
    expect(render([image, "正文", image].join("\n\n")).html).not.toContain("data-image-row");
    const source = repeated(image, 2);
    const offsets: (number | undefined)[] = [];
    const preview = renderArticleMarkdown({ children: source, components: {
      img: ({node}) => { offsets.push(node?.position?.start.offset); return null; },
    } }, true);
    expect(renderToStaticMarkup(preview.body)).toContain("data-image-row");
    expect(offsets).toEqual([0, source.lastIndexOf(image)]);
  });
});
