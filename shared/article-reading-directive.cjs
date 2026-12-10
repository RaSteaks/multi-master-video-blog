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
  return source.replace(marker, "").trim().length > 0;
}

module.exports = { articleAsIs, setArticleAsIs, hasArticleBody };
