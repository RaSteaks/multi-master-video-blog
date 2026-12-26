"use client";

import { useEffect, useRef } from "react";
import { articleFragmentId } from "@/lib/reading-scroll";

/** Keep formatting, including lists, code and links, in the visual copy.
 * Only the canonical note owns fragment targets and interactive controls. */
export function ArticleSidenotes() {
  const rail = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const margin = rail.current;
    const article = margin?.parentElement;
    if (!article || !margin) return;
    const viewport = matchMedia("screen and (min-width: 1800px)");
    let stop: (() => void) | undefined;
    function refresh() {
      stop?.();
      if (!viewport.matches || !margin || !article) return;
      const notes = new Map(Array.from(article.querySelectorAll<HTMLElement>("section[data-footnotes] li[id]"))
        .map(note => [note.id, note]));
      const pairs = Array.from(article.querySelectorAll<HTMLAnchorElement>("sup > a[data-footnote-ref]")).flatMap(ref => {
        const target = notes.get(articleFragmentId(ref.hash));
        if (!target) return [];
        const body = target.cloneNode(true) as HTMLElement;
        body.querySelectorAll("[data-footnote-backref], .paragraph-link, .code-block-bar").forEach(node => node.remove());
        for (const el of body.querySelectorAll("[id], [name], [data-fingerprint], [data-image-state]")) {
          for (const attr of ["id", "name", "data-fingerprint", "data-image-state"]) el.removeAttribute(attr);
        }
        const note = document.createElement("div");
        note.className = "article-sidenote";
        if (target.lang) note.lang = target.lang;
        const number = document.createElement("strong");
        number.textContent = ref.textContent;
        note.append(number, ...Array.from(body.childNodes));
        margin.append(note);
        return [{ ref, note }];
      });
      if (!pairs.length) return;
      let frame = 0;
      function measure() {
        frame = 0;
        const origin = margin!.getBoundingClientRect().top;
        const positions = pairs.map(({ ref, note }) => ({
          top: ref.getBoundingClientRect().top - origin,
          visible: !ref.closest("[hidden]") && ref.getClientRects().length > 0, height: note.offsetHeight,
        }));
        let bottom = 0;
        for (const [index, position] of positions.entries()) {
          const note = pairs[index].note;
          note.style.visibility = position.visible ? "" : "hidden";
          if (!position.visible) continue;
          const top = Math.max(bottom, position.top);
          note.style.top = top + "px";
          bottom = top + position.height + 12;
        }
        article!.style.setProperty("--sidenote-end", bottom + "px");
      }
      function schedule() {
        if (!frame) frame = requestAnimationFrame(measure);
      }
      const observer = new ResizeObserver(schedule);
      observer.observe(article);
      for (const { note } of pairs) observer.observe(note);
      document.addEventListener("article-layout", schedule);
      article.addEventListener("toggle", schedule, true);
      article.addEventListener("load", schedule, true);
      measure();
      stop = () => {
        observer.disconnect();
        cancelAnimationFrame(frame);
        document.removeEventListener("article-layout", schedule);
        article.removeEventListener("toggle", schedule, true);
        article.removeEventListener("load", schedule, true);
        article.style.removeProperty("--sidenote-end");
        margin.replaceChildren();
      };
    }
    refresh();
    viewport.addEventListener("change", refresh);
    return () => { stop?.(); viewport.removeEventListener("change", refresh); };
  }, []);
  return <div ref={rail} className="article-sidenotes" aria-hidden="true" inert />;
}
