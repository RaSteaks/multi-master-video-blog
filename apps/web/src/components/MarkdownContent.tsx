import type { Element, Root } from "hast";
import { EXIT, SKIP, visit } from "unist-util-visit";
import { articleBlockText, articleOutline, segmentLabel, type OutlineItem } from "../lib/article-outline";
import { detectArticlePairs, applyArticlePairs, type PairSummary } from "../lib/article-pairs";
import { annotateArticleWidths } from "../lib/article-media";
import type { AssetDimensions } from "../lib/directus";
import { addPairControls, applyReadingChanges, articleAsIs, articleDescription, articleTitle, containsKeptBlock, duplicatesArticleTitle, keepOffsets, languageReading, type ReadingChange } from "../lib/article-presentation";
import { buildArticleReport, reportSourceBlocks, type ArticleReport, type ArticleReportSource } from "../lib/article-report";
import type { VFile } from "vfile";
import type { Root as MarkdownRoot } from "mdast";
import type { InlineMath } from "mdast-util-math";
import ReactMarkdown, { type Options } from "react-markdown";
import rehypeKatex from "rehype-katex";
import rehypeSanitize from "rehype-sanitize";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import { remarkCallouts, remarkCjkSoftBreaks, remarkInlineMarks } from "../lib/markdown-dialects";
import {
  type RemovedHtml,
  articleSanitizeSchema,
  rehypeMarkRemovedHtml,
  rehypeRawWhenPresent,
  rehypeArticleHtml,
} from "../lib/markdown-html";
import "katex/dist/katex.min.css";
import "./markdown-math.css";
import "./markdown-extended.css";

type MarkdownContentProps = Pick<Options, "components" | "urlTransform" | "remarkPlugins"> & { children: string };

// Callouts read the `[!type]` line break before CJK wraps are joined.
const REMARK_PLUGINS = [remarkGfm, remarkMath, remarkInlineMarks, remarkCallouts, remarkCjkSoftBreaks];
const REHYPE_PLUGINS: NonNullable<Options["rehypePlugins"]> = [
  rehypeRawWhenPresent,
  rehypeMarkRemovedHtml,
  [rehypeSanitize, articleSanitizeSchema],
  rehypeArticleHtml,
  rehypeKatex,
];

function markdownOptions({ children, remarkPlugins, ...props }: MarkdownContentProps): Options {
  return {
    ...props, children,
    remarkPlugins: [...REMARK_PLUGINS, ...(remarkPlugins ?? [])],
    rehypePlugins: REHYPE_PLUGINS,
    remarkRehypeOptions: {
      clobberPrefix: "", // The sanitizer prefixes generated footnotes and authored IDs together.
      footnoteLabel: "脚注",
      footnoteBackLabel: (index, rereference) => `返回正文引用 ${index + 1}${rereference > 1 ? `-${rereference}` : ""}`,
      handlers: {
        inlineMath(_state, node: InlineMath, parent) {
          // remark-math treats same-line $$…$$ as inline. Existing posts also use it
          // for standalone equations, so preserve display sizing in that context.
          const offset = node.position?.start.offset;
          const display = parent?.type === "paragraph" && parent.children.length === 1
            && offset !== undefined && children.startsWith("$$", offset);
          return {
            type: "element",
            tagName: "code",
            properties: { className: [display ? "math-display" : "math-inline"] },
            children: [{ type: "text", value: node.value }],
          };
        },
      },
    },
  };
}

export function MarkdownContent(props: MarkdownContentProps) {
  return <ReactMarkdown {...markdownOptions(props)} />;
}

/** Extract display prose with the same dialects and HTML filtering as the reader.
 * Skip layout, navigation and React body construction for homepage cards. */
export function articleExcerpt(source: string) {
  let excerpt = "";
  function collect() {
    return (tree: Root) => {
      const result = detectArticlePairs(tree);
      applyArticlePairs(result);
      excerpt = articleDescription(tree, preferredReadingLanguage(result.summary), 1200);
      tree.children = [];
    };
  }
  ReactMarkdown({ ...markdownOptions({ children: source }), rehypePlugins: [...REHYPE_PLUGINS, collect] });
  return excerpt;
}

function preferredReadingLanguage(pairing: PairSummary) {
  if (pairing.confidence >= .9) return pairing.languages.includes("zh") ? "zh" : pairing.languages[1];
}

/** The synchronous renderer runs the outline transform on the exact tree it will
 * render. The page receives its navigation and body together, with one parse. */
