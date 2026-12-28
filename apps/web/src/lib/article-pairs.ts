import type { Element, ElementContent, Root } from "hast";
import { detectBlockLanguage } from "./article-outline";
import { containsKeptBlock } from "./article-presentation";

type Parent = Root | Element;
type Language = { lang: string; confidence: number };
type Pair = {
  parent: Parent;
  first: Element;
  second: Element;
  languages: [string, string];
  confidence: number;
  kind: "blocks" | "heading" | "cell" | "columns" | "column-header";
  // Inline pairs retain the author's slash or br between two phrasing spans.
  separator?: ElementContent;
};

export type PairSummary = {
  confidence: number;
  pairCount: number;
  coverage: number;
  languages: string[];
};

function textOf(node: ElementContent): string {
  if (node.type === "text") return node.value;
  return node.type === "element" ? node.children.map(textOf).join("") : "";
}

function language(node: Element, inherited?: string, inspectText = true): Language | undefined {
  const children = significant(node);
  const only = children.length === 1 && children[0].type === "element" ? children[0] : undefined;
  const explicit = node.properties.lang || only?.properties.lang || inherited;
  if (typeof explicit === "string" && /^[a-z]{2,8}(?:-[a-z0-9]{1,8})*$/i.test(explicit)) {
    try { return { lang: Intl.getCanonicalLocales(explicit)[0], confidence: 1 }; }
    catch { /* Invalid author tags cannot label a language control; inspect the prose. */ }
  }
  if (inspectText) return detectBlockLanguage(textOf(node));
}

function span(children: ElementContent[]): Element {
  return { type: "element", tagName: "span", properties: {}, children };
}

function inlineHalves(node: Element, heading: boolean) {
  const left: ElementContent[] = [];
  const right: ElementContent[] = [];
  let separator: ElementContent | undefined;
  for (const child of node.children) {
    const match = heading && child.type === "text" && /\s+\/\s+/.exec(child.value);
    if (match && child.type === "text") {
      if (separator || /\s+\/\s+/.test(child.value.slice(match.index + match[0].length))) return;
      left.push({ type: "text", value: child.value.slice(0, match.index) });
      separator = { type: "text", value: match[0] };
      right.push({ type: "text", value: child.value.slice(match.index + match[0].length) });
    } else if (!heading && child.type === "element" && child.tagName === "br") {
      if (separator) return;
      separator = child;
    } else {
      (separator ? right : left).push(child);
    }
  }
  if (separator) return { first: span(left), second: span(right), separator };
}

const elements = (parent: Element) => parent.children.filter((child): child is Element => child.type === "element");
const significant = (parent: Parent) => parent.children.filter(child => child.type === "element" || (child.type === "text" && child.value.trim()));

function prose(node: Element) {
  if (node.tagName === "p") {
    // Standalone KaTeX display and inline-code samples are not translation prose.
    const content = significant(node);
    if (content.length === 1 && content[0].type === "element" && (content[0].tagName === "code"
      || String(content[0].properties.className ?? "").includes("katex"))) return false;
    return Boolean(textOf(node).trim());
  }
  const children = significant(node);
  return node.tagName === "blockquote" && children.length === 1 && children[0].type === "element" && children[0].tagName === "p";
}

// Explicit column labels can identify short vocabulary that cannot be classified
// from script alone. Bare codes such as "ID" and "NO" are ambiguous in data tables;
// authors can mark those cells with lang or spell out the language names.
let headerNames: Map<string, string> | undefined;
function headerLanguage(label: string) {
  if (!headerNames) {
    headerNames = new Map();
    // Intl has no supportedValuesOf("language"). Ask ICU which two-letter
    // identifiers it names, then index endonyms as well as translated labels.
    // Do this lazily: editor previews and articles without two-column tables pay nothing.
    const names = ["en", "fr", "zh"].map(locale => new Intl.DisplayNames(locale, { type: "language", fallback: "none" }));
    const letters = "abcdefghijklmnopqrstuvwxyz";
    for (const first of letters) for (const last of letters) {
      const code = first + last;
      if (!names[0].of(code)) continue;
      const lang = Intl.getCanonicalLocales(code)[0];
      const native = new Intl.DisplayNames(lang, { type: "language", fallback: "none" });
      for (const dictionary of [native, ...names]) {
        const name = dictionary.of(lang);
        if (name) headerNames.set(name.toLowerCase(), lang);
      }
    }
  }
  return headerNames.get(label.trim().toLowerCase());
}

