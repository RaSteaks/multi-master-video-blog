import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import { toHast } from "mdast-util-to-hast";
import { raw } from "hast-util-raw";
import { SKIP, visit } from "unist-util-visit";
import { ARTICLE_IMAGE_PREFIX } from "./article-image-target.cjs";
import { collectHtmlImages, REMOVED_HTML_TAGS } from "./article-html.mjs";

const destination = Symbol("Markdown destination");
const altEnd = Symbol("end of Markdown image description");
const literalTypes = new Set(["code", "inlineCode", "math", "inlineMath"]);

// These token hooks supplement remark's normal decoding. The AST gives us the
// resolved URL; the source span lets us replace just that URL, even in a shared
// reference definition or when the same string also occurs in the title or alt.
export function remarkImagePositions() {
  const extensions = this.data().fromMarkdownExtensions ??= [];
  function recordDestination(token) {
    const angled = this.sliceSerialize(token).startsWith("<");
    this.stack.at(-1)[destination] = {
      start: token.start.offset + (angled ? 1 : 0),
      end: token.end.offset - (angled ? 1 : 0),
    };
  }
  extensions.push({
    enter: {
      labelText(token) {
        // labelText is inside the compiler's buffered label, one level below the image.
        const node = this.stack.at(-2);
        if (node?.type === "image") node[altEnd] = token.end.offset;
      },
    },
    exit: { resourceDestination: recordDestination, definitionDestination: recordDestination },
  });
}

const parser = unified().use(remarkParse).use(remarkGfm).use(remarkMath).use(remarkImagePositions);

// Use the reader's Markdown and raw HTML parsers to decide ancestry. Joining
// isolated HTML snippets loses list/quote boundaries and changes how unclosed
// tags are repaired. Source offsets keep editing independent of render order.
function visibleImageOffsets(tree, source, notes) {
  // The editor must also retain attachments in not-yet-referenced footnotes.
  const root = notes.length ? { ...tree, children: [...tree.children, ...notes] } : tree;
  const rendered = raw(toHast(root, { allowDangerousHtml: true }), { file: source });
  const offsets = new Set();
  visit(rendered, "element", node => {
    if (REMOVED_HTML_TAGS.includes(node.tagName)) return SKIP;
    if (node.tagName === "img") offsets.add(node.position.start.offset);
  });
  return offsets;
}

export function collectMarkdownImages(tree, source) {
  const definitions = new Map();
  const linkedDefinitions = new Set();
  const literals = [];
  const candidates = new Map();
  const notes = [];
  let hasHtml = false;
  let misplacedLink = false;
  visit(tree, node => {
    if (node.type === "html") {
      hasHtml = true;
      collectHtmlImages(node, source, candidates);
    }
    if (node.type === "image" || node.type === "imageReference") candidates.set(node.position.start.offset, node);
    if (node.type === "footnoteDefinition") notes.push({ type: "footnoteReference", identifier: node.identifier });
    if (node.type === "definition" && !definitions.has(node.identifier)) definitions.set(node.identifier, node);
    if (node.type === "linkReference") linkedDefinitions.add(node.identifier);
    if (node.type === "link" && node.url.startsWith(ARTICLE_IMAGE_PREFIX)) misplacedLink = true;
    if (literalTypes.has(node.type)) {
      literals.push({ start: node.position.start.offset, end: node.position.end.offset });
    }
  });

  const images = [];
  const byKey = new Map();
  const destinations = new Map();
  function add(image, span) {
    images.push(image);
    if (!image.url.startsWith(ARTICLE_IMAGE_PREFIX)) return;
    const key = image.url.slice(ARTICLE_IMAGE_PREFIX.length);
    const occurrences = byKey.get(key);
    if (occurrences) occurrences.push(image);
    else byKey.set(key, [image]);
    destinations.set(span.start, { ...span, key });
  }
  const visible = hasHtml && candidates.size ? visibleImageOffsets(tree, source, notes) : null;
  // HTML table repair can move a later image before the table in the DOM.
  const ordered = visible ? [...candidates].sort((a, b) => a[0] - b[0]) : candidates;
  for (const [offset, node] of ordered) {
    if (visible && !visible.has(offset)) continue;
    if (node.html) {
      add(node, node.html.src);
      continue;
    }
    const target = node.type === "image" ? node : definitions.get(node.identifier);
    if (!target) continue;
    const start = node.position.start.offset;
    const image = {
      url: target.url, alt: node.alt ?? "", title: target.title,
      start, end: node.position.end.offset, altEnd: node[altEnd] ?? start + 2,
      referenceType: node.referenceType,
    };
    if (target.type === "definition") {
      if (linkedDefinitions.has(target.identifier)) image.sharedDestination = target[destination];
      else image.imageOnlyDefinition = { start: target.position.start.offset, end: target.position.end.offset };
    }
    // Only a definition used by an actual image authorizes its destination. A
    // link sharing that definition follows the same single edit automatically.
    add(image, target[destination]);
  }
  // Check decoded definitions too: Markdown character references may spell a URL
  // differently in the source. Only a definition used by an image qualifies.
  for (const node of definitions.values()) {
    if (node.url.startsWith(ARTICLE_IMAGE_PREFIX) && !destinations.has(node[destination].start)) misplacedLink = true;
  }
  return { images, byKey, targets: [...destinations.values()], literals, misplacedLink };
}

export function parseMarkdownImages(content) {
  if (!content.includes("]") && !content.includes(ARTICLE_IMAGE_PREFIX) && !/<img\b/i.test(content)) {
    return { images: [], byKey: new Map(), targets: [], literals: [], misplacedLink: false };
  }
  return collectMarkdownImages(parser.parse(content), content);
}

export function hasMisplacedImageTarget(content, { targets, literals, misplacedLink }) {
  if (misplacedLink) return true;
  let at = content.indexOf(ARTICLE_IMAGE_PREFIX);
  if (at === -1) return false;
  const allowed = [...targets, ...literals].sort((a, b) => a.start - b.start);
  let index = 0;
  while (at !== -1) {
    while (index < allowed.length && allowed[index].end <= at) index++;
    if (index === allowed.length || allowed[index].start > at) return true;
    at = content.indexOf(ARTICLE_IMAGE_PREFIX, at + ARTICLE_IMAGE_PREFIX.length);
  }
  return false;
}

export function applyMarkdownEdits(content, edits) {
  const parts = [];
  let offset = 0;
  for (const edit of [...edits].sort((a, b) => a.start - b.start)) {
    parts.push(content.slice(offset, edit.start), edit.text);
    offset = edit.end;
  }
  return parts.length ? parts.join("") + content.slice(offset) : content;
}

export function replaceArticleImageUrls(content, targets, urls) {
  // Editing may have continued during upload. Only completed uploads get a URL.
  return applyMarkdownEdits(content, targets.flatMap(target => {
    const url = urls.get(target.key);
    return url === undefined ? [] : [{ ...target, text: url }];
  }));
}
