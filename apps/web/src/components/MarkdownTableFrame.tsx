"use client";

import { useEffect, useRef, type ReactNode } from "react";

export function MarkdownTableFrame({ children }: { children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const region = box.current;
    if (!region) return;
    const measure = () => region.parentElement?.toggleAttribute("data-overflow", region.scrollWidth > region.clientWidth + 1);
    // Late images and fonts can resize the table independently of its viewport.
    const observer = new ResizeObserver(measure);
    observer.observe(region);
    if (region.firstElementChild) observer.observe(region.firstElementChild);
    measure();
    return () => observer.disconnect();
  }, []);
  return (
    <div className="markdown-table-frame" data-width="wide">
      <div className="markdown-table" ref={box} role="region" aria-label="表格内容" tabIndex={0}>
        {children}
      </div>
      <small className="markdown-table-hint">可横向滑动</small>
    </div>
  );
}
