"use client";

import { useId, useState, type KeyboardEvent } from "react";
import type { Change, WorkspaceData } from "@/lib/album-workspace";
import { homeEligible, homeShown } from "@/lib/album-workspace";
import type { WorkspaceSnapshot } from "@/lib/album-workspace-store";
import { UploadIcon } from "./AlbumPhotoUploader";

/** The workspace's one place for save progress, results, undo and errors. */
function WorkspaceStatusLine({ snapshot, onDismiss }: { snapshot: WorkspaceSnapshot; onDismiss: () => void }) {
  const { status } = snapshot;
  const problem = status.kind === "error" || status.kind === "held";
  return (
    <div className={`album-workspace-status${problem ? " is-error" : ""}`} role={problem ? "alert" : "status"}>
      {status.kind === "idle" ? <span className="album-workspace-hint">改动会自动保存</span> : null}
      {status.kind === "saving" ? <span aria-busy="true">正在保存…</span> : null}
      {status.kind === "saved" || status.kind === "notice" ? <span>{status.message}</span> : null}
      {status.kind === "error" || status.kind === "held" ? <span>{status.message}</span> : null}
      {status.kind === "saved" && status.undo ? (
        <button type="button" className="album-text-button" onClick={status.undo}>撤销</button>
      ) : null}
      {status.kind === "error" && status.retry ? (
        <button type="button" className="album-text-button" onClick={status.retry}>重试</button>
      ) : null}
      {status.kind === "held" ? (
        <button type="button" className="album-text-button" onClick={status.resume}>继续保存</button>
      ) : null}
      {status.kind === "error" || status.kind === "notice" ? (
        <button type="button" className="album-text-button" onClick={onDismiss}>知道了</button>
      ) : null}
    </div>
  );
}

export function AlbumWorkspaceBar({
  snapshot,
  uploadOpen,
  finishing,
  onUpload,
  onDone,
  onDismiss,
}: {
  snapshot: WorkspaceSnapshot;
  uploadOpen: boolean;
  finishing: boolean;
  onUpload: () => void;
  onDone: () => void;
  onDismiss: () => void;
}) {
  const { album } = snapshot.data;
  const shown = homeShown(snapshot.data).size;
  return (
    <div className="album-workspace-bar" role="region" aria-label="相簿管理">
      <div className="album-workspace-summary">
        <span className={`album-workspace-state${album.published ? " is-public" : ""}`}>
          {album.published ? "公开" : "草稿"}
        </span>
        <span>
          {album.publishedPhotoCount}/{album.photoCount} 张已公开
          {snapshot.data.home !== undefined && album.published ? ` · 首页 ${shown} 张` : ""}
        </span>
      </div>
      <WorkspaceStatusLine snapshot={snapshot} onDismiss={onDismiss} />
      <div className="album-workspace-actions">
        <button
          type="button"
          className="album-action-button"
          aria-expanded={uploadOpen}
          aria-controls="album-upload-panel"
          onClick={onUpload}
        >
          <UploadIcon />
          上传照片
        </button>
        <button
          type="button"
          className="album-action-button album-action-button--primary"
          disabled={finishing}
          onClick={onDone}
        >
          {finishing ? "正在保存…" : "完成"}
        </button>
      </div>
    </div>
  );
}

