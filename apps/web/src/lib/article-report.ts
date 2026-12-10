import type { Element, Root } from "hast";
import type { Root as MarkdownRoot } from "mdast";
import { SKIP, visit } from "unist-util-visit";
import { articleBlockText, detectBlockLanguage, type articleOutline } from "./article-outline";
import type { detectArticlePairs } from "./article-pairs";
import { duplicatesArticleTitle, type ReadingChange } from "./article-presentation";
import type { RemovedHtml } from "./markdown-html";
import { CJK_PER_MINUTE, readingMinutes } from "./reading-time";

export type ReportLocation = { offset?: number; line?: number; id?: string; tag?: string; title?: boolean };
type KeepTarget = { offset: number; safe: boolean; marker?: number };
export type ReportEntry = ReportLocation & {
  label: string; partner?: ReportLocation & { label: string }; keep?: KeepTarget; viewport?: "wide" | "narrow";
};
type Outline = ReturnType<typeof articleOutline>;
type Pairs = ReturnType<typeof detectArticlePairs>;

export function reportSourceBlocks(tree: MarkdownRoot, source: string) {
  const top = new Set(tree.children.map(node => node.position?.start.offset));
  const bareFences = new Set<number>();
  visit(tree, "code", node => {
    const offset = node.position?.start.offset;
    if (!node.lang && offset !== undefined && /^(?:`{3}|~{3})/.test(source.slice(offset, offset + 3))) bareFences.add(offset);
  });
  return { top, bareFences };
}

/** Edits are relative to the report's source revision. Never indent a comment into a
 * container or remove a hand-written comment that shares its line with other content. */
export function keepEdit(source: string, target: KeepTarget, enabled: boolean) {
  if (!target.safe || enabled === (target.marker !== undefined)) return;
  const offset = target.marker ?? target.offset;
  const start = source.lastIndexOf("\n", offset - 1) + 1;
  if (!/^[ \t]*$/.test(source.slice(start, offset))) return;
  if (enabled) {
    if (/^<!--[ \t]*keep[ \t]*-->/.test(source.slice(offset, offset + 32))) return;
    const nextBreak = source.indexOf("\n", start);
    const crlf = nextBreak < 0 ? source.includes("\r\n") : source[nextBreak - 1] === "\r";
    return { start, end: start, text: "<!-- keep -->" + (crlf ? "\r\n" : "\n") };
  }
  const match = /^[ \t]*<!--[ \t]*keep[ \t]*-->[ \t]*(?:\r?\n|$)/.exec(source.slice(start));
  if (match) return { start, end: start + match[0].length, text: "" };
}

let names: Intl.DisplayNames | undefined;
function langName(lang: string) {
  names ??= new Intl.DisplayNames(["zh-CN"], { type: "language" });
  return names.of(lang) ?? lang;
}
const base = (lang: string) => lang.toLowerCase().split("-")[0];
const percent = (n: number) => Math.round(n * 100) + "%";
// Preserve the direction of a near miss in the displayed eligibility explanation.
const coverageLabel = (n: number) => n < .6 && Math.round(n * 100) === 60 ? "略低于 60%" : percent(n);
const excerpt = (text: string) => {
  const compact = text.trim().replace(/\s+/gu, " ");
  return compact.length > 46 ? compact.slice(0, 45) + "…" : compact;
};

type ReportInput = {
  tree: Root; outline: Outline; pairs: Pairs; changes: ReadingChange[]; removed: RemovedHtml[];
  blocks: ReturnType<typeof reportSourceBlocks>; markers: Map<number, number>; source: string;
  title: string; cleanTitle: string; asIs: boolean; languageMinutes: Record<string, number>; ownTimes: Map<string, number[]>;
};

/** A collapsed report needs counts only. Keep the exact render's evidence so
 * opening a section never reparses Markdown or walks the DOM to infer structure. */
export function buildArticleReport(options: ReportInput) {
  const { items } = options.outline;
  const { languages, pairCount, coverage } = options.pairs.summary;
  const inferred = items.filter(item => item.kind === "inferred").length;
  const folds = options.changes.filter(change => change.size).length;
  const pairSummary = `双语 ${pairCount} 对 · 覆盖 ${coverageLabel(coverage)}` + (languages.length ? " · " + languages.map(langName).join(" → ") : "");
  // The collapsed line names only what actually happened; zero counts are noise.
  const fixes = options.changes.length - folds;
  const summary = [
    `${items.length} 个章节` + (inferred ? `（${inferred} 个推断）` : ""),
    pairCount ? pairSummary : "",
    options.asIs ? asIsMessage : [folds ? `收起 ${folds} 处` : "", fixes ? `修正 ${fixes} 处` : ""].filter(Boolean).join(" · "),
    options.removed.length ? `移除不安全 HTML ${options.removed.length} 处` : "",
  ].filter(Boolean).join(" · ");
  let details: ReturnType<typeof reportDetails> | undefined;
  return { summary, pairSummary, pairCount, details: () => details ??= reportDetails(options, inferred) };
}

const asIsMessage = "原样显示中，折叠、修正和语言模式均已关闭";

function reportDetails(options: ReportInput, inferred: number) {
  const { tree, outline, pairs, blocks, markers, source, asIs } = options;
  const sections: Record<"outline" | "pairs" | "unpaired" | "mismatch" | "languages" | "folds" | "fixes" | "kept" | "removed" | "hints", ReportEntry[]> =
    { outline: [], pairs: [], unpaired: [], mismatch: [], languages: [], folds: [], fixes: [], kept: [], removed: [], hints: [] };
  const byId = new Map<string, Element>();
  // Legacy heading ids can collide. The outline already records the distinct
  // navigation alias for each collision and its original source element.
  for (const [node, attrs] of outline.attributes) {
    const id = outline.headingAliases.get(node)?.properties.id ?? attrs.id;
    if (typeof id === "string") byId.set(id, node);
  }
  const byOffset = new Map<number, Element>();
  const placeholders = new Map<number, Element>();
  let firstHeading: Element | undefined;
  let firstBlock: ReportLocation | undefined;
  function locate(node: Element): ReportLocation {
    const point = node.position?.start;
    const id = node.properties.id;
    return { offset: point?.offset, line: point?.line, tag: node.tagName, id: typeof id === "string" ? id : undefined };
  }
  function protect(location: ReportLocation) {
    const offset = location.offset;
    return offset === undefined || (asIs && !markers.has(offset)) ? undefined : { offset, safe: blocks.top.has(offset), marker: markers.get(offset) };
  }
  visit(tree, "element", node => {
    const offset = node.position?.start.offset;
    if (offset !== undefined && node.properties.dataRemovedHtml) placeholders.set(offset, node);
    if (offset !== undefined && !byOffset.has(offset)) {
      byOffset.set(offset, node);
      firstBlock ??= locate(node);
    }
    if (node.properties.className?.toString().includes("katex")) return SKIP;
    if (!firstHeading && offset !== undefined && /^h[1-6]$/.test(node.tagName)) firstHeading = node;
    let hint = "";
    if (node.tagName === "img" && !String(node.properties.alt ?? "").trim()) hint = "图片缺少替代文字";
    if (node.tagName === "pre" && offset !== undefined && blocks.bareFences.has(offset)) hint = "代码围栏未注明语言";
    if (node.tagName === "table" && !hasHeaderRow(node)) hint = "表格缺少表头行";
    if (hint) sections.hints.push({ label: hint, ...locate(node) });
    if (node.tagName === "pre") return SKIP;
  });
  if (options.cleanTitle !== options.title) sections.hints.push({ label: "文章标题含 Markdown 标记", title: true });
  if (firstHeading && duplicatesArticleTitle(firstHeading.children.map(child => articleBlockText(child)).join(""), options.cleanTitle)) {
    sections.hints.push({ label: "首个正文标题与文章标题重复", ...locate(firstHeading) });
  }
  const outlineLocations = new Map<string, ReportLocation>();
  // Synthetic anchors point into the original paragraph, including formatted runs.
  for (const [owner, children] of outline.segmentChildren) for (const child of children) {
    if (child.type === "element" && typeof child.properties.id === "string") outlineLocations.set(child.properties.id, outline.segmentOffsets.get(child) ?? locate(owner));
  }
  for (const [owner, alias] of outline.headingAliases) outlineLocations.set(String(alias.properties.id), locate(owner));
  let previous = 0;
  let bold = 0;
  for (const item of outline.items) {
    const node = byId.get(item.id);
    const location = { ...(outlineLocations.get(item.id) ?? (node && locate(node))), id: item.id };
    outlineLocations.set(item.id, location);
    let kind = "虚拟分段";
    if (item.kind === "heading") {
      const level = Number(node?.tagName[1]);
      kind = "H" + level;
      if (previous && level > previous + 1) kind += `（从 H${previous} 跳级）`;
      previous = level;
    } else if (item.kind === "inferred") {
      const isBold = node?.children.some(child => child.type === "element" && ["strong", "b"].includes(child.tagName));
      if (isBold) bold++;
      kind = (isBold ? "粗体" : "序号") + "推断 · " + percent(item.confidence);
    }
    sections.outline.push({ label: kind + " · " + item.text, ...location });
  }
  const { languages, pairCount, coverage, confidence } = pairs.summary;
  const paired = new Set<Element>();
  const prosePatterns = new Set<string>();
  function mismatch(node: Element, expected: string, actual: string) {
    sections.mismatch.push({ ...locate(node),
      label: `此位置通常是${langName(expected)}，识别为${langName(actual)} · ${excerpt(articleBlockText(node))}` });
  }
  for (const pair of pairs.pairs) {
    const owner = pair.separator && pair.parent.type === "element" ? pair.parent : pair.first;
    const where = locate(owner);
    const other = pair.separator ? where : locate(pair.second);
    const ordered = pair.languages.map(base);
    const keep = protect(where);
    // A GFM cell and its table may have the same start offset. A row-level
    // exception must never opt the entire table out of reading modes.
    if (keep && byOffset.get(keep.offset) !== owner) keep.safe = false;
    const text = excerpt(articleBlockText(pair.first));
    sections.pairs.push({ ...where, label: ordered.map(langName).join(" → ") + " · " + text,
      partner: { ...other, label: excerpt(articleBlockText(pair.second)) },
      keep: confidence >= .9 && !pair.first.properties.dataReadingKeep ? keep : undefined });
    paired.add(pair.first);
    paired.add(pair.second);
    if (pair.kind === "blocks" && ordered[0] === languages[0]) {
      prosePatterns.add(pair.first.tagName + "/" + pair.second.tagName);
    }
    if (pair.kind === "columns" || pair.kind === "column-header") continue;
    for (const [i, node] of [pair.first, pair.second].entries()) {
      const detection = detectBlockLanguage(articleBlockText(node));
      const actual = detection ? base(detection.lang) : ordered[i];
      const expected = pair.kind === "blocks" ? languages[i] : ordered[i];
      if (actual !== expected) {
        mismatch(pair.separator ? owner : node, expected, actual);
      }
    }
  }
  // The reader accepts explicit column headers even for short vocabulary. A
  // confident text disagreement is worth inspecting even when the row failed to pair.
  for (const [cell, expected] of pairs.columnLanguages) {
    const detected = detectBlockLanguage(articleBlockText(cell));
    if (detected && base(detected.lang) !== expected) mismatch(cell, expected, base(detected.lang));
  }
  const reversedStarts = new Set<Element>();
  for (const pair of pairs.reversed) {
    reversedStarts.add(pair.first);
    mismatch(pair.first, languages[0], base(pair.languages[0]));
    mismatch(pair.second, languages[1], base(pair.languages[1]));
  }
  for (const [node, next] of pairs.adjacentProse) {
    if (paired.has(node) || paired.has(next) || reversedStarts.has(node) || node.tagName === next.tagName ||
      !prosePatterns.has(node.tagName + "/" + next.tagName)) continue;
    // In a repeated quote + translation pattern the different element types give
    // independent evidence of position. Never infer missing translations by parity.
    const lang = pairs.proseLanguages.get(next)?.lang;
    if (lang && base(lang) !== languages[1]) mismatch(next, languages[1], base(lang));
  }
  for (const [node, classified] of pairs.proseLanguages) {
    const attrs = outline.attributes.get(node);
    const detection = classified ?? (typeof attrs?.lang === "string" && typeof attrs.dataLanguageConfidence === "number"
      ? { lang: attrs.lang, confidence: attrs.dataLanguageConfidence } : detectBlockLanguage(articleBlockText(node)));
    if (!detection) continue;
    const entry = { ...locate(node), label: langName(base(detection.lang)) + " · " + percent(detection.confidence) + " · " + excerpt(articleBlockText(node)) };
    sections.languages.push(entry);
    if (base(detection.lang) === languages[0] && !paired.has(node)) sections.unpaired.push(entry);
  }
  for (const [node, attrs] of outline.attributes) {
    if (pairs.proseLanguages.has(node) || typeof attrs.lang !== "string" || typeof attrs.dataLanguageConfidence !== "number") continue;
    sections.languages.push({ ...locate(node), label: langName(base(attrs.lang)) + " · " + percent(attrs.dataLanguageConfidence) + " · " + excerpt(articleBlockText(node)) });
  }
  const changeLabels = { code: "长代码", "manual-toc": "原文目录", "figure-table": "图中文字对照表",
    title: "标题标记显示为文字", "duplicate-title": "隐藏重复标题", "empty-paragraph": "隐藏空段" };
  for (const change of options.changes) {
    const node = byOffset.get(change.offset ?? -1);
    const where = node ? locate(node) : { id: change.id, title: change.kind === "title" };
    const label = changeLabels[change.kind] + (change.size ? ` · ${change.size}${change.kind === "code" ? " 行" : " 项"}` : "");
    (change.size ? sections.folds : sections.fixes).push({ label, ...where, keep: protect(where) });
  }
  for (const [offset] of markers) {
    const node = byOffset.get(offset);
    if (!node) continue;
    const where = locate(node);
    sections.kept.push({ label: "已保持原样 · " + (excerpt(articleBlockText(node)) || node.tagName), ...where, keep: protect(where) });
  }
  for (const item of options.removed) {
    const node = placeholders.get(item.offset ?? -1);
    sections.removed.push({ label: "<" + item.tag + ">", ...(node ? locate(node) : { offset: item.offset }) });
  }

  const primary = languages.includes("zh") ? "zh" : languages[1];
  const full = readingMinutes(source);
  const fullSectionTimes = [outline.introUnits, ...outline.ownUnits].map(units => Math.ceil(units / CJK_PER_MINUTE));
  const real = outline.items.filter(item => item.kind === "heading").length;
  function longHints(total: number, times: number[], viewport?: ReportEntry["viewport"]) {
    if (total <= 15) return;
    if (!real) {
      sections.hints.push({ label: `预计 ${total} 分钟，尚无正式标题，建议添加标题`, ...firstBlock, viewport });
      return;
    }
    times.forEach((minutes, i) => {
      if (minutes <= 8) return;
      const item = outline.items[i - 1];
      const where = item ? outlineLocations.get(item.id) : firstBlock;
      sections.hints.push({ label: `${item?.text ?? "开篇"}约 ${minutes} 分钟，建议添加小标题`, ...where, viewport });
    });
  }
  const single = options.ownTimes.get(primary);
  longHints(full, fullSectionTimes, single ? "wide" : undefined);
  if (single) longHints(options.languageMinutes[primary], single, "narrow");

  const reasons = [];
  if (languages.length !== 2) reasons.push("未识别出稳定的语言组合");
  if (pairCount < 5) reasons.push(`仅 ${pairCount} 对，未达 5 对`);
  if (coverage < .6) reasons.push(`覆盖 ${coverageLabel(coverage)}，未达 60%`);
  if (!reasons.length && confidence < .9) reasons.push("置信度未达 90%");
  const modes = asIs ? asIsMessage :
    reasons.length ? "语言模式未启用 · " + reasons.join("，") : "语言模式已启用";
  const outlineSummary = `${real} 个正式标题 · ${inferred} 个推断标题（${bold} 个来自粗体）· ${outline.items.length - real - inferred} 个虚拟分段`;
  return { outlineSummary, confidence: percent(confidence), modes, sections };
}
export type ArticleReport = ReturnType<typeof buildArticleReport>;

function hasHeaderRow(table: Element) {
  for (const part of table.children) {
    if (part.type !== "element") continue;
    const rows = part.tagName === "tr" ? [part] : part.children.filter((node): node is Element => node.type === "element" && node.tagName === "tr");
    for (const row of rows) {
      const cells = row.children.filter((cell): cell is Element => cell.type === "element" && ["th", "td"].includes(cell.tagName));
      if (!cells.length) continue;
      if (part.tagName === "thead" || cells.some(cell => cell.tagName === "th" && ["col", "colgroup"].includes(String(cell.properties.scope)))) return true;
      // Exported header rows may start with an empty corner cell. A labelled
      // first column beside ordinary data cells is a row header instead.
      if (cells.some(cell => cell.tagName === "th" && cell.properties.scope !== "row") &&
        cells.every(cell => cell.tagName === "th" || !articleBlockText(cell).trim())) return true;
    }
  }
  return false;
}
