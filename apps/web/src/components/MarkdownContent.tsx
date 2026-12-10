import type { Element, Root } from "hast";
import { EXIT, SKIP, visit } from "unist-util-visit";
import { articleBlockText, articleOutline, type OutlineItem } from "../lib/article-outline";
import { detectArticlePairs, applyArticlePairs, type PairSummary } from "../lib/article-pairs";
import { annotateArticleWidths } from "../lib/article-media";
import type { AssetDimensions } from "../lib/directus";
import { addPairControls, applyReadingChanges, articleAsIs, articleDescription, articleTitle, containsKeptBlock, keepOffsets, languageReading, type ReadingChange } from "../lib/article-presentation";
import { buildArticleReport, reportSourceBlocks, type ArticleReport } from "../lib/article-report";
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
  rehypeRepairFragments,
} from "../lib/markdown-html";
import "katex/dist/katex.min.css";
import "./markdown-math.css";
import "./markdown-extended.css";

type MarkdownContentProps = Pick<Options, "components" | "urlTransform" | "remarkPlugins"> & { children: string };

// Callouts read the `[!type]` line break before CJK wraps are joined.
const REMARK_PLUGINS = [remarkGfm, remarkMath, remarkCallouts, remarkInlineMarks, remarkCjkSoftBreaks];
const REHYPE_PLUGINS: NonNullable<Options["rehypePlugins"]> = [
  rehypeRawWhenPresent,
  rehypeMarkRemovedHtml,
  [rehypeSanitize, articleSanitizeSchema],
  rehypeRepairFragments,
  rehypeKatex,
];

function markdownOptions({ children, remarkPlugins, ...props }: MarkdownContentProps): Options {
  return {
    ...props, children,
    remarkPlugins: [...REMARK_PLUGINS, ...(remarkPlugins ?? [])],
    rehypePlugins: REHYPE_PLUGINS,
    remarkRehypeOptions: {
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

/** The synchronous renderer runs the outline transform on the exact tree it will
 * render. The page receives its navigation and body together, with one parse. */
export function renderArticleMarkdown(props: MarkdownContentProps, preview = false, dimensions?: ReadonlyMap<string, AssetDimensions>, postTitle = "") {
  const asIs = articleAsIs(props.children);
  const cleanTitle = articleTitle(postTitle, asIs && !preview);
  const title = asIs ? postTitle : cleanTitle;
  let report: ArticleReport | undefined;
  let sourceBlocks: ReturnType<typeof reportSourceBlocks> | undefined;
  const markers = preview ? new Map<number, number>() : undefined;
  const ownTimes = preview ? new Map<string, number[]>() : undefined;
  const changes: ReadingChange[] = title === postTitle ? [] : [{ kind: "title" }];
  let kept = new Set<number>();
  let languageMinutes: Record<string, number> = {};
  let description = "";
  let items: OutlineItem[] = [];
  let long = false;
  let hasFootnotes = false;
  let pairing: PairSummary = { confidence: 0, coverage: 0, pairCount: 0, languages: [] };
  function annotate() {
    return (tree: Root, file: VFile) => {
      const outline = articleOutline(tree, props.children, preview);
      items = outline.items;
      long = outline.long;
      // Decide on the author tree before inferred block languages or navigation
      // controls are added. Heading IDs and fingerprints have already been computed.
      if (kept.size) visit(tree, "element", node => {
        if (kept.has(node.position?.start.offset ?? -1)) {
          visit(node, "element", child => { child.properties.dataReadingKeep = true; });
          return SKIP;
        }
      });
      const result = detectArticlePairs(tree, preview);
      for (const [node, attributes] of outline.attributes) Object.assign(node.properties, attributes);
      hasFootnotes = tree.children.some(node => node.type === "element" && node.properties.dataFootnotes !== undefined);
      pairing = result.summary;
      // An opt-out keeps both halves together, including the original separator.
      if (kept.size) for (const pair of result.pairs) {
        if (containsKeptBlock(pair.first) || containsKeptBlock(pair.second) ||
          (pair.parent.type === "element" && pair.parent.properties.dataReadingKeep)) {
          pair.first.properties.dataReadingKeep = pair.second.properties.dataReadingKeep = true;
        }
      }
      applyArticlePairs(result);
      if (pairing.confidence >= .9) {
        const byId = new Map(items.map(item => [item.id, item]));
        for (const pair of result.pairs) {
          if (pair.kind !== "heading" || pair.parent.type !== "element" || pair.first.properties.dataReadingKeep) continue;
          const item = byId.get(String(outline.headingAliases.get(pair.parent)?.properties.id ?? pair.parent.properties.id));
          if (item) item.texts = Object.fromEntries([pair.first, pair.second].map(node => [
            String(node.properties.lang).toLowerCase().split("-")[0], articleBlockText(node),
          ]));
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
      const primary = pairing.confidence >= .9 && !pairing.languages.includes("zh") ? pairing.languages[1] : "zh";
      description = articleDescription(tree, primary);
      if (!asIs) applyReadingChanges(tree, title, items, changes);
      if (sourceBlocks && markers && ownTimes) {
        report = buildArticleReport({ tree, outline, pairs: result, changes, source: props.children, title: postTitle,
          cleanTitle, asIs, blocks: sourceBlocks, markers, ownTimes, languageMinutes,
          removed: (file.data.removedHtml as RemovedHtml[] | undefined) ?? [] });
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
  return { body, report, items, long, pairing, hasFootnotes, asIs, title, changes, description, languageMinutes };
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
