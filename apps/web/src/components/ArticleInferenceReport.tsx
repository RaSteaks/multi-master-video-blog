import { useState, useSyncExternalStore } from "react";
import type { ArticleReport, ReportEntry } from "@/lib/article-report";
import styles from "./ArticleEditor.module.css";

export type ReportAction = (entry: ReportEntry, source: string, action: "jump" | "keep") => string;
const labels = {
  outline: "目录与标题", pairs: "双语配对（含标题与表头）", unpaired: "未配对的原文段落", mismatch: "需要核对的语言位置",
  languages: "段落语言", folds: "内容折叠", fixes: "排版修正", kept: "已保持原样", removed: "已移除的 HTML", hints: "写作提示",
};
const wide = () => window.matchMedia("(min-width: 1440px)").matches;
function subscribe(callback: () => void) {
  const media = window.matchMedia("(min-width: 1440px)");
  media.addEventListener("change", callback);
  return () => media.removeEventListener("change", callback);
}

function ReportSection({ name, entries, act }: {
  name: keyof typeof labels; entries: ReportEntry[]; act: (entry: ReportEntry, action: "jump" | "keep") => void;
}) {
  const [open, setOpen] = useState(false);
  return <details className={styles.reportSection} onToggle={e => setOpen(e.currentTarget.open)}>
    <summary>{labels[name]} <small>{entries.length}</small></summary>
    {open && <ul>{entries.map((entry, i) => <li key={entry.offset + "/" + i}>
      <div>
        {entry.offset !== undefined || entry.id || entry.title ?
          <button type="button" className={styles.reportJump} onClick={() => act(entry, "jump")}>
            <small>{entry.title ? "标题栏" : entry.line ? "第 " + entry.line + " 行" : "定位"}</small> {entry.label}
          </button> : entry.label}
      </div>
      {entry.partner && <button className={styles.reportJump} type="button" onClick={() => act(entry.partner ?? entry, "jump")}>
        <small>{entry.partner.line ? "第 " + entry.partner.line + " 行" : "定位译文"}</small> {entry.partner.label}
      </button>}
      {entry.keep && (entry.keep.safe ?
        <button type="button" className={styles.reportKeep} onClick={() => act(entry, "keep")}>
          {entry.keep.marker === undefined ? "保持原样" : "取消保持原样"}
        </button> : <small>此块位于容器或行内，请在源码中调整。</small>)}
    </li>)}</ul>}
  </details>;
}

export function ArticleInferenceReport({ report, source, onAction }: {
  report: ArticleReport; source: string; onAction: ReportAction;
}) {
  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState("");
  const isWide = useSyncExternalStore(subscribe, wide, () => false);
  const details = open ? report.details() : undefined;
  function act(entry: ReportEntry, action: "jump" | "keep") {
    setStatus(onAction(entry, source, action));
  }
  return <details className={styles.inferenceReport} data-inference-report onToggle={e => {
    if (e.target === e.currentTarget) setOpen(e.currentTarget.open);
  }}>
    <summary><strong>识别报告</strong><span>{report.summary}</span></summary>
    {details && <div className={styles.reportDetails}>
      <p>{details.outlineSummary}</p>
      <p>{!report.pairCount ? "未识别到双语配对（按单语文章显示）" : <>{report.pairSummary} · 置信度 {details.confidence}<br />{details.modes}</>}</p>
      {(Object.keys(labels) as (keyof typeof labels)[]).map(key => {
        const entries = key === "hints" ? details.sections.hints.filter(item => !item.viewport || item.viewport === (isWide ? "wide" : "narrow")) : details.sections[key];
        return entries.length ? <ReportSection key={key} name={key} entries={entries} act={act} /> : null;
      })}
      <span role="status" className={styles.reportStatus}>{status}</span>
    </div>}
  </details>;
}
