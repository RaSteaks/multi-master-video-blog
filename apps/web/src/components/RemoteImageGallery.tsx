"use client";

import { createContext, useCallback, useContext, useEffect, useId, useMemo, useState, type ReactNode } from "react";
import { assetUrl } from "@/lib/asset-url";
import { AuthorSessionError, canAuthorize, useAuthorSession } from "@/lib/author-session";
import { IMAGE_LIBRARY_UPDATED, readImageLibraryPage, type ImageLibraryPage, type ImageScope } from "@/lib/image-library";
import { AuthenticatedAssetImage } from "./AuthenticatedAssetImage";
import styles from "./RemoteImageGallery.module.css";

const copy = {
  zh: {
    title: "远程图库", denied: "请检查登录状态或令牌", retry: "重试", unavailable: "远程图库暂不可用",
    match: "相同原图", image: "远程图片", previous: "上一页远程图片", next: "下一页远程图片",
    matches: "与所选文件相同的远程图片", images: "可浏览的远程图片", loading: "正在加载远程图片…",
    empty: "暂无可预览的远程图片", emptyPage: "本页暂无可预览的图片", retryPreview: "重试预览",
  },
  en: {
    title: "Image library", denied: "Check your session or token", retry: "Retry", unavailable: "Image library unavailable",
    match: "Matching original", image: "Library image", previous: "Previous images", next: "Next images",
    matches: "Images matching the selected files", images: "Available images", loading: "Loading images…",
    empty: "No images to preview", emptyPage: "No previews on this page", retryPreview: "Retry preview",
  },
};

type LibraryVersion = { credential: string; revision: number; scope: ImageScope };
type Match = { id: string; version: LibraryVersion };
const accessEvents = new EventTarget();

// A save can be the first request rejected after token rotation. Only invalidate
// previews belonging to the credential that actually made the request.
export function denyImageLibraryAccess(scope: ImageScope, credential: string) {
  accessEvents.dispatchEvent(new CustomEvent("denied", { detail: { scope, credential } }));
}

const LibraryContext = createContext<{
  lang: keyof typeof copy;
  token: string; version: LibraryVersion; authorized: boolean; denied: boolean; galleryId: string;
  denyAccess: () => void; refresh: () => void;
  matches: Match[]; registerMatch: (id: string) => () => void;
} | null>(null);

export function ImageLibraryProvider({ scope, token, children, lang = "zh" }: {
  scope: ImageScope; token: string; children: ReactNode; lang?: keyof typeof copy;
}) {
  const session = useAuthorSession();
  const credential = token.trim() || (session.author ? session.csrf : "");
  // Hydration sees the server snapshot even if another part of the page has already signed in.
  const authorized = canAuthorize(token, scope === "article" ? "article" : "upload", session);
  const galleryId = useId();
  const [revision, setRevision] = useState(0);
  const version = useMemo(() => ({ scope, credential, revision }), [scope, credential, revision]);
  const [deniedVersion, setDeniedVersion] = useState<LibraryVersion>();
  const [matches, setMatches] = useState<Match[]>([]);
  const refresh = useCallback(() => setRevision(current => current + 1), []);
  const denyAccess = useCallback(() => denyImageLibraryAccess(scope, credential), [scope, credential]);
  useEffect(() => {
    function onDenied(event: Event) {
      const identity = (event as CustomEvent<Pick<LibraryVersion, "scope" | "credential">>).detail;
      if (identity.scope === version.scope && identity.credential === version.credential) setDeniedVersion(version);
    }
    accessEvents.addEventListener("denied", onDenied);
    window.addEventListener(IMAGE_LIBRARY_UPDATED, refresh);
    return () => {
      accessEvents.removeEventListener("denied", onDenied);
      window.removeEventListener(IMAGE_LIBRARY_UPDATED, refresh);
    };
  }, [version, refresh]);
  const registerMatch = useCallback((id: string) => {
    // Cover and attachments can select the same original. Each selection releases its own claim.
    const match = { id, version };
    setMatches(current => [match, ...current]);
    return () => setMatches(current => current.filter(item => item !== match));
  }, [version]);
  return <LibraryContext.Provider value={{ lang, token, version, authorized, denied: deniedVersion === version,
    denyAccess, refresh, galleryId, matches, registerMatch }}>
    {children}
  </LibraryContext.Provider>;
}

export function useImageLibrary() {
  const library = useContext(LibraryContext);
  if (!library) throw new Error("Image library controls require an ImageLibraryProvider");
  return library;
}

