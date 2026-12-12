/**
 * Markdown dialects authors bring from other editors (GitHub, Obsidian, Typora, Word
 * exports), read so their structure survives instead of showing as literal markers.
 * Every transform keeps the author's text and order; only markers and line-wrapping
 * whitespace are consumed.
 */
import type { BlockContent, Blockquote, Paragraph, Parent, PhrasingContent, Root, RootContent, Text } from "mdast";
import { SKIP, visit, type VisitorResult } from "unist-util-visit";
import type { Processor } from "unified";

/* ---- Callouts: GitHub `> [!NOTE]` and Obsidian `> [!tip]- Title` ---- */

export type CalloutTone = "note" | "tip" | "important" | "warning" | "caution";

const CALLOUT_TYPES: Record<string, { tone: CalloutTone; label: string }> = {
  note: { tone: "note", label: "备注" },
  info: { tone: "note", label: "信息" },
  todo: { tone: "note", label: "待办" },
  abstract: { tone: "note", label: "摘要" },
  summary: { tone: "note", label: "摘要" },
  tldr: { tone: "note", label: "摘要" },
  quote: { tone: "note", label: "引述" },
  cite: { tone: "note", label: "引述" },
  example: { tone: "note", label: "示例" },
  tip: { tone: "tip", label: "提示" },
  hint: { tone: "tip", label: "提示" },
  success: { tone: "tip", label: "完成" },
  check: { tone: "tip", label: "完成" },
  done: { tone: "tip", label: "完成" },
  important: { tone: "important", label: "重要" },
  question: { tone: "important", label: "问题" },
  help: { tone: "important", label: "问题" },
  faq: { tone: "important", label: "问题" },
  warning: { tone: "warning", label: "警告" },
  attention: { tone: "warning", label: "注意" },
  caution: { tone: "caution", label: "小心" },
  danger: { tone: "caution", label: "危险" },
  error: { tone: "caution", label: "错误" },
  failure: { tone: "caution", label: "失败" },
  fail: { tone: "caution", label: "失败" },
  missing: { tone: "caution", label: "缺失" },
  bug: { tone: "caution", label: "缺陷" },
};

const CALLOUT_MARKER = /^\[!([A-Za-z][\w-]*)\]([+-]?)[ \t]*/;

/**
 * A blockquote whose first line is `[!type]` becomes a callout box. An optional title
 * follows on the same line; `+`/`-` (Obsidian) makes it foldable, open or closed.
 * Unknown types still become a neutral callout titled by the type, so nothing reads
 * as a stray `[!…]`.
 */
export function remarkCallouts() {
  return (tree: Root) => {
    visit(tree, "blockquote", (node: Blockquote) => {
      const first = node.children[0];
      if (first?.type !== "paragraph") return;
      const lead = first.children[0];
      if (lead?.type !== "text") return;
      const match = lead.value.match(CALLOUT_MARKER);
      if (!match) return;

      const type = match[1].toLowerCase();
      const known = CALLOUT_TYPES[type];
      const tone = known?.tone ?? "note";
      const fold = match[2];

      // The title runs to the end of the marker's line; the rest of the paragraph is body.
      const rest: PhrasingContent[] = [{ ...lead, value: lead.value.slice(match[0].length) }, ...first.children.slice(1)];
      const title: PhrasingContent[] = [];
      const body: PhrasingContent[] = [];
      let inTitle = true;
      for (const child of rest) {
        if (!inTitle) {
          body.push(child);
          continue;
        }
        if (child.type === "break") {
          inTitle = false;
          continue;
        }
        if (child.type === "text" && child.value.includes("\n")) {
          const cut = child.value.indexOf("\n");
          const head = child.value.slice(0, cut);
          const tail = child.value.slice(cut + 1);
          if (head) title.push({ ...child, value: head });
          if (tail) body.push({ ...child, value: tail });
          inTitle = false;
          continue;
        }
        title.push(child);
      }
      const titleText = title.filter(child => child.type !== "text" || child.value.trim());
      if (!titleText.length) title.splice(0, title.length, { type: "text", value: known?.label ?? match[1] });

      const titleNode: Paragraph = {
        type: "paragraph",
        children: title,
        data: { hName: fold ? "summary" : "p", hProperties: { className: ["callout-title"] } },
      };
      const children: BlockContent[] = [titleNode as BlockContent];
      if (body.length) children.push({ ...first, children: body });
      children.push(...(node.children.slice(1) as BlockContent[]));

      node.children = children as Blockquote["children"];
      node.data = {
        ...node.data,
        hName: fold ? "details" : "div",
        hProperties: {
          className: ["callout", `callout-${tone}`],
          ...(fold === "+" ? { open: true } : {}),
        },
      };
    });
  };
}

