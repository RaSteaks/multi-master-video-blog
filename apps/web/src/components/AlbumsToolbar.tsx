"use client";

import dynamic from "next/dynamic";
import { useRouter } from "next/navigation";
import { useDroppedFiles } from "@/lib/dropped-files";
import { canAuthorize, useAuthorSession } from "@/lib/author-session";
import { AuthorCredential } from "@/components/AuthorCredential";
import { ImageLibraryProvider, RemoteImageGallery } from "./RemoteImageGallery";
import { imageUsageText, type ImageUsage } from "@/lib/image-library";
import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type DragEvent,
  type FormEvent,
  type ReactNode,
} from "react";
import {
  albumApiRequest,
  fetchManagedAlbums,
  fetchManagedAlbum,
  pairAlbumFileSelections,
  uploadAlbumFormData,
  type ManagedAlbum,
} from "@/lib/album-management";
import { ManagedAlbumGallery } from "@/components/AlbumGallery";
import {
  FileDropZone,
  MAX_FILE_BYTES,
  MAX_PHOTOS,
  UnpairedImageChecks,
  UploadPairEditor,
  type UploadMetadata,
} from "@/components/AlbumPhotoUploader";

const FilmScanImport = dynamic(
  () =>
    import("@/components/FilmScanImport").then(
      (module) => module.FilmScanImport,
    ),
  {
    loading: () => <p className="album-inline-note">正在载入暗房审核工具…</p>,
  },
);

type AlbumOption = {
  id: number;
  title: string;
  slug: string;
  description: string;
  published: boolean;
};

type AlbumDialogName = "create" | "upload" | "film" | "manage" | null;

const FILM_SCAN_ENABLED = process.env.NODE_ENV !== "production";

