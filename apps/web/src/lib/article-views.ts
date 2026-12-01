/**
 * Article view counting: a reader's first open of a published article in a browser
 * session counts once. Refreshes and later visits in that session, and draft
 * previews, do not. The API keeps the per-article total and sends it back.
 */
const MARKER_PREFIX = "multi-master-video-blog.analytics.post-view:";

export type ViewMarkerStorage = Pick<Storage, "getItem" | "setItem">;
export type ViewDelivery = { ok: boolean; views?: unknown };

/** Only published articles count, and never on a draft-preview site. */
export function countsArticleView(published: boolean | number | null | undefined, draftPreview: boolean) {
  return !draftPreview && (published === true || published === 1);
}

/** A total the API sent, or null when the reply carried none. */
export function viewTotal(views: unknown) {
  return typeof views === "number" && Number.isSafeInteger(views) && views >= 0 ? views : null;
}

/**
 * Records one view per article per session and resolves to the latest known total
 * (null when counted but no total is known). Storage holds the session marker; the
 * in-memory map shares an in-flight request between remounts and stands in for
 * storage the browser has disabled, for the life of this document.
 */
export function createArticleViewRecorder({ storage, deliver }: {
  storage: () => ViewMarkerStorage | null | undefined;
  deliver: (id: number) => Promise<ViewDelivery>;
}) {
  const recorded = new Map<number, Promise<number | null>>();
  const read = (key: string) => {
    try { return storage()?.getItem(key) ?? null; } catch { return null; }
  };
  const write = (key: string, value: string) => {
    try { storage()?.setItem(key, value); } catch { /* The in-memory record still covers this document. */ }
  };

  return function recordArticleView(id: number): Promise<number | null> {
    const existing = recorded.get(id);
    if (existing) return existing;
    const key = `${MARKER_PREFIX}${id}`;
    const marker = read(key);
    if (marker !== null) return Promise.resolve(/^\d+$/.test(marker) ? Number(marker) : null);

    const request = deliver(id).then(response => {
      if (!response.ok) throw new Error("The article view was not recorded.");
      const total = viewTotal(response.views);
      // Delivery marks the session, whatever the reply carries: an API without totals still counted it.
      write(key, total === null ? "" : String(total));
      return total;
    }).catch(error => {
      recorded.delete(id); // An undelivered view stays eligible on the next visit.
      throw error;
    });
    recorded.set(id, request);
    return request;
  };
}
