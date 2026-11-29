/**
 * Splits a display title after Chinese clause punctuation (and an em-dash pair), so each
 * phrase can be set as one unbreakable unit. CJK text may otherwise break between any two
 * characters, which strands a word like "从" at the end of a line: "多母版交付：从 / 调色台…".
 * A phrase longer than the line still wraps inside itself.
 */
export function titlePhrases(title: string) {
  return title.split(/(?<=[：，、；！？]|——)/u).filter(Boolean);
}
