"use client";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import {
  Suspense,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type FormEvent,
  type MouseEvent,
} from "react";
import {
  AlbumRequestError,
  uploadAlbumFormData,
  type ManagedAlbum,
  type ManagedPhoto,
} from "@/lib/album-management";
import { describeFailure, homeShown, toggleHome } from "@/lib/album-workspace";
import { AlbumWorkspaceStore, useAlbumWorkspace } from "@/lib/album-workspace-store";
import { AlbumInfoPanel, AlbumWorkspaceBar, HomeToggle } from "@/components/AlbumWorkspace";
import { ActionMenu } from "@/components/ActionMenu";
import { BackLink } from "@/components/BackLink";
import { DockSelect } from "@/components/DockSelect";
import { SortableGrid } from "@/components/SortableGrid";
import { albumLayoutScript, justifyRows, readAlbumGridMetrics, type AlbumGridMetrics } from "@/lib/album-layout";
import { refreshStatus, requestAuthorSignIn, useAuthorDevice, useAuthorSession } from "@/lib/author-session";
import { ImageLibraryStatus } from "./ImageLibraryStatus";
import { ImageLibraryProvider, RemoteImageGallery } from "./RemoteImageGallery";
import { imageUsageText, type ImageUsage } from "@/lib/image-library";
import { AlbumPhotoUploader, MAX_FILE_BYTES, UploadIcon } from "@/components/AlbumPhotoUploader";
import { albumThumbSrcSet, assetUrl } from "@/lib/asset-url";
import {
  IDENTITY_TRANSFORM,
  aspectsMatch,
  axisOffset,
  boxIsVisible,
  createVelocityTracker,
  dismissProgress,
  dismissScale,
  flipTransform,
  gestureOutcome,
  lockGestureAxis,
  parseLayerTransform,
  swipeDuration,
  transformValue,
  untransformedBox,
  type GestureAxis,
  type LayerTransform,
} from "@/lib/lightbox-gesture";
import {
  canSpeculativelyPreload,
  createImagePreloader,
  neighborIndices,
  photoChangeKind,
  photoRangeSource,
  preferredPhotoRange,
  type ImagePreloader,
  type PhotoRange,
  type PreloadImage,
} from "@/lib/lightbox-media";
import { animateElement, prefersReducedMotion, readMotionTokens } from "@/lib/media-motion";
import styles from "./AlbumLightbox.module.css";
import { namedAlbumVersions, type AlbumVersion } from "@/lib/album-versions";
import { PhotoVersionEditor } from "./PhotoVersionEditor";
import { PhotoWipe } from "./PhotoWipe";
import { MediaSaveNotice } from "./MediaSaveNotice";
import { AuthenticatedAssetImage } from "./AuthenticatedAssetImage";

export type GalleryPhoto = {
  versions?: AlbumVersion[];
  id: number;
  sdrImage: string;
  hdrImage: string | null;
  hlgImage: string | null;
  thumbnailUrl: string;
  thumbnailSrcSet: string | null;
  /** SDR pixel size, when known, used to reserve the tile's space before the image loads. */
  width: number | null;
  height: number | null;
  sdrUrl: string;
  hdrUrl: string | null;
  hlgUrl: string | null;
  caption: string;
  altText: string;
  hdrTransfer: "pq" | "hlg" | null;
  hdrPrimaries: string | null;
  hdrBitDepth: number | null;
  filmStock: string | null;
  filmProcess: string | null;
  filmScanner: string | null;
  filmFrameFormat: string | null;
  published: boolean;
  sortOrder: number;
};

export type GalleryAlbum = {
  id: number;
  title: string;
  slug: string;
  description: string;
  coverImage: string | null;
  published: boolean;
  photos: GalleryPhoto[];
};

// The server snapshot also matches the existing script during hydration. A client
// navigation mounts only the grid; its layout effect measures before paint.
const subscribeToNothing = () => () => {};
function AlbumInitialLayout() {
  const initialHTML = useSyncExternalStore(subscribeToNothing, () => false, () => true);
  return initialHTML ? <script suppressHydrationWarning dangerouslySetInnerHTML={{ __html: albumLayoutScript }} /> : null;
}

