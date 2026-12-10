/**
 * Markdown dialects authors bring from other editors (GitHub, Obsidian, Typora, Word
 * exports), read so their structure survives instead of showing as literal markers.
 * Every transform keeps the author's text and order; only markers and line-wrapping
 * whitespace are consumed.
 */
import type { BlockContent, Blockquote, Paragraph, Parent, PhrasingContent, Root, RootContent, Text } from "mdast";
import { SKIP, visit } from "unist-util-visit";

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
// `[[Page]]`, `[[Page#Heading]]`, `[[Page|Alias]]`; an embed `![[…]]` is left for the importer.
const WIKI_LINK = /(!?)\[\[([^[\]|\n]+?)(?:\|([^[\]\n]+?))?\]\]/g;

function splitText(node: Text, pattern: RegExp, make: (match: RegExpExecArray) => PhrasingContent) {
  const parts: PhrasingContent[] = [];
  let last = 0;
  pattern.lastIndex = 0;
  for (let match = pattern.exec(node.value); match; match = pattern.exec(node.value)) {
    if (match.index > last) parts.push({ type: "text", value: node.value.slice(last, match.index) });
    parts.push(make(match));
    last = match.index + match[0].length;
  }
  if (!parts.length) return null;
  if (last < node.value.length) parts.push({ type: "text", value: node.value.slice(last) });
  return parts;
}

/**
 * `==text==` becomes <mark>. Wiki links become their visible text: the alias, else the
 * page name with any `#heading` shown after a separator. Only plain text is touched, so
 * code, math and link targets keep their characters.
 */
export function remarkInlineMarks() {
  return (tree: Root) => {
    visit(tree, "text", (node: Text, index, parent: Parent | undefined) => {
      if (!parent || index === undefined) return;
      const withLinks = splitText(node, WIKI_LINK, match => ({
        type: "text",
        value: match[1] ? match[0] : (match[3] ?? match[2].replace(/#\^?/, " › ")).trim(),
      }));
      const pieces = withLinks ?? [node];
      const result: PhrasingContent[] = [];
      for (const piece of pieces) {
        const marked = piece.type === "text"
          ? splitText(piece, HIGHLIGHT, match => ({
            type: "highlight",
            children: [{ type: "text", value: match[1] }],
            data: { hName: "mark" },
          } as unknown as PhrasingContent))
          : null;
        result.push(...(marked ?? [piece]));
      }
      if (result.length === 1 && result[0] === node) return;
      const merged = mergeText(result);
      parent.children.splice(index, 1, ...(merged as RootContent[]));
      return [SKIP, index + merged.length];
    });
  };
}

function mergeText(nodes: PhrasingContent[]) {
  const merged: PhrasingContent[] = [];
  for (const node of nodes) {
    const previous = merged[merged.length - 1];
    if (node.type === "text" && previous?.type === "text") previous.value += node.value;
    else merged.push(node);
  }
  return merged;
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
    visit(tree, "text", (node: Text, index, parent: Parent | undefined) => {
      if (!node.value.includes("\n")) return;
      let value = node.value.replace(/(.)[ \t]*\n[ \t]*(?=(.))/gu, (whole, left: string, right: string) =>
        cjkJoins(left, right) ? left : whole);
      if (parent && index !== undefined) {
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
      }
      node.value = value;
    });
  };
}
