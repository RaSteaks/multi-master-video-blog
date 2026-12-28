import type { Element, ElementContent, Root, RootContent } from "hast";
import type { PhrasingContent } from "mdast";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import { unified } from "unified";
import { visit, SKIP } from "unist-util-visit";
import { articleBlockText, blockFingerprint, type OutlineItem } from "./article-outline";
import { onlyImage } from "./article-media";
import { CJK_PER_MINUTE, readableText, readingUnits } from "./reading-time";

export { articleAsIs, setArticleAsIs } from "../../../../shared/article-reading-directive.cjs";

/** Use CommonMark delimiter rules so literal underscores, multiplication and unmatched stars survive. */
export function articleTitle(title: string, asIs: boolean) {
  if (asIs || !/[*_`~\[]/.test(title)) return title;
  const prefix = "Title ";
  const source = prefix + title;
  const paragraph = unified().use(remarkParse).use(remarkGfm).parse(source).children[0];
  if (paragraph?.type !== "paragraph" || paragraph.position?.end.offset !== source.length) return title;
  function inline(node: PhrasingContent): string {
    if (node.type === "inlineCode" || node.type === "text") return node.value;
    if (["emphasis", "strong", "delete", "link"].includes(node.type) && "children" in node) return node.children.map(inline).join("");
    return source.slice(node.position?.start.offset, node.position?.end.offset);
  }
  return paragraph.children.map(inline).join("").slice(prefix.length);
}

export type ReadingChange = { kind: "code" | "figure-table" | "manual-toc" | "title" | "duplicate-title" | "empty-paragraph"; id?: string; offset?: number; size?: number };

const elements = (node: { children: RootContent[] }) => node.children.filter((child): child is Element => child.type === "element");
const normalize = (text: string) => text.normalize("NFKC").trim().replace(/\s+/gu, " ").toLowerCase();

/** Collect offsets from real parsed comments before sanitization discards them.
 * Fenced examples and escaped markers are text and never opt a block out. */
export function keepOffsets(tree: Root, markers?: Map<number, number>) {
  const offsets = new Set<number>();
  visit(tree, "comment", (comment, index, parent) => {
    if (comment.value.trim() !== "keep" || !parent || index === undefined) return;
    const next = parent.children.slice(index + 1).find(child => child.type !== "text" || child.value.trim());
    const start = next?.position?.start.offset;
    if (next?.type === "element" && start !== undefined) {
      offsets.add(start);
      if (comment.position?.start.offset !== undefined) markers?.set(start, comment.position.start.offset);
    }
  });
  return offsets;
}

export function containsKeptBlock(node: Element): boolean {
  return Boolean(node.properties.dataReadingKeep) || elements(node).some(containsKeptBlock);
}

function isManualDirectory(list: Element, ids: Set<string>) {
  const entries = elements(list).filter(node => node.tagName === "li");
  if (entries.length < 2) return false;
  const destinations = new Set<string>();
  const matches = entries.filter(entry => {
    const first = elements(entry)[0];
    const content = first?.tagName === "p" ? first : entry;
    const link = elements(content)[0];
    const href = link?.properties.href;
    if (link?.tagName !== "a" || typeof href !== "string" || !href.startsWith("#")) return false;
    // A list of prose paragraphs with incidental references isn't a directory.
    const label = content.children.filter(node => node.type !== "element" || !["ul", "ol"].includes(node.tagName)).map(node => articleBlockText(node)).join("").trim();
    if (label !== articleBlockText(link).trim()) return false;
    try {
      const id = decodeURIComponent(href.slice(1));
      if (ids.has(id)) { destinations.add(id); return true; }
    } catch { /* Malformed fragments don't identify headings. */ }
    return false;
  });
  return destinations.size >= 2 && matches.length / entries.length >= .8;
}

// Word often wraps its non-breaking space in formatting spans. Preserve media,
// hard breaks, links, explicit anchors and the editor's removed-HTML placeholder.
function blankInline(node: ElementContent): boolean {
  if (node.type === "text") return !node.value.trim();
  return node.type === "element" && ["span", "strong", "b", "em", "i", "u", "del", "small", "mark", "sub", "sup"].includes(node.tagName)
    && !node.properties.id && !node.properties.name && !node.properties.dataRemovedHtml && !node.properties.dataReadingKeep
    && node.children.every(blankInline);
}

/** A short standalone line such as a figure label; not a sentence of prose. */
function captionLike(node: Element) {
  if (node.tagName !== "p") return false;
  const text = articleBlockText(node).replace(/\s+/gu, " ").trim();
  return Array.from(text).length > 0 && Array.from(text).length <= 60 && !/[。！？；.!?;]$/u.test(text);
}

export function duplicatesArticleTitle(heading: OutlineItem, title: string) {
  // A slash is also used in technical headings such as RAW / JPEG. Only a
  // confirmed language pair supplies alternate names for the document title.
  return Boolean(title) && [heading.text, ...Object.values(heading.texts ?? {})].some(part => normalize(part) === normalize(title));
}

export function applyReadingChanges(tree: Root, items: OutlineItem[], changes: ReadingChange[]) {
  const ids = new Set(items.filter(item => item.kind === "heading").map(item => item.id));
  let opening = true;
  function inspect(parent: Root | Element) {
    // An image may be followed by up to two caption-like lines ("FIG C / 图 C",
    // "图中文字对照 / Text in the figure") before the table that translates it.
    let afterImage = false;
    let captionLines = 0;
    for (const [index, node] of parent.children.entries()) {
      if (node.type !== "element") continue;
      const image = afterImage;
      if (onlyImage(node) || node.properties.dataImageRow) {
        afterImage = true;
        captionLines = 0;
      } else if (afterImage && captionLines < 2 && captionLike(node)) {
        captionLines++;
      } else {
        afterImage = false;
      }
      const heading = /^h[1-6]$/.test(node.tagName);
      const protectedBlock = node.properties.dataReadingKeep;
      const id = typeof node.properties.id === "string" ? node.properties.id : undefined;
      const report = (kind: ReadingChange["kind"], size?: number) => changes.push({ kind, id, size, offset: node.position?.start.offset });
      if (protectedBlock) {
        opening = false;
        continue;
      }
      if (node.tagName === "p" && node.children.every(blankInline)) {
        node.properties.dataEmptyParagraph = true;
        report("empty-paragraph");
        continue;
      }
      let kind: "code" | "manual-toc" | "figure-table" | undefined;
      let label = "";
      let size = 0;
      if (node.tagName === "pre") {
        const code = elements(node)[0];
        const text = code?.children[0];
        if (code?.tagName === "code" && code.children.length === 1 && text?.type === "text" &&
          !String(code.properties.className).split(",").includes("language-3dgs")) {
          const lines = text.value.replace(/\n$/, "").split("\n");
          if (lines.length > 40) {
            size = lines.length;
            kind = "code";
            label = `代码 · 共 ${size} 行`;
            const cut = lines.slice(0, 15).join("\n").length;
            code.children = [{ type: "text", value: text.value.slice(0, cut) }, {
              type: "element", tagName: "span", properties: { dataCodeTail: true }, children: [{ type: "text", value: text.value.slice(cut) }],
            }];
          }
        }
      } else if (node.tagName === "table" && image) {
        const rows: Element[] = [];
        visit(node, "element", row => { if (row.tagName === "tr") rows.push(row); });
        if (rows.length > 1 && rows.every(row => elements(row).length === 2 && elements(row).every(cell => cell.properties.dataPairRole && !cell.properties.dataReadingKeep))) {
          size = rows.length - 1;
          label = `图中文字对照 · ${size} 条`;
          kind = "figure-table";
        }
      } else if (opening && ["ul", "ol"].includes(node.tagName) && isManualDirectory(node, ids)) {
        size = elements(node).length;
        kind = "manual-toc";
        label = `原文目录 · ${size} 项`;
      }
      const container = ["section", "article", "div", "center"].includes(node.tagName);
      if (!heading && !container) opening = false;
      if (!kind || containsKeptBlock(node)) {
        if (!heading) inspect(node);
        continue;
      }
      report(kind, size);
      const summary: Element = { type: "element", tagName: "summary", properties: {}, children: [{ type: "text", value: label }] };
      if (kind === "code") summary.children.push({ type: "element", tagName: "span", properties: { dataFoldHint: true }, children: [{ type: "text", value: "，已显示前 15 行" }] });
      const details: Element = { type: "element", tagName: "details", properties: {
        dataReadingFold: kind, dataFoldKey: id ?? `${blockFingerprint(articleBlockText(node))}-${node.position?.start.offset ?? index}`, open: true,
      }, children: [summary] };
      // The code preview stays visible beside its native keyboard-operable disclosure.
      // Keep one canonical pre so full-code copy and the paragraph anchor still work.
      if (kind === "code") parent.children[index] = { type: "element", tagName: "div", properties: { dataFoldCode: true, dataWidth: "wide" }, children: [details, node] };
      else { details.children.push(node); details.properties.dataWidth = node.properties.dataWidth; parent.children[index] = details; }
    }
  }
  inspect(tree);
}

/** A quiet, in-place return to parallel reading. One control serves the whole
 * table so dozens of short cells don't gain dozens of extra tab stops. */
export function addPairControls(tree: Root) {
  function button(): Element {
    return { type: "element", tagName: "button", properties: {
      type: "button", dataShowPair: true, ariaLabel: "显示双语对照", title: "显示双语对照",
    }, children: [] };
  }
  visit(tree, "element", node => {
    if (node.properties.dataReadingKeep || node.properties.dataDuplicateTitle) return SKIP;
    if (node.tagName === "table") {
      let paired = false;
      visit(node, "element", cell => { if (cell.properties.dataPairRole && !cell.properties.dataReadingKeep) paired = true; });
      if (paired) {
        const caption = elements(node).find(el => el.tagName === "caption");
        if (caption) caption.children.push(button());
        else node.children.unshift({ type: "element", tagName: "caption", properties: { dataPairCaption: true }, children: [button()] });
      }
      return SKIP;
    }
    if (["blocks", "heading"].includes(String(node.properties.dataPairLayout)) &&
      elements(node).some(el => el.properties.dataPairRole && !el.properties.dataReadingKeep)) node.children.push(button());
  });
}

export function languageReading(tree: Root, items: OutlineItem[], languages: string[], source: string, ownTimes?: Map<string, number[]>) {
  const indices = new Map(items.map((item, index) => [item.id, index]));
  const result: Record<string, number> = {};
  for (const lang of languages) {
    let section = -1;
    let total = 0;
    let intro = 0;
    const sections = items.map(() => 0);
    function count(node: ElementContent) {
      if (node.type === "element") {
        const index = indices.get(String(node.properties.id));
        if (index !== undefined) section = index;
        if (node.properties.dataPairRole && !node.properties.dataReadingKeep && String(node.properties.lang).toLowerCase().split("-")[0] !== lang) return;
        if (node.tagName === "img" || node.properties.ariaHidden === "true" || node.properties.dataPairSeparator) return;
        if (node.tagName !== "pre" && node.tagName !== "math") { node.children.forEach(count); return; }
      }
      const text = node.type === "element" && node.tagName === "pre" && node.position
        ? readableText(source.slice(node.position.start.offset, node.position.end.offset)) : articleBlockText(node);
      const units = readingUnits(text.replace(/https?:\/\/\S+/g, ""));
      total += units;
      if (section >= 0) sections[section] += units;
      else intro += units;
    }
    elements(tree).forEach(count);
    const minutes = (units: number) => Math.max(1, Math.ceil(units / CJK_PER_MINUTE));
    result[lang] = minutes(total);
    ownTimes?.set(lang, [intro, ...sections].map(minutes));
    items.forEach((item, index) => {
      let subtotal = sections[index];
      for (let j = index + 1; j < items.length && items[j].depth > item.depth; j++) subtotal += sections[j];
      (item.languageMinutes ??= {})[lang] = minutes(subtotal);
    });
  }
  return result;
}

export function articleDescription(tree: Root, primary?: string, limit = 160) {
  const preferred: string[] = [];
  const fallback: string[] = [];
  function append(text: string, lang: string) {
    const value = text.trim();
    if (!value) return;
    fallback.push(value);
    if (lang === primary) preferred.push(value);
  }
  function collect(node: Element, inherited: string) {
    if (node.properties.dataFootnotes !== undefined || ["pre", "table", "figure", "details"].includes(node.tagName)) return;
    const lang = String(node.properties.lang ?? inherited).toLowerCase().split("-")[0];
    if (node.tagName === "p") {
      if (!onlyImage(node)) append(articleBlockText(node), lang);
      return;
    }
    if (node.tagName === "li") {
      // Tight GFM lists have direct text. Flush inline runs at block boundaries
      // so formatting inside a word and the order of nested lists both survive.
      let inline = "";
      for (const child of node.children) {
        if (child.type === "element" && ["p", "ul", "ol", "div", "blockquote", "pre", "table", "figure", "details"].includes(child.tagName)) {
          append(inline, lang);
          inline = "";
          collect(child, lang);
        } else inline += articleBlockText(child);
      }
      append(inline, lang);
      return;
    }
    elements(node).forEach(child => collect(child, lang));
  }
  elements(tree).forEach(node => collect(node, ""));
  return (preferred.length ? preferred : fallback).join(" ").replace(/\s+/gu, " ").slice(0, limit);
}
