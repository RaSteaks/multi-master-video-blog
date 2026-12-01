"use client";

import { useEffect, useState } from "react";
import { AuthorSessionError, canAuthorize, useAuthorSession } from "@/lib/author-session";
import { checkImageFile, type ImageScope } from "@/lib/image-library";
import styles from "./ImageLibraryStatus.module.css";

const labels = {
  checking: "正在核对图库…",
  existing: "图库已有相同原图",
  missing: "图库暂无相同原图",
  guest: "登录或填写令牌后可核对图库",
  unauthorized: "请检查登录状态或令牌",
  unavailable: "暂未确认，提交时会再核对",
};

export function ImageLibraryStatus({ file, scope, token, maxBytes }: {
  file: File; scope: ImageScope; token: string; maxBytes: number;
}) {
  const session = useAuthorSession();
  const authorized = canAuthorize(token, scope === "article" ? "article" : "upload");
  const credential = token.trim() || (session.author ? session.csrf : "");
  const eligible = file.size > 0 && file.size <= maxBytes;
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<{
    file: File; scope: ImageScope; credential: string; attempt: number; state: keyof typeof labels;
  }>();

  useEffect(() => {
    if (!eligible || !authorized) return;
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
        let state: keyof typeof labels;
        try { state = await checkImageFile(file, scope, token, controller.signal) ? "existing" : "missing"; }
        catch (error) { state = error instanceof AuthorSessionError ? "unauthorized" : "unavailable"; }
        if (!controller.signal.aborted) setResult({ file, scope, credential, attempt, state });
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
  }, [file, scope, token, credential, eligible, authorized, attempt]);

  if (!eligible) return null;
  let state: keyof typeof labels = authorized ? "checking" : "guest";
  if (authorized && result?.file === file && result.scope === scope && result.credential === credential && result.attempt === attempt) state = result.state;
  return (
    <span className={styles.status} data-state={state}>
      <span role="status" aria-label={`${file.name} 的图库核对结果`} aria-atomic="true">{labels[state]}</span>
      {state === "unavailable" && <button type="button" onClick={() => setAttempt(value => value + 1)}>重新核对</button>}
    </span>
  );
}