export function AlbumGallery({
  initialAlbum,
  workspace = null,
  initialToken = "",
  draft = false,
}: {
  initialAlbum: GalleryAlbum;
  /** Start in the workspace with this data (a draft album, or a test harness). */
  workspace?: AlbumWorkspaceStore | null;
  /** A manual token for scripted checks; the author's session is used otherwise. */
  initialToken?: string;
  /** The album has no public page, so leaving the workspace returns to the list. */
  draft?: boolean;
}) {
  const router = useRouter();
  const author = useAuthorSession();
  const device = useAuthorDevice();
  const token = initialToken;
  const [store, setStore] = useState(workspace);
  const storeRef = useRef(store);
  useEffect(() => { storeRef.current = store; }, [store]);
  const snapshot = useAlbumWorkspace(store);
  const managedAlbum = snapshot?.data.album ?? null;
  const [entering, setEntering] = useState(false);
  const [entryError, setEntryError] = useState("");
  const [uploadOpen, setUploadOpen] = useState(false);
  const [finishing, setFinishing] = useState(false);
  const [editingPhoto, setEditingPhoto] = useState<ManagedPhoto | null>(null);
  const [lightboxIndex, setLightboxIndex] = useState<number | null>(null);
  const [failedHdr, setFailedHdr] = useState<Set<number>>(() => new Set());
  const [loadedRatios, setLoadedRatios] = useState<Record<string, number>>({});
  const lastTrigger = useRef<HTMLButtonElement | null>(null);
  const uploadPanelRef = useRef<HTMLDivElement | null>(null);
  const galleryRef = useRef<HTMLElement | null>(null);
  const gridRef = useRef<HTMLOListElement | null>(null);
  const entryRef = useRef<AbortController | null>(null);
  const [gridMetrics, setGridMetrics] = useState<AlbumGridMetrics | null>(null);
  // The lightbox morphs to and from the current photo's tile; null means it fades instead.
  const findTile = useCallback(
    (photoId: number) =>
      galleryRef.current?.querySelector<HTMLElement>(`[data-photo-tile="${photoId}"] img`) ?? null,
    [],
  );

  const managedPhotos = useMemo(
    () => managedAlbum?.photos.map(managedPhotoToGallery) ?? null,
    [managedAlbum],
  );
  const visibleAlbum = managedAlbum
    ? {
        id: managedAlbum.id,
        title: managedAlbum.title,
        slug: managedAlbum.slug,
        description: managedAlbum.description,
        coverImage: managedAlbum.coverImage,
        published: managedAlbum.published,
        photos: managedPhotos ?? [],
      }
    : initialAlbum;
  const photos = visibleAlbum.photos;
  const hdrCount = photos.filter((photo) => photo.hdrImage).length;
  const filmSummary = summarizeFilmStocks(photos);
  const homeOn = snapshot ? homeShown(snapshot.data) : null;
  const homeAvailable = Boolean(snapshot && snapshot.data.home !== undefined && managedAlbum?.published);

  const ratioOf = (photo: GalleryPhoto) => photo.width && photo.height
    ? photo.width / photo.height
    : loadedRatios[photo.sdrImage] ?? 4 / 5;
  const ratios = new Map(photos.map((photo) => [photo.id, ratioOf(photo)]));
  const hasPhotos = photos.length > 0;
  const managing = Boolean(snapshot);
  const visitor = !managing && !author.author;

  // Row breaks depend on the list's width, its CSS row heights (smaller in management)
  // and the window height, which caps every row so a photo fits on screen whole.
  useLayoutEffect(() => {
    const list = gridRef.current;
    if (!list) return;
    const measure = () => {
      const next = readAlbumGridMetrics(list);
      setGridMetrics((current) => (
        current && next && current.width === next.width && current.gap === next.gap
          && current.target === next.target && current.max === next.max ? current : next
      ));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(list);
    window.addEventListener("resize", measure);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [hasPhotos, managing]);

  /** Widths for the order on screen, which during a drag is the preview. */
  function arrangePhotos(ids: number[]) {
    if (!gridMetrics) return null;
    const { width, gap, target, max } = gridMetrics;
    const placed = justifyRows(ids.map((id) => ratios.get(id) ?? 4 / 5), width, gap, target, max);
    return new Map(ids.map((id, index) => [id, {
      "--album-photo-grow": 0,
      "--album-photo-width": `${placed[index * 2]}px`,
      "--album-photo-end": `${Math.max(0, placed[index * 2 + 1])}px`,
    } as CSSProperties]));
  }

  useEffect(() => {
    if (lightboxIndex !== null && lightboxIndex >= photos.length) {
      setLightboxIndex(photos.length ? photos.length - 1 : null);
    }
  }, [lightboxIndex, photos.length]);

  useEffect(() => {
    if (uploadOpen && managing) {
      uploadPanelRef.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
    }
  }, [uploadOpen, managing]);

  useEffect(() => () => {
    entryRef.current?.abort();
    entryRef.current = null;
    void storeRef.current?.flush();
  }, []);

  const manageHref = `/albums/${encodeURIComponent(initialAlbum.slug)}?manage`;
  const publicHref = `/albums/${encodeURIComponent(initialAlbum.slug)}`;

  /** Open the workspace: sign in if needed, then read the album with its drafts. */
  const enter = useCallback(async (upload: boolean) => {
    if (upload) setUploadOpen(true);
    if (storeRef.current || entryRef.current) return;
    const controller = new AbortController();
    entryRef.current = controller;
    setEntering(true);
    setEntryError("");
    try {
      const signedIn = Boolean(token.trim())
        || (await refreshStatus().catch(() => null))?.author;
      if (controller.signal.aborted) return;
      if (!signedIn) {
        // Without a session the address must not claim the workspace is open.
        // Only an author's device is offered the sign-in; a visitor just sees the album.
        router.replace(publicHref, { scroll: false });
        // Read the device mark now: on a first load this runs before the session store publishes it.
        const authorDevice = document.cookie.split(";").some(cookie => cookie.trim() === "author_device=1");
        if (authorDevice) requestAuthorSignIn(() => router.replace(upload ? `${publicHref}?action=upload` : manageHref, { scroll: false }));
        return;
      }
      const next = await AlbumWorkspaceStore.load(token, { id: initialAlbum.id }, controller.signal);
      if (controller.signal.aborted) return;
      // Mark it open now, so an address change in the same commit cannot load it twice.
      storeRef.current = next;
      setStore(next);
    } catch (cause) {
      if (controller.signal.aborted) return;
      setEntryError(`无法进入管理：${cause instanceof AlbumRequestError
        ? describeFailure(cause.status, cause.message, cause.code)
        : "网络连接中断，请检查网络后重试。"}`);
      router.replace(publicHref, { scroll: false });
    } finally {
      if (entryRef.current === controller) {
        entryRef.current = null;
        setEntering(false);
      }
    }
  }, [initialAlbum.id, manageHref, publicHref, router, token]);

  /** Back cancels entry even before a store exists. A held queue survives navigation in this tab. */
  const leave = useCallback((refresh = true) => {
    entryRef.current?.abort();
    entryRef.current = null;
    setEntering(false);
    setUploadOpen(false);
    const current = storeRef.current;
    if (!current) return;
    storeRef.current = null;
    setStore(null);
    setEditingPhoto(null);
    if (current.getSnapshot().pending) void current.flush();
    else current.dispose();
    if (refresh) router.refresh();
  }, [router]);

  async function finish() {
    if (!store) return;
    setFinishing(true);
    const saved = await store.flush();
    setFinishing(false);
    if (!saved) return;
    const album = store.getSnapshot().data.album;
    leave(false);
    if (!album.published) {
      router.push("/albums");
    } else {
      // A draft just published gets its public page at this same address.
      router.replace(publicHref, { scroll: false });
      router.refresh();
    }
  }

  function openLightbox(
    index: number,
    event: MouseEvent<HTMLButtonElement>,
  ) {
    lastTrigger.current = event.currentTarget;
    setLightboxIndex(index);
  }

  function closeLightbox() {
    setLightboxIndex(null);
    // Restore the opener without undoing scrolling or resizing that happened while the modal was open.
    window.setTimeout(() => lastTrigger.current?.focus({ preventScroll: true }), 0);
  }

  function deletePhoto(photo: GalleryPhoto) {
    if (!store) return;
    const confirmed = window.confirm(
      "确定从相簿删除这张照片吗？删除后无法撤销，其他位置仍在使用的原图会保留。",
    );
    if (confirmed) store.edit({ kind: "delete", photoId: photo.id });
  }

  const selectedPhoto =
    lightboxIndex === null ? null : photos[lightboxIndex] ?? null;

  return (
    <main
      ref={(element: HTMLElement | null) => {
        galleryRef.current = element;
      }}
      className={`shell shell-with-back-link page-stack album-detail${managing ? " is-managing" : ""}`}
    >
      <Suspense fallback={null}>
        {/* A draft has no public view to return to, so Back keeps its workspace. */}
        <AlbumManageRequest onEnter={enter} onLeave={draft ? keepWorkspace : leave} />
      </Suspense>
      <BackLink href="/albums" label="返回相簿" />
      <header className="album-detail-header">
        <div>
          <h1>{visibleAlbum.title}</h1>
          <p className="meta-line album-detail-meta">
            <data value={photos.length}>{photos.length}</data> 张照片
            {hdrCount ? <> · <data value={hdrCount}>{hdrCount}</data> 组 HDR</> : null}
            {filmSummary ? <> · {filmSummary}</> : null}
          </p>
          {visibleAlbum.description ? (
            <p className="summary">{visibleAlbum.description}</p>
          ) : null}
        </div>
        {!managing && device ? (
          <div className="album-detail-aside">
            <div className="album-detail-actions">
              <button
                type="button"
                className="album-action-button"
                disabled={entering}
                aria-busy={entering || undefined}
                onClick={() => author.author
                  ? router.push(manageHref, { scroll: false })
                  : requestAuthorSignIn(() => router.push(manageHref, { scroll: false }))}
              >
                <SlidersIcon />
                {entering ? "正在载入…" : "管理"}
              </button>
            </div>
            {entryError ? <p className="album-admin-feedback is-error" role="alert">{entryError}</p> : null}
          </div>
        ) : null}
      </header>

      {snapshot && store ? (
        <>
          <AlbumWorkspaceBar
            snapshot={snapshot}
            uploadOpen={uploadOpen}
            finishing={finishing}
            onUpload={() => setUploadOpen((open) => !open)}
            onDone={() => void finish()}
            onDismiss={store.dismiss}
          />
          {uploadOpen ? (
            <div id="album-upload-panel" className="album-workspace-upload" ref={uploadPanelRef}>
              <AlbumPhotoUploader
                albumId={snapshot.data.album.id}
                token={token}
                onClose={() => setUploadOpen(false)}
                onUploaded={async (message) => {
                  await store.reload();
                  store.notice(message);
                }}
              />
            </div>
          ) : null}
          <AlbumInfoPanel key={snapshot.data.album.id} data={snapshot.data} edit={store.edit} />
        </>
      ) : null}

      {photos.length ? (
        <><SortableGrid
          label="照片"
          className={`album-photo-grid${managing ? " album-photo-grid--managed" : ""}`}
          listRef={gridRef}
          listProps={{ "data-arranged": gridMetrics ? "" : undefined, suppressHydrationWarning: true }}
          enabled={managing}
          onReorder={(ids) => store?.edit({ kind: "order", photoIds: ids })}
          arrange={arrangePhotos}
          items={photos.map((photo, index) => {
            const isCover = visibleAlbum.coverImage === photo.sdrImage;
            const ratio = ratioOf(photo);
            const title = photo.caption || photo.altText || `第 ${index + 1} 张照片`;
            return {
              id: photo.id,
              title,
              props: {
                className: !photo.published ? "is-draft" : undefined,
                style: { "--album-photo-ratio": ratio } as CSSProperties,
                // The inline script below sets the row widths before hydration.
                suppressHydrationWarning: true,
              },
              content: (
                <article className={managing ? "album-photo-tile album-photo-tile--managed" : "album-photo-tile"}>
                  <button
                    className="album-photo-open"
                    type="button"
                    data-photo-tile={photo.id}
                    data-media-save={visitor ? "surface" : undefined}
                    onClick={(event) => openLightbox(index, event)}
                    aria-label={`查看第 ${index + 1} 张照片${
                      photo.caption ? `：${photo.caption}` : ""
                    }`}
                  >
                    {/* Draft tiles use authenticated blobs; public tiles keep ordinary URLs/srcsets. */}
                    <AuthenticatedAssetImage
                      token={managedAlbum ? token : undefined}
                      src={photo.thumbnailUrl}
                      srcSet={photo.thumbnailSrcSet ?? undefined}
                      sizes={
                        // Match the row-height ceilings (440px, 560px on phones) and the 1120px shell.
                        photo.thumbnailSrcSet
                          ? `(max-width: 640px) min(${Math.ceil(ratio * 560)}px, calc(100vw - 40px)), min(${Math.ceil(ratio * 440)}px, 1120px, calc(100vw - 40px))`
                          : undefined
                      }
                      alt={photo.altText || ""}
                      width={photo.width ?? undefined}
                      height={photo.height ?? undefined}
                      loading={index < 3 ? "eager" : "lazy"}
                      fetchPriority={index === 0 ? "high" : "auto"}
                      decoding="async"
                      onLoad={(event) => {
                        // Legacy records may lack dimensions. Learn their ratio from
                        // the thumbnail; known metadata reserves the layout before load.
                        if (photo.width && photo.height) return;
                        const image = event.currentTarget;
                        if (!image.naturalWidth || !image.naturalHeight) return;
                        const loadedRatio = image.naturalWidth / image.naturalHeight;
                        setLoadedRatios(current => current[photo.sdrImage] === loadedRatio
                          ? current : { ...current, [photo.sdrImage]: loadedRatio });
                      }}
                    />
                    {photo.hdrImage ? (
                      <span className="album-photo-range">
                        {photo.hdrTransfer?.toUpperCase() || "HDR"}
                      </span>
                    ) : null}
                    {!photo.published ? (
                      <span className="album-photo-draft">草稿</span>
                    ) : managedAlbum && isCover ? (
                      <span className="album-photo-draft">封面</span>
                    ) : null}
                  </button>
                  {snapshot && store && homeAvailable ? (
                    <HomeToggle
                      label={title}
                      checked={Boolean(homeOn?.has(photo.id))}
                      disabled={!photo.published || !photo.sdrImage}
                      reason={photo.published ? undefined : "草稿照片公开后才能上首页"}
                      onChange={(on) => store.edit({ kind: "home", photoIds: toggleHome(snapshot.data, photo.id, on) })}
                    />
                  ) : null}
                  <div className="album-photo-caption">
                    <span className="album-photo-number" aria-hidden="true">
                      {String(index + 1).padStart(2, "0")}
                    </span>
                    {/* Visitors see the number alone for an untitled photo; the author sees the gap. */}
                    <p>{photo.caption || photo.altText || (managedAlbum ? "未命名照片" : "")}</p>
                    {/* Management uses the HDR badge on the image, leaving narrow
                        portrait captions enough room for their action button. */}
                    {photo.hdrImage && !managedAlbum ? <span>SDR + HDR</span> : null}
                    {managedAlbum && store ? (
                      <ActionMenu
                        label={`第 ${index + 1} 张照片的操作`}
                        className="album-photo-menu"
                        trigger={<MoreIcon />}
                        groups={[
                          {
                            items: [
                              ...(photo.published && !isCover
                                ? [{ label: "设为封面", icon: null, onSelect: () => store.edit({ kind: "cover", photoId: photo.id }) }]
                                : []),
                              {
                                label: "编辑",
                                icon: null,
                                onSelect: () => {
                                  const managed = managedAlbum.photos.find((item) => item.id === photo.id);
                                  if (managed) setEditingPhoto(managed);
                                },
                              },
                            ],
                          },
                          { items: [{ label: "删除", icon: null, onSelect: () => deletePhoto(photo) }] },
                        ]}
                      />
                    ) : null}
                  </div>
                </article>
              ),
            };
          })}
        />
        <AlbumInitialLayout /></>
      ) : (
        <section className="album-empty-state" role="status">
          <span className="album-empty-mark" aria-hidden="true">
            00
          </span>
          <div>
            <h2>这个相簿还没有公开照片</h2>
            <p>{managing ? "点上方的“上传照片”加入第一批照片。" : device ? "点标题区的“管理”，再点“上传照片”加入第一批照片。" : "照片整理中。"}</p>
          </div>
        </section>
      )}

      {selectedPhoto && lightboxIndex !== null ? (
        <PhotoLightbox
          token={managedAlbum ? token : undefined}
          visitor={visitor}
          photo={selectedPhoto}
          index={lightboxIndex}
          total={photos.length}
          photos={photos}
          onSelect={setLightboxIndex}
          hdrFailed={failedHdr.has(selectedPhoto.id)}
          failedHdrIds={failedHdr}
          findTile={findTile}
          onHdrFailure={() =>
            setFailedHdr((current) => {
              const next = new Set(current);
              next.add(selectedPhoto.id);
              return next;
            })
          }
          onPrevious={() =>
            setLightboxIndex((current) =>
              current === null ? null : (current - 1 + photos.length) % photos.length,
            )
          }
          onNext={() =>
            setLightboxIndex((current) =>
              current === null ? null : (current + 1) % photos.length,
            )
          }
          onClose={closeLightbox}
        />
      ) : null}

      {visitor && <MediaSaveNotice scopeRef={galleryRef} />}
      {editingPhoto && store && managedAlbum ? (
        <PhotoEditDialog
          photo={editingPhoto}
          token={token}
          busy={false}
          onVersionSaved={async updated => {
            setEditingPhoto(current => current?.id === updated.id ? updated : current);
            if (!(await store.reload())) store.notice("版本已保存，相簿列表待刷新。");
          }}
          onClose={() => setEditingPhoto(null)}
          onSave={async (patch) => {
            store.edit({ kind: "photo", photoId: editingPhoto.id, patch });
            setEditingPhoto(null);
          }}
          onUploadHdr={async (file, onProgress) => {
            const formData = new FormData();
            formData.append("hdrFiles", file, file.name);
            const response = await uploadAlbumFormData<{
              status: string;
              imageUsage?: ImageUsage;
              photo: ManagedPhoto;
              cleanupRequired?: boolean;
              orphanFileIds?: string[];
            }>(
              `/api/albums/${managedAlbum.id}/photos/${editingPhoto.id}/hdr`,
              token,
              formData,
              onProgress,
            );
            setEditingPhoto(response.photo);
            setFailedHdr((current) => {
              const next = new Set(current);
              next.delete(editingPhoto.id);
              return next;
            });
            const message = response.cleanupRequired
              ? "HDR 已替换，旧原图的引用需要在 Directus 中核对。"
              : "HDR 版本已完成手动配对。";
            const notice = message + imageUsageText(response.imageUsage);
            if (!(await store.reload())) return `${notice}相簿列表待刷新。`;
            store.notice(notice);
            return notice;
          }}
        />
      ) : null}
    </main>
  );
}


const keepWorkspace = () => {};

/** The workspace lives in the address: ?manage opens it, Back closes it, and the
 * author menu's ?action=upload opens it with the uploader. Isolated so the
 * server-rendered public gallery does not subscribe to the query string. */
function AlbumManageRequest({ onEnter, onLeave }: { onEnter: (upload: boolean) => void; onLeave: () => void }) {
  const search = useSearchParams();
  const router = useRouter();
  const wanted = search.has("manage");
  const upload = search.get("action") === "upload";
  const previous = useRef(false);
  useEffect(() => {
    if (upload) {
      previous.current = true;
      onEnter(true);
      router.replace(`${location.pathname}?manage${location.hash}`, { scroll: false });
      return;
    }
    if (wanted) onEnter(false);
    else if (previous.current) onLeave();
    previous.current = wanted;
  }, [wanted, upload, onEnter, onLeave, router]);
  return null;
}

function PhotoEditDialog({
  photo,
  token,
  busy,
  onClose,
  onSave,
  onUploadHdr,
  onVersionSaved,
}: {
  onVersionSaved: (photo: ManagedPhoto) => Promise<void>;
  photo: ManagedPhoto;
  token: string;
  busy: boolean;
  onClose: () => void;
  onSave: (patch: {
    caption: string;
    altText: string;
    published: boolean;
  }) => Promise<void>;
  onUploadHdr: (
    file: File,
    onProgress: (progress: number) => void,
  ) => Promise<string>;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const hdrInputRef = useRef<HTMLInputElement>(null);
  const headingId = useId();
  const hdrHeadingId = useId();
  const [caption, setCaption] = useState(photo.caption);
  const [altText, setAltText] = useState(photo.altText);
  const [published, setPublished] = useState(photo.published);
  const [hdrFile, setHdrFile] = useState<File | null>(null);
  const [hdrProgress, setHdrProgress] = useState(0);
  const [hdrUploading, setHdrUploading] = useState(false);
  const [hdrError, setHdrError] = useState("");
  const [hdrSuccess, setHdrSuccess] = useState("");

  useEffect(() => {
    dialogRef.current?.showModal();
  }, []);

  async function uploadHdr() {
    if (!hdrFile) {
      setHdrError("请先选择一张 HDR AVIF 照片。");
      return;
    }
    if (hdrFile.size > MAX_FILE_BYTES) {
      setHdrError(`HDR 文件不能超过 ${MAX_FILE_BYTES / 1024 ** 2} MiB。`);
      return;
    }
    setHdrError("");
    setHdrSuccess("");
    setHdrProgress(0);
    setHdrUploading(true);
    try {
      const message = await onUploadHdr(hdrFile, setHdrProgress);
      setHdrFile(null);
      setHdrSuccess(message);
    } catch (cause) {
      setHdrError(cause instanceof Error ? cause.message : "HDR 上传失败。");
    } finally {
      setHdrUploading(false);
    }
  }

  return (
    <dialog
      ref={dialogRef}
      className="album-dialog album-photo-edit-dialog"
      aria-labelledby={headingId}
      onClose={onClose}
      onClick={(event) => {
        if (event.target === event.currentTarget) dialogRef.current?.close();
      }}
    >
      <form
        className="album-dialog-surface album-form"
        noValidate
        onSubmit={(event: FormEvent<HTMLFormElement>) => {
          event.preventDefault();
          void onSave({ caption, altText, published });
        }}
      >
        <header className="album-dialog-header">
          <div>
            <h2 id={headingId}>编辑照片信息</h2>
            <p className="album-dialog-subtitle">照片 #{photo.id}</p>
          </div>
          <button
            className="album-icon-button"
            type="button"
            aria-label="关闭"
            onClick={() => dialogRef.current?.close()}
          >
            ×
          </button>
        </header>
        <label className="album-field">
          <span>说明</span>
          <textarea
            className="resize-none"
            value={caption}
            onChange={(event) => setCaption(event.target.value)}
            maxLength={2000}
            rows={3}
            autoFocus
          />
        </label>
        <label className="album-field">
          <span>替代文本</span>
          <input
            value={altText}
            onChange={(event) => setAltText(event.target.value)}
            maxLength={500}
          />
          <small>请描述画面内容，方便使用读屏器的访客理解照片。</small>
        </label>
        <PhotoVersionEditor photo={photo} token={token} onSaved={onVersionSaved} />
        <section
          className="album-manual-hdr"
          aria-labelledby={hdrHeadingId}
        >
          <header>
            <div>
              <h3 id={hdrHeadingId}>
                {photo.hdrImage ? "替换 HDR 版本" : "手动配对 HDR"}
              </h3>
            </div>
            <span className={photo.hdrImage ? "is-paired" : ""}>
              {photo.hdrImage
                ? `${photo.hdrTransfer?.toUpperCase() || "HDR"} · ${
                    photo.hdrBitDepth || 10
                  }-bit`
                : "仅 SDR"}
            </span>
          </header>
          <p>
            直接选择这张照片对应的 HDR AVIF，文件名无需与 SDR
            一致。上传时仍会校验 PQ／HLG、10／12-bit 与画幅比例。
          </p>
          <input
            ref={hdrInputRef}
            className="visually-hidden"
            type="file"
            accept=".avif,image/avif"
            onChange={(event) => {
              setHdrFile(event.target.files?.[0] ?? null);
              setHdrError("");
              setHdrSuccess("");
              event.target.value = "";
            }}
          />
          <div className="album-manual-hdr-actions">
            <button
              className="album-action-button"
              type="button"
              disabled={busy}
              onClick={() => hdrInputRef.current?.click()}
            >
              {hdrFile ? "重新选择" : "选择 HDR AVIF"}
            </button>
            <span title={hdrFile?.name}>
              {hdrFile?.name ?? "适合手机端逐张选择，无需重命名"}
            </span>
            <button
              className="album-action-button album-action-button--primary"
              type="button"
              disabled={busy || !hdrFile}
              onClick={() => void uploadHdr()}
            >
              {hdrUploading
                ? `上传中 ${hdrProgress}%`
                : photo.hdrImage
                  ? "替换 HDR"
                  : "上传并配对"}
            </button>
          </div>
          <ImageLibraryProvider scope="album" token={token}>
            {hdrFile && <ImageLibraryStatus file={hdrFile} maxBytes={MAX_FILE_BYTES} />}
            <RemoteImageGallery />
          </ImageLibraryProvider>
          {hdrUploading ? (
            <progress max={100} value={hdrProgress} />
          ) : null}
          {hdrError || hdrSuccess ? (
            <p
              className={hdrError ? "is-error" : "is-success"}
              role={hdrError ? "alert" : "status"}
            >
              {hdrError || hdrSuccess}
            </p>
          ) : null}
        </section>
        <label className="album-switch">
          <input
            type="checkbox"
            checked={published}
            onChange={(event) => setPublished(event.target.checked)}
          />
          <span>
            <strong>{published ? "公开照片" : "草稿照片"}</strong>
            <small>取消发布后，公开网格与灯箱会隐藏这张照片。</small>
          </span>
        </label>
        <button
          className="album-action-button album-action-button--primary album-submit"
          type="submit"
          disabled={busy}
        >
          {busy ? "保存中…" : "保存照片"}
        </button>
      </form>
    </dialog>
  );
}

type LightboxLayer = {
  key: string;
  photoId: number;
  range: PhotoRange;
  src: string;
  alt: string;
  /** incoming: loading/decoding out of sight; shown: the visible photo; outgoing: leaving. */
  role: "incoming" | "shown" | "outgoing";
};

type SwipeHandoff = {
  direction: 1 | -1;
  fromX: number;
  velocity: number;
  expires: number;
  layerKey: string;
};

type LayerTransition = {
  kind: "open" | "fade" | "crossfade" | "slide" | "cut";
  shown: string;
  outgoing: string | null;
  swipe?: SwipeHandoff;
};

/** Same threshold as the video player: quick loads never flash a hint. */
const LIGHTBOX_LOADING_DELAY_MS = 150;
/** The tile-to-photo morph only plays if the photo is ready this soon after opening. */
const OPEN_MORPH_BUDGET_MS = 320;
/** A committed swipe slides only if the next file is ready this soon; otherwise the photo returns. */
const SWIPE_HANDOFF_MS = 120;

function PhotoLightbox({
  token,
  visitor,
  photo,
  index,
  total,
  photos,
  onSelect,
  hdrFailed,
  failedHdrIds,
  onHdrFailure,
  onPrevious,
  onNext,
  onClose,
  findTile,
}: {
  token?: string;
  visitor: boolean;
  photo: GalleryPhoto;
  index: number;
  total: number;
  photos: GalleryPhoto[];
  onSelect: (index: number) => void;
  hdrFailed: boolean;
  failedHdrIds: ReadonlySet<number>;
  onHdrFailure: () => void;
  onPrevious: () => void;
  onNext: () => void;
  onClose: () => void;
  /** The grid tile image for a photo, used as the open/close morph anchor. */
  findTile: (photoId: number) => HTMLElement | null;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const scrimRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const activeThumbRef = useRef<HTMLButtonElement>(null);
  const railRef = useRef<HTMLElement>(null);
  const trackRef = useRef<HTMLOListElement>(null);
  // Imperative motion state. Gestures and animations never go through React state per frame.
  const layerElements = useRef(new Map<string, HTMLElement>());
  const layersRef = useRef<LightboxLayer[]>([]);
  const latestTargetRef = useRef("");
  const transitionRef = useRef<LayerTransition | null>(null);
  const motionRef = useRef<{ shell: Animation[]; layers: Animation[]; close: Animation[] }>({
    shell: [],
    layers: [],
    close: [],
  });
  // Returns must be iterable too: preference changes and unmount cancel every moving layer.
  const settleAnimations = useRef(new Map<HTMLElement, Animation[]>());
  const swipeRef = useRef<SwipeHandoff | null>(null);
  const swipeTimerRef = useRef<number | null>(null);
  const gestureActiveRef = useRef(false);
  const deferredPromotionRef = useRef<string | null>(null);
  const closingRef = useRef(false);
  const openedAtRef = useRef(0);
  const firstPhotoShownRef = useRef(false);
  const backdropAnimatableRef = useRef(false);
  const preloaderRef = useRef<ImagePreloader | null>(null);
  const propsRef = useRef({ onNext, onPrevious, findTile, total });

  const [hdrDisplay] = useState(
    () => typeof window !== "undefined" && Boolean(window.matchMedia?.("(dynamic-range: high)").matches),
  );
  // A manual version choice belongs to one photo; moving on starts from the preferred version.
  const [rangeChoice, setRangeChoice] = useState<{ photoId: number; range: PhotoRange; file?: string } | null>(null);
  const [hlgFailedId, setHlgFailedId] = useState<number | null>(null);
  const hlgFailed = hlgFailedId === photo.id;
  const canUsePq = Boolean(photo.hdrUrl && !hdrFailed);
  const canUseHlg = Boolean(photo.hlgUrl && !hlgFailed);
  const preferredRange = preferredPhotoRange(photo, { hdrDisplay, pqFailed: hdrFailed, hlgFailed });
  const chosenRange = rangeChoice?.photoId === photo.id ? rangeChoice.range : null;
  const activeRange: PhotoRange =
    chosenRange === null ||
    (chosenRange === "PQ" && !canUsePq) ||
    (chosenRange === "HLG" && !canUseHlg)
      ? preferredRange
      : chosenRange;
  const [failedVersions, setFailedVersions] = useState<Set<string>>(() => new Set());
  const [comparison, setComparison] = useState<{ photoId: number; a: string; b: string } | null>(null);
  const [axis, setAxis] = useState<"x" | "y">("x");
  const versions = photo.versions ?? [];
  const custom = rangeChoice?.photoId === photo.id
    ? versions.find(version => version.file === rangeChoice.file) : undefined;
  const source = custom ? assetUrl(custom.file)! : photoRangeSource(photo, activeRange, { pqFailed: hdrFailed, hlgFailed });
  const currentFile = custom?.file ?? (activeRange === "SDR" ? photo.sdrImage : activeRange === "PQ" ? photo.hdrImage : photo.hlgImage);
  const named = versions.filter(version => !failedVersions.has(version.file) &&
    !(version.file === photo.hdrImage && hdrFailed) && !(version.file === photo.hlgImage && hlgFailed));
  const currentVersion = named.find(version => version.file === currentFile);
  const comparing = comparison?.photoId === photo.id;
  const sideA = comparing ? named.find(version => version.file === comparison.a) : undefined;
  const sideB = comparing ? named.find(version => version.file === comparison.b) : undefined;
  const legacyFiles = [photo.sdrImage, photo.hdrImage, photo.hlgImage];
  function versionName(file: string | null, fallback: string) {
    return versions.find(version => version.file === file)?.name ?? fallback;
  }

  const alt = photo.altText || photo.caption || `相簿照片 ${index + 1}`;
  const targetKey = `${photo.id}:${activeRange}:${source}`;

  const [layers, setLayers] = useState<LightboxLayer[]>([]);
  const targetShown = layers.some((layer) => layer.key === targetKey && layer.role === "shown");
  const [loadingHint, setLoadingHint] = useState(false);

  useLayoutEffect(() => {
    propsRef.current = { onNext, onPrevious, findTile, total };
    latestTargetRef.current = targetKey;
  });

  const chromeElements = useCallback(
    () =>
      Array.from(
        dialogRef.current?.querySelectorAll<HTMLElement>(`.${CSS.escape(styles.chrome)}`) ?? [],
      ),
    [],
  );

  const clearSwipeTimer = useCallback(() => {
    if (swipeTimerRef.current !== null) window.clearTimeout(swipeTimerRef.current);
    swipeTimerRef.current = null;
  }, []);

  const cancelLayerMotion = useCallback(() => {
    motionRef.current.layers.forEach((animation) => animation.cancel());
    motionRef.current.layers = [];
  }, []);

  /** Tile morph for a rendered layer, or null when the morph would not read correctly. */
  const tileMorph = useCallback((element: HTMLElement, layer: LightboxLayer, drawn = IDENTITY_TRANSFORM) => {
    // HDR renditions are never morphed from/into an SDR thumbnail.
    if (layer.range !== "SDR") return null;
    const tile = propsRef.current.findTile(layer.photoId);
    const image = element.querySelector("img");
    if (!tile || !image) return null;
    const tileBox = tile.getBoundingClientRect();
    const photoBox = untransformedBox(image.getBoundingClientRect(), drawn);
    if (!boxIsVisible(tileBox, { width: window.innerWidth, height: window.innerHeight })) return null;
    if (!aspectsMatch(photoBox, tileBox)) return null;
    return flipTransform(photoBox, tileBox);
  }, []);

  /** Animate a dragged photo (and the receding chrome) back to rest. */
  const settleLayer = useCallback((layer: HTMLElement, from: LayerTransform) => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    settleAnimations.current.get(layer)?.forEach((animation) => animation.cancel());
    settleAnimations.current.delete(layer);
    const tokens = readMotionTokens(dialog);
    const reduced = prefersReducedMotion();
    const faded = [scrimRef.current, ...chromeElements()].filter(
      (element): element is HTMLElement => Boolean(element),
    );
    const starts = faded.map((element) => getComputedStyle(element).opacity);
    const backdropStart = getComputedStyle(dialog, "::backdrop").opacity;
    layer.style.transform = "";
    dialog.style.removeProperty("--lb-dismiss");
    if (reduced) return;
    const options = { duration: tokens.media, easing: tokens.ease };
    const animations = [
      animateElement(layer, [{ transform: transformValue(from) }, { transform: "none" }], options),
      ...faded.map((element, i) =>
        starts[i] === "1" ? null : animateElement(element, [{ opacity: starts[i] }, { opacity: 1 }], options),
      ),
      backdropStart && backdropStart !== "1"
        ? animateElement(dialog, [{ opacity: backdropStart }, { opacity: 1 }], { ...options, pseudoElement: "::backdrop" })
        : null,
    ].filter((animation): animation is Animation => Boolean(animation));
    if (animations.length) {
      settleAnimations.current.set(layer, animations);
      void Promise.allSettled(animations.map((animation) => animation.finished)).then(() => {
        // A re-grab may already have replaced this layer's return animation.
        if (settleAnimations.current.get(layer) === animations) settleAnimations.current.delete(layer);
      });
    }
  }, [chromeElements]);

  const finishClose = useCallback(() => {
    const dialog = dialogRef.current;
    // The native close event runs onClose, which unmounts and restores focus.
    if (dialog?.open) dialog.close();
  }, []);

  /**
   * The one close path for Esc, the close button, a backdrop click, the platform
   * back/cancel request and pull-to-dismiss. A second request finishes at once.
   */
  const requestClose = useCallback((options: { from?: LayerTransform } = {}) => {
    const dialog = dialogRef.current;
    if (!dialog?.open) return;
    if (closingRef.current) {
      finishClose();
      return;
    }
    closingRef.current = true;
    dialog.dataset.closing = "true";
    clearSwipeTimer();
    swipeRef.current = null;

    const tokens = readMotionTokens(dialog);
    const reduced = prefersReducedMotion();
    const duration = reduced ? tokens.reduced : tokens.media;
    const shownLayer = layersRef.current.find((layer) => layer.role === "shown");
    const shown = shownLayer ? layerElements.current.get(shownLayer.key) ?? null : null;
    // Start every animation from what is drawn right now (mid-open, mid-drag or mid-settle).
    const from = options.from ?? (shown ? parseLayerTransform(getComputedStyle(shown).transform) : IDENTITY_TRANSFORM);
    const faded = [scrimRef.current, ...chromeElements()].filter(
      (element): element is HTMLElement => Boolean(element),
    );
    const fadedStarts = faded.map((element) => getComputedStyle(element).opacity);
    const backdropStart = getComputedStyle(dialog, "::backdrop").opacity || "1";
    const photoStart = shown ? getComputedStyle(shown).opacity : "1";
    // Closing can interrupt a crossfade or swipe: keep the departing photo at its drawn
    // position and fade it out too, instead of cancelling it back to fully opaque.
    const outgoing = layersRef.current
      .filter((layer) => layer.role === "outgoing")
      .flatMap((layer) => {
        const element = layerElements.current.get(layer.key);
        if (!element) return [];
        const style = getComputedStyle(element);
        return [{ element, opacity: style.opacity, transform: style.transform }];
      });
    motionRef.current.shell.forEach((animation) => animation.cancel());
    cancelLayerMotion();
    for (const animations of settleAnimations.current.values()) {
      animations.forEach((animation) => animation.cancel());
    }
    settleAnimations.current.clear();

    const fill = { duration, easing: tokens.ease, fill: "forwards" as const };
    const animations: Array<Animation | null> = [];
    const backdrop = animateElement(dialog, [{ opacity: backdropStart }, { opacity: 0 }], { ...fill, pseudoElement: "::backdrop" });
    animations.push(backdrop);
    // Without a fading backdrop the page stays hidden, so a morph would land on nothing.
    const morph = shown && shownLayer && !reduced && backdrop ? tileMorph(shown, shownLayer, from) : null;
    if (shown && morph) {
      animations.push(animateElement(
        shown,
        [{ transform: transformValue(from), opacity: photoStart }, { transform: transformValue(morph), opacity: 1 }],
        { ...fill, duration: tokens.media },
      ));
    } else if (shown) {
      // No reachable tile: a short fade, continuing a pull-down in its direction.
      const end = reduced ? {} : { transform: transformValue({ ...from, y: from.y + (from.y > 0 ? 48 : 0) }) };
      const start = reduced ? {} : { transform: transformValue(from) };
      animations.push(animateElement(shown, [{ ...start, opacity: photoStart }, { ...end, opacity: 0 }], fill));
    }
    faded.forEach((element, i) => {
      animations.push(animateElement(element, [{ opacity: fadedStarts[i] }, { opacity: 0 }], fill));
    });
    outgoing.forEach(({ element, opacity, transform }) => {
      animations.push(animateElement(element, [{ opacity, transform }, { opacity: 0, transform }], fill));
    });
    const running = animations.filter((animation): animation is Animation => Boolean(animation));
    motionRef.current.close = running;
    if (!running.length) {
      finishClose();
      return;
    }
    void Promise.allSettled(running.map((animation) => animation.finished)).then(() => {
      if (closingRef.current && motionRef.current.close === running) finishClose();
    });
  }, [cancelLayerMotion, chromeElements, clearSwipeTimer, finishClose, tileMorph]);

  /** Make a decoded incoming layer the visible photo, if it is still the latest request. */
  const promote = useCallback((key: string) => {
    if (key !== latestTargetRef.current || closingRef.current) return;
    if (gestureActiveRef.current) {
      // Never swap the photo under a finger; finish the swap when it lifts.
      deferredPromotionRef.current = key;
      return;
    }
    const current = layersRef.current;
    const incoming = current.find((layer) => layer.key === key && layer.role === "incoming");
    if (!incoming) return;
    const previous = current.find((layer) => layer.role === "shown") ?? null;
    const reduced = prefersReducedMotion();
    const swipe = swipeRef.current;
    let kind: LayerTransition["kind"];
    if (!previous) {
      kind = firstPhotoShownRef.current ? "fade" : "open";
    } else if (swipe && !reduced && previous.key === swipe.layerKey && performance.now() <= swipe.expires) {
      kind = "slide";
    } else {
      kind = photoChangeKind({ from: previous, to: incoming, reducedMotion: reduced });
    }
    firstPhotoShownRef.current = true;
    swipeRef.current = null;
    clearSwipeTimer();
    // Latest intent wins: an unfinished transition is dropped, not queued.
    cancelLayerMotion();
    const outgoing = previous && kind !== "cut" ? previous.key : null;
    transitionRef.current = { kind, shown: key, outgoing, swipe: kind === "slide" ? swipe ?? undefined : undefined };
    const next = current.flatMap((layer): LightboxLayer[] => {
      if (layer.key === key) return [{ ...layer, role: "shown" }];
      if (layer.key === outgoing) return [{ ...layer, role: "outgoing" }];
      return [];
    });
    layersRef.current = next;
    setLayers(next);
  }, [cancelLayerMotion, clearSwipeTimer]);

  const runLayerTransition = useCallback((plan: LayerTransition) => {
    const dialog = dialogRef.current;
    const shown = layerElements.current.get(plan.shown);
    const shownLayer = layersRef.current.find((layer) => layer.key === plan.shown);
    if (!dialog || !shown || !shownLayer) return;
    const tokens = readMotionTokens(dialog);
    const reduced = prefersReducedMotion();
    const outgoing = plan.outgoing ? layerElements.current.get(plan.outgoing) ?? null : null;
    const media = { duration: reduced ? tokens.reduced : tokens.media, easing: tokens.ease };
    const animations: Array<Animation | null> = [];
    const fadeIn = () => animateElement(shown, [{ opacity: 0 }, { opacity: 1 }], media);

    if (plan.kind === "open") {
      const morph =
        !reduced && backdropAnimatableRef.current && performance.now() - openedAtRef.current <= OPEN_MORPH_BUDGET_MS
          ? tileMorph(shown, shownLayer)
          : null;
      animations.push(morph
        ? animateElement(shown, [{ transform: transformValue(morph) }, { transform: "none" }], {
            duration: tokens.panel,
            easing: tokens.ease,
          })
        : fadeIn());
    } else if (plan.kind === "fade") {
      animations.push(fadeIn());
    } else if (plan.kind === "crossfade") {
      animations.push(fadeIn());
      animations.push(animateElement(outgoing, [{ opacity: 1 }, { opacity: 0 }], { ...media, fill: "forwards" }));
    } else if (plan.kind === "slide" && plan.swipe) {
      const { direction, fromX, velocity } = plan.swipe;
      const width = (stageRef.current?.clientWidth || dialog.clientWidth) + 24;
      const timing = {
        duration: swipeDuration(width - Math.abs(fromX), velocity, tokens.media, tokens.panel),
        easing: tokens.ease,
      };
      animations.push(animateElement(
        outgoing,
        [{ transform: `translate3d(${fromX}px, 0, 0)` }, { transform: `translate3d(${fromX - direction * width}px, 0, 0)` }],
        { ...timing, fill: "forwards" },
      ));
      animations.push(animateElement(
        shown,
        [{ transform: `translate3d(${fromX + direction * width}px, 0, 0)` }, { transform: "none" }],
        timing,
      ));
    }

    const running = animations.filter((animation): animation is Animation => Boolean(animation));
    const outgoingKey = plan.outgoing;
    const removeOutgoing = () => {
      if (!outgoingKey) return;
      setLayers((current) =>
        current.some((layer) => layer.key === outgoingKey && layer.role === "outgoing")
          ? current.filter((layer) => layer.key !== outgoingKey)
          : current,
      );
    };
    motionRef.current.layers = running;
    if (!running.length) {
      removeOutgoing();
      return;
    }
    void Promise.allSettled(running.map((animation) => animation.finished)).then(() => {
      // A newer promotion already removed what this transition was animating.
      if (motionRef.current.layers !== running) return;
      motionRef.current.layers = [];
      removeOutgoing();
    });
  }, [tileMorph]);

  // Open: native modal semantics first, then the surface fades in.
  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (!dialog.open) {
      dialog.showModal();
      // React's autoFocus runs before the dialog is open, so showModal() would pick the first
      // rail thumbnail; keep the intended initial focus on the close button.
      closeButtonRef.current?.focus({ preventScroll: true });
    }
    openedAtRef.current = performance.now();
    const tokens = readMotionTokens(dialog);
    const reduced = prefersReducedMotion();
    const options = { duration: reduced ? tokens.reduced : tokens.panel, easing: tokens.ease };
    const fadeIn = (element: Element | null, pseudoElement?: string) =>
      animateElement(element, [{ opacity: 0 }, { opacity: 1 }], { ...options, pseudoElement });
    const backdrop = fadeIn(dialog, "::backdrop");
    backdropAnimatableRef.current = Boolean(backdrop) || !(options.duration > 0);
    motionRef.current.shell = [backdrop, fadeIn(scrimRef.current), ...chromeElements().map((element) => fadeIn(element))]
      .filter((animation): animation is Animation => Boolean(animation));
    const motion = motionRef.current;
    const settling = settleAnimations.current;
    return () => {
      motion.shell.forEach((animation) => animation.cancel());
      motion.layers.forEach((animation) => animation.cancel());
      motion.close.forEach((animation) => animation.cancel());
      for (const animations of settling.values()) {
        animations.forEach((animation) => animation.cancel());
      }
      settling.clear();
    };
  }, [chromeElements]);

  // A reduced-motion change cancels movement in flight; everything jumps to its end state.
  useEffect(() => {
    const query = window.matchMedia?.("(prefers-reduced-motion: reduce)");
    if (!query) return;
    const onChange = () => {
      if (!query.matches) return;
      const { shell, layers: running, close } = motionRef.current;
      const settling = [...settleAnimations.current.values()].flat();
      [...shell, ...running, ...close, ...settling].forEach((animation) => {
        try {
          animation.finish();
        } catch {
          animation.cancel();
        }
      });
    };
    query.addEventListener?.("change", onChange);
    return () => query.removeEventListener?.("change", onChange);
  }, []);

  // Each new target (photo or version) gets its own incoming layer; stale ones are dropped.
  useLayoutEffect(() => {
    setLayers((current) => {
      const shown = current.find((layer) => layer.role === "shown");
      if (shown?.key === targetKey) {
        return current.some((layer) => layer.role === "incoming")
          ? current.filter((layer) => layer.role !== "incoming")
          : current;
      }
      if (current.some((layer) => layer.key === targetKey && layer.role === "incoming")) return current;
      return [
        ...current.filter((layer) => layer.role !== "incoming" && layer.key !== targetKey),
        { key: targetKey, photoId: photo.id, range: activeRange, src: source, alt, role: "incoming" },
      ];
    });
  }, [targetKey]); // eslint-disable-line react-hooks/exhaustive-deps

  useLayoutEffect(() => {
    layersRef.current = layers;
    const plan = transitionRef.current;
    transitionRef.current = null;
    if (plan) runLayerTransition(plan);
    // A target that returns to a still-mounted rendition (e.g. back during its fade-out) reuses
    // an <img> that has already loaded, so no load event will come; promote it directly.
    const incoming = layers.find((layer) => layer.role === "incoming" && layer.key === latestTargetRef.current);
    const image = incoming ? layerElements.current.get(incoming.key)?.querySelector("img") : null;
    if (incoming && image?.getAttribute("src") && image.complete && image.naturalWidth > 0) {
      const key = incoming.key;
      void (image.decode?.() ?? Promise.resolve()).catch(() => {}).then(() => promote(key));
    }
  }, [layers, promote, runLayerTransition]);

  useEffect(() => {
    if (targetShown) {
      setLoadingHint(false);
      return;
    }
    const timer = window.setTimeout(() => setLoadingHint(true), LIGHTBOX_LOADING_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [targetKey, targetShown]);

  // Neighbour preloading: public assets only, after the current photo is on screen.
  useEffect(() => {
    // Protected (management) files must keep their authenticated fetch; no speculative copies.
    if (token !== undefined || !targetShown) return;
    const connection = (navigator as Navigator & { connection?: { saveData?: boolean; effectiveType?: string } })
      .connection;
    if (!canSpeculativelyPreload(connection)) return;
    const preloader = (preloaderRef.current ??= createImagePreloader({
      createImage: () => new Image() as unknown as PreloadImage,
    }));
    preloader.want(
      neighborIndices(index, photos.length).map((neighbor) => {
        const item = photos[neighbor];
        const pqFailed = failedHdrIds.has(item.id);
        return photoRangeSource(item, preferredPhotoRange(item, { hdrDisplay, pqFailed }), { pqFailed });
      }),
    );
  }, [failedHdrIds, hdrDisplay, index, photos, targetShown, token]);

  useEffect(() => () => {
    preloaderRef.current?.dispose();
    preloaderRef.current = null;
  }, []);

  useEffect(() => () => clearSwipeTimer(), [clearSwipeTimer]);

  // Single-finger gestures on the photo area: swipe to page, pull down to close.
  useEffect(() => {
    const stage = stageRef.current;
    const dialog = dialogRef.current;
    if (!stage || !dialog || comparing) return;
    type Gesture = {
      pointerId: number;
      startX: number;
      startY: number;
      base: LayerTransform;
      current: LayerTransform;
      axis: GestureAxis | null;
      layer: HTMLElement;
      layerKey: string;
    };
    const pointers = new Set<number>();
    const tracker = createVelocityTracker();
    let gesture: Gesture | null = null;
    // A second finger hands the touch sequence to the browser (pinch-zoom) until all lift.
    let blocked = false;
    let frame = 0;
    const viewport = window.visualViewport;

    const syncZoom = () => {
      stage.dataset.pageZoomed = String((viewport?.scale ?? 1) > 1.01);
    };
    const write = () => {
      frame = 0;
      if (!gesture) return;
      gesture.layer.style.transform = transformValue(gesture.current);
      dialog.style.setProperty("--lb-dismiss", String(dismissProgress(gesture.current.y, dialog.clientHeight)));
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(write);
    };
    const flushDeferred = () => {
      const key = deferredPromotionRef.current;
      deferredPromotionRef.current = null;
      if (key) promote(key);
    };
    const end = () => {
      const ended = gesture;
      gesture = null;
      gestureActiveRef.current = false;
      if (frame) cancelAnimationFrame(frame);
      frame = 0;
      return ended;
    };
    const isRest = ({ x, y, scale }: LayerTransform) => x === 0 && y === 0 && scale === 1;

    /**
     * Grab the photo where it is drawn, interrupting a settle or a slide in flight. The photo
     * continues from there, but the new gesture is judged on its own finger travel only, so
     * catching a photo mid-animation never pages by itself.
     */
    const takeOver = (layer: HTMLElement) => {
      const drawn = parseLayerTransform(getComputedStyle(layer).transform);
      settleAnimations.current.get(layer)?.forEach((animation) => animation.cancel());
      settleAnimations.current.delete(layer);
      if (motionRef.current.layers.length) {
        cancelLayerMotion();
        setLayers((current) => current.filter((item) => item.role !== "outgoing"));
      }
      layer.style.transform = isRest(drawn) ? "" : transformValue(drawn);
      return drawn;
    };

    const onPointerDown = (event: PointerEvent) => {
      // Mouse users page with the buttons, rail and keyboard; drags would fight image selection.
      if (event.pointerType === "mouse") return;
      pointers.add(event.pointerId);
      if (pointers.size > 1) {
        blocked = true;
        const cancelled = end();
        if (cancelled && !isRest(cancelled.current)) settleLayer(cancelled.layer, cancelled.current);
        flushDeferred();
        return;
      }
      if (blocked || closingRef.current || !event.isPrimary) return;
      // A zoomed page keeps its own panning; the gesture would fight it.
      if ((viewport?.scale ?? 1) > 1.01) return;
      const shownLayer = layersRef.current.find((layer) => layer.role === "shown");
      const layer = shownLayer ? layerElements.current.get(shownLayer.key) : null;
      if (!shownLayer || !layer) return;
      if (swipeRef.current?.layerKey === shownLayer.key) {
        swipeRef.current = null;
        clearSwipeTimer();
      }
      const base = takeOver(layer);
      gesture = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        base,
        current: base,
        axis: null,
        layer,
        layerKey: shownLayer.key,
      };
      gestureActiveRef.current = true;
      tracker.reset();
      tracker.add(event.timeStamp, event.clientX, event.clientY);
    };

    const onPointerMove = (event: PointerEvent) => {
      if (!gesture || event.pointerId !== gesture.pointerId) return;
      if (closingRef.current) {
        end();
        return;
      }
      tracker.add(event.timeStamp, event.clientX, event.clientY);
      const dx = event.clientX - gesture.startX;
      const dy = event.clientY - gesture.startY;
      if (gesture.axis === null) {
        const axis = lockGestureAxis(dx, dy, { canPage: propsRef.current.total > 1 });
        if (axis === null) return;
        if (axis === "none") {
          const rejected = end();
          if (rejected && !isRest(rejected.base)) settleLayer(rejected.layer, rejected.base);
          flushDeferred();
          return;
        }
        gesture.axis = axis;
        try {
          stage.setPointerCapture(event.pointerId);
        } catch {
          // Synthetic or already-released pointers cannot be captured; touch is implicitly captured.
        }
      }
      const { base } = gesture;
      if (gesture.axis === "x") {
        gesture.current = { ...base, x: base.x + axisOffset(dx) };
      } else {
        const y = Math.max(0, base.y + axisOffset(dy));
        gesture.current = { x: base.x, y, scale: dismissScale(dismissProgress(y, dialog.clientHeight)) };
      }
      schedule();
    };

    const release = (event: PointerEvent, cancelled: boolean) => {
      pointers.delete(event.pointerId);
      if (!pointers.size) blocked = false;
      if (!gesture || event.pointerId !== gesture.pointerId) return;
      const ended = end()!;
      if (ended.axis === null || ended.axis === "none" || cancelled) {
        if (!isRest(ended.current)) settleLayer(ended.layer, ended.current);
        flushDeferred();
        return;
      }
      ended.layer.style.transform = transformValue(ended.current);
      const velocity = tracker.velocity(event.timeStamp);
      const outcome = gestureOutcome({
        axis: ended.axis,
        offset: ended.axis === "x" ? ended.current.x - ended.base.x : ended.current.y - ended.base.y,
        velocity: ended.axis === "x" ? velocity.x : velocity.y,
        viewport: ended.axis === "x" ? stage.clientWidth : dialog.clientHeight,
      });
      if (outcome === "dismiss") {
        requestClose({ from: ended.current });
        return;
      }
      if (outcome === "return") {
        settleLayer(ended.layer, ended.current);
        flushDeferred();
        return;
      }
      const navigate = outcome === "next" ? propsRef.current.onNext : propsRef.current.onPrevious;
      dialog.style.removeProperty("--lb-dismiss");
      if (prefersReducedMotion()) {
        ended.layer.style.transform = "";
        deferredPromotionRef.current = null;
        navigate();
        return;
      }
      // Hold the photo where the finger left it; promote() slides the next one in if it is ready.
      const handoff: SwipeHandoff = {
        direction: outcome === "next" ? 1 : -1,
        fromX: ended.current.x,
        velocity: velocity.x,
        expires: performance.now() + SWIPE_HANDOFF_MS,
        layerKey: ended.layerKey,
      };
      swipeRef.current = handoff;
      clearSwipeTimer();
      swipeTimerRef.current = window.setTimeout(() => {
        swipeTimerRef.current = null;
        if (swipeRef.current !== handoff) return;
        swipeRef.current = null;
        // Not ready in time: return to centre and keep it until the next file decodes.
        const layer = layerElements.current.get(handoff.layerKey);
        if (layer && !closingRef.current) settleLayer(layer, { x: handoff.fromX, y: 0, scale: 1 });
      }, SWIPE_HANDOFF_MS);
      deferredPromotionRef.current = null;
      navigate();
    };
    const onPointerUp = (event: PointerEvent) => release(event, false);
    const onPointerCancel = (event: PointerEvent) => release(event, true);
    const onLostCapture = (event: PointerEvent) => {
      if (gesture?.axis && event.pointerId === gesture.pointerId) release(event, true);
    };

    syncZoom();
    viewport?.addEventListener("resize", syncZoom);
    stage.addEventListener("pointerdown", onPointerDown);
    stage.addEventListener("pointermove", onPointerMove);
    stage.addEventListener("lostpointercapture", onLostCapture);
    // Fingers can lift outside the photo area; track them wherever they end.
    window.addEventListener("pointerup", onPointerUp, true);
    window.addEventListener("pointercancel", onPointerCancel, true);
    return () => {
      viewport?.removeEventListener("resize", syncZoom);
      stage.removeEventListener("pointerdown", onPointerDown);
      stage.removeEventListener("pointermove", onPointerMove);
      stage.removeEventListener("lostpointercapture", onLostCapture);
      window.removeEventListener("pointerup", onPointerUp, true);
      window.removeEventListener("pointercancel", onPointerCancel, true);
      end();
    };
  }, [cancelLayerMotion, clearSwipeTimer, comparing, promote, requestClose, settleLayer]);

  // Slide the whole strip so the active thumbnail sits at the rail's center (vertical on desktop,
  // horizontal in the narrow-screen strip). The first placement is instant; later ones are animated by CSS.
  const centerActiveThumb = useCallback(() => {
    const rail = railRef.current;
    const track = trackRef.current;
    const item = activeThumbRef.current?.parentElement;
    if (!rail || !track || !item) return;
    const horizontal = window.matchMedia("(max-width: 900px)").matches;
    const offset = horizontal
      ? rail.clientWidth / 2 - (item.offsetLeft + item.offsetWidth / 2)
      : rail.clientHeight / 2 - (item.offsetTop + item.offsetHeight / 2);
    track.style.transform = horizontal
      ? `translate3d(${offset}px, 0, 0)`
      : `translate3d(0, ${offset}px, 0)`;
  }, []);

  useLayoutEffect(() => {
    centerActiveThumb();
    const track = trackRef.current;
    if (!track || track.classList.contains("is-animated")) return;
    const frame = requestAnimationFrame(() => track.classList.add("is-animated"));
    return () => cancelAnimationFrame(frame);
  }, [index, centerActiveThumb]);

  useEffect(() => {
    const rail = railRef.current;
    const track = trackRef.current;
    if (!rail || !track) return;
    const observer = new ResizeObserver(centerActiveThumb);
    observer.observe(rail);
    observer.observe(track);
    return () => observer.disconnect();
  }, [centerActiveThumb]);

  function onLayerError(layer: LightboxLayer) {
    // A stale request failing must not change the current photo's version.
    if (layer.key !== latestTargetRef.current) return;
    if (custom && layer.src === assetUrl(custom.file)) {
      setFailedVersions(previous => new Set(previous).add(custom.file));
      setRangeChoice(null);
    } else if (layer.range === "PQ" && layer.src === photo.hdrUrl) {
      onHdrFailure();
      setRangeChoice({ photoId: layer.photoId, range: canUseHlg ? "HLG" : "SDR" });
    } else if (layer.range === "HLG" && layer.src === photo.hlgUrl) {
      setHlgFailedId(layer.photoId);
      setRangeChoice({ photoId: layer.photoId, range: "SDR" });
    } else {
      // The SDR file itself failed: show its native broken state rather than the previous photo.
      promote(layer.key);
    }
  }

  return (
    <dialog
      ref={dialogRef}
      className={`album-lightbox ${styles.dialog}`}
      data-media-save={visitor ? "viewer" : undefined}
      aria-label={`照片 ${index + 1} / ${total}`}
      onClose={onClose}
      onCancel={(event) => {
        // Platform close requests (Esc fallback, Android back) share the animated close.
        event.preventDefault();
        if (!closingRef.current) requestClose();
      }}
      onKeyDown={(event) => {
        if (comparing && event.key === "Escape") {
          event.preventDefault();
          setComparison(null);
          return;
        }
        if (comparing || event.target instanceof HTMLSelectElement || (event.target instanceof HTMLElement && event.target.getAttribute("role") === "combobox")) return;
        if (closingRef.current && event.key !== "Escape") return;
        if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
          event.preventDefault();
          onPrevious();
        } else if (event.key === "ArrowRight" || event.key === "ArrowDown") {
          event.preventDefault();
          onNext();
        } else if (event.key === "Escape") {
          event.preventDefault();
          requestClose();
        }
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget || event.target === scrimRef.current) requestClose();
      }}
    >
      <div className={styles.scrim} ref={scrimRef} aria-hidden="true" />
      <div className={`album-lightbox-stage${total > 1 ? " has-rail" : ""} ${styles.content}`}>
        {total > 1 ? (
          <nav className={`album-lightbox-rail ${styles.chrome}`} aria-label="相簿照片预览" ref={railRef}>
            <ol ref={trackRef}>
              {photos.map((item, itemIndex) => (
                <li key={item.id}>
                  <button
                    ref={itemIndex === index ? activeThumbRef : undefined}
                    className={`album-rail-thumb${itemIndex === index ? " active" : ""}${
                      item.published ? "" : " is-draft"
                    }`}
                    type="button"
                    aria-label={`查看第 ${itemIndex + 1} 张照片`}
                    data-media-save={visitor ? "surface" : undefined}
                    aria-current={itemIndex === index ? "true" : undefined}
                    onClick={() => { setComparison(null); onSelect(itemIndex); }}
                  >
                    <AuthenticatedAssetImage
                      token={token}
                      src={item.thumbnailUrl}
                      srcSet={item.thumbnailSrcSet ?? undefined}
                      sizes="112px"
                      alt=""
                      width={item.width ?? undefined}
                      height={item.height ?? undefined}
                      loading="lazy"
                      decoding="async"
                    />
                    <span aria-hidden="true">
                      {String(itemIndex + 1).padStart(2, "0")}
                    </span>
                  </button>
                </li>
              ))}
            </ol>
          </nav>
        ) : null}
        <div className="album-lightbox-main">
        <header className={`album-lightbox-toolbar ${styles.chrome}${versions.length > 0 ? ` ${styles.hasDock}` : ""}`}>
          <span>
            {String(index + 1).padStart(2, "0")} /{" "}
            {String(total).padStart(2, "0")}
          </span>
          <div className={styles.versionControls}>
          {!comparing && versions.length === 0 && <div
            className="album-version-bar"
            role="group"
            aria-label="照片版本切换"
          >
            <button
              className={`album-version-button${
                !custom && activeRange === "SDR" ? " active" : ""
              }`}
              type="button"
              aria-pressed={!custom && activeRange === "SDR"}
              onClick={() => setRangeChoice({ photoId: photo.id, range: "SDR" })}
            >
              <span className="album-version-dot is-sdr" aria-hidden="true" />
              <span>
                {versionName(photo.sdrImage, "SDR")}
                <small>标准范围</small>
              </span>
            </button>
            {photo.hdrImage ? (
              <button
                className={`album-version-button${
                  !custom && activeRange === "PQ" ? " active" : ""
                }`}
                type="button"
                aria-pressed={!custom && activeRange === "PQ"}
                disabled={!canUsePq}
                onClick={() => setRangeChoice({ photoId: photo.id, range: "PQ" })}
              >
                <span className="album-version-dot is-hdr" aria-hidden="true" />
                <span>
                  {versionName(photo.hdrImage, photo.hdrTransfer?.toUpperCase() || "HDR")}
                  <small>
                    {hdrFailed
                      ? "载入失败"
                      : `${photo.hdrBitDepth || 10}-bit · 1000 nit`}
                  </small>
                </span>
              </button>
            ) : null}
            {photo.hlgImage ? (
              <button
                className={`album-version-button${
                  !custom && activeRange === "HLG" ? " active" : ""
                }`}
                type="button"
                aria-pressed={!custom && activeRange === "HLG"}
                disabled={!canUseHlg}
                onClick={() => setRangeChoice({ photoId: photo.id, range: "HLG" })}
              >
                <span className="album-version-dot is-hlg" aria-hidden="true" />
                <span>
                  {versionName(photo.hlgImage, "HLG")}
                  <small>{hlgFailed ? "载入失败" : "10-bit · HDR 回退"}</small>
                </span>
              </button>
            ) : null}
          </div>}
          {!comparing && versions.length > 0 && <div className={styles.versionDock}>
            <DockSelect className={styles.dockField} label="当前版本" prefix="版本" value={currentFile || ""}
              options={[...new Set([...legacyFiles, ...versions.map(version => version.file)])].filter((file): file is string => Boolean(file)).map(file => {
                const technicalName = file === photo.sdrImage ? "SDR" : file === photo.hlgImage ? "HLG" : photo.hdrTransfer?.toUpperCase() || "HDR";
                const failed = failedVersions.has(file) || (file === photo.hdrImage && hdrFailed) || (file === photo.hlgImage && hlgFailed);
                return { value: file, label: versionName(file, technicalName), disabled: failed, hint: failed ? "载入失败" : undefined };
              })}
              onChange={file => {
                const index = legacyFiles.indexOf(file);
                const ranges: PhotoRange[] = ["SDR", "PQ", "HLG"];
                setRangeChoice({ photoId: photo.id, range: ranges[index] ?? "SDR", file: index < 0 ? file : undefined });
              }} />
            {currentVersion?.tags.length ? <span className={styles.dockTags}>{currentVersion.tags.join(" · ")}</span> : null}
            {named.length >= 2 && <button type="button" className={styles.dockAction} disabled={!currentVersion || !targetShown}
              title={currentVersion ? "并排对比此照片的两个版本" : "先切换到已命名版本"} onClick={() => {
                if (!currentVersion) return;
                const other = named.find(version => version.file !== currentVersion.file);
                setComparison({ photoId: photo.id, a: currentVersion.file, b: named.length === 2 && other ? other.file : "" });
              }}>
              <svg aria-hidden="true" viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.5">
                <rect x="1.75" y="2.75" width="12.5" height="10.5" rx="1.5" /><path d="M8 1v14" strokeDasharray="2 1.5" />
              </svg>
              对比
            </button>}
          </div>}
          {comparing && sideA && <div className={`${styles.versionDock} ${styles.compareDock}`} role="group" aria-label="对比版本">
            <div className={styles.compareSides}>
              {(["a", "b"] as const).map(side => {
                const chosen = side === "a" ? sideA : sideB;
                const field = <DockSelect key={side} className={styles.dockField} data-side={side} data-empty={!chosen || undefined}
                  align={side === "b" ? "end" : "start"} label={`版本 ${side.toUpperCase()}`} placeholder="选择版本"
                  prefix={<span className={styles.sideBadge} data-side={side}>{side.toUpperCase()}</span>}
                  disabled={side === "a" && !sideB} value={chosen?.file || ""}
                  options={named.map(v => {
                    const taken = !sideB && side === "b" && v.file === sideA.file;
                    return { value: v.file, label: v.name, disabled: taken, hint: taken ? "已是 A" : undefined };
                  })}
                  onChange={file => {
                    const other = side === "a" ? "b" : "a";
                    setComparison({ ...comparison, [side]: file,
                      [other]: file === comparison[other] ? comparison[side] : comparison[other] });
                  }} />;
                return side === "a" ? field : [
                  <button key="swap" type="button" className={styles.swapButton} disabled={!sideB}
                    aria-label="交换 A 与 B" title="交换 A 与 B"
                    onClick={() => setComparison({ ...comparison, a: comparison.b, b: comparison.a })}>
                    <svg aria-hidden="true" viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor"
                      strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M2.5 5.5h11M10.5 2.5l3 3-3 3M13.5 10.5h-11M5.5 7.5l-3 3 3 3" />
                    </svg>
                  </button>,
                  field,
                ];
              })}
            </div>
            <div className={styles.compareActions}>
              {sideB && <div className={styles.segmented} role="group" aria-label="分界方向">
                <button type="button" aria-pressed={axis === "x"} onClick={() => setAxis("x")}>
                  <svg aria-hidden="true" viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.5">
                    <rect x="1.75" y="2.75" width="12.5" height="10.5" rx="1.5" /><path d="M8 2.75v10.5" />
                  </svg>
                  左右
                </button>
                <button type="button" aria-pressed={axis === "y"} onClick={() => setAxis("y")}>
                  <svg aria-hidden="true" viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.5">
                    <rect x="1.75" y="2.75" width="12.5" height="10.5" rx="1.5" /><path d="M1.75 8h12.5" />
                  </svg>
                  上下
                </button>
              </div>}
              <button type="button" className={styles.dockAction} onClick={() => setComparison(null)}>
                结束对比 <kbd>Esc</kbd>
              </button>
            </div>
          </div>}
          </div>
          <button
            ref={closeButtonRef}
            type="button"
            aria-label="关闭灯箱"
            autoFocus
            onClick={() => requestClose()}
          >
            关闭{!comparing && <> <kbd>Esc</kbd></>}
          </button>
        </header>

        <figure aria-busy={loadingHint || undefined}>
          {/* Renditions stack in one cell: the shown photo stays until its replacement has decoded. */}
          <div className={styles.photoStage} ref={stageRef}>
            {layers.map((layer) => (
              <picture
                key={layer.key}
                className={styles.layer}
                data-media-save={visitor ? "surface" : undefined}
                style={sideB ? { visibility: "hidden" } : undefined}
                data-role={layer.role}
                aria-hidden={layer.role === "shown" ? undefined : true}
                ref={(element) => {
                  if (element) layerElements.current.set(layer.key, element);
                  else layerElements.current.delete(layer.key);
                }}
              >
                <AuthenticatedAssetImage
                  token={token}
                  src={layer.src}
                  alt={layer.role === "shown" ? layer.alt : ""}
                  fetchPriority="high"
                  draggable={visitor}
                  onLoad={(event) => {
                    const image = event.currentTarget;
                    void (image.decode?.() ?? Promise.resolve())
                      .catch(() => {})
                      .then(() => promote(layer.key));
                  }}
                  onError={() => onLayerError(layer)}
                />
              </picture>
            ))}
            {/* Keyed by the unordered pair: swapping A and B keeps both originals and the divider. */}
            {sideA && sideB && <PhotoWipe key={JSON.stringify([sideA.file, sideB.file].sort())} a={sideA} b={sideB} token={token} axis={axis} visitor={visitor} />}
            {comparing && sideA && !sideB && <p className={styles.compareHint} role="status">
              选择版本 <span className={styles.sideBadge} data-side="b" aria-hidden="true">B</span> 开始对比
            </p>}
            <span className={styles.loading} data-visible={loadingHint} aria-hidden="true">
              载入中
            </span>
          </div>
          <figcaption className={styles.chrome}>
            <p>{photo.caption || photo.altText}</p>
            {sideA && sideB ? (
              <small>A {sideA.name} · B {sideB.name}</small>
            ) : photo.filmStock ? (
              <small>
                {photo.filmStock} · {photo.filmProcess?.toUpperCase()} ·{" "}
                {formatFilmScanner(photo.filmScanner)}
              </small>
            ) : photo.hdrImage || photo.hlgImage ? (
              <small>
                当前：{custom?.name || versionName(currentFile, activeRange)} · HDR{" "}
                {photo.hdrPrimaries || "广色域"}
              </small>
            ) : (
              <small>{custom?.name || "SDR 原片"}</small>
            )}
          </figcaption>
        </figure>

        {total > 1 ? (
          <div className={`album-lightbox-navigation ${styles.chrome}`}>
            <button type="button" onClick={() => { setComparison(null); onPrevious(); }} aria-label="上一张照片">
              <span aria-hidden="true">←</span>
              上一张
            </button>
            <button type="button" onClick={() => { setComparison(null); onNext(); }} aria-label="下一张照片">
              下一张
              <span aria-hidden="true">→</span>
            </button>
          </div>
        ) : null}
        </div>
      </div>
    </dialog>
  );
}

