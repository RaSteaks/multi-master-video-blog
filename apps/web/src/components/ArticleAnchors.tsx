"use client";

import { revealArticleTarget } from "./ArticleReadingMode";
import { useEffect } from "react";
import { cancelReadingScroll, isPlainPrimaryClick, scrollPageToElement } from "@/lib/reading-scroll";

// App Router can remount articles on Back within the same document.
let checkedDocumentFragment = false;

/**
 * In-article #links — footnotes, their back-references and cross-references to headings —
 * use the same eased page jump as the TOC instead of the browser's fixed smooth scrolling.
 * Renders nothing; works on posts with or without a TOC.
 */
export function ArticleAnchors() {
  useEffect(() => {
    // WebKit can look for the fragment while the streamed article is still hidden.
    // Recover a missed landing once the headings have layout. Leave restored
    // scroll positions and readers who have already moved where they are.
    const hash = location.hash;
    const landing = checkedDocumentFragment ? 0 : requestAnimationFrame(() => {
      checkedDocumentFragment = true;
      if (!hash || location.hash !== hash || window.scrollY !== 0) return;
      const navigation = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
      if (navigation && (navigation.type !== "navigate" || new URL(navigation.name).pathname !== location.pathname)) return;
      const target = fragmentTarget(hash);
      if (target?.closest(".markdown-body") && target.getBoundingClientRect().top >= window.innerHeight) {
        target.scrollIntoView({ block: "start", behavior: "instant" });
      }
    });

    function onClick(event: MouseEvent) {
      if (event.defaultPrevented || !isPlainPrimaryClick(event)) return;
      const link = (event.target as Element | null)?.closest?.<HTMLAnchorElement>('a[href^="#"]');
      if (!link || !link.closest(".markdown-body")) return;
      const target = fragmentTarget(link.hash);
      if (!target) return;
      event.preventDefault();
      revealArticleTarget(target);
      // The history entry a native anchor click would add, so Back returns to the reference.
      if (location.hash !== link.hash) history.pushState(history.state, "", link.hash);
      // Focus moves only to targets that can hold it (e.g. a footnote's back-reference link).
      if (target.matches("a[href], button, input, select, textarea, [tabindex]")) {
        target.focus({ preventScroll: true });
      }
      scrollPageToElement(target);
    }
    document.addEventListener("click", onClick);
    return () => {
      cancelAnimationFrame(landing);
      document.removeEventListener("click", onClick);
      cancelReadingScroll();
    };
  }, []);
  return null;
}

function fragmentTarget(hash: string) {
  const id = hash.slice(1);
  if (!id) return null;
  try {
    return document.getElementById(decodeURIComponent(id));
  } catch {
    // Literal percent signs in a Markdown anchor need not form an escape.
    return document.getElementById(id);
  }
}
