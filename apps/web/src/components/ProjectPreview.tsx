"use client";

import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { WebsiteFrameStatus, WebsitePreview } from "@/lib/external-projects";
import { assetUrl } from "@/lib/asset-url";
import { AuthenticatedAssetImage } from "./AuthenticatedAssetImage";
import styles from "./Projects.module.css";

export function ProjectPreview({ project, active, auto, coverOverride, fallback, responsive }: {
  project: WebsitePreview; active: boolean; auto?: boolean; coverOverride?: string; fallback?: ReactNode; responsive?: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [scale, setScale] = useState(0);
  const [frameHeight, setFrameHeight] = useState(800);
  const [status, setStatus] = useState<WebsiteFrameStatus>("loading");
  const [loadedCover, setLoadedCover] = useState<string>();
  const src = project.preview_url || project.url;
  const cover = coverOverride || assetUrl(project.cover_image, "content-card");
  const allowed = active && project.preview_enabled && new URL(src).origin !== location.origin;
  useEffect(() => {
    const element = ref.current;
    // A large exhibition preview has room for the site's own breakpoints.
    // Only small thumbnail templates need a scaled-down desktop viewport.
    if (!element || responsive) return;
    // Read once now: ResizeObserver stays silent while a route wipe pauses rendering.
    function resize(width: number, height: number) {
      if (!width) return;
      setScale(width / 1280);
      // Tall templates show more of the page, rather than stretching desktop pixels.
      setFrameHeight(Math.round(height * 1280 / width));
    }
    resize(element.clientWidth, element.clientHeight);
    const observer = new ResizeObserver(([entry]) => resize(entry.contentRect.width, entry.contentRect.height));
    observer.observe(element);
    return () => observer.disconnect();
  }, [responsive]);
  // A local or cached frame can finish before passive effects run. Reset
  // during commit so a fast load is never overwritten by "loading".
  useLayoutEffect(() => {
    setStatus("loading");
    if (!allowed) return;
    const timer = setTimeout(() => setStatus(current => current === "loading" ? "timeout" : current), 12_000);
    return () => clearTimeout(timer);
  }, [allowed, src]);
  // A cover replaces a timed-out frame. Coverless frames can still paint while they have a slot.
  const showFrame = allowed && (responsive || scale > 0) && status !== "error" && (status !== "timeout" || !cover);
  const pending = auto && !cover && showFrame && status === "loading";
  return <div ref={ref} className={styles.preview} data-media-pending={pending ? "" : undefined}
    data-preview-state={allowed ? status : "idle"}>
    {/* Keep an explicit fallback under a slow or unavailable cover. */}
    {cover && loadedCover !== cover && fallback}
    {cover ? <AuthenticatedAssetImage src={cover} token={project.published ? undefined : ""} alt="" loading="lazy"
      onLoad={fallback ? () => setLoadedCover(cover) : undefined} />
      : fallback ?? <div className={styles.placeholder} aria-hidden="true"><span>{websiteHost(project.url)}</span></div>}
    {showFrame ? <div inert aria-hidden="true" className={styles.previewFrame}
      style={{ opacity: !cover || status === "unverified" ? 1 : 0 }}>
      <iframe key={src} src={src} title={`${project.title}动态预览`} tabIndex={-1}
        width={responsive ? "100%" : 1280} height={responsive ? "100%" : frameHeight}
        style={responsive ? undefined : { transform: `scale(${scale})` }}
        sandbox="allow-scripts allow-same-origin" referrerPolicy="no-referrer"
        allow="autoplay 'none'; fullscreen 'none'; camera 'none'; microphone 'none'; geolocation 'none'"
        // A late load can recover from timeout. Load can also report a browser error page.
        onLoad={() => setStatus("unverified")}
        onError={() => setStatus("error")} />
    </div> : null}
  </div>;
}

/** A coverless site is named by its address until (or unless) its live frame paints. */
function websiteHost(url: string) {
  try {
    return new URL(url).hostname.replace(/^www\./, "") || "网站";
  } catch {
    return "网站";
  }
}
