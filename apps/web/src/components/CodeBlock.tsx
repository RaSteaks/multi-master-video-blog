"use client";

import { ParagraphLink } from "./ParagraphLink";
import { useEffect, useRef, useState, type ComponentPropsWithoutRef } from "react";

type CopyState = "idle" | "copied" | "selected";

/**
 * A Markdown code block with its language and a copy action. Where the Clipboard API
 * is unavailable (plain-HTTP origins), the code is selected for the reader to copy.
 */
export function CodeBlock({ language, children, ...props }: ComponentPropsWithoutRef<"pre"> & { language?: string }) {
  const preRef = useRef<HTMLPreElement>(null);
  const [state, setState] = useState<CopyState>("idle");

  useEffect(() => {
    if (state === "idle") return;
    const timer = window.setTimeout(() => setState("idle"), 2400);
    return () => window.clearTimeout(timer);
  }, [state]);

  async function copy() {
    const pre = preRef.current;
    if (!pre) return;
    try {
      await navigator.clipboard.writeText((pre.textContent ?? "").replace(/\n$/, ""));
      setState("copied");
    } catch {
      const fold = pre.closest("[data-fold-code]")?.querySelector("details");
      if (fold) fold.open = true;
      const range = document.createRange();
      range.selectNodeContents(pre);
      const selection = window.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
      setState("selected");
    }
  }

  const label = state === "copied" ? "已复制" : state === "selected" ? "已选中，按 ⌘C / Ctrl+C 复制" : "复制";
  return (
    <div className="code-block" data-width="wide" data-copy-block={props.id ? true : undefined}>
      <div className="code-block-bar">
        {language ? <span className="code-block-language">{language}</span> : <span />}
        <button type="button" className="code-block-copy" onClick={() => void copy()}>
          <span aria-live="polite">{label}</span>
        </button>
      </div>
      <ParagraphLink id={props.id} />
      <pre ref={preRef} {...props}>{children}</pre>
    </div>
  );
}
