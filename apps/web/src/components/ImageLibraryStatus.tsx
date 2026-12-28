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

const englishLabels = {
  checking: "Checking the library…",
  existing: "Matching original found",
  missing: "No matching original",
  guest: "Sign in or enter a token to check the library",
  unauthorized: "Check your session or token",
  unavailable: "Couldn't check the library",
};

export function ImageLibraryStatus({ file, maxBytes }: {
  file: File; maxBytes: number;
}) {
  const { version, token, authorized, denied, denyAccess, registerMatch, galleryId, lang } = useImageLibrary();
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
  const messages = lang === "en" ? englishLabels : labels;
  // Video covers are checked for reference only. Saving keeps the video's own storage policy.
  const label = state === "unavailable" && version.scope === "video" && lang === "zh"
    ? "暂时无法核对图库" : messages[state];
  return (
    <span className={styles.status} data-state={state}>
      <span role="status" aria-label={lang === "en" ? `Library check for ${file.name}` : `${file.name} 的图库核对结果`} aria-atomic="true">
        {previewId ? <a href={`#${galleryId}-${previewId}`}>{label}</a> : label}
      </span>
      {state === "unavailable" && <button type="button" onClick={() => setAttempt(value => value + 1)}>
        {lang === "en" ? "Check again" : "重新核对"}
      </button>}
    </span>
  );
}
