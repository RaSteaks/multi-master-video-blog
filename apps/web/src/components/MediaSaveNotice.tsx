"use client";

import { useEffect, useState, type RefObject } from "react";
import { SiteDialog } from "./SiteDialog";

const saveSurface = '[data-media-save="surface"]';

/** A viewer can replace save gestures before the native menu opens. Media requests stay untouched. */
export function MediaSaveNotice({ scopeRef }: { scopeRef: RefObject<HTMLElement | null> }) {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const scope = scopeRef.current;
    if (!scope) return;
    let press: { x: number; y: number; timer: number; opened: boolean } | null = null;

    function clearPress() {
      if (press) window.clearTimeout(press.timer);
      press = null;
    }

    function show() {
      if (press) {
        window.clearTimeout(press.timer);
        press.opened = true;
      }
      setOpen(true);
    }

    function save(event: Event) {
      if (!(event.target instanceof Element) || !event.target.closest(saveSurface)) return;
      event.preventDefault();
      show();
    }

    function keyDown(event: KeyboardEvent) {
      if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey || event.key.toLowerCase() !== "s") return;
      if (!(event.target instanceof Element) || !event.target.closest("[data-media-save], .media-save-notice")) return;
      event.preventDefault();
      show();
    }

    // iOS can show its touch callout without dispatching contextmenu. Let ordinary
    // taps, swipes and pinch zoom through, and consume the release after a long press.
    function touchStart(event: TouchEvent) {
      clearPress();
      if (event.touches.length !== 1 || !(event.target instanceof Element) || !event.target.closest(saveSurface)) return;
      const touch = event.touches[0];
      press = { x: touch.clientX, y: touch.clientY, timer: window.setTimeout(show, 550), opened: false };
    }
    function touchMove(event: TouchEvent) {
      if (!press || press.opened) return;
      const touch = event.touches[0];
      if (event.touches.length !== 1 || Math.hypot(touch.clientX - press.x, touch.clientY - press.y) > 8) clearPress();
    }
    function touchEnd(event: TouchEvent) {
      if (press?.opened && event.cancelable) event.preventDefault();
      clearPress();
    }

    const controller = new AbortController();
    const options = { capture: true, signal: controller.signal };
    scope.addEventListener("contextmenu", save, options);
    scope.addEventListener("dragstart", save, options);
    scope.addEventListener("keydown", keyDown, options);
    scope.addEventListener("touchstart", touchStart, { ...options, passive: true });
    scope.addEventListener("touchmove", touchMove, { ...options, passive: true });
    scope.addEventListener("touchend", touchEnd, { ...options, passive: false });
    scope.addEventListener("touchcancel", clearPress, options);
    return () => { controller.abort(); clearPress(); };
  }, [scopeRef]);

  return open ? <SiteDialog className="media-save-notice" title="前面的区域以后再来探索吧"
    closeLabel="知道了" onRequestClose={() => setOpen(false)} /> : null;
}