const base = (lang: string) => lang.toLowerCase().split("-")[0];
const signature = (pair: Pair) => pair.languages.map(base).sort().join("/");

/** Read the sanitized tree without mutating it. Count unclassified prose too:
 * a handful of translations in a long monolingual article must stay stacked. */
export function detectArticlePairs(tree: Root, inspectProse = false) {
  const candidates: Pair[] = [];
  // The preview lists precisely the units this scan considered, including rejected candidates.
  const columnMismatches = new Map<Element, { expected: string; actual: string }>();
  const adjacentProse = new Map<Element, Element>();
  const proseLanguages = new Map<Element, Language | undefined>();
  function proseLanguage(node: Element, inherited?: string) {
    if (proseLanguages.has(node)) return proseLanguages.get(node);
    const result = language(node, inherited);
    if (inspectProse) proseLanguages.set(node, result);
    return result;
  }
  let units = 0;
  const shortLabels: { node: Element; first: Element; second: Element; separator: ElementContent; heading: boolean }[] = [];
  function candidate(parent: Parent, first: Element, second: Element, kind: Pair["kind"],
    a: Language | undefined, b: Language | undefined, separator?: ElementContent) {
    if (!a || !b || base(a.lang) === base(b.lang)) return false;
    candidates.push({ parent, first, second, languages: [a.lang, b.lang], kind, separator,
      confidence: Math.min(a.confidence, b.confidence) });
    return true;
  }

  function scanTable(table: Element, inherited?: string) {
    const rows = elements(table).flatMap(part => part.tagName === "tr" ? [part] :
      ["thead", "tbody", "tfoot"].includes(part.tagName) ? elements(part) : []);
    const header = rows.length ? elements(rows[0]) : [];
    const [left, right] = header.length === 2 && header.every(cell => cell.tagName === "th" && !cell.properties.colSpan && !cell.properties.rowSpan)
      ? header.map(cell => headerLanguage(textOf(cell))) : [];
    if (!left || !right || base(left) === base(right)) {
      // Unlabelled tables can still have two languages separated by a break within one cell.
      for (const row of rows) scan(row, inherited);
      return;
    }

    const columns: Pair[] = [];
    function columnLanguage(cell: Element, expected: string) {
      const declared = language(cell, undefined, false);
      const detected = detectBlockLanguage(textOf(cell));
      // A template's lang attribute can survive a missing or misplaced translation.
      // Short vocabulary may rely on the header, but positive contrary evidence wins.
      const conflict = [detected, declared].find(value => value && base(value.lang) !== base(expected));
      if (conflict) {
        if (inspectProse) columnMismatches.set(cell, { expected, actual: base(conflict.lang) });
        return;
      }
      return declared ?? detected ?? { lang: expected, confidence: 1 };
    }
    for (const row of rows.slice(1)) {
      const cells = elements(row);
      units += cells.length;
      if (cells.length !== 2) continue;
      const [first, second] = cells;
      const a = columnLanguage(first, left);
      const b = columnLanguage(second, right);
      if (cells.some(cell => cell.properties.colSpan || cell.properties.rowSpan || !/\p{L}/u.test(textOf(cell)))) continue;
      if (!a || !b) continue;
      columns.push({ parent: row, first, second, kind: "columns", languages: [a.lang, b.lang], confidence: Math.min(a.confidence, b.confidence) });
    }
    // Hiding a header changes the physical column of every cell below it.
    // A missing translation, span, or kept row requires both headers and all cells.
    if (!columns.length || columns.length !== rows.length - 1 || (!table.properties.dataReadingKeep && containsKeptBlock(table))) return;
    candidate(rows[0], header[0], header[1], "column-header", { lang: left, confidence: 1 }, { lang: right, confidence: 1 });
    for (const pair of columns) candidates.push(pair);
  }

  function scan(parent: Parent, inherited?: string) {
    const children = significant(parent);
    for (let index = 0; index < children.length; index++) {
      const node = children[index];
      if (node.type !== "element") {
        units++;
        continue;
      }
      const lang = typeof node.properties.lang === "string" ? node.properties.lang : inherited;
      if (node.properties.dataFootnotes !== undefined || ["pre", "figure", "img", "video", "audio", "hr"].includes(node.tagName)) continue;
      if (prose(node)) {
        units++;
        const next = children[index + 1];
        const adjacent = next?.type === "element" && prose(next);
        if (inspectProse && adjacent) adjacentProse.set(node, next);
        if (inspectProse && !adjacent && !proseLanguages.has(node)) {
          // Isolated prose cannot affect pairing. Retain explicit/inherited lang
          // before annotation; the open report can reuse the outline's detection.
          proseLanguages.set(node, language(node, inherited, false));
        }
        if (adjacent && candidate(parent, node, next, "blocks",
          proseLanguage(node, inherited), proseLanguage(next, inherited))) {
          units++;
          index++;
        }
      } else if (/^h[1-6]$/.test(node.tagName) || ["td", "th"].includes(node.tagName)) {
        const heading = node.tagName.startsWith("h");
        const halves = inlineHalves(node, heading);
        if (halves && candidate(node, halves.first, halves.second, heading ? "heading" : "cell",
          language(halves.first), language(halves.second), halves.separator)) {
          if (!heading) units += 2;
        } else {
          if (halves) shortLabels.push({ node, ...halves, heading });
          if (!heading) units++;
        }
      } else if (node.tagName === "table") {
        scanTable(node, lang);
      } else if (["div", "section", "article", "center", "blockquote", "details", "li", "ul", "ol", "dl"].includes(node.tagName)) {
        scan(node, lang);
      } else if (textOf(node).trim()) units++;
    }
  }
  scan(tree);
  const cellLabels = shortLabels.filter(label => !label.heading);
  const pooled = [cellLabels.map(label => textOf(label.first)), cellLabels.map(label => textOf(label.second))]
    .map(side => detectBlockLanguage(side.join(" "))?.lang);
  // Use established document languages to resolve short cross-script labels.
  // Shared scripts (including Han in Japanese) are ambiguous without more evidence.
  // A column labelled zh and prose detected as zh-CN are one possible language.
  const known = new Set([...candidates.flatMap(pair => pair.languages), ...pooled.filter(lang => lang !== undefined)].map(base));
  const scripts: Record<string, RegExp> = {
    en: /^\p{Script=Latin}+$/u, fr: /^\p{Script=Latin}+$/u, zh: /^\p{Script=Han}+$/u,
    ja: /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+$/u, ko: /^\p{Script=Hangul}+$/u,
  };
  function shortLanguage(node: Element) {
    const detected = language(node);
    if (detected) return detected;
    const letters = textOf(node).replace(/[^\p{L}]/gu, "");
    const matches = [...known].filter(lang => scripts[lang]?.test(letters));
    if (matches.length === 1) return { lang: matches[0], confidence: 0.9 };
  }
  for (const label of shortLabels) {
    if (candidate(label.node, label.first, label.second, label.heading ? "heading" : "cell",
      shortLanguage(label.first), shortLanguage(label.second), label.separator) && !label.heading) units++;
  }
  const patterns = new Map<string, number>();
  const pattern = (pair: Pair) => [pair.first.tagName, pair.second.tagName, ...pair.languages.map(base)].join("/");
  for (const pair of candidates) {
    if (pair.kind === "blocks") patterns.set(pattern(pair), (patterns.get(pattern(pair)) ?? 0) + 1);
  }
  const consistent = candidates.filter(pair => pair.kind !== "blocks" || (patterns.get(pattern(pair)) ?? 0) >= 2);
  const counts = new Map<string, number>();
  for (const pair of consistent) {
    if (pair.kind !== "heading" && pair.kind !== "column-header") counts.set(signature(pair), (counts.get(signature(pair)) ?? 0) + 1);
  }
  const winner = [...counts].sort((a, b) => b[1] - a[1])[0];
  const pairs = consistent.filter(pair => signature(pair) === winner?.[0]);
  const count = winner?.[1] ?? 0;
  const coverage = units ? 2 * count / units : 0;
  const confidence = count >= 5 && coverage >= 0.6 ? pairs.reduce((min, pair) => Math.min(min, pair.confidence), 1) : 0;
  // "Original" denotes the first language in the dominant body pattern. Source
  // order is evidence of presentation order, not proof of translation authorship.
  const votes = new Map<string, number>();
  for (const pair of pairs) if (pair.kind !== "heading" && pair.kind !== "column-header") {
    const first = base(pair.languages[0]);
    votes.set(first, (votes.get(first) ?? 0) + 1);
  }
  const languages = [...(winner?.[0].split("/") ?? [])].sort((a, b) => (votes.get(b) ?? 0) - (votes.get(a) ?? 0));
  const summary: PairSummary = { confidence, pairCount: count, coverage, languages };
  // A single reversed prose pair can fail the repeated-pattern rule. Keep this
  // evidence for the author without activating or mutating either rejected block.
  const reversed = inspectProse ? candidates.filter(pair => pair.kind === "blocks" &&
    (patterns.get(pattern(pair)) ?? 0) < 2 && base(pair.languages[0]) === languages[1] && base(pair.languages[1]) === languages[0]) : [];
  return { pairs, summary, proseLanguages, columnMismatches, adjacentProse, reversed };
}

