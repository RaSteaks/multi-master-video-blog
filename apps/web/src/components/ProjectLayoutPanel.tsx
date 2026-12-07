"use client";

import { useEffect, useId, useRef, useState } from "react";
import { PROJECT_LAYOUTS, type ProjectLayout } from "../../../../shared/project-layouts.cjs";
import { projectRequest, readSavedLayout } from "@/lib/external-projects";
import { PAGE_TOOLS_OPEN_EVENT } from "@/lib/page-tools-registry";
import styles from "./ProjectLayouts.module.css";

/**
 * 页面工具 → 展示布局: a compact, non-modal panel above the 页面工具 button, so the
 * gallery stays in view and responds to it. Choosing a layout previews it at once;
 * 取消预览 returns to the saved layout and 保存布局 publishes the choice. Escape or the
 * close button returns focus to 页面工具; opening that menu closes the panel.
 */
export function ProjectLayoutPanel({ layout, saved, unavailable, onChange, onSaved, onClose }: {
  layout: ProjectLayout; saved: ProjectLayout; unavailable: boolean;
  onChange: (layout: ProjectLayout) => void; onSaved: (layout: ProjectLayout) => void;
  /** `restoreFocus` moves focus back to the 页面工具 button. */
  onClose: (restoreFocus: boolean) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [savedNote, setSavedNote] = useState(false);
  const saving = useRef(false);
  const panel = useRef<HTMLElement>(null);
  const heading = useId();
  const dirty = layout !== saved;
  const onCloseRef = useRef(onClose);
  useEffect(() => { onCloseRef.current = onClose; });

  // Opening lands on the layout in use; arrow keys then preview the others.
  const focusChoice = () => panel.current?.querySelector<HTMLInputElement>("input:checked")?.focus();
  useEffect(focusChoice, []);
  useEffect(() => {
    const close = () => onCloseRef.current(false);
    window.addEventListener(PAGE_TOOLS_OPEN_EVENT, close);
    return () => window.removeEventListener(PAGE_TOOLS_OPEN_EVENT, close);
  }, []);

  function choose(next: ProjectLayout) {
    onChange(next);
    setError("");
    setSavedNote(false);
  }

  async function save() {
    if (saving.current) return;
    saving.current = true; setBusy(true); setError("");
    try {
      onSaved(readSavedLayout(await projectRequest("/layout", { method: "PATCH", body: JSON.stringify({ layout }) })));
      setSavedNote(true);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "布局保存失败，请重试。");
    } finally {
      saving.current = false; setBusy(false);
      // The button just pressed is now disabled; keep focus inside the panel.
      requestAnimationFrame(focusChoice);
    }
  }

  return <section ref={panel} className={styles.layoutPanel} role="dialog" aria-modal="false" aria-labelledby={heading}
    onKeyDown={event => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      onClose(true);
    }}>
    <header className={styles.layoutPanelHeader}>
      <h2 id={heading}>展示布局</h2>
      <button type="button" className={styles.layoutPanelClose} aria-label="关闭展示布局" onClick={() => onClose(true)}>
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18" /></svg>
      </button>
    </header>
    <p className={styles.layoutPanelStatus} role="status">
      {savedNote ? "布局已保存，访客下次访问或刷新时生效。" : dirty ? "正在预览，尚未保存。" : "当前使用已保存的布局。"}
    </p>
    <fieldset className={styles.layoutOptions} disabled={busy}>
      <legend className="visually-hidden">选择展示布局</legend>
      {PROJECT_LAYOUTS.map(option => <label key={option.value} className={styles.layoutOption} data-selected={layout === option.value ? "" : undefined}>
        <input type="radio" name="project-layout" value={option.value} checked={layout === option.value}
          onChange={() => choose(option.value)} />
        <span><strong>{option.label}</strong><small>{option.description}</small></span>
        {dirty && option.value === saved ? <span className={styles.layoutSavedTag}>已保存</span> : null}
      </label>)}
    </fieldset>
    {unavailable ? <p className={styles.layoutPanelNote}>暂未读取到已保存的布局，当前展示自由网格。请确认 CMS 已安装实验室布局字段后重试。</p> : null}
    <div className={styles.layoutPanelActions}>
      <button type="button" disabled={busy || !dirty} onClick={() => { choose(saved); requestAnimationFrame(focusChoice); }}>取消预览</button>
      <button type="button" className={styles.layoutPanelSave} disabled={busy || (!dirty && !unavailable)} aria-busy={busy}
        onClick={() => void save()}>{busy ? "正在保存…" : "保存布局"}</button>
    </div>
    {error ? <p className={styles.error} role="alert">{error}</p> : null}
  </section>;
}