export function AlbumsToolbar({
  albums,
  initialDialog = null,
}: {
  albums: AlbumOption[];
  initialDialog?: AlbumDialogName;
}) {
  const router = useRouter();
  useAuthorSession();
  const [dialog, setDialog] = useState<AlbumDialogName>(initialDialog);
  // The author menu opens these dialogs through ?dialog=, also while this
  // page is already showing, so follow later requests too (closing a dialog
  // clears the query, which resets the request to null).
  const [requestedDialog, setRequestedDialog] = useState(initialDialog);
  if (initialDialog !== requestedDialog) {
    setRequestedDialog(initialDialog);
    if (initialDialog) setDialog(initialDialog);
  }
  const [token, setToken] = useState("");
  const [managedAlbums, setManagedAlbums] = useState<ManagedAlbum[] | null>(
    null,
  );
  const [loadingAlbums, setLoadingAlbums] = useState(false);
  const [notice, setNotice] = useState("");
  const [managerError, setManagerError] = useState("");
  const [managedAlbumId, setManagedAlbumId] = useState<number | null>(null);
  const managerLoad = useRef<AbortController | null>(null);
  useEffect(() => () => managerLoad.current?.abort(), []);

  async function loadManaged() {
    if (!canAuthorize(token)) {
      throw new Error("请输入管理员令牌。");
    }
    setLoadingAlbums(true);
    try {
      const nextAlbums = await fetchManagedAlbums(token);
      setManagedAlbums(nextAlbums);
      return nextAlbums;
    } finally {
      setLoadingAlbums(false);
    }
  }

  function completed(message: string) {
    setNotice(message);
    // Refresh when the modal closes. Refreshing its current ?dialog= route
    // while the reader closes/navigates can replay and reopen that modal.
  }

  function clearDialogQuery() {
    const url = new URL(window.location.href);
    if (!url.searchParams.has("dialog")) return false;

    url.searchParams.delete("dialog");
    router.replace(`${url.pathname}${url.search}${url.hash}`, {
      scroll: false,
    });
    return true;
  }

  function closeDialog() {
    managerLoad.current?.abort();
    setLoadingAlbums(false);
    setDialog(null);
    if (!clearDialogQuery()) router.refresh();
  }

  function updateManagedAlbum(updated: ManagedAlbum) {
    setManagedAlbums((current) =>
      current?.map((album) => (album.id === updated.id ? updated : album)) ?? [
        updated,
      ],
    );
  }

  const managedAlbum =
    managedAlbums?.find((album) => album.id === managedAlbumId) ?? null;

  return (
    <div className="album-toolbar">
      <p className="album-toolbar-status" aria-live="polite">
        {notice}
      </p>

      {dialog === "create" ? (
        <AlbumModal title="新建相簿" onClose={closeDialog}>
          <CreateAlbumForm
            token={token}
            setToken={setToken}
            onCreated={(album) => {
              setManagedAlbums((current) =>
                current ? [album, ...current] : current,
              );
              // Clearing ?dialog= already navigates to the refreshed list. A
              // simultaneous refresh can replay the old query and reopen it.
              setNotice(`相簿“${album.title}”已创建。`);
              closeDialog();
            }}
          />
        </AlbumModal>
      ) : null}

      {dialog === "upload" ? (
        <AlbumModal
          title="上传照片"
          onClose={closeDialog}
          wide
        >
          <FormFeedback error={managerError} />
          <UploadAlbumPhotosForm
            publicAlbums={albums}
            managedAlbums={managedAlbums}
            loadingAlbums={loadingAlbums}
            token={token}
            setToken={setToken}
            loadManaged={loadManaged}
            onManagedAlbums={setManagedAlbums}
            onCompleted={completed}
            onOpenManager={async (albumId) => {
              // Keep the current dialog and its values until selected details arrive.
              managerLoad.current?.abort();
              const controller = new AbortController();
              managerLoad.current = controller;
              setManagerError("");
              setLoadingAlbums(true);
              try {
                const album = await fetchManagedAlbum(token, albumId, controller.signal);
                if (controller.signal.aborted) return;
                updateManagedAlbum(album);
                clearDialogQuery(); setManagedAlbumId(albumId); setDialog("manage");
              } catch (cause) {
                if (!controller.signal.aborted) setManagerError(cause instanceof Error ? cause.message : "相簿载入失败，请重试。");
              } finally { if (managerLoad.current === controller) setLoadingAlbums(false); }
            }}
          />
        </AlbumModal>
      ) : null}

      {FILM_SCAN_ENABLED && dialog === "film" ? (
        <AlbumModal title="导入胶片扫描" onClose={closeDialog} wide>
          <FilmScanImport
            albums={(managedAlbums ?? albums).map((album) => ({
              id: album.id,
              title: album.title,
              published: album.published,
            }))}
            token={token}
            setToken={setToken}
            onCompleted={completed}
          />
        </AlbumModal>
      ) : null}

      {dialog === "manage" ? (
        <AlbumModal
          title="管理相簿"
          onClose={closeDialog}
          wide
        >
          {managedAlbum ? (
            <ManagedAlbumGallery
              key={managedAlbum.id}
              album={managedAlbum}
              token={token}
              onAlbumChange={updateManagedAlbum}
            />
          ) : (
            <p className="album-inline-note" role="status">
              管理相簿尚未载入，请返回“上传照片”并先验证管理员令牌。
            </p>
          )}
        </AlbumModal>
      ) : null}
    </div>
  );
}

function AlbumModal({
  title,
  children,
  onClose,
  wide = false,
}: {
  title: string;
  children: ReactNode;
  onClose: () => void;
  wide?: boolean;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const headingId = useId();

  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog && !dialog.open) {
      dialog.showModal();
    }
  }, []);

  return (
    <dialog
      ref={dialogRef}
      className={`album-dialog${wide ? " album-dialog--wide" : ""}`}
      aria-labelledby={headingId}
      onClose={onClose}
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          dialogRef.current?.close();
        }
      }}
    >
      <div className="album-dialog-surface">
        <header className="album-dialog-header">
          <div>
            <p className="eyebrow">暗房工作台</p>
            <h2 id={headingId}>{title}</h2>
          </div>
          <button
            className="album-icon-button"
            type="button"
            aria-label="关闭"
            onClick={() => dialogRef.current?.close()}
          >
            <CloseIcon />
          </button>
        </header>
        {children}
      </div>
    </dialog>
  );
}