function managedPhotoToGallery(photo: ManagedPhoto): GalleryPhoto {
  // Management refreshes use the same geometry and responsive assets as the public page.
  const dimensions =
    photo.width && photo.height
      ? { width: photo.width, height: photo.height }
      : null;
  return {
    id: photo.id,
    sdrImage: photo.sdrImage,
    versions: namedAlbumVersions(photo.renditions.map(row => ({
      file: row.file, name: row.versionName, tags: row.tags
    }))),
    hdrImage: photo.hdrImage,
    hlgImage: photo.hlgImage,
    thumbnailUrl: assetUrl(photo.sdrImage, "album-thumb")!,
    thumbnailSrcSet: albumThumbSrcSet(photo.sdrImage, dimensions),
    width: dimensions?.width ?? null,
    height: dimensions?.height ?? null,
    sdrUrl: `/api/assets/${photo.sdrImage}`,
    hdrUrl: photo.hdrImage ? `/api/assets/${photo.hdrImage}` : null,
    hlgUrl: photo.hlgImage ? `/api/assets/${photo.hlgImage}` : null,
    caption: photo.caption,
    altText: photo.altText,
    hdrTransfer: photo.hdrTransfer,
    hdrPrimaries: photo.hdrPrimaries,
    hdrBitDepth: photo.hdrBitDepth,
    filmStock: photo.filmStock,
    filmProcess: photo.filmProcess,
    filmScanner: photo.filmScanner,
    filmFrameFormat: photo.filmFrameFormat,
    published: photo.published,
    sortOrder: photo.sortOrder,
  };
}

