/**
 * Raw HTML inside articles: parsed so its structure survives (details, kbd, figure,
 * video…), then reduced to an allow-list before anything reaches the page.
 *
 * Order in the rehype chain: rehypeRawWhenPresent → rehypeMarkRemovedHtml →
 * rehypeSanitize(articleSanitizeSchema) → rehypeRepairFragments → rehypeKatex.
 * KaTeX runs last so its trusted output is not filtered.
 */
import type { Element, ElementContent, Parent, Root } from "hast";
import rehypeRaw from "rehype-raw";
import { defaultSchema, type Options as SanitizeSchema } from "rehype-sanitize";
import { SKIP, visit } from "unist-util-visit";
import type { VFile } from "vfile";

/** Elements dropped with their content. A placeholder marks the spot for the author. */
export const REMOVED_HTML_TAGS = [
  "script", "style", "iframe", "frame", "frameset", "object", "embed", "applet",
  "noscript", "template", "link", "meta", "base", "form", "input", "button",
  "select", "textarea", "svg", "math", "canvas", "dialog", "portal",
] as const;

const removed = new Set<string>(REMOVED_HTML_TAGS);
// A checkbox is how GFM renders task lists; keep it.
const isTaskCheckbox = (node: Element) => node.tagName === "input" && node.properties.type === "checkbox";

const defaultAttributes = defaultSchema.attributes ?? {};
const mediaAttributes = ["src", "poster", "controls", "loop", "muted", "playsInline", "preload", "width", "height"];

export const articleSanitizeSchema: SanitizeSchema = {
  ...defaultSchema,
  tagNames: [
    ...(defaultSchema.tagNames ?? []),
    "mark", "figure", "figcaption", "abbr", "cite", "small", "u", "time", "data",
    "dfn", "bdi", "bdo", "wbr", "caption", "colgroup", "col", "video", "audio", "track",
    "center",
  ],
  // Removed elements become placeholders first, so stripping here is a second guard.
  strip: [...REMOVED_HTML_TAGS],
  attributes: {
    ...defaultAttributes,
    code: [["className", /^language-./, "math-inline", "math-display"]],
    div: [...(defaultAttributes.div ?? []), ["className", /^callout(?:-[a-z]+)?$/]],
    details: [...(defaultAttributes.details ?? []), ["className", /^callout(?:-[a-z]+)?$/]],
    p: [...(defaultAttributes.p ?? []), ["className", "callout-title"]],
    summary: [...(defaultAttributes.summary ?? []), ["className", "callout-title"]],
    span: [...(defaultAttributes.span ?? []), "dataRemovedHtml"],
    video: mediaAttributes,
    audio: ["src", "controls", "loop", "muted", "preload"],
    source: [...(defaultAttributes.source ?? []), "src", "type"],
    track: ["kind", "src", "srcLang", "label", "default"],
    time: ["dateTime"],
    data: ["value"],
    col: ["span", "width"],
    colgroup: ["span", "width"],
  },
  protocols: {
    ...defaultSchema.protocols,
    // The editor preview resolves draft images through this scheme before upload.
    href: [...(defaultSchema.protocols?.href ?? []), "article-image"],
    src: [...(defaultSchema.protocols?.src ?? []), "article-image"],
    poster: ["http", "https", "article-image"],
  },
};

function hasRaw(tree: Root) {
  let found = false;
  visit(tree, "raw", () => {
    found = true;
    return false;
  });
  return found;
}

/** rehype-raw re-parses the whole tree; skip that work for articles without HTML. */
export function rehypeRawWhenPresent() {
  const transform = rehypeRaw();
  return (tree: Root, file: VFile) => (hasRaw(tree) ? transform(tree, file) : tree);
}

export type RemovedHtml = { tag: string; offset?: number };

/**
 * Swap each disallowed element for an empty `<span data-removed-html="tag">`: readers see
 * nothing, the author preview shows what was dropped. The list is also recorded on
 * `file.data.removedHtml`.
 */
export function rehypeMarkRemovedHtml() {
  return (tree: Root, file: VFile) => {
    const list: RemovedHtml[] = [];
    visit(tree, "element", (node: Element, index, parent: Parent | undefined) => {
      if (!parent || index === undefined || !removed.has(node.tagName) || isTaskCheckbox(node)) return;
      list.push({ tag: node.tagName, offset: node.position?.start.offset });
      const placeholder: ElementContent = {
        type: "element",
        tagName: "span",
        properties: { dataRemovedHtml: node.tagName },
        children: [],
        position: node.position,
      };
      parent.children.splice(index, 1, placeholder);
      return [SKIP, index + 1];
    });
    (file.data as { removedHtml?: RemovedHtml[] }).removedHtml = list;
  };
}

const CLOBBER_PREFIX = defaultSchema.clobberPrefix ?? "user-content-";

/**
 * The sanitizer prefixes every id and name (DOM clobbering guard). Markdown footnotes
 * already carry the prefix, so undo the doubled one; and point in-page `#fragment`
 * links from raw HTML at their prefixed targets, as GitHub does.
 */
export function rehypeRepairFragments() {
  return (tree: Root) => {
    const ids = new Set<string>();
    visit(tree, "element", (node: Element) => {
      for (const key of ["id", "name"] as const) {
        const value = node.properties[key];
        if (typeof value === "string" && value.startsWith(CLOBBER_PREFIX + CLOBBER_PREFIX)) {
          node.properties[key] = value.slice(CLOBBER_PREFIX.length);
        }
      }
      if (typeof node.properties.id === "string") ids.add(node.properties.id);
      if (typeof node.properties.name === "string") ids.add(node.properties.name);
    });
    visit(tree, "element", (node: Element) => {
      const href = node.properties.href;
      if (node.tagName !== "a" || typeof href !== "string" || !href.startsWith("#") || href.length < 2) return;
      let target = href.slice(1);
      try {
        target = decodeURIComponent(target);
      } catch {
        // A malformed escape cannot name a target; leave the link as written.
      }
      if (!ids.has(target) && ids.has(CLOBBER_PREFIX + target)) node.properties.href = `#${CLOBBER_PREFIX}${target}`;
    });
  };
}