function TokenField({
  token,
  setToken,
  errorId,
}: {
  token: string;
  setToken: (value: string) => void;
  errorId?: string;
}) {
  const author = useAuthorSession();
  return (
    <AuthorCredential token={token}><label className="album-field">
      <span>管理员令牌</span>
      <input
        type="password"
        value={token}
        onChange={(event) => setToken(event.target.value)}
        autoComplete="new-password"
        spellCheck={false}
        required={!author.author}
        aria-invalid={Boolean(errorId) || undefined}
        aria-describedby={errorId}
      />
      <small>仅保存在当前页面组件内，不会写入浏览器存储。</small>
    </label></AuthorCredential>
  );
}

const TOKEN_REQUIRED = "请输入管理员令牌。";
type AlbumCreateField = "token" | "title" | "slug";

function CreateAlbumForm({
  token,
  setToken,
  onCreated,
}: {
  token: string;
  setToken: (value: string) => void;
  onCreated: (album: ManagedAlbum) => void;
}) {
  const [title, setTitle] = useState("");
  const [slug, setSlug] = useState("");
  const [description, setDescription] = useState("");
  const [published, setPublished] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ message: string; field?: AlbumCreateField } | null>(null);
  const errorId = useId();

  function clearError(field: AlbumCreateField) {
    if (error?.field === field) setError(null);
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    if (!canAuthorize(token)) {
      setError({ field: "token", message: TOKEN_REQUIRED });
      event.currentTarget.querySelector<HTMLInputElement>('input[type="password"]')?.focus();
      return;
    }
    if (!title.trim()) {
      setError({ field: "title", message: "请输入相簿标题。" });
      event.currentTarget.querySelector<HTMLInputElement>('input[name="title"]')?.focus();
      return;
    }
    const invalidSlug = event.currentTarget.querySelector<HTMLInputElement>('input[name="slug"]:invalid');
    if (invalidSlug) {
      setError({ field: "slug", message: "Slug 只能用小写字母或数字，并用单个连字符分隔。" });
      invalidSlug.focus();
      return;
    }
    setBusy(true);
    try {
      const response = await albumApiRequest<{
        status: string;
        album: ManagedAlbum;
      }>("/api/albums", token, {
        method: "POST",
        body: JSON.stringify({ title, slug: slug || undefined, description, published }),
      });
      onCreated(response.album);
    } catch (cause) {
      setError({ message: cause instanceof Error ? cause.message : "创建相簿失败。" });
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="album-form" onSubmit={submit} noValidate>
      <TokenField token={token} errorId={error?.field === "token" ? errorId : undefined} setToken={(value) => {
        setToken(value);
        clearError("token");
      }} />
      <div className="album-form-grid">
        <label className="album-field">
          <span>标题</span>
          <input
            name="title"
            value={title}
            onChange={(event) => {
              setTitle(event.target.value);
              clearError("title");
            }}
            maxLength={200}
            autoFocus
            required
            aria-invalid={error?.field === "title" || undefined}
            aria-describedby={error?.field === "title" ? errorId : undefined}
          />
        </label>
        <label className="album-field">
          <span>Slug（可选）</span>
          <input
            name="slug"
            value={slug}
            onChange={(event) => {
              setSlug(event.target.value.toLowerCase());
              clearError("slug");
            }}
            maxLength={200}
            pattern="[a-z0-9]+(?:-[a-z0-9]+)*"
            placeholder="night-walk"
            aria-invalid={error?.field === "slug" || undefined}
            aria-describedby={error?.field === "slug" ? errorId : undefined}
          />
          <small>留空时从英文标题生成；无法生成时自动使用日期与短 ID。</small>
        </label>
      </div>
      <label className="album-field">
        <span>说明</span>
        <textarea
          className="resize-none"
          value={description}
          onChange={(event) => setDescription(event.target.value)}
          maxLength={5000}
          rows={4}
        />
      </label>
      <label className="album-switch">
        <input
          type="checkbox"
          checked={published}
          onChange={(event) => setPublished(event.target.checked)}
        />
        <span>
          <strong>立即发布</strong>
          <small>关闭后保存为草稿，仅管理员列表可见。</small>
        </span>
      </label>
      <FormFeedback error={error?.message} id={errorId} />
      <button
        className="album-action-button album-action-button--primary album-submit"
        type="submit"
        disabled={busy}
      >
        {busy ? "正在创建…" : published ? "创建并发布" : "保存草稿"}
      </button>
    </form>
  );
}