function formatFilmScanner(scanner: string | null) {
  if (scanner === "hasselblad-x5") return "Hasselblad X5";
  if (scanner === "fujifilm-sp3000") return "Fujifilm SP-3000";
  if (scanner === "noritsu-hs1800") return "Noritsu HS-1800";
  return scanner || "胶片扫描";
}

export function managedAlbumToGallery(album: ManagedAlbum): GalleryAlbum {
  return {
    id: album.id,
    title: album.title,
    slug: album.slug,
    description: album.description,
    coverImage: album.coverImage,
    published: album.published,
    photos: album.photos.map(managedPhotoToGallery),
  };
}

function MoreIcon() {
  return (
    <svg viewBox="0 0 16 16" width="16" height="16" fill="currentColor" aria-hidden="true">
      <circle cx="3" cy="8" r="1.4" /><circle cx="8" cy="8" r="1.4" /><circle cx="13" cy="8" r="1.4" />
    </svg>
  );
}

function SlidersIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
      <path d="M4 6h7M15 6h5M4 12h3M11 12h9M4 18h10M18 18h2" />
      <circle cx="13" cy="6" r="2" />
      <circle cx="9" cy="12" r="2" />
      <circle cx="16" cy="18" r="2" />
    </svg>
  );
}

/** The film stocks an album was shot on, for its header: one or two names, then a count. */
function summarizeFilmStocks(photos: ReadonlyArray<{ filmStock?: string | null; filmFrameFormat?: string | null }>) {
  const stocks = [...new Set(photos.map((photo) => photo.filmStock?.trim()).filter((stock): stock is string => Boolean(stock)))];
  if (!stocks.length) return "";
  if (stocks.length > 2) return `${stocks.slice(0, 2).join(" / ")} 等 ${stocks.length} 种胶片`;
  const formats = [...new Set(photos.map((photo) => photo.filmFrameFormat?.trim()).filter(Boolean))];
  return [stocks.join(" / "), formats.length === 1 ? formats[0] : ""].filter(Boolean).join(" · ");
}
