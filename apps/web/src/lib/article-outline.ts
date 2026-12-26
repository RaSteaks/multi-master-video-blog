import type { Element, ElementContent, Properties, Root } from "hast";
import { SKIP, visit } from "unist-util-visit";
import { ATX_HEADING, cleanHeadingText } from "./markdown-headings";
import { CJK_PER_MINUTE, readableText, readingUnits } from "./reading-time";

export type OutlineItem = {
  id: string;
  text: string;
  depth: number;
  /** The level-two branch that opens to expose this entry. */
  branch: string;
  chapter: string;
  kind: "heading" | "inferred" | "segment";
  confidence: number;
  minutes: number;
  texts?: Record<string, string>;
  /** Generated sections can start on either side of a translated paragraph pair. */
  targets?: Record<string, string>;
  languageMinutes?: Record<string, number>;
};

type Block = {
  node: Element;
  text: string;
  id: string;
  level: number;
  units: number;
  candidate: number;
};

const ordinal = /^(?:[一二三四五六七八九十百零〇]+、|第[一二三四五六七八九十百千万零〇两0-9]+(?:部分|章|节)(?:$|[\s：:、·—-]|(?=\p{Script=Han})(?![的是里中将有])))/u;
const flow = new Set(["p", "blockquote", "ul", "ol", "pre", "figure", "table", "details", "div", "section", "article", "center", "dl"]);

/** Whitespace-only reflow and edits elsewhere must not invalidate a shared paragraph URL. */
export function blockFingerprint(text: string) {
  const normalized = text.normalize("NFC").trim().replace(/\s+/gu, " ");
  let hash = 2166136261;
  for (let i = 0; i < normalized.length; i++) hash = Math.imul(hash ^ normalized.charCodeAt(i), 16777619);
  return (hash >>> 0).toString(36);
}

// Distinct function words discriminate Latin-script paragraphs. Close votes abstain;
// manuscripts with other languages can provide BCP 47 lang attributes directly.
const functionWords: [string, string[]][] = [
  ["en", "a an the of to for from and with that these this is are was were in on we it you your can will how".split(" ")],
  ["fr", "le la les du des une un pour avec dans nous vous est sont cette ce qui que et sur aux notre".split(" ")],
];

/** Script dominance alone cannot identify English. Require recognizable function words too. */
export function detectBlockLanguage(text: string) {
  const letters = text.match(/\p{L}/gu)?.length ?? 0;
  if (letters < 20) return;
  const han = text.match(/\p{Script=Han}/gu)?.length ?? 0;
  const kana = text.match(/[\p{Script=Hiragana}\p{Script=Katakana}]/gu)?.length ?? 0;
  const hangul = text.match(/\p{Script=Hangul}/gu)?.length ?? 0;
  const latin = text.match(/\p{Script=Latin}/gu)?.length ?? 0;
  // CJK prose routinely embeds Latin terms (product names, PR, monorepo). Weigh scripts
  // in reading units, a Latin word as two characters, so "Claude Code 大约 90% 的代码…"
  // still reads as Chinese. Letter share alone would call a third of real translated
  // tech paragraphs undecided.
  const latinWords = text.match(/\p{Script=Latin}+/gu)?.length ?? 0;
  const units = han + kana + hangul + 2 * latinWords + (letters - han - kana - hangul - latin);
  const share = (count: number) => count / Math.max(1, units);
  // 75% of reading units is unambiguous for the block's language; scale to 0.9–1.
  const cjkConfidence = (ratio: number) => Math.min(1, 0.9 + (ratio - 0.75) * 0.4);
  if (share(hangul) >= 0.75 && !han && !kana) return { lang: "ko", confidence: cjkConfidence(share(hangul)) };
  if (share(han + kana) >= 0.75 && !hangul) {
    // Chinese never uses kana; Japanese prose always has some.
    if (kana / (han + kana) >= 0.15) return { lang: "ja", confidence: cjkConfidence(share(han + kana)) };
    if (!kana) return { lang: "zh-CN", confidence: cjkConfidence(share(han)) };
    return;
  }
  if (latin / letters < 0.9) return;
  const words = new Set(text.toLowerCase().match(/\p{Script=Latin}+/gu));
  const scores = functionWords.map(([lang, markers]) => ({
    lang, score: markers.filter(word => words.has(word)).length,
  })).sort((a, b) => b.score - a.score);
  if (scores[0].score >= 2 && scores[0].score - scores[1].score >= 2) {
    return { lang: scores[0].lang, confidence: 0.9 };
  }
}

