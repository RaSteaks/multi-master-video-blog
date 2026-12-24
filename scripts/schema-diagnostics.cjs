// Shared by the standalone CLI and Manager. A running Manager may still
// need to sanitize stderr from an older version of the schema script.
function redactSchemaOutput(output, env, commits = []) {
  let text = String(output || "");
  for (const [key, value] of Object.entries(env)) {
    if (value && /PASSWORD|SECRET|TOKEN|ADMIN_EMAIL|(?:^|_)KEY$|DATABASE_URL|DB_CONNECTION_STRING/i.test(key)) {
      text = text.replaceAll(value, "[redacted]");
    }
  }
  // A proxy can wrap serialized JSON in a second error message. Normalize
  // escaped delimiters before matching keys, even for short opaque values.
  text = text.replace(/\\+(["'/])/g, "$1")
    .replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^/\s?#]*@/gi, "$1[redacted]@")
    .replace(/\bBearer\s+[^\s"',}]+|eyJ[\w-]+\.[\w-]+\.[\w-]+/gi, "[redacted]")
    .replace(/((?:token|password|secret|authorization|api[_-]?key)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,}]+)/gi, "$1[redacted]");
  // Protect only entire IDs from the reviewed plan, never arbitrary hex
  // strings or an ID embedded in a longer credential.
  const ids = commits.filter(Boolean);
  text = text.replace(/[\w-]{40,}/g, word => {
    const index = ids.indexOf(word);
    return index < 0 ? "[redacted]" : "\0commit:" + index + "\0";
  });
  return text.replace(/\0commit:(\d+)\0/g, (_, index) => ids[index] || "[redacted]");
}

function checkSchemaUrl(value) {
  if (!value) return;
  let url;
  try { url = new URL(value); }
  catch { throw new Error("Invalid CMS URL. Check DIRECTUS_URL."); }
  if (url.username || url.password) throw new Error("Remove embedded credentials from the CMS URL before upgrading the schema.");
}

module.exports = { checkSchemaUrl, redactSchemaOutput };
