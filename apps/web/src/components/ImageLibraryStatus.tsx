"use client";

import { useEffect, useState } from "react";
import { AuthorSessionError } from "@/lib/author-session";
import { checkImageFile } from "@/lib/image-library";
import { useImageLibrary } from "./RemoteImageGallery";
import styles from "./ImageLibraryStatus.module.css";

const labels = {
  checking: "正在核对图库…",
  existing: "图库已有相同原图",
  missing: "图库暂无相同原图",
  guest: "登录或填写令牌后可核对图库",
  unauthorized: "请检查登录状态或令牌",
  unavailable: "暂未确认，提交时会再核对",
};

export function ImageLibraryStatus({ file, maxBytes }: {
  file: File; maxBytes: number;
}) {
  const { version, token, authorized, denied, denyAccess, registerMatch, galleryId } = useImageLibrary();
  const eligible = file.size > 0 && file.size <= maxBytes;
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<{
    file: File; version: typeof version; attempt: number; state: keyof typeof labels; previewId?: string;
  }>();

  useEffect(() => {
    if (!eligible || !authorized || denied) return;
    let active: AbortController | undefined;
    let timer: number | undefined;
    function stop() {
      window.clearTimeout(timer);
      active?.abort();
      active = undefined;
    }
    function checkWhenVisible() {
      if (document.hidden) { stop(); return; }
      if (active) return;
      const controller = new AbortController();
      active = controller;
      // A manual token can be entered after picking files. Wait until typing pauses.
      timer = window.setTimeout(async () => {
        try {
          const match = await checkImageFile(file, version.scope, token, controller.signal);
          if (!controller.signal.aborted) setResult({ file, version, attempt,
            state: match.exists ? "existing" : "missing", previewId: match.previewId });
        } catch (error) {
          if (controller.signal.aborted) return;
          if (error instanceof AuthorSessionError) denyAccess();
          else setResult({ file, version, attempt, state: "unavailable" });
        }
      }, 250);
    }
    checkWhenVisible();
    document.addEventListener("visibilitychange", checkWhenVisible);
    window.addEventListener("pagehide", stop);
    window.addEventListener("pageshow", checkWhenVisible);
    return () => {
      stop();
      document.removeEventListener("visibilitychange", checkWhenVisible);
      window.removeEventListener("pagehide", stop);
      window.removeEventListener("pageshow", checkWhenVisible);
    };
  }, [file, version, token, eligible, authorized, denied, denyAccess, attempt]);

  const current = eligible && authorized && !denied && result?.file === file && result.version === version &&
    result.attempt === attempt ? result : undefined;
  const previewId = current?.previewId;
  useEffect(() => { if (previewId) return registerMatch(previewId); }, [previewId, registerMatch]);
  if (!eligible) return null;
  const state = denied ? "unauthorized" : current?.state ?? (authorized ? "checking" : "guest");
  return (
    <span className={styles.status} data-state={state}>
      <span role="status" aria-label={`${file.name} 的图库核对结果`} aria-atomic="true">
        {previewId ? <a href={`#${galleryId}-${previewId}`}>{labels[state]}</a> : labels[state]}
      </span>
      {state === "unavailable" && <button type="button" onClick={() => setAttempt(value => value + 1)}>重新核对</button>}
    </span>
  );
}
