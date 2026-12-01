import { describe, expect, it } from "vitest";
import { chineseDateParts, updateShowsYear } from "./article-date";

const text = (parts: [string, string][]) => parts.map(([figure, unit]) => `${figure} ${unit}`).join(" ");

describe("article dates", () => {
  it("reads a stored date as a long Chinese date without leading zeros", () => {
    expect(chineseDateParts("2026-11-30")).toEqual([["2026", "年"], ["11", "月"], ["30", "日"]]);
    expect(text(chineseDateParts("2026-03-05"))).toBe("2026 年 3 月 5 日");
    expect(text(chineseDateParts("2026-12-02", false))).toBe("12 月 2 日");
  });

  it("repeats the year on an update only when it changed", () => {
    expect(updateShowsYear("2026-11-30", "2026-12-02")).toBe(false);
    expect(updateShowsYear("2025-12-30", "2026-01-02")).toBe(true);
    expect(updateShowsYear(null, "2026-01-02")).toBe(true);
  });
});
