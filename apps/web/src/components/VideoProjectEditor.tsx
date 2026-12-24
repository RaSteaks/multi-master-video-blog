"use client";

import { useEffect, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { parseBilibiliVideo } from "../../../../shared/bilibili-video.cjs";
import { assetUrl } from "@/lib/asset-url";
import { withDeadline } from "@/lib/abort-deadline";
import { authorHeaders } from "@/lib/author-session";
import { IMAGE_LIBRARY_UPDATED } from "@/lib/image-library";
import { AuthenticatedAssetImage } from "./AuthenticatedAssetImage";
import type { Lang } from "./UploadPageClient";
import type { UploadProject, UploadVersion } from "./VideoProjectPicker";
import styles from "./VideoProjectEditor.module.css";

const copy = {
  zh: {
    info: "作品资料", title: "标题", category: "分类", description: "简介", tags: "标签", publish: "发布",
    cover: "作品封面", current: "当前封面", remove: "移除当前封面", tagsHint: "用逗号分隔",
    versions: "播放版本", auto: "自动选择", preferred: "默认播放", name: "版本名称", invalid: "请填写有效的 Bilibili BV 视频页地址。",
    url: "Bilibili 视频链接", preview: "预览", close: "关闭预览", replace: "更换文件", add: "添加播放版本",
    addLink: "添加 Bilibili 链接", empty: "此作品还没有播放版本，可添加 Bilibili 链接或上传文件。",
    pending: "暂不可播放", inactive: "请先核对 CMS 中的版本状态，再更换链接。", save: "保存更改", saving: "正在保存…", saved: "已保存视频更改。", open: "查看作品",
    discard: "放弃更改", draft: "未发布", unsaved: "请先保存或放弃更改，再切换作品或上传文件。",
    unconfirmed: "未能确认保存结果，请重新读取此项目后核对。", duplicate: "版本名称不能重复。",
    hint: "可直接修改链接或更换同类型文件。要在外链和本地文件之间切换，添加新版本并设为默认即可。"
  },
  en: {
    info: "Project details", title: "Title", category: "Category", description: "Description", tags: "Tags", publish: "Publish",
    cover: "Cover", current: "Current cover", remove: "Remove current cover", tagsHint: "Separate with commas",
    versions: "Playback versions", auto: "Choose automatically", preferred: "Default", name: "Version name",
    invalid: "Enter a valid Bilibili BV video page URL.", url: "Bilibili video URL", preview: "Preview", close: "Close preview",
    replace: "Replace file", add: "Add a version", addLink: "Add Bilibili link",
    empty: "This project has no playback versions yet. Add a Bilibili link or upload a file.",
    pending: "Unavailable", inactive: "Check the version status in the CMS before replacing its link.", save: "Save changes", saving: "Saving…", saved: "Video changes saved.", open: "View video",
    discard: "Discard changes", draft: "Unpublished", unsaved: "Save or discard your changes before switching projects or uploading a file.",
    unconfirmed: "Save not confirmed. Reload the project to check the current versions.", duplicate: "Version names must be unique.",
    hint: "Change a link or replace a file of the same type. To switch between a link and a file, add the new version and set it as the default."
  }
};

type Props = {
  project: UploadProject;
  token: string;
  lang: Lang;
  cover: File | null;
  coverInput: ReactNode;
  coverBlocked: boolean;
  onClearCover: () => void;
  onSaved: (project: UploadProject) => void;
  onLock: (locked: boolean) => void;
  onResponse: (status: number) => void;
  onAdd: (link: boolean) => void;
  onReplace: (master: UploadVersion) => void;
};

function details(project: UploadProject) {
  return {
    title: project.title, category: project.category || "", description: project.description || "",
    tags: (project.tags || []).join(", "), published: Boolean(project.published),
    defaultMasterId: project.masters.find(version => version.is_default)?.id ?? 0
  };
}

export function VideoProjectEditor({ project, token, lang, cover, coverInput, coverBlocked, onClearCover,
  onSaved, onLock, onResponse, onAdd, onReplace }: Props) {
  const t = copy[lang];
  const initial = details(project);
  const [fields, setFields] = useState(initial);
  const [versions, setVersions] = useState(project.masters);
  const [removeCover, setRemoveCover] = useState(false);
  const [previewId, setPreviewId] = useState<number>();
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState("");
  const request = useRef<AbortController | null>(null);
  const currentCover = assetUrl(project.cover_image ?? null, "content-card");
  // Patch only edited fields. A title change must not restore an old default or link from this tab.
  const changed = (Object.keys(fields) as (keyof typeof fields)[]).filter(key => fields[key] !== initial[key]);
  const edits = versions.flatMap((version, index) => {
    const previous = project.masters[index];
    if (version.label === previous.label && version.url === previous.url) return [];
    return [{ id: version.id, ...(version.label !== previous.label ? { label: version.label } : {}),
      ...(version.url !== previous.url ? { url: version.url } : {}) }];
  });
  const dirty = Boolean(changed.length || edits.length || cover || removeCover);
  const duplicate = edits.some(edit => edit.label && versions.some(other => other.id !== edit.id && other.label.trim() === edit.label?.trim()));
  const invalid = duplicate || !fields.title.trim() || edits.some(edit => edit.label?.trim() === "" ||
    (edit.url !== undefined && !parseBilibiliVideo(edit.url)));

  useEffect(() => () => request.current?.abort(), []);
  // Drop the unload guard before the saved project's link can be activated.
  useLayoutEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ""; };
    onLock(true);
    window.addEventListener("beforeunload", warn);
    return () => { onLock(false); window.removeEventListener("beforeunload", warn); };
  }, [dirty, onLock]);

  function reset(next: UploadProject) {
    setFields(details(next));
    setVersions(next.masters);
    setPreviewId(undefined);
    setRemoveCover(false);
    onClearCover();
    setError("");
    setSaved(false);
  }

  function changeVersion(id: number, patch: { label?: string; url?: string }) {
    setVersions(current => current.map(version => version.id === id ? { ...version, ...patch } : version));
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!dirty || invalid || request.current || coverBlocked) return;
    const controller = new AbortController();
    request.current = controller;
    setSaving(true);
    setSaved(false);
    setError("");
    const body = new FormData();
    for (const key of changed) body.set(key, String(fields[key]));
    if (edits.length) body.set("versions", JSON.stringify(edits));
    if (cover) body.set("cover", cover);
    else if (removeCover) body.set("removeCover", "true");
    try {
      const response = await fetch(`/api/uploads/video-projects/${project.id}`, {
        method: "PATCH", headers: authorHeaders(token), body, signal: withDeadline(controller.signal, 120_000)
      });
      onResponse(response.status);
      const result: { project?: UploadProject; error?: string } = await response.json();
      if (!response.ok) throw new Error(result.error || t.unconfirmed);
      if (result.project?.id !== project.id || !Array.isArray(result.project.masters)) throw new Error(t.unconfirmed);
      if (controller.signal.aborted) return;
      if (cover || removeCover) window.dispatchEvent(new Event(IMAGE_LIBRARY_UPDATED));
      reset(result.project);
      onSaved(result.project);
      setSaved(true);
    } catch (cause) {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : t.unconfirmed);
    } finally {
      request.current = null;
      setSaving(false);
    }
  }

  return <form className="upload-form" onSubmit={save} onChange={() => { setError(""); setSaved(false); }}>
    <fieldset className="upload-form upload-fields" disabled={saving}>
      <section className="upload-panel">
        <div className={styles.heading}>
          <h2>{t.info}</h2>
          {project.published ? <a href={`/videos/${project.slug}`}>/videos/{project.slug}</a> : <span>{t.draft} · {project.slug}</span>}
        </div>
        <div className={styles.meta}>
          <label>{t.title}<input required maxLength={255} value={fields.title}
            onChange={event => setFields({ ...fields, title: event.target.value })} /></label>
          <label>{t.category}<input maxLength={255} value={fields.category}
            onChange={event => setFields({ ...fields, category: event.target.value })} /></label>
          <label className="upload-wide">{t.description}<textarea rows={4} value={fields.description}
            onChange={event => setFields({ ...fields, description: event.target.value })} /></label>
          <label>{t.tags}<input value={fields.tags} placeholder={t.tagsHint}
            onChange={event => setFields({ ...fields, tags: event.target.value })} /></label>
          <div className="upload-checks"><label><input type="checkbox" checked={fields.published}
            onChange={event => setFields({ ...fields, published: event.target.checked })} />{t.publish}</label></div>
        </div>
      </section>

      <section className="upload-panel">
        <h2>{t.versions}</h2>
        <p className="field-note">{versions.length ? t.hint : t.empty}</p>
        {versions.length > 0 && <div className="upload-checks"><label>
          <input type="radio" name="defaultVersion" checked={fields.defaultMasterId === 0}
            onChange={() => setFields({ ...fields, defaultMasterId: 0 })} />{t.auto}
        </label></div>}
        {versions.map(version => {
          const linked = version.processing_mode === "bilibili";
          const parsed = linked ? parseBilibiliVideo(version.url) : null;
          const playable = linked ? Boolean(parsed) : version.playable;
          return <div key={version.id} className={styles.version}>
            <div className={styles.heading}>
              <strong>{linked ? "Bilibili" : `HLS · ${version.type.replace("_", " ").toUpperCase()}`}</strong>
              <div className="upload-checks"><label>
                <input type="radio" name="defaultVersion" disabled={!playable} checked={fields.defaultMasterId === version.id}
                  aria-label={`${t.preferred} · ${version.label}`} onChange={() => setFields({ ...fields, defaultMasterId: version.id })} />
                {playable ? t.preferred : t.pending}
              </label></div>
            </div>
            <div className={styles.source}>
              <label>{t.name}<input required maxLength={255} value={version.label}
                onChange={event => changeVersion(version.id, { label: event.target.value })} /></label>
              {linked && version.url === undefined && <p className="field-note">{t.inactive}</p>}
              {linked && version.url !== undefined && <>
                <label>{t.url}<input value={version.url || ""} inputMode="url" autoComplete="off" spellCheck={false}
                  aria-invalid={!parsed} onChange={event => {
                    changeVersion(version.id, { url: event.target.value });
                    setPreviewId(undefined);
                  }} /></label>
                <button type="button" disabled={!parsed} aria-expanded={previewId === version.id}
                  onClick={() => setPreviewId(previewId === version.id ? undefined : version.id)}>
                  {previewId === version.id ? t.close : t.preview}
                </button>
              </>}
              {!linked && <button type="button" disabled={dirty} onClick={() => onReplace(version)}>{t.replace}</button>}
            </div>
            {version.url !== undefined && !parsed && <p role="alert" className="slug-error">{t.invalid}</p>}
            {previewId === version.id && parsed && <iframe className="video-embed" title={t.preview} src={parsed.embedUrl} allowFullScreen />}
          </div>;
        })}
        {duplicate && <p role="alert" className="slug-error">{t.duplicate}</p>}
        <div className={styles.actions}>
          <button type="button" disabled={dirty} onClick={() => onAdd(false)}>{t.add}</button>
          <button type="button" disabled={dirty} onClick={() => onAdd(true)}>{t.addLink}</button>
        </div>
      </section>
      <section className="upload-panel">
        <h2>{t.cover}</h2>
        {currentCover && <div className={styles.currentCover}>
          <AuthenticatedAssetImage token={token} src={currentCover} alt={t.current} />
          {!cover && <div className="upload-checks"><label><input type="checkbox" checked={removeCover}
            onChange={event => setRemoveCover(event.target.checked)} />{t.remove}</label></div>}
        </div>}
        <div className={styles.covers}>{coverInput}</div>
      </section>
      <div className={styles.footer} data-active={dirty || saved}>
        {error ? <p className="upload-status error" role="alert">{error}</p> : null}
        {dirty && !error && <p className="field-note">{t.unsaved}</p>}
        {saved && !dirty && <div className={styles.result} role="status">
          <p>{t.saved}</p>
          {project.published ? <a href={`/videos/${project.slug}`}>{t.open}</a> : null}
        </div>}
        <div className={`upload-actions ${styles.saveActions}`}>
          <button type="submit" disabled={!dirty || invalid || coverBlocked}>{saving ? t.saving : t.save}</button>
          {dirty && <button type="button" className="upload-secondary" onClick={() => reset(project)}>{t.discard}</button>}
        </div>
      </div>
    </fieldset>
  </form>;
}
