import { parseFragment } from "parse5";

/** The reader drops these elements with their contents. The importer must not
 * attach images from the same discarded subtrees. */
export const REMOVED_HTML_TAGS = [
  "script", "style", "iframe", "frame", "frameset", "object", "embed", "applet",
  "noscript", "template", "link", "meta", "base", "form", "input", "button",
  "select", "textarea", "svg", "math", "canvas", "dialog", "portal",
];
const skipImages = new Set([...REMOVED_HTML_TAGS, "code", "pre"]);

/** Recover the original attribute spans for edits. Markdown strips quote/list
 * prefixes on continuation lines, so line offsets need separate corrections. */
export function collectHtmlImages(node, source, images) {
  if (!/<img\b/i.test(node.value)) return;
  const start = node.position.start.offset;
  const raw = source.slice(start, node.position.end.offset);
  const lineEnds = text => Array.from(text.matchAll(/\r\n?|\n|$/g), match => match.index);
  let shifts;
  if (raw !== node.value) {
    const original = lineEnds(raw);
    shifts = lineEnds(node.value).map((end, i) => original[i] - end);
  }
  const at = (offset, line) => start + offset + (shifts?.[line - 1] ?? 0);
  const range = loc => ({ start: at(loc.startOffset, loc.startLine), end: at(loc.endOffset, loc.endLine) });
  function collect(el) {
    if (skipImages.has(el.tagName)) return;
    if (el.tagName === "img") {
      const location = el.sourceCodeLocation;
      const src = location?.attrs?.src;
      if (!src) return;
      const attrs = Object.fromEntries(el.attrs.map(attr => [attr.name, attr.value]));
      if (!attrs.src) return;
      const prefix = /^[^=]+=[\t\n\f\r ]*(["']?)/.exec(node.value.slice(src.startOffset, src.endOffset));
      if (!prefix) return;
      const valueStart = src.startOffset + prefix[0].length;
      const valueLine = src.startLine + (prefix[0].match(/\r\n?|\n/g)?.length ?? 0);
      const tag = range(location.startTag);
      const srcRange = { start: at(valueStart, valueLine), end: at(src.endOffset - prefix[1].length, src.endLine) };
      // rehype-raw addresses the parsed fragment before quote/list prefixes
      // are restored. Use that offset for matching, and source offsets for edits.
      images.set(start + location.startOffset, { ...tag, url: attrs.src, alt: attrs.alt ?? "", title: attrs.title,
        html: { src: srcRange, unquotedSrc: !prefix[1], alt: location.attrs.alt && range(location.attrs.alt) } });
      return;
    }
    el.childNodes?.forEach(collect);
  }
  collect(parseFragment(node.value, { sourceCodeLocationInfo: true, scriptingEnabled: false }));
}
