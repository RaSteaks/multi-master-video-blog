"use client";

import { useEffect, useSyncExternalStore, type ReactNode } from "react";

/**
 * A page's own entry in 页面工具, listed above the shared tools. PageTools stays free of
 * author identity: a page adds an entry only while it is relevant (the laboratory's
 * 展示布局 while its author manages it) and removes it on unmount.
 */
export type PageTool = {
  id: string;
  label: string;
  icon: ReactNode;
  value?: string;
  onSelect: () => void;
  /** A single-column article can show its chapters directly above the shared actions. */
  renderCompact?: (dismiss: () => void) => ReactNode;
};

/** Fired when the 页面工具 menu opens, so a page's own panel can step aside. */
export const PAGE_TOOLS_OPEN_EVENT = "page-tools-open";

const NONE: readonly PageTool[] = [];
let tools: readonly PageTool[] = NONE;
const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function publish(next: readonly PageTool[]) {
  tools = next;
  for (const listener of listeners) listener();
}

export function usePageTools() {
  return useSyncExternalStore(subscribe, () => tools, () => NONE);
}

/** Lists `tool` in 页面工具 while the caller is mounted; null lists nothing. Memoize it. */
export function usePageTool(tool: PageTool | null) {
  useEffect(() => {
    if (!tool) return;
    publish([...tools.filter(item => item.id !== tool.id), tool]);
    return () => publish(tools.filter(item => item !== tool));
  }, [tool]);
}
