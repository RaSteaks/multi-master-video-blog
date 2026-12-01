"use client";

import { useEffect, useState } from "react";
import { createArticleViewRecorder } from "@/lib/article-views";

type AnalyticsItemType = "post" | "video";
type AnalyticsEventType = "view" | "play";

type AnalyticsEvent = {
  eventType: AnalyticsEventType;
  itemType: AnalyticsItemType;
  itemId: number;
  masterId?: number | null;
  path?: string;
  referrer?: string;
  dedupeKey?: string;
  dedupeMs?: number;
};

const VISITOR_ID_KEY = "multi-master-video-blog.visitor-id";
const DEDUPE_PREFIX = "multi-master-video-blog.analytics.";

export function AnalyticsTracker({
  itemType,
  itemId,
}: {
  itemType: "video";
  itemId: number;
}) {
  useEffect(() => {
    trackAnalyticsEvent({
      eventType: "view",
      itemType,
      itemId,
      dedupeKey: `view:${itemType}:${itemId}:${window.location.pathname}`,
      dedupeMs: 2000,
    });
  }, [itemId, itemType]);

  return null;
}

export function trackAnalyticsEvent(event: AnalyticsEvent) {
  if (typeof window === "undefined") return;

  const dedupeKey =
    event.dedupeKey ||
    `${event.eventType}:${event.itemType}:${event.itemId}:${event.masterId || ""}`;
  if (isRecentDuplicate(dedupeKey, event.dedupeMs ?? 2000)) {
    return;
  }

  const body = analyticsBody(event);

  if (navigator.sendBeacon) {
    const sent = navigator.sendBeacon(
      "/api/analytics/events",
      new Blob([body], { type: "application/json" }),
    );
    if (sent) return;
  }

  void fetch("/api/analytics/events", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
    keepalive: true,
  }).catch(() => {});
}

function analyticsBody(event: AnalyticsEvent) {
  return JSON.stringify({
    eventType: event.eventType,
    itemType: event.itemType,
    itemId: event.itemId,
    masterId: event.masterId ?? null,
    visitorId: getVisitorId(),
    path: event.path || window.location.pathname,
    referrer: event.referrer || document.referrer || "",
  });
}

function getVisitorId() {
  try {
    const existing = window.localStorage.getItem(VISITOR_ID_KEY);
    if (existing) return existing;

    const next =
      window.crypto?.randomUUID?.() ||
      `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    window.localStorage.setItem(VISITOR_ID_KEY, next);
    return next;
  } catch {
    return "";
  }
}

function isRecentDuplicate(key: string, dedupeMs: number) {
  try {
    const storageKey = `${DEDUPE_PREFIX}${key}`;
    const now = Date.now();
    const previous = Number(window.sessionStorage.getItem(storageKey) || 0);
    if (previous && now - previous < dedupeMs) {
      return true;
    }

    window.sessionStorage.setItem(storageKey, String(now));
    return false;
  } catch {
    return false;
  }
}

const recordArticleView = createArticleViewRecorder({
  storage: () => window.sessionStorage,
  async deliver(id) {
    const response = await fetch("/api/analytics/events", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: analyticsBody({ itemType: "post", eventType: "view", itemId: id }),
      keepalive: true,
    });
    if (!response.ok) return { ok: false };
    const reply: { views?: unknown } | null = await response.json().catch(() => null);
    return { ok: true, views: reply?.views };
  },
});

/** The CMS-backed About page shares the article's session marker without displaying a counter. */
export function ArticleViews({ id, track, initialViews }: {
  id: number;
  track: boolean;
  initialViews?: number;
}) {
  const [recorded, setRecorded] = useState<number | null>(null);
  useEffect(() => {
    if (!track) return;
    let active = true;
    recordArticleView(id).then(views => {
      if (active && views !== null) setRecorded(views);
    }, () => { /* Keep the server-rendered total when analytics is unavailable. */ });
    return () => { active = false; };
  }, [id, track]);
  if (initialViews === undefined) return null;
  const views = Math.max(initialViews, recorded ?? 0);
  return <><data value={views}>{views.toLocaleString("zh-CN")}</data> 次阅读</>;
}