/** Title, description, visibility and the homepage choice; every field saves itself. */
export function AlbumInfoPanel({ data, edit }: { data: WorkspaceData; edit: (change: Change) => void }) {
  const { album } = data;
  const [title, setTitle] = useState<string | null>(null);
  const [description, setDescription] = useState<string | null>(null);
  const [titleError, setTitleError] = useState("");
  const titleErrorId = useId();
  const titleLabelId = useId();
  const descriptionLabelId = useId();
  const homeHeadingId = useId();
  const eligible = homeEligible(album);
  const shown = homeShown(data);

  function commitTitle() {
    if (title === null) return;
    const next = title.trim();
    setTitle(null);
    if (!next) {
      setTitleError("标题不能为空，已恢复原标题。");
      return;
    }
    setTitleError("");
    edit({ kind: "album", patch: { title: next } });
  }

  function commitDescription() {
    if (description === null) return;
    const next = description.trim();
    setDescription(null);
    edit({ kind: "album", patch: { description: next } });
  }

  function onTitleKey(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === "Enter") {
      event.preventDefault();
      event.currentTarget.blur();
    } else if (event.key === "Escape" && title !== null) {
      setTitle(null);
      setTitleError("");
    }
  }

  return (
    <section className="album-workspace-info" aria-label="相簿信息">
      <div className="album-form-grid">
        {/* The error is described, not labelled, so the field keeps its name. */}
        <div className="album-field">
          <span id={titleLabelId}>相簿标题</span>
          <input
            aria-labelledby={titleLabelId}
            value={title ?? album.title}
            onChange={event => setTitle(event.target.value)}
            onBlur={commitTitle}
            onKeyDown={onTitleKey}
            maxLength={200}
            required
            aria-invalid={titleError ? true : undefined}
            aria-describedby={titleError ? titleErrorId : undefined}
          />
          {titleError ? <small id={titleErrorId} className="is-error" role="alert">{titleError}</small> : null}
        </div>
        <label className="album-field">
          <span>地址（创建后不可更改）</span>
          <input value={`/albums/${album.slug}`} readOnly />
        </label>
      </div>
      <div className="album-field">
        <span id={descriptionLabelId}>相簿说明</span>
        <textarea
          aria-labelledby={descriptionLabelId}
          className="resize-none"
          value={description ?? album.description}
          onChange={event => setDescription(event.target.value)}
          onBlur={commitDescription}
          maxLength={5000}
          rows={2}
        />
      </div>
      <div className="album-workspace-options">
        <label className="album-switch album-switch--compact">
          <input
            type="checkbox"
            checked={album.published}
            onChange={event => edit({ kind: "album", patch: { published: event.target.checked } })}
          />
          <span>
            <strong>{album.published ? "相簿公开" : "相簿为草稿"}</strong>
            <small>{album.published ? "所有访客都能看到这本相簿。" : "只有你能看到，访客打开地址会看到 404。"}</small>
          </span>
        </label>
        <fieldset className="album-workspace-home" aria-labelledby={homeHeadingId}>
          <legend id={homeHeadingId}>首页展示</legend>
          {data.home === undefined ? (
            <p className="is-error">{data.homeError || "首页展示暂时不可用。"}</p>
          ) : !album.published ? (
            <p>公开相簿后，可以在照片左下角选择首页作品。</p>
          ) : !eligible.length ? (
            <p>还没有可展示的公开照片。</p>
          ) : (
            <>
              <p>
                {shown.size ? `已选 ${shown.size}/${eligible.length} 张，在照片左下角勾选或取消。` : "未在首页展示。在照片左下角勾选要展示的作品。"}
              </p>
              <label className="album-checkbox">
                <input
                  type="checkbox"
                  checked={data.home === null}
                  onChange={event => edit({ kind: "home", photoIds: event.target.checked ? null : [...shown] })}
                />
                <span>整本展示，以后新公开的照片也自动加入</span>
              </label>
              {shown.size ? (
                <button type="button" className="album-text-button" onClick={() => edit({ kind: "home", photoIds: [] })}>
                  全部移出首页
                </button>
              ) : null}
            </>
          )}
        </fieldset>
      </div>
      <p className="album-workspace-hint">
        拖动照片右上角的手柄（或聚焦后用方向键）调整顺序。所有改动都会自动保存，可在顶部撤销最近一次。
      </p>
    </section>
  );
}

/** The homepage switch on a photo tile. */
export function HomeToggle({
  label,
  checked,
  disabled,
  reason,
  onChange,
}: {
  label: string;
  checked: boolean;
  disabled: boolean;
  reason?: string;
  onChange: (checked: boolean) => void;
}) {
  return (
    <label className={`album-home-toggle${checked ? " is-on" : ""}${disabled ? " is-disabled" : ""}`} title={reason}>
      <input
        type="checkbox"
        checked={checked}
        disabled={disabled}
        aria-label={`首页展示 ${label}`}
        onChange={event => onChange(event.target.checked)}
      />
      <span aria-hidden="true">首页</span>
    </label>
  );
}
