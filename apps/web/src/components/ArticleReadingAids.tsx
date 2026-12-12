"use client";

import { useEffect, useEffectEvent, useRef, useState } from "react";
import type { OutlineItem } from "@/lib/article-outline";
import { parseReadingPosition, resolveReadingPosition, type ReadingBlock, type ReadingPosition } from "@/lib/reading-position";
import { scrollPageToElement } from "@/lib/reading-scroll";
import { ReadingValue, revealArticleTarget, useReadingMode, visibleReadingBlock } from "./ArticleReadingMode";
import styles from "./ArticleReading.module.css";

type Resume = { id: string; section?: OutlineItem; fraction: number };

/** Articles shorter than this get no resume prompt. */
const RESUME_MIN_MINUTES = 5;

/** Last block crossed by the reading line. Geometry is refreshed on layout
 * changes; a fast scroll through a long manuscript only searches cached tops. */
function crossed(tops: number[], line: number) {
  let low = 0;
  let high = tops.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (tops[mid] <= line + 1) low = mid + 1;
    else high = mid;
  }
  return low - 1;
}

export function ArticleReadingAids({ articleId, items, minutes, languageMinutes }: {
  articleId: number; items: OutlineItem[]; minutes: number; languageMinutes: Record<string, number>;
}) {
  const controls = useReadingMode();
  const language = controls && controls.mode !== "both" ? controls.languages[controls.mode === "original" ? 0 : 1] : undefined;
  const remember = (language ? languageMinutes[language] : minutes) >= RESUME_MIN_MINUTES;
  const ticks = useRef<HTMLElement>(null);
  const badge = useRef<HTMLSpanElement>(null);
  const [resume, setResume] = useState<Resume | null>(null);
  const [message, setMessage] = useState("");
  const dismiss = useRef<() => void>(() => {});
  const badgeText = useEffectEvent((item: OutlineItem) => language ? item.texts?.[language] ?? item.text : item.text);

  useEffect(() => {
    const article = document.querySelector<HTMLElement>("article.markdown-body");
    if (!article || (!remember && !items.length)) return;
    const elements = Array.from(article.querySelectorAll<HTMLElement>("[data-fingerprint][id]"));
    const byId = new Map(items.map(item => [item.id, item]));
    const headings = items.flatMap(item => {
      const target = document.getElementById(item.id);
      return target ? [target] : [];
    });
    let sectionId = elements[0]?.id ?? "";
    const blocks: ReadingBlock[] = elements.map(element => {
      if (byId.has(element.id)) sectionId = element.id;
      return { id: element.id, fingerprint: element.dataset.fingerprint!, sectionId };
    });
    const storeKey = `article-reading:v1:${articleId}`;
    let moved = false;
    let storageEnabled = remember;
    let lastSaved = "";
    let offer: Resume | null = null;
    // An incoming fragment chooses the landing position. Subsequent reading
    // and chapter jumps still update the bookmark while that fragment is in the URL.
    if (remember && !location.hash) {
      try {
        const saved = parseReadingPosition(localStorage.getItem(storeKey));
        const target = saved && resolveReadingPosition(saved, blocks);
        if (target) offer = { ...target, section: byId.get(target.sectionId) };
      } catch { storageEnabled = false; }
    }
    let waiting = Boolean(offer);
    setResume(offer);
    const parallel = article.querySelector("[data-pair-layout], [data-image-row]");
    let readingOrder = blocks;
    let tops: number[] = [];
    let heights: number[] = [];
    let sections: number[] = [];
    let line = 0;
    let bottom = 0;
    let frame = 0;
    let saveTimer = 0;
    let hideTimer = 0;
    let lastY = window.scrollY;
    let lastTime = performance.now();
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
    const tickLinks = Array.from(ticks.current?.querySelectorAll("a") ?? []);
    function measure() {
      const scroll = window.scrollY;
      const positions = elements.map((el, index) => ({ box: el.getBoundingClientRect(), block: blocks[index], visible: !el.closest("[hidden]") })).filter(entry => entry.visible && entry.box.height);
      // In adjacent columns a later source block can start higher, and one
      // column can continue after its neighbour ends. Resume against that height.
      if (parallel) positions.sort((a, b) => a.box.top - b.box.top || a.box.height - b.box.height);
      readingOrder = positions.map(position => position.block);
      const boxes = positions.map(position => position.box);
      tops = boxes.map(box => box.top + scroll);
      heights = boxes.map(box => box.height);
      sections = headings.map(el => visibleReadingBlock(el).getBoundingClientRect().top + scroll);
      const bounds = article!.getBoundingClientRect();
      bottom = bounds.bottom + scroll;
      line = elements.length ? parseFloat(getComputedStyle(elements[0]).scrollMarginTop) || 0 : 0;
      const start = bounds.top + scroll - line;
      const range = Math.max(1, bottom - window.innerHeight - start);
      const sectionPositions = new Map(headings.map((el, i) => [el.id, sections[i]]));
      for (const link of tickLinks) {
        const top = sectionPositions.get(link.dataset.section!);
        if (top !== undefined) link.style.left = `${100 * Math.max(0, Math.min(1, (top - line - start) / range))}%`;
      }
      if (ticks.current) ticks.current.dataset.measured = "true";
      // A mobile TOC branch can change height in the frame after the fast
      // scroll. Refresh a visible badge against the new document offsets.
      if (badge.current?.dataset.visible === "true") labelBadge(crossed(sections, window.scrollY + line));
    }

    function save() {
      if (!storageEnabled || !moved) return;
      const position = window.scrollY + line;
      // Finished: forget the place, so the next visit does not offer to resume mid-article.
      if (window.scrollY + window.innerHeight >= bottom - 8) {
        if (waiting) { waiting = false; setResume(null); }
        if (lastSaved !== "done") {
          try { localStorage.removeItem(storeKey); lastSaved = "done"; } catch { storageEnabled = false; }
        }
        return;
      }
      if (waiting) return;
      const index = crossed(tops, position);
      if (index < 0) return;
      const block = readingOrder[index];
      const value: ReadingPosition = {
        sectionId: block.sectionId, fingerprint: block.fingerprint,
        fraction: Math.max(0, Math.min(1, (position - tops[index]) / Math.max(1, heights[index]))),
      };
      const serialized = JSON.stringify(value);
      if (lastSaved === serialized) return;
      try {
        localStorage.setItem(storeKey, serialized);
        lastSaved = serialized;
      } catch { storageEnabled = false; }
    }
    dismiss.current = () => {
      waiting = false;
      setResume(null);
      try { if (storageEnabled) localStorage.removeItem(storeKey); } catch { storageEnabled = false; }
    };
    function labelBadge(index: number) {
      if (!badge.current || index < 0) return;
      const item = byId.get(headings[index].id)!;
      badge.current.textContent = badgeText(byId.get(item.chapter) ?? item);
    }
    function hideBadge() { if (badge.current) badge.current.dataset.visible = "false"; }
    function update(now: number) {
      frame = 0;
      const y = window.scrollY;
      const speed = Math.abs(y - lastY) / Math.max(16, Math.min(100, now - lastTime));
      lastTime = now;
      lastY = y;
      const current = crossed(sections, y + line);
      if (speed >= 1.8 && current >= 0 && y + line < bottom && !reduced.matches && badge.current) {
        labelBadge(current);
        badge.current.dataset.visible = "true";
        window.clearTimeout(hideTimer);
        hideTimer = window.setTimeout(hideBadge, 260);
      } else if (badge.current?.dataset.visible === "true") labelBadge(current);
    }
    function scroll() {
      moved = true;
      if (!frame) frame = requestAnimationFrame(update);
      window.clearTimeout(saveTimer);
      saveTimer = window.setTimeout(save, 180);
    }
    function keydown(event: KeyboardEvent) {
      if (event.defaultPrevented || event.isComposing || event.repeat || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey
        || (event.key !== "j" && event.key !== "k")) return;
      const target = event.target;
      if (target instanceof HTMLElement && (target.isContentEditable ||
        target.closest('input, textarea, select, [role="textbox"], [role="dialog"], dialog, video, audio'))) return;
      const current = crossed(sections, window.scrollY + line);
      const section = headings[current + (event.key === "j" ? 1 : -1)];
      if (!section) return;
      const next = visibleReadingBlock(section);
      event.preventDefault();
      revealArticleTarget(next);
      next.focus({ preventScroll: true });
      scrollPageToElement(next);
    }
    function fragmentChanged() {
      if (location.hash && waiting) { waiting = false; setResume(null); }
    }
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(article);
    const shell = article.closest("main");
    if (shell) observer.observe(shell);
    const toc = shell?.querySelector(".article-toc");
    if (toc) observer.observe(toc);
    const header = document.querySelector(".site-header");
    if (header) observer.observe(header);
    document.addEventListener("article-layout", measure);
    window.addEventListener("resize", measure);
    window.addEventListener("scroll", scroll, { passive: true });
    window.addEventListener("pagehide", save);
    window.addEventListener("hashchange", fragmentChanged);
    document.addEventListener("keydown", keydown);
    // pushState on an enhanced TOC link does not fire hashchange.
    document.addEventListener("click", fragmentChanged);
    return () => {
      save();
      observer.disconnect();
      cancelAnimationFrame(frame);
      window.clearTimeout(hideTimer);
      window.clearTimeout(saveTimer);
      document.removeEventListener("article-layout", measure);
      window.removeEventListener("resize", measure);
      window.removeEventListener("scroll", scroll);
      window.removeEventListener("pagehide", save);
      window.removeEventListener("hashchange", fragmentChanged);
      document.removeEventListener("keydown", keydown);
      document.removeEventListener("click", fragmentChanged);
    };
  }, [articleId, items, remember]);

  useEffect(() => {
    let timeout = 0;
    let mounted = true;
    function feedback(text: string) {
      if (!mounted) return;
      setMessage(text);
      window.clearTimeout(timeout);
      timeout = window.setTimeout(() => setMessage(""), 2200);
    }
    function copy(event: MouseEvent) {
      if (event.button || event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return;
      const link = event.target instanceof Element ? event.target.closest<HTMLAnchorElement>("article .paragraph-link") : null;
      if (!link) return;
      event.preventDefault();
      if (!navigator.clipboard?.writeText) { location.hash = link.hash; feedback("可从地址栏复制段落链接"); return; }
      navigator.clipboard.writeText(link.href).then(() => feedback("已复制段落链接"), () => {
        if (mounted) { location.hash = link.hash; feedback("可从地址栏复制段落链接"); }
      });
    }
    document.addEventListener("click", copy, true);
    return () => { mounted = false; window.clearTimeout(timeout); document.removeEventListener("click", copy, true); };
  }, []);

  return <>
    {items.length > 0 && <nav ref={ticks} className={styles.ticks} aria-label="阅读进度章节">
      {items.filter(item => item.id === item.chapter).map(item => {
        const id = language ? item.targets?.[language] ?? item.id : item.id;
        const text = language ? item.texts?.[language] ?? item.text : item.text;
        return <a key={item.id} href={`#${encodeURIComponent(id)}`} data-section={item.id} title={text} aria-label={text} />;
      })}
    </nav>}
    <span ref={badge} className={styles.fastChapter} aria-hidden="true" />
    {remember && resume && <div className={styles.resume}>
      <button type="button" onClick={() => {
        const saved = document.getElementById(resume.id);
        const target = saved && visibleReadingBlock(saved);
        if (target) { revealArticleTarget(target); target.focus({ preventScroll: true }); scrollPageToElement(target, resume.fraction); }
        dismiss.current();
      }}>继续阅读：<ReadingValue all={resume.section?.text ?? "开篇"} values={resume.section?.texts} /></button>
      <button type="button" aria-label="关闭继续阅读提示" onClick={() => dismiss.current()}>×</button>
    </div>}
    <span role="status" className={styles.copyStatus}>{message}</span>
  </>;
}