/* ---- Inline marks: `==highlight==` and Obsidian `[[wiki links]]` ---- */

const HIGHLIGHT = /==([^\s=](?:[^=\n]*?[^\s=])?)==/g;
const delimiters = new Set(["[", "]", "=", "!", "|", "#", "^"]);
// `[[Page]]`, `[[Page#Heading]]`, `[[Page|Alias]]`; an embed `![[…]]` is left for the importer.
const WIKI_LINK = /(!?)\[\[([^[\]|\n]+?)(?:\|([^[\]\n]+?))?\]\]/g;

/** Native code and math are literal nodes. Inline HTML code, however, arrives
 * as a stream of sibling tags around text that still has Markdown node types. */
function visitProseText(tree: Root, inspect: (node: Text, index: number, parent: Parent) => VisitorResult) {
  let codeDepth = 0;
  visit(tree, (node, index, parent) => {
    if (node.type === "html") {
      const tag = /^<(\/?)(?:code|pre)(?=[\s>])(?:[^<>"']|"[^"]*"|'[^']*')*>$/i.exec(node.value);
      if (tag) codeDepth = tag[1] ? Math.max(0, codeDepth - 1) : codeDepth + 1;
    }
    if (!codeDepth && node.type === "text" && parent && index !== undefined) return inspect(node, index, parent);
  });
}

/** Match against Markdown syntax but copy the author's actual decoded characters. */
function inlineMarks(value: string, syntax: string) {
  const parts: PhrasingContent[] = [];
  function plain(text: string) {
    if (!text) return;
    const last = parts.at(-1);
    if (last?.type === "text" && !last.data) last.value += text;
    else parts.push({ type: "text", value: text });
  }
  function highlights(text: string, mask: string) {
    let offset = 0;
    for (const match of mask.matchAll(HIGHLIGHT)) {
      plain(text.slice(offset, match.index));
      offset = match.index + match[0].length;
      parts.push({ type: "text", value: text.slice(match.index + 2, offset - 2), data: { hName: "mark" } });
    }
    plain(text.slice(offset));
  }
  let offset = 0;
  for (const match of syntax.matchAll(WIKI_LINK)) {
    highlights(value.slice(offset, match.index), syntax.slice(offset, match.index));
    offset = match.index + match[0].length;
    if (match[1]) { plain(value.slice(match.index, offset)); continue; }
    const label = match[3] ?? match[2];
    const text = value.slice(offset - 2 - label.length, offset - 2);
    const section = match[3] === undefined && /#\^?/.exec(label);
    if (section) {
      highlights(text.slice(0, section.index).trimStart(), label.slice(0, section.index).trimStart());
      plain(" › ");
      highlights(text.slice(section.index + section[0].length).trimEnd(), label.slice(section.index + section[0].length).trimEnd());
    } else highlights(text.trim(), label.trim());
  }
  highlights(value.slice(offset), syntax.slice(offset));
  return parts;
}

/** CommonMark decodes escapes and entities before the text transform. Record
 * their offsets in the decoded text while the parser still knows their origin. */
export function remarkInlineMarks(this: Processor) {
  const literals = new WeakMap<Text, number[]>();
  function remember(node: Text, offset: number) {
    const positions = literals.get(node);
    if (positions) positions.push(offset);
    else literals.set(node, [offset]);
  }
  const extensions = this.data().fromMarkdownExtensions ??= [];
  extensions.push({
    enter: { characterEscapeValue(token) {
      const node = this.stack.at(-1);
      if (node?.type === "text" && delimiters.has(this.sliceSerialize(token))) remember(node, node.value.length);
    } },
    exit: { characterReferenceMarker(token) {
      const node = this.stack.at(-1);
      if (node?.type === "text" && this.sliceSerialize(token) === ";" && delimiters.has(node.value.slice(-1))) remember(node, node.value.length - 1);
    } },
  });
  return (tree: Root) => {
    visitProseText(tree, (node, index, parent) => {
      if (!/\[\[|==/.test(node.value)) return;
      const protectedOffsets = literals.get(node);
      let syntax = node.value;
      if (protectedOffsets) {
        const chars = syntax.split("");
        for (const offset of protectedOffsets) chars[offset] = "\0";
        syntax = chars.join("");
      }
      const parts = inlineMarks(node.value, syntax);
      if (parts.length === 1 && parts[0].type === "text" && !parts[0].data && parts[0].value === node.value) return;
      parent.children.splice(index, 1, ...parts);
      return [SKIP, index + parts.length];
    });
  };
}

/* ---- Soft line breaks inside CJK text ---- */

// Scripts written without spaces between words. Hangul is excluded: Korean separates words.
const CJK_STRICT = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Bopomofo}　-〿＀-￯]/u;
// Punctuation shared with Latin text; it joins only when the other side is strictly CJK.
const CJK_SHARED = /[‘-‟…—·]/u;

function cjkJoins(left: string | undefined, right: string | undefined) {
  if (!left || !right) return false;
  const leftStrict = CJK_STRICT.test(left);
  const rightStrict = CJK_STRICT.test(right);
  if (leftStrict && rightStrict) return true;
  return (leftStrict && CJK_SHARED.test(right)) || (rightStrict && CJK_SHARED.test(left));
}

function edgeChar(node: RootContent | undefined, end: "first" | "last"): string | undefined {
  if (!node) return undefined;
  if ("value" in node && typeof node.value === "string") {
    return end === "first" ? node.value[0] : node.value[node.value.length - 1];
  }
  if ("children" in node) {
    const children = node.children as RootContent[];
    return edgeChar(end === "first" ? children[0] : children[children.length - 1], end);
  }
  return undefined;
}

/**
 * A manuscript hard-wrapped inside a Chinese or Japanese paragraph (Typora, Word, plain
 * text editors) would show a stray space at every wrap, because browsers turn the line
 * break into a space. Join those wraps when both neighbours are CJK; a wrap beside Latin
 * text stays a space. Explicit hard breaks are separate nodes and are kept.
 */
export function remarkCjkSoftBreaks() {
  return (tree: Root) => {
    visitProseText(tree, (node, index, parent) => {
      if (!node.value.includes("\n")) return;
      // Multipart submission uses CRLF. Normalize only parsed prose so source
      // offsets still address the saved document and code stays literal.
      node.value = node.value.replaceAll("\r\n", "\n");
      let value = node.value.replace(/(.)[ \t]*\n[ \t]*(?=(.))/gu, (whole, left: string, right: string) =>
        cjkJoins(left, right) ? left : whole);
      const siblings = parent.children as RootContent[];
      // A wrap alone between two inline nodes, e.g. `**甲**\n**乙**`.
      if (/^[ \t]*\n[ \t]*$/.test(value)) {
        if (cjkJoins(edgeChar(siblings[index - 1], "last"), edgeChar(siblings[index + 1], "first"))) node.value = "";
        return;
      }
      const lead = value.match(/^[ \t]*\n[ \t]*/);
      if (lead && cjkJoins(edgeChar(siblings[index - 1], "last"), value[lead[0].length])) {
        value = value.slice(lead[0].length);
      }
      const trail = value.match(/[ \t]*\n[ \t]*$/);
      if (trail && value.length > trail[0].length
        && cjkJoins(value[value.length - trail[0].length - 1], edgeChar(siblings[index + 1], "first"))) {
        value = value.slice(0, value.length - trail[0].length);
      }
      node.value = value;
    });
  };
}
