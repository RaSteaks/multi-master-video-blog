import type { Element, ElementContent, Root } from "hast";
import type { AssetDimensions } from "./directus";
import { ARTICLE_IMAGE_PREFIX } from "../../../../shared/article-image-target.cjs";

export function articleImageKey(src: unknown) {
  if (typeof src !== "string") return;
  if (src.startsWith(ARTICLE_IMAGE_PREFIX)) return src;
  return /^\/api\/assets\/([a-zA-Z0-9-]+)$/.exec(src)?.[1];
}

export function articleImageSize(src: unknown, width: unknown, height: unknown, dimensions?: ReadonlyMap<string, AssetDimensions>) {
  const id = articleImageKey(src);
  const intrinsic = id ? dimensions?.get(id) : undefined;
  const w = Number(width);
  const h = Number(height);
  if ((width != null && (!Number.isFinite(w) || w <= 0)) || (height != null && (!Number.isFinite(h) || h <= 0))) return;
  if (w > 0 && h > 0) return { width: w, height: h };
  if (!intrinsic) return;
  // Keep a single author-specified dimension and recover the other from the asset.
  if (w > 0) return { width: w, height: Math.round(w * intrinsic.height / intrinsic.width) };
  if (h > 0) return { width: Math.round(h * intrinsic.width / intrinsic.height), height: h };
  return intrinsic;
}

/** Only an uninterrupted run that can form one balanced row is eligible.
 * Unknown dimensions and panoramas stay in normal flow, including before load. */
export function imageRowTracks(ratios: number[]) {
  if (ratios.length < 2 || ratios.length > 4 || ratios.some(ratio => !Number.isFinite(ratio) || ratio < 0.5 || ratio > 2.5)) return;
  const sum = ratios.reduce((total, ratio) => total + ratio, 0);
  if (ratios.some(ratio => ratio / sum < 0.14)) return;
  return ratios.map(ratio => `minmax(0, ${ratio.toFixed(4)}fr)`).join(" ");
}

export function onlyImage(node: Element): Element | undefined {
  if (node.tagName === "img") return node;
  if (!["p", "figure", "a"].includes(node.tagName)) return;
  const content = node.children.filter(child => child.type === "text" ? child.value.trim() :
    child.type === "element" && !(node.tagName === "figure" && child.tagName === "figcaption"));
  if (content.length === 1 && content[0].type === "element") return onlyImage(content[0]);
}

export function annotateArticleWidths(parent: Root | Element, dimensions?: ReadonlyMap<string, AssetDimensions>) {
  let run: { index: number; ratio: number; height: number }[] = [];
  // Collect before wrapping so original indices (including whitespace) stay valid.
  const groups: { start: number; end: number; tracks: string; maxWidth: string }[] = [];
  function finish() {
    if (!run.length) return;
    const tracks = imageRowTracks(run.map(item => item.ratio));
    if (tracks) {
      // At equal height the smallest image sets the row's natural size. In
      // particular, consecutive icons must never expand to fill a desktop card.
      const height = Math.min(...run.map(item => item.height));
      const width = height * run.reduce((sum, item) => sum + item.ratio, 0);
      groups.push({ start: run[0].index, end: run[run.length - 1].index, tracks,
        maxWidth: `calc(${width}px + ${run.length - 1}rem)` });
    }
    run = [];
  }
  for (const [index, node] of parent.children.entries()) {
    if (node.type === "text" && !node.value.trim()) continue;
    const img = node.type === "element" && onlyImage(node);
    if (img) {
      const size = articleImageSize(img.properties.src, img.properties.width, img.properties.height, dimensions);
      run.push({ index, ratio: size ? size.width / size.height : 0, height: size?.height ?? 0 });
    } else finish();
    if (node.type !== "element") continue;
    const children = node.children.filter(child => child.type === "element");
    const math = (el: Element) => Array.isArray(el.properties.className) &&
      el.properties.className.some(name => name === "katex-display" || name === "math-display");
    if (node.properties.dataPairLayout === "blocks" || children.some(child => child.properties.dataPairLayout === "heading")
      || (["ul", "ol"].includes(node.tagName) && children.some(child => child.properties.dataPairedItem))) {
      node.properties.dataWidth = "wide";
    } else if (img || ["pre", "table", "figure", "video"].includes(node.tagName) || math(node)
      || (children.length === 1 && (math(children[0]) || children[0].tagName === "video"))) {
      node.properties.dataWidth = "wide";
    } else if (["section", "div", "article", "center"].includes(node.tagName) &&
      !node.properties.className && node.properties.dataFootnotes === undefined &&
      children.some(child => /^(p|div|section|article|table|figure|pre|ul|ol|blockquote|h[1-6])$/.test(child.tagName)) &&
      node.children.every(child => child.type !== "text" || !child.value.trim())) {
      annotateArticleWidths(node, dimensions);
    } else node.properties.dataWidth = "text";
  }
  finish();
  for (const group of groups.reverse()) {
    const children = parent.children.slice(group.start, group.end + 1) as ElementContent[];
    parent.children.splice(group.start, children.length, { type: "element", tagName: "div",
      properties: { dataImageRow: true, dataWidth: "wide", style: `--image-tracks: ${group.tracks}; --image-row-limit: ${group.maxWidth}` }, children });
  }
}
