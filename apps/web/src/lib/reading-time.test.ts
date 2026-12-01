import { describe, expect, it } from "vitest";
import { readingMinutes } from "./reading-time";

const han = (count: number) => "字".repeat(count);
const words = (count: number) => Array.from({ length: count }, () => "word").join(" ");

describe("article reading time", () => {
  it("reads 400 CJK characters a minute and rounds up", () => {
    expect(readingMinutes(han(2400))).toBe(6);
    expect(readingMinutes(han(2401))).toBe(7);
  });

  it("reads 200 English words a minute, mixed with Chinese", () => {
    expect(readingMinutes(words(1200))).toBe(6);
    expect(readingMinutes(`${han(2000)}\n\n${words(200)}`)).toBe(6);
  });

  it("counts code as words at the English rate", () => {
    const code = "```js\n" + Array.from({ length: 50 }, () => "const a = b;").join("\n") + "\n```";
    // js + 150 identifiers = 151 words, about 0.76 minutes, with 400 characters of prose.
    expect(readingMinutes(`${han(400)}\n\n${code}`)).toBe(2);
  });

  it("keeps the words of code comparisons that look like HTML tags", () => {
    // 7 words a line: if a b c d return e. Stripping "<b && c>" as a tag would leave 5.
    const block = "```js\n" + Array.from({ length: 100 }, () => "if (a<b && c>d) return e;").join("\n") + "\n```";
    expect(readingMinutes(block)).toBe(4);
    expect(readingMinutes("`a<b && c>d` " + han(396))).toBe(2);
  });

  it("never estimates less than one minute", () => {
    for (const content of [null, undefined, "", "  \n", "# 标题"]) expect(readingMinutes(content)).toBe(1);
  });

  it("skips URLs, image sources, HTML tags and 3DGS embed configs", () => {
    const markup = [
      `![封面](https://example.com/${words(400).replaceAll(" ", "/")}.png)`,
      `[链接](https://example.com/${words(400).replaceAll(" ", "/")})`,
      `<div class="${words(400)}"></div>`,
      "```3dgs\n" + words(400) + "\n```",
      `https://example.com/${words(400).replaceAll(" ", "/")}`,
    ].join("\n\n");
    expect(readingMinutes(`${han(398)}${markup}`)).toBe(1);
  });
});