export function applyArticlePairs(result: ReturnType<typeof detectArticlePairs>) {
  if (result.summary.confidence < 0.9) return;
  // Work backwards so adjacent source siblings can be wrapped in place.
  for (let index = result.pairs.length - 1; index >= 0; index--) {
    const pair = result.pairs[index];
    for (const [side, element] of [pair.first, pair.second].entries()) {
      const lang = pair.languages[side];
      Object.assign(element.properties, { lang, dataLang: lang, dataPair: index + 1,
        dataPairRole: base(lang) === result.summary.languages[0] ? "original" : "translation",
        dataPairConfidence: pair.confidence });
    }
    if (pair.kind === "columns" || pair.kind === "column-header") continue; // Native table cells already form columns.
    if (pair.separator && pair.parent.type === "element") {
      const group = span([pair.first, Object.assign(span([pair.separator]), { properties: { dataPairSeparator: true } }), pair.second]);
      group.properties.dataPairLayout = pair.kind;
      if (pair.first.properties.dataReadingKeep) group.properties.dataReadingKeep = true;
      pair.parent.children = [group];
    } else {
      if (pair.parent.type === "element" && pair.parent.tagName === "li") pair.parent.properties.dataPairedItem = true;
      const siblings = pair.parent.children;
      const start = siblings.indexOf(pair.first);
      const end = siblings.indexOf(pair.second);
      const children = siblings.slice(start, end + 1) as ElementContent[];
      siblings.splice(start, children.length, { type: "element", tagName: "div",
        properties: { dataPairLayout: "blocks", dataReadingKeep: pair.first.properties.dataReadingKeep }, children });
    }
  }
}
