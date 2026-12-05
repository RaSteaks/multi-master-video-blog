import { DomUtils, parseDocument } from "htmlparser2";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { GitHubContributions } from "../components/GitHubContributions";
import { getGitHubContributions, initialContributions, parsePublicCalendar, type ContributionCalendar } from "./github-contributions";

const cachedRead = vi.hoisted(() => vi.fn<() => Promise<ContributionCalendar>>());
vi.mock("next/cache", () => ({ unstable_cache: () => cachedRead }));

// An extra calendar week and reversed tooltips exercise the date window and ID association.
const dates = Array.from({ length: 371 }, (_, index) =>
  new Date(Date.UTC(2023, 11, 26 + index)).toISOString().slice(0, 10));
const cells = dates.map((date, i) =>
  `<td data-level="${i === 65 ? 4 : 0}" data-date="${date}" id="cell-${i}"></td>`);
const tips = dates.map((_, i) =>
  `<tool-tip for="cell-${i}">${i === 65 ? "1,234 contributions" : "No contributions"} on this date.</tool-tip>`);
const calendarHtml = `<table><tr>${cells.join("")}</tr></table>${tips.toReversed().join("")}`;

describe("public GitHub calendar", () => {
  it("renders both halves of each level, including the midpoint in the lower shade", () => {
    const calendar = { login: "fixture", through: "2024-01-10",
      counts: [0, 1, 3, 5, 6, 8, 9, 10, 11, 15],
      levels: [0, 1, 1, 1, 2, 2, 3, 3, 4, 4] };
    const html = renderToStaticMarkup(createElement(GitHubContributions, { calendar }));
    const buttons = DomUtils.getElementsByTagName("button", parseDocument(html));
    expect(buttons.map(button => button.attribs["data-shade"])).toEqual(
      ["0", "1", "1", "2", "3", "4", "5", "6", "7", "8"]);
  });

  it("selects 365 UTC dates, including leap day, and keeps GitHub's published levels", () => {
    const result = parsePublicCalendar(calendarHtml, new Date("2024-12-31T01:59:59+08:00"));
    expect(result.through).toBe("2024-12-30");
    expect(result.counts).toHaveLength(365);
    expect(result.counts[59]).toBe(1234);
    expect(result.levels[59]).toBe(4);
    expect(result.counts.reduce((a, b) => a + b)).toBe(1234);
  });

  it("keeps the last complete day during GitHub's midnight rollover", () => {
    expect(parsePublicCalendar(calendarHtml, new Date("2024-12-31T00:01Z")).through).toBe("2024-12-30");
  });

  it("rejects missing cells, unreadable counts and stale upstream pages", () => {
    const now = new Date("2024-12-30T12:00Z");
    for (const html of [calendarHtml.replace(cells[65], ""), calendarHtml.replace(tips[65], ""),
      calendarHtml.replace("1,234 contributions", "unknown")]) {
      expect(() => parsePublicCalendar(html, now)).toThrow(/Incomplete/);
    }
    expect(() => parsePublicCalendar(calendarHtml, new Date("2025-01-10T00:00Z"))).toThrow(/Incomplete/);
  });

  it("shares a cold read and retains the last complete calendar during an outage", async () => {
    const read = Promise.withResolvers<ContributionCalendar>();
    const live = { ...initialContributions, counts: [...initialContributions.counts] };
    live.counts[live.counts.length - 1]++;
    cachedRead.mockReturnValueOnce(read.promise).mockRejectedValueOnce(new Error("GitHub unavailable"));
    const first = getGitHubContributions(), second = getGitHubContributions();
    expect(cachedRead).toHaveBeenCalledTimes(1);
    read.resolve(live);
    expect(await first).toBe(live);
    expect(await second).toBe(live);
    expect(await getGitHubContributions()).toBe(live);
    expect(await getGitHubContributions()).toBe(live);
    expect(cachedRead).toHaveBeenCalledTimes(2);
  });
});
