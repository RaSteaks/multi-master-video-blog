import { describe, expect, it } from "vitest";
import { countsArticleView, createArticleViewRecorder, type ViewDelivery } from "./article-views";

function session() {
  const values = new Map<string, string>();
  return { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => void values.set(key, value) };
}

function recorder(replies: ViewDelivery[], storage: () => ReturnType<typeof session> | null = (() => { const s = session(); return () => s; })()) {
  const sent: number[] = [];
  const record = createArticleViewRecorder({
    storage,
    deliver: async id => { sent.push(id); return replies.shift() ?? { ok: true, views: sent.length }; },
  });
  return { record, sent };
}

describe("article view counting", () => {
  it("counts only published articles outside draft preview", () => {
    expect(countsArticleView(true, false)).toBe(true);
    expect(countsArticleView(1, false)).toBe(true);
    for (const published of [false, 0, null, undefined]) expect(countsArticleView(published, false)).toBe(false);
    expect(countsArticleView(true, true)).toBe(false);
  });

  it("sends once per article per session and keeps the returned total", async () => {
    const { record, sent } = recorder([{ ok: true, views: 1248 }, { ok: true, views: 3 }]);
    expect(await record(1)).toBe(1248);
    expect(await record(1)).toBe(1248);
    expect(await record(2)).toBe(3);
    expect(sent).toEqual([1, 2]);
  });

  it("reads a refresh's marker from session storage instead of sending again", async () => {
    const storage = session();
    await recorder([{ ok: true, views: 7 }], () => storage).record(1);
    const refreshed = recorder([], () => storage);
    expect(await refreshed.record(1)).toBe(7);
    expect(refreshed.sent).toEqual([]);
  });

  it("shares one request between concurrent remounts", async () => {
    const { record, sent } = recorder([{ ok: true, views: 1 }]);
    expect(await Promise.all([record(1), record(1)])).toEqual([1, 1]);
    expect(sent).toEqual([1]);
  });

  it("retries a view that was not delivered", async () => {
    const storage = session();
    const first = recorder([{ ok: false }], () => storage);
    await expect(first.record(1)).rejects.toThrow();
    expect(await first.record(1)).toBe(2);
    expect(first.sent).toEqual([1, 1]);
  });

  it("marks a delivered view even when the reply has no total", async () => {
    const storage = session();
    const older = recorder([{ ok: true }], () => storage);
    expect(await older.record(1)).toBeNull();
    const refreshed = recorder([], () => storage);
    expect(await refreshed.record(1)).toBeNull();
    expect(refreshed.sent).toEqual([]);
  });

  it("still counts once per document when storage is disabled", async () => {
    const { record, sent } = recorder([{ ok: true, views: 5 }], () => { throw new Error("SecurityError"); });
    expect(await record(1)).toBe(5);
    expect(await record(1)).toBe(5);
    expect(sent).toEqual([1]);
  });
});
