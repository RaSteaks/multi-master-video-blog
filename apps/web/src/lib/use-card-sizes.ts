"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { CardSize } from "./project-card-size";

/**
 * Sizes the author is changing in 自由网格, ahead of the CMS. A draft shows at once;
 * `commit` saves it (after `delay` ms, so a held arrow key sends one request), one
 * request per card at a time with the newest size winning. A failed save drops the
 * draft, which returns the card to its saved size, and says so.
 */
export function useCardSizes(save: (id: number, size: CardSize) => Promise<void>) {
  const [drafts, setDrafts] = useState<ReadonlyMap<number, CardSize>>(() => new Map());
  const [error, setError] = useState("");
  const [announcement, setAnnouncement] = useState("");
  const unsent = useRef(new Map<number, CardSize>());
  const sending = useRef(new Set<number>());
  const timers = useRef(new Map<number, ReturnType<typeof setTimeout>>());
  const saveRef = useRef(save);
  useEffect(() => { saveRef.current = save; });

  const change = useCallback((id: number, size: CardSize | null) => setDrafts(current => {
    if (!size && !current.has(id)) return current;
    const next = new Map(current);
    if (size) next.set(id, size); else next.delete(id);
    return next;
  }), []);

  const flush = useCallback(async function send(id: number) {
    clearTimeout(timers.current.get(id));
    timers.current.delete(id);
    const size = unsent.current.get(id);
    if (!size || sending.current.has(id)) return;
    unsent.current.delete(id);
    sending.current.add(id);
    try {
      await saveRef.current(id, size);
      if (!unsent.current.has(id)) {
        change(id, null);
        setAnnouncement("尺寸已保存");
      }
    } catch (cause) {
      clearTimeout(timers.current.get(id));
      timers.current.delete(id);
      unsent.current.delete(id);
      change(id, null);
      setAnnouncement("");
      // A reason from the API may lack a full stop; keep it a sentence of its own.
      const reason = cause instanceof Error && cause.message ? cause.message : "保存失败。";
      setError(`${/[。！？.!?]$/.test(reason) ? reason : `${reason}。`}已恢复之前的尺寸。`);
    } finally {
      sending.current.delete(id);
      if (unsent.current.has(id) && !timers.current.has(id)) void send(id);
    }
  }, [change]);

  const commit = useCallback((id: number, size: CardSize, delay = 0) => {
    change(id, size);
    setError("");
    unsent.current.set(id, size);
    clearTimeout(timers.current.get(id));
    timers.current.delete(id);
    if (delay) timers.current.set(id, setTimeout(() => void flush(id), delay));
    else void flush(id);
  }, [change, flush]);

  // Leaving the page must not lose a size waiting on its delay.
  useEffect(() => () => {
    for (const id of [...unsent.current.keys()]) void flush(id);
  }, [flush]);

  return { drafts, change, commit, error, announcement, announce: setAnnouncement };
}