export function articleBlockText(node: ElementContent, legacy = false): string {
  if (node.type === "text") return node.value;
  if (node.type !== "element") return "";
  if (!legacy) {
    if (node.tagName === "img") return String(node.properties.alt ?? "");
    if (node.tagName === "br") return "\n";
    if (node.properties.ariaHidden === "true") return "";
    if (node.tagName === "math") {
      const annotation = node.children.flatMap(child => child.type === "element" ? child.children : [])
        .find(child => child.type === "element" && child.tagName === "annotation");
      if (annotation) return articleBlockText(annotation);
    }
  }
  return node.children.map(child => articleBlockText(child, legacy)).join("");
}

/** Derive annotations separately: callers apply them only to their own sanitized render tree. */
export function articleOutline(tree: Root, source: string, preview = false, partners?: ReadonlyMap<Element, Element>) {
  const attributes = new Map<Element, Properties>();
  const paragraphs = new Set<Element>();
  const segmentChildren = new Map<Element, ElementContent[]>();
  const segmentOffsets = new Map<Element, { offset: number; line: number }>();
  const headingIds = new Map<Element, string>();
  const headingAliases = new Map<Element, Element>();
  const used = new Set<string>();
  const seen = new Map<string, number>();
  visit(tree, "element", node => {
    if (typeof node.properties.id === "string") used.add(node.properties.id);
  });
  visit(tree, "element", node => {
    if (!/^h[1-6]$/.test(node.tagName)) return;
    // Match the former post heading component, including empty/image-only headings,
    // duplicate suffixes, explicit HTML IDs and the special handling of ATX math.
    const pos = node.position;
    const atx = pos && source.slice(pos.start.offset, pos.end.offset).match(ATX_HEADING);
    const text = (atx?.[2].includes("$") ? cleanHeadingText(atx[2]) : articleBlockText(node, true)) || `heading-${node.tagName[1]}`;
    const base = text.toLowerCase().trim().replace(/[^\p{Letter}\p{Number}\s-]/gu, "")
      .replace(/\s+/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "") || "section";
    const count = (seen.get(base) ?? 0) + 1;
    seen.set(base, count);
    const originalId = String(node.properties.id ?? (count === 1 ? base : `${base}-${count}`));
    let id = originalId;
    // Legacy suffixes can collide with a literal heading ("A", "A-2", "A").
    // Preserve even that body's exact id. Give the TOC its own reachable target.
    if (!node.properties.id && used.has(id)) {
      id = `section-${originalId}`;
      while (used.has(id)) id += "-2";
      headingAliases.set(node, { type: "element", tagName: "span", properties: { id, tabIndex: -1 }, children: [] });
    }
    used.add(id);
    headingIds.set(node, id);
    attributes.set(node, { id: originalId, tabIndex: -1 });
  });

  let blocks: Block[] = [];
  const counts = new Map<string, number>();
  function collect(node: Element, inheritedLang = false) {
    if (node.properties.dataFootnotes !== undefined || node.properties.dataRemovedHtml !== undefined) return;
    const elementChildren = node.children.filter(child => child.type === "element");
    // Exporters often put the entire manuscript inside a div or section. Keep the
    // wrapper and inspect its children; lists, quotes, callouts and tables stay atomic.
    if (["div", "section", "article", "center"].includes(node.tagName) && !String(node.properties.className ?? "").includes("callout")
      && elementChildren.some(child => flow.has(child.tagName) || headingIds.has(child))
      && node.children.every(child => child.type !== "text" || !child.value.trim())) {
      for (const child of elementChildren) collect(child, inheritedLang || Boolean(node.properties.lang));
      return;
    }
    if (node.tagName === "hr") {
      blocks.push({ node, id: "", text: "", units: 0, candidate: 0, level: 0 });
      return;
    }
    const level = headingIds.has(node) ? Number(node.tagName[1]) : 0;
    const rawText = articleBlockText(node);
    const text = rawText.replace(/\s+/gu, " ").trim();
    const fingerprint = blockFingerprint(text || source.slice(node.position?.start.offset, node.position?.end.offset));
    const count = (counts.get(fingerprint) ?? 0) + 1;
    counts.set(fingerprint, count);
    let id = headingIds.get(node) ?? String(node.properties.id ?? "");
    if (!id) {
      id = `p-${fingerprint}${count > 1 ? `-${count}` : ""}`;
      while (used.has(id)) id += "-2";
    }
    used.add(id);
    const props: Properties = { ...attributes.get(node), id, dataFingerprint: fingerprint };
    if (!inheritedLang && !node.properties.lang && node.tagName !== "pre") {
      const detection = detectBlockLanguage(text);
      if (detection) {
        props.lang = detection.lang;
        props.dataLanguageConfidence = detection.confidence;
      }
    }
    const alias = headingAliases.get(node);
    if (alias) {
      alias.properties.dataFingerprint = fingerprint;
      if (props.lang) attributes.get(node)!.lang = props.lang;
    } else {
      attributes.set(node, props);
    }
    if (["p", "blockquote", "figure", "ul", "ol", "details", "div", "pre", "table"].includes(node.tagName)) paragraphs.add(node);
    const short = node.tagName === "p" && text.length >= 2 && text.length <= 36 && !/[。！？；.!?;\n]/u.test(rawText)
      && node.position?.start.line === node.position?.end.line;
    const bold = elementChildren.length === 1 && ["strong", "b"].includes(elementChildren[0].tagName)
      && elementChildren[0].children.every(child => child.type === "text") && text === articleBlockText(elementChildren[0]).trim();
    const plain = node.children.every(child => child.type === "text");
    const candidate = short && (plain || bold) && ordinal.test(text) ? 0.95 : short && bold ? 0.8 : 0;
    const pos = node.position;
    const units = readingUnits(pos ? readableText(source.slice(pos.start.offset, pos.end.offset)) : text);
    const block = { node, text, id, level, candidate, units };
    blocks.push(block);
    if (!pos || !elementChildren.length || !["div", "section", "article", "center", "blockquote", "ul", "ol", "table", "figure", "dl"].includes(node.tagName)) return;
    // Mixed-content HTML wrappers and quotes may contain real author headings.
    // Count only the source up to each boundary; quoted bold paragraphs remain prose.
    let previous = block;
    let start = pos.start.offset;
    visit(node, "element", child => {
      if (child.tagName === "details") return SKIP;
      const end = child.position?.start.offset;
      if (!headingIds.has(child) || end === undefined) return;
      previous.units = readingUnits(readableText(source.slice(start, end)));
      collect(child, inheritedLang || Boolean(node.properties.lang));
      previous = blocks[blocks.length - 1];
      start = end;
      return SKIP;
    });
    if (previous !== block) previous.units = readingUnits(readableText(source.slice(start, pos.end.offset)));
  }
  for (const node of tree.children) if (node.type === "element") collect(node);

  const starts = new Map<Block, OutlineItem["kind"]>();
  const secondHalves = new Set(partners?.values());
  const candidates = new Set<Block>();
  // A pair is one inferred heading even when only its second paragraph is
  // bold or numbered. Both estimates start at the same source boundary.
  blocks.forEach((block, i) => {
    if (!block.candidate || blocks.slice(Math.max(0, i - 2), i + 3).some(other => other.level)) return;
    const first = secondHalves.has(block.node) ? blocks[i - 1] : block;
    first.candidate = Math.max(first.candidate, block.candidate);
    candidates.add(first);
  });
  for (const block of blocks) if (block.level) starts.set(block, "heading");
  if (candidates.size >= 2) for (const block of candidates) starts.set(block, "inferred");
  const total = blocks.reduce((sum, block) => sum + block.units, 0);
  const long = total >= CJK_PER_MINUTE * 2;
  if (!starts.size && long) {
    // Keep a single very long paragraph a single paragraph. Inline spans provide
    // destinations even for a pasted manuscript with no blank lines at all.
    blocks = blocks.flatMap(block => {
      if (block.node.tagName !== "p" || block.units < CJK_PER_MINUTE * 2) return [block];
      const textStarts = preview ? new Map<ElementContent, number>() : undefined;
      const chunks = paragraphChunks(block.node, source, textStarts);
      let previousOffset = block.node.position?.start.offset ?? 0;
      let line = block.node.position?.start.line ?? 1;
      if (chunks.length < 2) return [block];
      const children: ElementContent[] = [];
      const parts = chunks.map((chunk, i) => {
        const text = chunk.map(child => articleBlockText(child)).join("");
        if (!i) {
          children.push(...chunk);
          return { ...block, text, units: readingUnits(text) };
        }
        const fingerprint = blockFingerprint(text);
        const base = `segment-${fingerprint}`;
        let id = base;
        let n = 1;
        while (used.has(id)) id = `${base}-${++n}`;
        used.add(id);
        const node: Element = { type: "element", tagName: "span", properties: {}, children: chunk };
        if (textStarts) {
          const offset = textStarts.get(chunk[0]) ?? chunk[0].position?.start.offset ?? previousOffset;
          for (let i = previousOffset; i < offset; i++) if (source[i] === "\n") line++;
          previousOffset = offset;
          segmentOffsets.set(node, { offset, line });
        }
        attributes.set(node, { id, dataFingerprint: fingerprint });
        children.push(node);
        return { ...block, node, id, text, units: readingUnits(text) };
      });
      segmentChildren.set(block.node, children);
      // Retain internal fragment IDs even in long translated paragraphs, but
      // only the pair as a whole has a known counterpart in the other language.
      if (partners?.has(block.node) || secondHalves.has(block.node)) return [block];
      return parts;
    });
    let sinceStart = 0;
    let boundary = true;
    for (const block of blocks) {
      if (!block.id) { boundary = true; continue; }
      if (!block.text || !block.units) continue;
      if (!secondHalves.has(block.node) && (boundary || sinceStart >= CJK_PER_MINUTE)) {
        starts.set(block, "segment");
        sinceStart = 0;
        boundary = false;
      }
      sinceStart += block.units;
    }
  }

  const items: OutlineItem[] = [];
  const stack: { level: number; id: string; kind: OutlineItem["kind"] }[] = [];
  // Own reading units per entry; minutes cover the entry and everything nested under it,
  // so a chapter's figure is the time to read the whole chapter, not just its intro.
  const ownUnits: number[] = [];
  let introUnits = 0;
  let sectionUnits = 0;
  const finishSection = () => {
    if (items.length) ownUnits[items.length - 1] = sectionUnits;
    else introUnits = sectionUnits;
    sectionUnits = 0;
  };
  for (const block of blocks) {
    const kind = starts.get(block);
    if (kind) {
      finishSection();
      const level = block.level || (kind === "inferred" && stack.length && stack[0].kind === "heading" ? stack[0].level + 1 : 1);
      while (stack.length && stack[stack.length - 1].level >= level) stack.pop();
      const depth = stack.length;
      stack.push({ id: block.id, level, kind });
      items.push({
        id: block.id, depth, chapter: stack[0].id, branch: stack[1]?.id ?? block.id, kind,
        confidence: kind === "inferred" ? block.candidate : kind === "segment" ? 0.5 : 1,
        text: kind === "segment" ? segmentLabel(block.text) : block.text || "章节",
        minutes: 1,
      });
      attributes.get(block.node)!.tabIndex = -1;
    }
    sectionUnits += block.units;
  }
  finishSection();
  items.forEach((item, i) => {
    let units = ownUnits[i] ?? 0;
    for (let j = i + 1; j < items.length && items[j].depth > item.depth; j++) units += ownUnits[j] ?? 0;
    item.minutes = Math.max(1, Math.ceil(units / CJK_PER_MINUTE));
  });
  const firstHeading = blocks.find(block => block.level);
  return { items, firstHeading, attributes, paragraphs, segmentChildren, headingAliases, segmentOffsets, long, ownUnits, introUnits };
}


