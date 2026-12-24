import { describe, expect, it } from "vitest";
import { homeSelection, readHomeCuration } from "../../../../shared/home-curation.cjs";

const videos = [1, 2, 3, 4, 5].map(id => ({ id }));

describe("homepage curation", () => {
  it("accepts legacy settings and doesn't mutate the list order", () => {
    const rule = readHomeCuration(undefined).videos;
    expect(rule).toEqual({ mode: "auto", ids: [] });
    expect(homeSelection("videos", { ...rule, ids: [5] }, [], videos)).toEqual(videos);
    expect(videos[0].id).toBe(1);
  });
  it("prefers explicit order, drops stale references and fills only unoccupied slots", () => {
    const choices = [{ id: 81 }, ...videos];
    const rule = { ids: [4, 99, 81], mode: "mixed" } as const;
    expect(homeSelection("videos", { mode: rule.mode, ids: [...rule.ids] }, choices, videos).map(item => item.id))
      .toEqual([4, 81, 1, 2, 3]);
    expect(homeSelection("videos", { mode: "manual", ids: [...rule.ids] }, choices, videos).map(item => item.id))
      .toEqual([4, 81]);
    expect(homeSelection("photos", { mode: "manual", ids: [7] }, [], videos)).toEqual([]);
  });
  it("keeps only trusted scalar fields, safe profile URLs and excerpts owned by a selected article", () => {
    const edit = { ...readHomeCuration(null),
      posts: { mode: "mixed", ids: [4, 4, "6", 8] }, summaries: { 4: "  摘录  ", 9: "旧摘录" },
      profile: { intro: "  关于我 ", github: "javascript:alert(1)", bilibili: "https://user:pw@example.com", unknown: "x" },
    };
    expect(() => readHomeCuration(edit, true)).toThrow();
    expect(readHomeCuration(edit)).toMatchObject({ posts: { ids: [4, 8] }, summaries: { 4: "摘录" }, profile: { intro: "关于我" } });
    expect(readHomeCuration(edit).profile).toEqual({ intro: "关于我" });
    expect(readHomeCuration(edit).summaries).toEqual({ 4: "摘录" });
  });
  it("rejects incomplete saves instead of resetting text from another tab", () => {
    const initial = readHomeCuration(null);
    for (const invalid of [{ profile: null }, { summaries: [] }, { summaries: undefined }, { profile: { intro: null } }]) {
      expect(() => readHomeCuration({ ...initial, ...invalid }, true)).toThrow();
    }
    expect(readHomeCuration(initial, true)).toEqual(initial);
  });
});