function UploadAlbumPhotosForm({
  publicAlbums,
  managedAlbums,
  loadingAlbums,
  token,
  setToken,
  loadManaged,
  onManagedAlbums,
  onCompleted,
  onOpenManager,
}: {
  publicAlbums: AlbumOption[];
  managedAlbums: ManagedAlbum[] | null;
  loadingAlbums: boolean;
  token: string;
  setToken: (value: string) => void;
  loadManaged: () => Promise<ManagedAlbum[]>;
  onManagedAlbums: (albums: ManagedAlbum[]) => void;
  onCompleted: (message: string) => void;
  onOpenManager: (albumId: number) => void;
}) {
  const options = managedAlbums ?? publicAlbums;
  useAuthorSession();
  const [albumId, setAlbumId] = useState(
    options[0] ? String(options[0].id) : "",
  );
  const [sdrFiles, setSdrFiles] = useState<File[]>([]);
  const [hdrFiles, setHdrFiles] = useState<File[]>([]);
  useDroppedFiles("photo", setSdrFiles);
  const [metadata, setMetadata] = useState<Record<string, UploadMetadata>>({});
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState(0);
  const [error, setError] = useState("");
  const [success, setSuccess] = useState("");
  const [showValidation, setShowValidation] = useState(false);
  const errorId = useId();

  useEffect(() => {
    if (!options.some((album) => String(album.id) === albumId)) {
      setAlbumId(options[0] ? String(options[0].id) : "");
    }
  }, [albumId, options]);

  const pairing = useMemo(
    () => pairAlbumFileSelections(sdrFiles, hdrFiles),
    [sdrFiles, hdrFiles],
  );

  useEffect(() => {
    setMetadata((current) => {
      const next: Record<string, UploadMetadata> = {};
      for (const pair of pairing.pairs) {
        next[pair.key] = current[pair.key] ?? {
          caption: "",
          altText: pair.key,
          published: true,
        };
      }
      return next;
    });
  }, [pairing.pairs]);

  const selectionErrors = useMemo(() => {
    const errors = [...pairing.errors];
    const allFiles = [...sdrFiles, ...hdrFiles];
    if (pairing.pairs.length > MAX_PHOTOS) {
      errors.push(`每批最多上传 ${MAX_PHOTOS} 张照片。`);
    }
    const oversized = allFiles.find((file) => file.size > MAX_FILE_BYTES);
    if (oversized) {
      errors.push(`“${oversized.name}”超过 ${MAX_FILE_BYTES / 1024 ** 2} MiB。`);
    }
    return errors;
  }, [hdrFiles, pairing.errors, pairing.pairs.length, sdrFiles]);

  const selectedManagedAlbum = managedAlbums?.find(
    (album) => String(album.id) === albumId,
  );

  async function revealManagedAlbums() {
    setError("");
    try {
      const loaded = await loadManaged();
      if (!albumId && loaded[0]) {
        setAlbumId(String(loaded[0].id));
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "加载相簿失败。");
    }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setShowValidation(true);
    setError("");
    setSuccess("");

    if (!canAuthorize(token)) {
      setError(TOKEN_REQUIRED);
      event.currentTarget.querySelector<HTMLInputElement>('input[type="password"]')?.focus();
      return;
    }
    if (!albumId) {
      setError("请先选择或新建一个相簿。");
      return;
    }
    if (selectionErrors.length) {
      setError("请先修正文件配对与容量问题。");
      return;
    }

    const formData = new FormData();
    formData.append(
      "manifest",
      JSON.stringify({
        photos: pairing.pairs.map((pair) => ({
          key: pair.key,
          ...(metadata[pair.key] ?? {
            caption: "",
            altText: pair.key,
            published: true,
          }),
        })),
      }),
    );
    for (const file of sdrFiles) formData.append("sdrFiles", file, file.name);
    for (const file of hdrFiles) formData.append("hdrFiles", file, file.name);

    setBusy(true);
    setProgress(0);
    try {
      const response = await uploadAlbumFormData<{ imageUsage?: ImageUsage }>(
        `/api/albums/${albumId}/photos`,
        token,
        formData,
        setProgress,
      );
      const message = `已上传 ${pairing.pairs.length} 张照片，其中 ${
        pairing.pairs.filter((pair) => pair.hdr).length
      } 张带 HDR。${imageUsageText(response.imageUsage)}`;
      setSuccess(message);
      setSdrFiles([]);
      setHdrFiles([]);
      setMetadata({});
      setShowValidation(false);
      try {
        onManagedAlbums(await loadManaged());
      } catch {
        // The upload is complete even if the optional management refresh fails.
      }
      onCompleted(message);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "上传照片失败。");
    } finally {
      setBusy(false);
    }
  }

  return (
    <ImageLibraryProvider scope="album" token={token}>
    <form className="album-form album-upload-form" onSubmit={submit} noValidate>
      <section className="album-upload-context" aria-label="上传目标">
        <TokenField token={token} errorId={error === TOKEN_REQUIRED ? errorId : undefined} setToken={(value) => {
          setToken(value);
          if (error === TOKEN_REQUIRED) setError("");
        }} />
        <div className="album-target-row">
          <label className="album-field">
            <span>目标相簿</span>
            <select
              value={albumId}
              onChange={(event) => setAlbumId(event.target.value)}
              disabled={!options.length}
              required
            >
              {!options.length ? <option value="">暂无相簿</option> : null}
              {options.map((album) => (
                <option value={album.id} key={album.id}>
                  {album.title}
                  {!album.published ? "（草稿）" : ""}
                </option>
              ))}
            </select>
          </label>
          <button
            className="album-text-button"
            type="button"
            disabled={loadingAlbums || !canAuthorize(token)}
            onClick={revealManagedAlbums}
          >
            {loadingAlbums ? "正在验证…" : "验证令牌并加载草稿"}
          </button>
        </div>
        {!options.length ? (
          <p className="album-inline-note">请先关闭弹窗并新建相簿。</p>
        ) : null}
      </section>

      {selectedManagedAlbum ? (
        <div className="album-managed-selection">
          <AlbumSettings
            key={selectedManagedAlbum.id}
            album={selectedManagedAlbum}
            token={token}
            onSaved={async () => {
              onManagedAlbums(await loadManaged());
              onCompleted("相簿设置已更新。");
            }}
          />
          <button
            className="album-action-button"
            type="button"
            onClick={() => onOpenManager(selectedManagedAlbum.id)}
            disabled={loadingAlbums}
            aria-busy={loadingAlbums}
          >
            管理照片、封面与顺序
          </button>
        </div>
      ) : null}

      <div className="album-drop-grid">
        <FileDropZone
          label="SDR 照片"
          hint="必选 · JPEG / PNG / WebP / 非 HDR AVIF"
          accept=".jpg,.jpeg,.png,.webp,.avif,image/jpeg,image/png,image/webp,image/avif"
          files={sdrFiles}
          onFiles={setSdrFiles}
        />
        <FileDropZone
          label="HDR AVIF"
          hint="可选 · 静态 10/12-bit PQ 或 HLG"
          accept=".avif,image/avif"
          files={hdrFiles}
          onFiles={setHdrFiles}
        />
        <RemoteImageGallery />
      </div>
      <UnpairedImageChecks files={pairing.unpairedFiles} />

      {(showValidation || sdrFiles.length > 0 || hdrFiles.length > 0) &&
      selectionErrors.length ? (
        <div className="album-error-list" role="alert">
          <strong>本批次尚不能上传</strong>
          <ul>
            {selectionErrors.map((message, index) => (
              <li key={`${message}-${index}`}>{message}</li>
            ))}
          </ul>
        </div>
      ) : null}

      {pairing.pairs.length ? (
        <section className="album-pairing">
          <header>
            <div>
              <p className="eyebrow">同名配对预览</p>
              <h3>
                {pairing.pairs.length} 张 SDR ·{" "}
                {pairing.pairs.filter((pair) => pair.hdr).length} 组 HDR
              </h3>
            </div>
            <small>
              优先按去扩展名的文件名自动配对；名称不同可在管理模式中逐张手动补传
            </small>
          </header>
          <div className="album-pair-list">
            {pairing.pairs.map((pair) => (
              <UploadPairEditor
                key={pair.key}
                pair={pair}
                value={
                  metadata[pair.key] ?? {
                    caption: "",
                    altText: pair.key,
                    published: true,
                  }
                }
                onChange={(next) =>
                  setMetadata((current) => ({
                    ...current,
                    [pair.key]: next,
                  }))
                }
              />
            ))}
          </div>
        </section>
      ) : null}

      <FormFeedback error={error} success={success} id={errorId} />
      {busy ? (
        <div className="album-progress" aria-live="polite">
          <progress max={100} value={progress} />
          <span>{progress}% · 正在上传并写入相簿</span>
        </div>
      ) : null}
      <button
        className="album-action-button album-action-button--primary album-submit"
        type="submit"
        disabled={busy || !options.length}
      >
        {busy ? "正在上传…" : "验证并上传整批照片"}
      </button>
    </form>
    </ImageLibraryProvider>
  );
}

