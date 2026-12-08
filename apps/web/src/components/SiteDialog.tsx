"use client";

import { useEffect, useId, useLayoutEffect, useRef, type ReactNode, type RefObject } from "react";

// Nested dialogs can unmount together in either order. Only the first lock
// captures the page's overflow, and the last release restores it.
let activeDialogs = 0;
let originalBodyOverflow = "";

/** Opens a native modal for the component's lifetime: scroll lock, then focus back where it was. */
function useModal(ref: RefObject<HTMLDialogElement | null>) {
  useLayoutEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (activeDialogs === 0) originalBodyOverflow = document.body.style.overflow;
    activeDialogs++;
    document.body.style.overflow = "hidden";
    dialog.showModal();
    return () => {
      dialog.close();
      activeDialogs--;
      if (activeDialogs === 0) document.body.style.overflow = originalBodyOverflow;
      if (previousFocus?.isConnected) previousFocus.focus({ preventScroll: true });
    };
  }, [ref]);
}

/** Shared native modal: browser focus containment, scroll ownership and an explicit exit. */
export function SiteDialog({ title, children, onRequestClose, className = "", actions, closeLabel = "关闭", wide = false }: {
  title: string; children?: ReactNode; onRequestClose: () => void; className?: string;
  actions?: ReactNode; closeLabel?: string; wide?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const heading = useId();
  useModal(ref);
  return <dialog ref={ref} className={`album-dialog${wide ? " album-dialog--wide" : ""} ${className}`}
    aria-labelledby={heading} onCancel={event => { event.preventDefault(); onRequestClose(); }}
    onClick={event => { if (event.target === event.currentTarget) onRequestClose(); }}>
    <div className="album-dialog-surface">
      <header className="album-dialog-header">
        <h2 id={heading}>{title}</h2>
        <div className="site-dialog-actions">
          {actions}
          <button type="button" className="album-action-button" autoFocus onClick={onRequestClose}>{closeLabel}</button>
        </div>
      </header>
      {children}
    </div>
  </dialog>;
}

/**
 * Asks before a destructive action. Focus starts on Cancel. While `busy`, both
 * buttons are disabled and Esc or a backdrop press does nothing: the request is
 * already on its way and cannot be called back. They stay focusable (aria-disabled)
 * rather than dropping focus. When an `error` arrives it is announced beneath the
 * explanation and focus moves to the confirm button, so Enter retries (WebKit does
 * not focus a clicked button, so this cannot rely on the click).
 */
export function ConfirmDialog({ title, children, confirmLabel, busyLabel, cancelLabel = "取消", busy = false, error, onConfirm, onCancel }: {
  title: string; children: ReactNode; confirmLabel: string; busyLabel: string; cancelLabel?: string;
  busy?: boolean; error?: ReactNode; onConfirm: () => void; onCancel: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const heading = useId();
  const body = useId();
  useModal(ref);
  useLayoutEffect(() => { cancelRef.current?.focus(); }, []);
  const failed = Boolean(error) && !busy;
  useEffect(() => { if (failed) confirmRef.current?.focus(); }, [failed]);
  const cancel = () => { if (!busy) onCancel(); };
  return <dialog ref={ref} role="alertdialog" className="album-dialog confirm-dialog" aria-labelledby={heading} aria-describedby={body}
    onCancel={event => { event.preventDefault(); cancel(); }}
    onClick={event => { if (event.target === event.currentTarget) cancel(); }}>
    <div className="album-dialog-surface">
      <h2 id={heading}>{title}</h2>
      <div id={body} className="confirm-dialog-body">{children}</div>
      <div className="confirm-dialog-error" role="alert">{error}</div>
      <div className="confirm-dialog-actions">
        <button ref={cancelRef} type="button" className="album-action-button" aria-disabled={busy || undefined} onClick={cancel}>{cancelLabel}</button>
        <button ref={confirmRef} type="button" className="album-action-button album-action-button--danger" aria-disabled={busy || undefined}
          onClick={() => { if (!busy) onConfirm(); }}>{busy ? busyLabel : confirmLabel}</button>
      </div>
    </div>
  </dialog>;
}