export function renderArticleMarkdown(props: MarkdownContentProps, preview = false, dimensions?: ReadonlyMap<string, AssetDimensions>, postTitle = "") {
  const asIs = articleAsIs(props.children);
  let heading: { item: OutlineItem; node: Element } | undefined;
  let reportInput: ArticleReportSource | undefined;
  const reports = new Map<string, ArticleReport>();
  let sourceBlocks: ReturnType<typeof reportSourceBlocks> | undefined;
  const markers = preview ? new Map<number, number>() : undefined;
  const ownTimes = preview ? new Map<string, number[]>() : undefined;
  const bodyChanges: ReadingChange[] = [];
  let kept = new Set<number>();
  let languageMinutes: Record<string, number> = {};
  let description = "";
  let items: OutlineItem[] = [];
  let long = false;
  let hasFootnotes = false;
  let pairing: PairSummary = { confidence: 0, coverage: 0, pairCount: 0, languages: [] };
  // The editor can change its title independently of the manuscript. Only the
  // title's markup and agreement with the first heading affect its diagnostics.
  function forTitle(sourceTitle: string) {
    const clean = articleTitle(sourceTitle, false);
    const title = asIs ? sourceTitle : clean;
    const titleHasMarkup = clean !== sourceTitle;
    const matchesHeading = Boolean(heading && duplicatesArticleTitle(heading.item, clean));
    const duplicate = matchesHeading && !asIs && !heading?.node.properties.dataReadingKeep;
    const changes: ReadingChange[] = [];
    if (title !== sourceTitle) changes.push({ kind: "title" });
    if (duplicate && heading) changes.push({ kind: "duplicate-title", id: heading.item.id, offset: heading.node.position?.start.offset });
    const allChanges = changes.concat(bodyChanges);
    const key = `${titleHasMarkup}/${matchesHeading}`;
    let report = reports.get(key);
    if (!report && reportInput) {
      report = buildArticleReport({ ...reportInput, titleHasMarkup, matchesHeading, changes: allChanges });
      reports.set(key, report);
    }
    return { title, duplicate, matchesHeading, translatedTitle: duplicate && heading?.item.texts ? heading.item : undefined, report, changes: allChanges };
  }
  function annotate() {
    return (tree: Root, file: VFile) => {
      // Decide on the author tree before inferred block languages or navigation
      // controls are added.
      if (kept.size) visit(tree, "element", node => {
        if (kept.has(node.position?.start.offset ?? -1)) {
          visit(node, "element", child => { child.properties.dataReadingKeep = true; });
          return SKIP;
        }
      });
      const result = detectArticlePairs(tree, preview);
      hasFootnotes = tree.children.some(node => node.type === "element" && node.properties.dataFootnotes !== undefined);
      pairing = result.summary;
      // An opt-out keeps both halves together, including the original separator.
      if (kept.size) for (const pair of result.pairs) {
        if (containsKeptBlock(pair.first) || containsKeptBlock(pair.second) ||
          (pair.parent.type === "element" && pair.parent.properties.dataReadingKeep)) {
          pair.first.properties.dataReadingKeep = pair.second.properties.dataReadingKeep = true;
        }
      }
      const partners = new Map<Element, Element>();
      if (pairing.confidence >= .9) for (const pair of result.pairs) {
        if (pair.kind === "blocks" && !pair.first.properties.dataReadingKeep) partners.set(pair.first, pair.second);
      }
      const outline = articleOutline(tree, props.children, preview, partners);
      items = outline.items;
      long = outline.long;
      for (const [node, attributes] of outline.attributes) Object.assign(node.properties, attributes);
      applyArticlePairs(result);
      if (pairing.confidence >= .9) {
        const byId = new Map(items.map(item => [item.id, item]));
        for (const pair of result.pairs) {
          if (pair.first.properties.dataReadingKeep) continue;
          if (pair.kind === "blocks" && typeof pair.first.properties.id === "string" && typeof pair.second.properties.id === "string") {
            const item = byId.get(pair.first.properties.id);
            if (!item) continue;
            const [first, second] = pair.languages.map(lang => lang.split("-")[0]);
            item.targets = { [first]: item.id, [second]: pair.second.properties.id };
            item.texts = { [first]: item.text, [second]: segmentLabel(articleBlockText(pair.second).replace(/\s+/gu, " ").trim()) };
            pair.second.properties.tabIndex = -1;
          } else if (pair.kind === "heading" && pair.parent.type === "element") {
            const item = byId.get(String(outline.headingAliases.get(pair.parent)?.properties.id ?? pair.parent.properties.id));
            if (item) item.texts = Object.fromEntries([pair.first, pair.second].map(node => [
              String(node.properties.lang).toLowerCase().split("-")[0], articleBlockText(node),
            ]));
          }
        }
      }
      annotateArticleWidths(tree, dimensions);
      // Script is enough to choose a line measure even when short lists or
      // technical prose cannot be attributed to a specific Latin language.
      visit(tree, "element", node => {
        // Report links resolve against the committed preview even if the author
        // first opens its details after this deferred render has finished.
        if (preview && node.position?.start.offset !== undefined) node.properties.dataReportOffset = node.position.start.offset;
        if (node.tagName === "pre" || node.tagName === "math") return SKIP;
        if (!["p", "li", "div"].includes(node.tagName) || node.properties.lang || node.properties.dataWidth === "wide") return;
        if (node.tagName === "div" && node.properties.dataWidth !== "text") return;
        const letters = articleBlockText(node).match(/\p{L}/gu) ?? [];
        if (letters.length >= 20 && letters.filter(ch => /\p{Script=Latin}/u.test(ch)).length >= 0.9 * letters.length) {
          node.properties.dataScript = "latin";
        }
      });
      for (const [heading, alias] of outline.headingAliases) heading.children.unshift(alias);
      for (const [node, children] of outline.segmentChildren) node.children = children;
      if (!asIs && pairing.confidence >= .9) languageMinutes = languageReading(tree, items, pairing.languages, props.children, ownTimes);
      description = articleDescription(tree, preferredReadingLanguage(pairing));
      const first = outline.firstHeading;
      const item = first && items.find(entry => entry.id === first.id);
      if (first && item) {
        heading = { item, node: first.node };
        if (preview) first.node.properties.dataTitleCandidate = true;
        const presentation = forTitle(postTitle);
        if (presentation.duplicate) Object.assign(first.node.properties, { dataDuplicateTitle: true, ariaHidden: "true" });
        // Keep the original HTML levels and TOC anchors. A document-title H1
        // introduces its children; those children are the navigable chapters.
        if (presentation.matchesHeading && first.level === 1 && item === items[0] && items[1]?.depth === 1) {
          item.chapter = items[1].id;
          for (const child of items.slice(1)) {
            if (child.depth === 0) break;
            child.chapter = child.branch;
          }
        }
      }
      if (!asIs) applyReadingChanges(tree, items, bodyChanges);
      if (sourceBlocks && markers && ownTimes) {
        reportInput = { tree, outline, pairs: result, source: props.children, asIs, blocks: sourceBlocks, markers, ownTimes,
          languageMinutes, removed: (file.data.removedHtml as RemovedHtml[] | undefined) ?? [] };
      }
      if (!preview) for (const node of outline.paragraphs) {
        if (node.properties.dataEmptyParagraph) continue;
        node.properties.dataCopyBlock = true;
        // pre is rendered by CodeBlock or the 3D viewer. Preserve its single code child.
        if (node.tagName === "pre") continue;
        const host = anchorHost(node);
        if (host) host.children.push({
          type: "element", tagName: "a",
          properties: { href: `#${encodeURIComponent(String(node.properties.id))}`,
            className: ["paragraph-link"], tabIndex: 0, ariaLabel: "复制段落链接", title: "复制段落链接" },
          children: [],
        });
      }
      if (!asIs && pairing.confidence >= .9) addPairControls(tree);
    };
  }
  const plugins = [...REHYPE_PLUGINS];
  if ((!asIs || preview) && props.children.includes("<!--")) plugins.splice(1, 0, () => (tree: Root) => {
    const offsets = keepOffsets(tree, markers);
    if (!asIs) kept = offsets;
  });
  const options = markdownOptions(props);
  if (preview) options.remarkPlugins = [...options.remarkPlugins ?? [], () => (tree: MarkdownRoot) => {
    sourceBlocks = reportSourceBlocks(tree, props.children);
  }];
  const body = ReactMarkdown({ ...options, rehypePlugins: [...plugins, annotate] });
  return { body, items, long, pairing, hasFootnotes, asIs, description, languageMinutes, forTitle, ...forTitle(postTitle) };
}

function anchorHost(node: Element): Element | undefined {
  // List/table children have restricted content models. Put the empty link inside
  // their first cell/item so copied text and native list/table semantics survive.
  if (node.tagName === "figure") {
    return node.children.find((child): child is Element => child.type === "element" && child.tagName === "figcaption") ?? node;
  }
  if (node.tagName === "ul" || node.tagName === "ol" || node.tagName === "details") {
    const host = node.children.find((child): child is Element => child.type === "element" && ["li", "summary"].includes(child.tagName));
    return host ?? (node.tagName === "details" ? node : undefined);
  }
  if (node.tagName === "table") {
    let cellOrCaption: Element | undefined;
    visit(node, "element", child => {
      if (["caption", "th", "td"].includes(child.tagName)) {
        cellOrCaption = child;
        return EXIT;
      }
    });
    return cellOrCaption;
  }
  return node;
}
