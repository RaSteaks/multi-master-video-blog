"use client";

import { usePathname } from "next/navigation";
import { Fragment, useEffect, useState, type ReactNode } from "react";
import { ActionMenu, type ActionMenuItem } from "@/components/ActionMenu";
import { useCreateMenuBehavior } from "@/lib/create-menu-behavior";
import { PAGE_TOOLS_OPEN_EVENT, usePageTools } from "@/lib/page-tools-registry";

/**
 * Public tools have no knowledge of author identity, credentials or uploads. A page may
 * add its own entries (page-tools-registry), listed first; while it has one the menu
 * is available at any scroll position.
 */
export function PageTools() {
  const pathname = usePathname() || "/";
  const [open, setOpen] = useState(false);
  const pageTools = usePageTools();
  const [pastScreen, setPastScreen] = useState(false);
  const [notice, setNotice] = useState("");
  const behavior = useCreateMenuBehavior(open);
  const article = /^\/posts\/[^/]+$/.test(pathname);
  const [singleColumn, setSingleColumn] = useState(false);
  const video = /^\/videos\/[^/]+$/.test(pathname);
  const album = /^\/albums\/[^/]+$/.test(pathname);
  const list = ["/posts", "/videos", "/albums", "/project", "/about"].includes(pathname);
  const available = article || video || album || (list && (pastScreen || pageTools.length > 0));
  useEffect(() => {
    if (!article) return;
    // Matches the width where the article sidebar moves above the text.
    const layout = matchMedia("(max-width: 960px)");
    setSingleColumn(layout.matches);
    const update = () => {
      // Crossing into the sidebar layout removes the focused chapter link.
      // Return focus before switching layouts, as when dismissing with Escape.
      document.activeElement?.closest(".create-menu")?.querySelector<HTMLButtonElement>(".action-menu-trigger")?.focus({ preventScroll: true });
      setOpen(false);
      setSingleColumn(layout.matches);
    };
    layout.addEventListener("change", update);
    return () => layout.removeEventListener("change", update);
  }, [article]);
  useEffect(() => {
    const update = () => setPastScreen(scrollY > innerHeight);
    update(); setNotice("");
    window.addEventListener("scroll", update, { passive: true }); window.addEventListener("resize", update);
    return () => { window.removeEventListener("scroll", update); window.removeEventListener("resize", update); };
  }, [pathname]);
  useEffect(() => {
    function keydown(event: KeyboardEvent) {
      const target = event.target;
      // A 404 or error page under an article path has no page to act on; CSS hides the trigger there too.
      if (!available || behavior.hidden || event.defaultPrevented || event.isComposing || event.repeat
        || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || document.querySelector("dialog[open]")
        || document.querySelector("main[data-route-status]")
        || (target instanceof HTMLElement && (target.isContentEditable || target.closest("input, textarea, select")))) return;
      if (event.key.toLowerCase() === "n") { event.preventDefault(); setOpen(value => !value); }
    }
    document.addEventListener("keydown", keydown);
    return () => document.removeEventListener("keydown", keydown);
  }, [available, behavior.hidden]);
  useEffect(() => { if (!available) setOpen(false); }, [available]);
  // A page's own panel (the laboratory's 展示布局) steps aside for the menu.
  useEffect(() => { if (open) window.dispatchEvent(new Event(PAGE_TOOLS_OPEN_EVENT)); }, [open]);
  if (!available) return null;

  function copy(timed = false) {
    const url = new URL(location.href);
    const player = timed ? document.querySelector<HTMLVideoElement>(".player-shell video") : null;
    if (video) url.searchParams.delete("master");
    if (player) {
      url.searchParams.set("t", String(Math.floor(player.currentTime)));
      if (player.dataset.masterId) url.searchParams.set("master", player.dataset.masterId);
    } else url.searchParams.delete("t");
    if (!navigator.clipboard?.writeText) { setNotice("复制失败，请从地址栏复制链接。"); return; }
    void navigator.clipboard.writeText(url.href).then(() => setNotice("已复制"))
      .catch(() => setNotice("复制失败，请从地址栏复制链接。"));
  }
  const items: ActionMenuItem[] = [];
  const sections: ReactNode[] = [];
  for (const tool of pageTools) {
    if (article && singleColumn && tool.renderCompact) {
      sections.push(<Fragment key={tool.id}>{tool.renderCompact(() => setOpen(false))}</Fragment>);
    } else {
      items.push(tool);
    }
  }
  if (pastScreen && !video) items.push({ label: "回到顶部", icon: <ToolIcon path="m6 10 6-6 6 6M12 4v16" />,
    onSelect: () => window.scrollTo({ top: 0, behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth" }) });
  if (video && behavior.videoAvailable) items.push(
    { label: "全屏", icon: <ToolIcon path="M8 3H3v5M16 3h5v5M3 16v5h5M21 16v5h-5" />, onSelect: () => window.dispatchEvent(new Event("player-fullscreen")) },
    { label: "复制当前时间点链接", icon: <ToolIcon path="M12 6v6l4 2M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18" />, keepOpen: true, onSelect: () => copy(true) },
  );
  if (article || video || album) items.push({ label: "复制本页链接", icon: <ToolIcon path="M8 8h12v12H8ZM16 8V4H4v12h4" />, keepOpen: true, onSelect: () => copy() });
  return <ActionMenu className={`create-menu${behavior.hidden ? " create-menu--hidden" : ""}${behavior.retreated ? " create-menu--retreated" : ""}`}
    open={open} onOpenChange={setOpen} hidden={behavior.hidden} label="页面工具" placement="up" header={sections} groups={[{ items }]}
    trigger={<svg className="page-tools-swatches" width="26" height="26" viewBox="0 0 26 26" aria-hidden="true">
      <rect x="3.6" y="3.6" width="8.5" height="8.5" rx="1.1" />
      <rect x="13.9" y="3.6" width="8.5" height="8.5" rx="1.1" />
      <rect x="13.9" y="13.9" width="8.5" height="8.5" rx="1.1" />
      <rect x="3.6" y="13.9" width="8.5" height="8.5" rx="1.1" />
    </svg>}
    // The trigger is an icon: pointing at it or focusing it names it and its key.
    decoration={<span className="page-tools-hint" aria-hidden="true">页面工具<kbd>N</kbd></span>}
    footer={notice ? <p className="create-menu-notice" role="status">{notice}</p> : null} />;
}

function ToolIcon({ path }: { path: string }) {
  return <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={path} /></svg>;
}
