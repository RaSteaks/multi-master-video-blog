import { describe, expect, it } from "vitest";
import { titlePhrases } from "./title-phrases";

describe("title phrases", () => {
  it("splits after Chinese clause punctuation, keeping the mark with its phrase", () => {
    expect(titlePhrases("多母版交付：从调色台到浏览器")).toEqual(["多母版交付：", "从调色台到浏览器"]);
    expect(titlePhrases("HLG 与 PQ：直播与点播的分岔路")).toEqual(["HLG 与 PQ：", "直播与点播的分岔路"]);
    expect(titlePhrases("色彩、曝光——还有耐心")).toEqual(["色彩、", "曝光——", "还有耐心"]);
  });

  it("leaves a title without such punctuation whole", () => {
    expect(titlePhrases("杜比视界 Profile 8.4 实测")).toEqual(["杜比视界 Profile 8.4 实测"]);
    expect(titlePhrases("")).toEqual([]);
  });
});
