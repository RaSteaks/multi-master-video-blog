/**
 * Reading-time estimate for an article's Markdown. Articles are mostly Chinese with
 * some English and code: about 400 CJK characters or 200 English words a minute.
 * Code is read as words, so it counts at the slower English rate.
 */
export const CJK_PER_MINUTE = 400;
export const WORDS_PER_MINUTE = 200;

const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu;
const WORD = /[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu;

// Fenced blocks and inline code spans, set aside so comparisons such as `a < b` keep their words.
const CODE = /^(`{3,}|~{3,})[^\n]*\n[\s\S]*?^\1[ \t]*$|`[^`\n]+`/gm;

/** The Markdown a reader actually reads: no URLs, image sources, HTML tags or 3DGS embed configs. */
export function readableText(markdown: string) {
  const code: string[] = [];
  const prose = markdown
    .replace(/^(`{3,}|~{3,})[ \t]*3dgs\b[^\n]*\n[\s\S]*?^\1[ \t]*$/gim, " ")
    .replace(CODE, block => { code.push(block); return " "; })
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/<!--[\s\S]*?-->|<\/?[A-Za-z][^>]*>/g, " ");
  return `${prose} ${code.join(" ")}`.replace(/https?:\/\/\S+/g, " ");
}

/** Whole minutes, rounded up, never less than one. */
export function readingMinutes(markdown: string | null | undefined) {
  const text = readableText(markdown ?? "");
  return Math.max(1, Math.ceil(readingUnits(text) / CJK_PER_MINUTE));
}

/** Shared weights for visible prose and section boundaries, before minute rounding. */
export function readingUnits(text: string) {
  const cjk = text.match(CJK)?.length ?? 0;
  const words = text.replace(CJK, " ").match(WORD)?.length ?? 0;
  // Count in CJK-character units (one word = two characters) so the round-up stays exact.
  return cjk + words * (CJK_PER_MINUTE / WORDS_PER_MINUTE);
}
