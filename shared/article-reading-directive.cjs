// Only a directive at the very start is metadata. Keep later comments and fenced examples as authored.
const marker = /^(?:\uFEFF)?<!--\s*reading: as-is\s*-->[^\S\r\n]*(?:\r?\n|$)/;

function articleAsIs(source) {
  return marker.test(source);
}

function setArticleAsIs(source, enabled) {
  if (enabled === articleAsIs(source)) return source;
  return enabled ? "<!-- reading: as-is -->\n" + source : source.replace(marker, "");
}

function hasArticleBody(source) {
  // Four leading spaces introduce a code example. Fences also count as content
  // even when the only line inside them demonstrates a reading directive.
  return source.replace(/^\uFEFF/, "").replace(marker, "").replace(/^ {0,3}<!--[ \t]*(?:keep|reading: as-is)[ \t]*-->[ \t]*\r?$/gm, "").trim().length > 0;
}

module.exports = { articleAsIs, setArticleAsIs, hasArticleBody };