export function RemoteImageGallery() {
  const library = useImageLibrary();
  if (!library.authorized) return null;
  const t = copy[library.lang];
  if (library.denied) return <section className={styles.gallery} id={library.galleryId} tabIndex={-1} aria-label={t.title}>
    <div className={styles.heading}><strong>{t.title}</strong></div>
    <span className={styles.message} role="status">{t.denied}
      <button type="button" onClick={library.refresh}>{t.retry}</button>
    </span>
  </section>;
  // Remount only the previews, preserving the current editor inputs and any selected files.
  return <GalleryPages key={JSON.stringify(library.version)} />;
}

export function ImageLibraryLink({ className }: { className: string }) {
  const { authorized, galleryId } = useImageLibrary();
  return authorized ? <a className={className} href={`#${galleryId}`}>浏览远程图库</a> : null;
}

function GalleryPages() {
  const { version, token, galleryId, matches, denyAccess, lang } = useImageLibrary();
  const t = copy[lang];
  const [cursors, setCursors] = useState<(string | null)[]>([null]);
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<{ cursors: (string | null)[]; attempt: number; page?: ImageLibraryPage; error?: boolean }>();
  const current = result?.cursors === cursors && result.attempt === attempt ? result : undefined;
  useEffect(() => {
    const controller = new AbortController();
    // Avoid sending partial manual tokens while the author is still typing.
    const timer = window.setTimeout(async () => {
      try {
        const page = await readImageLibraryPage(version.scope, token, cursors[cursors.length - 1], controller.signal);
        if (!controller.signal.aborted) setResult({ cursors, attempt, page });
      } catch (error) {
        if (controller.signal.aborted) return;
        if (error instanceof AuthorSessionError) denyAccess();
        else setResult({ cursors, attempt, error: true });
      }
    }, token ? 250 : 0);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [version, token, cursors, attempt, denyAccess]);

  const pinned = new Set(matches.filter(match => match.version === version).map(match => match.id));
  const others = current?.page?.ids.filter(id => !pinned.has(id)) ?? [];
  const next = current?.page?.nextCursor;
  const tile = (id: string, index: number, matched: boolean) => (
    <li key={id} id={matched ? `${galleryId}-${id}` : undefined} tabIndex={matched ? -1 : undefined}
      className={styles.tile} data-matched={matched || undefined}>
      <Thumbnail id={id} token={token} label={`${matched ? t.match : t.image} ${index + 1}`} />
      {matched && <span aria-hidden="true" className={styles.check}>✓</span>}
    </li>
  );
  return (
    <section className={styles.gallery} id={galleryId} tabIndex={-1} aria-label={t.title}>
      <div className={styles.heading}>
        <strong>{t.title}</strong>
        {(cursors.length > 1 || next != null) && <div className={styles.controls}>
          <button type="button" aria-label={t.previous} disabled={cursors.length === 1}
            onClick={() => setCursors(cursors.slice(0, -1))}>‹</button>
          <button type="button" aria-label={t.next} disabled={next == null}
            onClick={() => { if (next != null) setCursors([...cursors, next]); }}>›</button>
        </div>}
      </div>
      {pinned.size > 0 && <ul aria-label={t.matches} className={styles.matches}>
        {Array.from(pinned, (id, index) => tile(id, index, true))}
      </ul>}
      {others.length > 0 && <ul className={styles.grid} aria-label={t.images}>
        {others.map((id, index) => tile(id, index, false))}
      </ul>}
      {!current && <span className={styles.message} role="status">{t.loading}</span>}
      {current?.error && <span className={styles.message} role="status">{t.unavailable}
        <button type="button" onClick={() => setAttempt(value => value + 1)}>{t.retry}</button>
      </span>}
      {current?.page && !pinned.size && !others.length && <span className={styles.message} role="status">
        {cursors.length === 1 ? t.empty : t.emptyPage}
      </span>}
    </section>
  );
}

function Thumbnail({ id, token, label }: { id: string; token: string; label: string }) {
  const { denyAccess, lang } = useImageLibrary();
  const t = copy[lang];
  const [failed, setFailed] = useState(false);
  if (failed) return <button type="button" className={styles.retry} aria-label={`${t.retry} ${label}`}
    onClick={() => setFailed(false)}>{t.retryPreview}</button>;
  return <AuthenticatedAssetImage src={assetUrl(id, "album-thumb-sm")!} token={token} alt={label}
    loading="lazy" onAuthorizationDenied={denyAccess} onError={() => setFailed(true)} />;
}