function AlbumSettings({
  album,
  token,
  onSaved,
}: {
  album: ManagedAlbum;
  token: string;
  onSaved: () => Promise<void>;
}) {
  const [title, setTitle] = useState(album.title);
  const [description, setDescription] = useState(album.description);
  const [published, setPublished] = useState(album.published);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");

  async function save() {
    setBusy(true);
    setMessage("");
    try {
      await albumApiRequest(`/api/albums/${album.id}`, token, {
        method: "PATCH",
        body: JSON.stringify({ title, description, published }),
      });
      await onSaved();
      setMessage("设置已保存。");
    } catch (cause) {
      setMessage(cause instanceof Error ? cause.message : "保存失败。");
    } finally {
      setBusy(false);
    }
  }

  return (
    <details className="album-settings">
      <summary>编辑所选相簿设置</summary>
      <div className="album-settings-body">
        <div className="album-form-grid">
          <label className="album-field">
            <span>标题</span>
            <input
              value={title}
              onChange={(event) => setTitle(event.target.value)}
              maxLength={200}
              required
            />
          </label>
          <label className="album-field">
            <span>Slug（创建后只读）</span>
            <input value={album.slug} readOnly />
          </label>
        </div>
        <label className="album-field">
          <span>说明</span>
          <textarea
            className="resize-none"
            value={description}
            onChange={(event) => setDescription(event.target.value)}
            maxLength={5000}
            rows={3}
          />
        </label>
        <div className="album-settings-footer">
          <label className="album-switch album-switch--compact">
            <input
              type="checkbox"
              checked={published}
              onChange={(event) => setPublished(event.target.checked)}
            />
            <span>
              <strong>{published ? "已发布" : "草稿"}</strong>
            </span>
          </label>
          <button
            className="album-text-button"
            type="button"
            disabled={busy || !title.trim()}
            onClick={save}
          >
            {busy ? "保存中…" : "保存相簿设置"}
          </button>
        </div>
        <p className="album-inline-note" aria-live="polite">
          {message}
        </p>
      </div>
    </details>
  );
}

function FormFeedback({
  error,
  success,
  id,
}: {
  error?: string;
  success?: string;
  id?: string;
}) {
  if (!error && !success) return null;
  return (
    <p
      id={id}
      className={`album-form-feedback${error ? " is-error" : " is-success"}`}
      role={error ? "alert" : "status"}
    >
      {error || success}
    </p>
  );
}



function CloseIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
      <path d="m6 6 12 12M18 6 6 18" />
    </svg>
  );
}