export function segmentLabel(text: string) {
  const sentence = text.trim().match(/^[^。！？.!?]+[。！？.!?]?/u)?.[0] || text.trim();
  const characters = Array.from(sentence);
  return characters.length > 36 ? characters.slice(0, 35).join("") + "…" : sentence;
}

/** Keep formatted runs intact and split plain text at word or CJK character
 * boundaries. Grouping inline nodes must reproduce the exact original text. */
function paragraphChunks(paragraph: Element, source: string, starts?: Map<ElementContent, number>) {
  const chunks: ElementContent[][] = [];
  let chunk: ElementContent[] = [];
  let units = 0;
  function nextChunk() {
    chunks.push(chunk);
    chunk = [];
    units = 0;
  }
  for (const child of paragraph.children) {
    if (units >= CJK_PER_MINUTE) nextChunk();
    if (child.type !== "text") {
      chunk.push(child);
      units += readingUnits(articleBlockText(child));
      continue;
    }
    let offset = 0;
    const start = child.position?.start.offset;
    // Entities, escapes and soft-break transforms may change the length of a text
    // node. In that case locate its real source start instead of guessing an index.
    const exact = starts && start !== undefined && source.startsWith(child.value, start);
    function appendText(value: string) {
      const part: ElementContent = { type: "text", value };
      if (starts && start !== undefined && !chunk.length) starts.set(part, exact ? start + offset : start);
      chunk.push(part);
    }
    // A CJK character has weight one; other tokens go through the shared word counter.
    const tokens = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]|[^\s\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu;
    for (const token of child.value.matchAll(tokens)) {
      const weight = readingUnits(token[0]);
      if (weight && units >= CJK_PER_MINUTE) {
        if (offset < token.index) appendText(child.value.slice(offset, token.index));
        nextChunk();
        offset = token.index;
      }
      units += weight;
    }
    if (offset < child.value.length) appendText(child.value.slice(offset));
  }
  if (chunk.length) chunks.push(chunk);
  return chunks;
}
