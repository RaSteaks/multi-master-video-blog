"use client";

import { createContext, use, useCallback, useContext, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { articleFragmentId, cancelReadingScroll, readingLine } from "@/lib/reading-scroll";
import { usePageTool } from "@/lib/page-tools-registry";
import { TitlePhrases } from "./TitlePhrases";

type Role = "original" | "translation" | "both";
type Controls = { languages: string[]; mode: Role; select: (mode: Role) => void };
const Mode = createContext<Controls | null>(null);
export const useReadingMode = () => useContext(Mode);

// This self-contained function is also serialized into the parser-blocking script.
// Read article data from attributes (never interpolate author text into JavaScript).
function initialMode(root: HTMLElement): Role {
  const langs = root.dataset.readingLanguages?.split(" ") ?? [];
  if (langs.length !== 2) return "both";
  let stored: string | null = null;
  try { stored = localStorage.getItem("reading-language:" + [...langs].sort().join("/")); } catch { /* Private storage. */ }
  const primary = langs.includes("zh") ? "zh" : langs[1];
  const choice = stored === "both" || langs.includes(stored ?? "") ? stored :
    matchMedia("(min-width: 1440px)").matches ? "both" : primary;
  return choice === langs[0] ? "original" : choice === langs[1] ? "translation" : "both";
}
const bootstrap = `{const r=document.currentScript.parentElement;r.dataset.readingMode=(${initialMode.toString()})(r)}`;

function applyMode(root: HTMLElement, mode: Role) {
  root.dataset.readingMode = mode;
  const probe = document.createElement("div");
  probe.setAttribute("hidden", "until-found");
  const findable = String(probe.hidden) === "until-found" && "onbeforematch" in probe;
  for (const el of root.querySelectorAll<HTMLElement>("[data-pair-role]")) {
    if (mode === "both" || el.dataset.pairRole === mode || el.hasAttribute("data-reading-keep")) {
      el.removeAttribute("hidden");
      el.removeAttribute("aria-hidden");
    } else {
      el.setAttribute("hidden", findable ? "until-found" : "");
      el.setAttribute("aria-hidden", "true");
    }
  }
  root.dispatchEvent(new Event("article-layout", { bubbles: true }));
}

/** Enhanced anchors, resume and editor image location all reveal the same enclosing layers. */
export function revealArticleTarget(target: Element) {
  let opened = false;
  for (let node: Element | null = target; node; node = node.parentElement) {
    if (node instanceof HTMLDetailsElement && !node.open) { node.open = true; opened = true; }
  }
  const hidden = target.closest("[data-pair-role][hidden]");
  if (hidden) hidden.dispatchEvent(new Event("article-reveal", { bubbles: true }));
  return opened || Boolean(hidden);
}

/** Keep geometry meaningful for a saved or inferred landmark in the inactive column. */
export function visibleReadingBlock(node: HTMLElement) {
  const hidden = node.closest<HTMLElement>("[data-pair][hidden]");
  return hidden?.parentElement?.querySelector<HTMLElement>(`[data-pair="${hidden.dataset.pair}"]:not([hidden])`) ?? node;
}

function positionAnchor(root: HTMLElement, scroller: HTMLElement | null) {
  const body = root.querySelector("article");
  if (!body) return;
  const line = scroller ? scroller.getBoundingClientRect().top : readingLine(body);
  const bounds = body.getBoundingClientRect();
  if (line < bounds.top || line >= bounds.bottom) return;
  let anchor: HTMLElement | undefined;
  let top = -Infinity;
  let height = 0;
  // Lists have a single shareable ID. Inside a pair, use the paragraph's own
  // height even when its first line coincides with the start of the list.
  const anchors = body.querySelectorAll<HTMLElement>('[data-fingerprint][id], [data-pair-layout="blocks"] > [data-pair-role]');
  for (const node of anchors) {
    if (node.closest("[hidden]")) continue;
    const box = node.getBoundingClientRect();
    if (!box.height || box.top > line + 1 || box.top < top) continue;
    if (!node.hasAttribute("data-fingerprint") && box.bottom < line) continue;
    // Parallel blocks can start together; the taller one still contains the
    // reading line after its shorter neighbour has ended.
    if (box.top === top && !anchor?.contains(node) && box.height <= height) continue;
    anchor = node;
    top = box.top;
    height = box.height;
  }
  if (!anchor) return;
  const node = anchor;
  // Translations can occupy very different heights. Preserve the reading
  // fraction inside a paragraph, and the original gap when between blocks.
  const offset = line - top;
  return () => {
    const box = visibleReadingBlock(node).getBoundingClientRect();
    const adjusted = offset <= height ? offset * box.height / height : box.height + offset - height;
    const delta = box.top + adjusted - line;
    (scroller ?? window).scrollBy({ top: delta, behavior: "instant" });
  };
}

export function ArticleReader({ children, languages, articleKey, revision, className, sent }: {
  children: ReactNode; languages: string[]; articleKey: string; revision?: object; className?: string; sent?: Promise<void>;
}) {
  // A long article comes from the server in many pieces. Shown one by one, each needs a
  // script to take its place, and without scripts the page would end after the first.
  if (sent) use(sent);
  const root = useRef<HTMLDivElement>(null);
  const [mode, setMode] = useState<Role>("both");
  const choices = useRef(new Map<string, Role>());
  const signature = languages.join(" ");
  const preview = revision !== undefined;
  const update = useCallback((next: Role, preserve: boolean) => {
    if (!root.current) return;
    const scroller = preview ? root.current.closest<HTMLElement>('[role="region"]') : null;
    const restore = preserve && positionAnchor(root.current, scroller);
    cancelReadingScroll();
    applyMode(root.current, next);
    setMode(next);
    if (restore) restore();
  }, [preview]);

  useLayoutEffect(() => {
    const scope = root.current!;
    const media = matchMedia("(min-width: 1440px)");
    const initial = () => update(signature ? choices.current.get(signature) ?? initialMode(scope) : "both", false);
    initial();
    scope.dataset.readingReady = "true";
    function reveal() { update("both", false); }
    function showPair(event: MouseEvent) {
      const button = event.target instanceof Element && event.target.closest("[data-show-pair]");
      if (!button) return;
      const group = button.closest("[data-pair-layout], table");
      const target = group?.querySelector<HTMLElement>("[data-pair-role][hidden]");
      update("both", true);
      if (target) {
        target.tabIndex = -1;
        target.focus({ preventScroll: true });
      }
    }
    function fragment() {
      if (!location.hash || preview) return;
      const target = document.getElementById(articleFragmentId(location.hash));
      if (target && scope.contains(target) && revealArticleTarget(target)) target.scrollIntoView({ behavior: "instant" });
    }
    const folds = Array.from(scope.querySelectorAll<HTMLDetailsElement>("details[data-reading-fold]"));
    const key = (el: HTMLDetailsElement) => `reading-fold:${articleKey}:${el.dataset.foldKey}`;
    folds.forEach(el => {
      try { el.open = sessionStorage.getItem(key(el)) === "open"; } catch { el.open = false; }
    });
    let printState: boolean[] | undefined;
    function print() {
      if (printState) return;
      printState = folds.map(el => el.open);
      folds.forEach(el => { el.open = true; });
    }
    function afterPrint() {
      printState?.forEach((open, i) => { folds[i].open = open; });
      printState = undefined;
    }
    function toggle(e: Event) {
      const el = e.target;
      if (printState || !(el instanceof HTMLDetailsElement) || !el.dataset.readingFold) return;
      try { sessionStorage.setItem(key(el), el.open ? "open" : "closed"); } catch { /* Native toggle still works. */ }
    }
    scope.addEventListener("click", showPair);
    scope.addEventListener("toggle", toggle, true);
    scope.addEventListener("article-reveal", reveal);
    scope.addEventListener("beforematch", reveal);
    window.addEventListener("hashchange", fragment);
    window.addEventListener("beforeprint", print);
    window.addEventListener("afterprint", afterPrint);
    media.addEventListener("change", initial);
    fragment();
    return () => {
      scope.removeEventListener("click", showPair);
      scope.removeEventListener("toggle", toggle, true);
      scope.removeEventListener("article-reveal", reveal);
      scope.removeEventListener("beforematch", reveal);
      media.removeEventListener("change", initial);
      window.removeEventListener("hashchange", fragment);
      window.removeEventListener("beforeprint", print);
      window.removeEventListener("afterprint", afterPrint);
    };
  }, [update, signature, articleKey, preview, revision]);

  const controls = useMemo<Controls | null>(() => {
    if (!signature) return null;
    const langs = signature.split(" ");
    return { languages: langs, mode, select(next) {
      choices.current.set(signature, next);
      if (!preview) {
        const value = next === "both" ? "both" : langs[next === "original" ? 0 : 1];
        try { localStorage.setItem("reading-language:" + [...langs].sort().join("/"), value); } catch { /* Current visit still works. */ }
      }
      update(next, true);
    } };
  }, [signature, mode, preview, update]);
  const tool = useMemo(() => controls && !preview ? {
    id: "reading-language", label: "阅读语言", icon: <span aria-hidden="true">文</span>,
    onSelect: () => root.current?.querySelector<HTMLInputElement>(".reading-language input:checked")?.focus(),
    renderCompact: () => <LanguageRadios controls={controls} />,
  } : null, [controls, preview]);
  usePageTool(tool);
  return <Mode.Provider value={controls}><div ref={root} className={className} data-reading-languages={signature} suppressHydrationWarning>
    {/* Without the React reveal scripts, late segments stay at the end of the
        document. Show the article, count and navigation there, without the
        pending placeholders or the inline separator on a detached count. */}
    {!preview && <noscript><style>{`
      body > div[hidden]:has([data-reading-languages], [data-article-views], .article-neighbours) { display: block !important; }
      @supports not selector(:has(*)) { body > div[hidden][id^="S:"] { display: block !important; } }
      body > div[hidden] > :is([data-article-views], .article-neighbours) {
        position: relative; z-index: 1; width: min(780px, calc(100% - 40px)); margin: 0 auto 32px;
      }
      body > div[hidden] > [data-article-views] { display: block; }
      body > div[hidden] > [data-views-separator], [data-views-pending],
      [data-route-loading], .reading-language { display: none !important; }
      .page-transition { min-height: 0; }
    `}</style></noscript>}
    {signature && !preview ? <script dangerouslySetInnerHTML={{ __html: bootstrap }} /> : null}
    {children}
  </div></Mode.Provider>;
}

export function LanguageSwitcher() {
  const controls = useReadingMode();
  return controls ? <LanguageRadios controls={controls} /> : null;
}
function LanguageRadios({ controls }: { controls: Controls }) {
  const name = useId();
  const names = new Intl.DisplayNames("zh", { type: "language" });
  const roles = (["original", "both", "translation"] as const);
  return <span className="reading-language" role="radiogroup" aria-label="阅读语言"
    onKeyDown={event => {
      // Leave native arrow-key selection intact inside the page-tools menu.
      if (event.key.startsWith("Arrow")) event.stopPropagation();
    }}>
    {roles.map(role => <label key={role}><input type="radio" name={name} value={role}
      checked={controls.mode === role} onChange={() => controls.select(role)} />
      <span>{role === "both" ? "对照" : names.of(controls.languages[role === "original" ? 0 : 1])}</span></label>)}
  </span>;
}

/** CSS selects the same server-rendered values before hydration and after a switch. */
export function ReadingValue({ all, values, phrases = false }: { all: string | number; values?: Record<string, string | number>; phrases?: boolean }) {
  const controls = useReadingMode();
  const value = (v: string | number) => {
    if (typeof v === "number") return <data value={v}>{v}</data>;
    return phrases ? <TitlePhrases title={v} /> : v;
  };
  if (!values || !controls) return <>{value(all)}</>;
  return <><span data-mode-value="both">{value(all)}</span>{controls.languages.map((lang, i) =>
    <span key={lang} data-mode-value={i ? "translation" : "original"}>{value(values[lang])}</span>)}</>;
}
