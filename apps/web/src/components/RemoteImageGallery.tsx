"use client";

import { createContext, useCallback, useContext, useEffect, useId, useMemo, useState, type ReactNode } from "react";
import { assetUrl } from "@/lib/asset-url";
import { AuthorSessionError, canAuthorize, useAuthorSession } from "@/lib/author-session";
import { IMAGE_LIBRARY_UPDATED, readImageLibraryPage, type ImageLibraryPage, type ImageScope } from "@/lib/image-library";
import { AuthenticatedAssetImage } from "./AuthenticatedAssetImage";
import styles from "./RemoteImageGallery.module.css";

type LibraryVersion = { credential: string; revision: number; scope: ImageScope };
type Match = { id: string; version: LibraryVersion };
const accessEvents = new EventTarget();
const LibraryContext = createContext<{
  token: string; version: LibraryVersion; authorized: boolean; denied: boolean; galleryId: string;
  denyAccess: () => void; refresh: () => void;
  matches: Match[]; registerMatch: (id: string) => () => void;
} | null>(null);

export function ImageLibraryProvider({ scope, token, children }: { scope: ImageScope; token: string; children: ReactNode }) {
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
  const denyAccess = useCallback(() => {
    accessEvents.dispatchEvent(new CustomEvent("denied", { detail: { scope, credential } }));
  }, [scope, credential]);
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
  return <LibraryContext.Provider value={{ token, version, authorized, denied: deniedVersion === version,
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
  if (library.denied) return <section className={styles.gallery} id={library.galleryId} tabIndex={-1} aria-label="远程图库">
    <div className={styles.heading}><strong>远程图库</strong></div>
    <span className={styles.message} role="status">请检查登录状态或令牌
      <button type="button" onClick={library.refresh}>重试</button>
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
  const { version, token, galleryId, matches, denyAccess } = useImageLibrary();
  const [cursors, setCursors] = useState<(string | null)[]>([null]);
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<{ cursors: (string | null)[]; attempt: number; page?: ImageLibraryPage; error?: string }>();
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
        else setResult({ cursors, attempt, error: "远程图库暂不可用" });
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
      <Thumbnail id={id} token={token} label={`${matched ? "相同原图" : "远程图片"} ${index + 1}`} />
      {matched && <span aria-hidden="true" className={styles.check}>✓</span>}
    </li>
  );
  return (
    <section className={styles.gallery} id={galleryId} tabIndex={-1} aria-label="远程图库">
      <div className={styles.heading}>
        <strong>远程图库</strong>
        {(cursors.length > 1 || next != null) && <div className={styles.controls}>
          <button type="button" aria-label="上一页远程图片" disabled={cursors.length === 1}
            onClick={() => setCursors(cursors.slice(0, -1))}>‹</button>
          <button type="button" aria-label="下一页远程图片" disabled={next == null}
            onClick={() => { if (next != null) setCursors([...cursors, next]); }}>›</button>
        </div>}
      </div>
      {pinned.size > 0 && <ul aria-label="与所选文件相同的远程图片" className={styles.matches}>
        {Array.from(pinned, (id, index) => tile(id, index, true))}
      </ul>}
      {others.length > 0 && <ul className={styles.grid} aria-label="可浏览的远程图片">
        {others.map((id, index) => tile(id, index, false))}
      </ul>}
      {!current && <span className={styles.message} role="status">正在加载远程图片…</span>}
      {current?.error && <span className={styles.message} role="status">{current.error}
        <button type="button" onClick={() => setAttempt(value => value + 1)}>重试</button>
      </span>}
      {current?.page && !pinned.size && !others.length && <span className={styles.message} role="status">
        {cursors.length === 1 ? "暂无可预览的远程图片" : "本页暂无可预览的图片"}
      </span>}
    </section>
  );
}

function Thumbnail({ id, token, label }: { id: string; token: string; label: string }) {
  const { denyAccess } = useImageLibrary();
  const [failed, setFailed] = useState(false);
  if (failed) return <button type="button" className={styles.retry} aria-label={`重试：${label}`}
    onClick={() => setFailed(false)}>重试预览</button>;
  return <AuthenticatedAssetImage src={assetUrl(id, "album-thumb-sm")!} token={token} alt={label}
    loading="lazy" onAuthorizationDenied={denyAccess} onError={() => setFailed(true)} />;
}
