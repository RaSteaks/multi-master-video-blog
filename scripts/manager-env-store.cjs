const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { parseEnv } = require("node:util");
const { maxBytes } = require("./manager-config.cjs");

const invalid = message => Object.assign(new Error(message), { statusCode: 400 });
const conflict = message => Object.assign(new Error(message), { statusCode: 409 });
const digest = content => crypto.createHash("sha256").update(content).digest("hex");
const keyPattern = /^[A-Za-z_][A-Za-z0-9_]*$/;
const versionPattern = /^\d{13}-[a-f0-9]{16}$/;
const historyLimit = 30;

// Keep each line's own terminator and original spelling. Never expose an
// unparsed line: it might be a continuation of a credential or a private key.
function parseEnvFile(content, systemd = false, file = "") {
  if (Buffer.byteLength(content) > maxBytes) throw invalid("环境文件不能超过 1 MiB。");
  if (!content.isWellFormed() || /\r(?!\n)|\0|\uFFFD/.test(content) || (systemd && content.includes("\uFEFF"))) {
    throw invalid("仅支持 UTF-8 单行环境变量。");
  }
  // Manager's legacy loader treats # as data and does not strip "export".
  // Keep that interpretation for existing authentication credentials.
  const manager = file === "manager";
  const next = !systemd && file === "web";
  const values = new Map();
  const duplicates = new Set();
  const inlineNotes = new Set();
  const lines = content.split(/(?<=\n)/).map((raw, index) => {
    const eol = raw.match(/\r?\n$/)?.[0] || "";
    const text = raw.slice(0, raw.length - eol.length);
    const syntax = () => invalid("第 " + (index + 1) + " 行格式不受支持，请检查引号、续行或变量名。");
    if (!text.trim() || /^\s*#/.test(text) || (systemd && /^\s*;/.test(text))) {
      // systemd before v254 (Ubuntu 22.04, Debian 12, EL9) continues a comment
      // ending in a backslash onto the next line, silently hiding that setting.
      if (systemd && text.endsWith("\\")) throw syntax();
      return { raw, eol };
    }
    const match = text.match(/^([ \t]*(export[ \t]+)?([A-Za-z_][A-Za-z0-9_]*)[ \t]*=[ \t]*)(.*)$/);
    if (!match || ((systemd || manager) && match[2])) throw syntax();
    const key = match[3];
    const rest = match[4];
    let quote = "", value, suffix;
    if (/^['"]/.test(rest)) {
      quote = rest[0];
      // Node's .env parser doesn't understand escaped quotes. systemd does,
      // and treats a # after an assignment as part of the value.
      const quoted = systemd && quote === '"' ? rest.match(/^"((?:[^"\\]|\\.)*)"(.*)$/)
        : rest.match(/^'([^']*)'(.*)$/) || rest.match(/^"([^"]*)"(.*)$/);
      if (!quoted || !(systemd || manager ? /^[ \t]*$/ : /^[ \t]*(?:#.*)?$/).test(quoted[2])) throw syntax();
      suffix = quoted[2];
      value = quoted[1];
      if (next && quote === '"' && /\\[nr]/.test(value)) throw syntax();
      if (systemd && quote === '"') value = value.replace(/\\(["\\$`])/g, "$1");
    } else {
      // Both Node and dotenv allow multi-line backtick strings. Never
      // interpret a second line from one as a separate public setting.
      if (!systemd && rest.startsWith("\x60")) throw syntax();
      const end = systemd || manager ? -1 : rest.indexOf("#");
      value = (end < 0 ? rest : rest.slice(0, end)).replace(/[ \t]+$/, "");
      // Some loaders include apparent inline notes in the actual value.
      // Conceal the entire assignment without changing its stored bytes.
      if (value.includes("#")) inlineNotes.add(key);
      suffix = rest.slice(value.length);
      if (systemd && value.endsWith("\\")) throw syntax();
      if (systemd) value = value.replace(/\\(.)/g, "$1");
    }
    if (next) value = value.replace(/\\\$/g, "$");
    if (values.has(key)) duplicates.add(key);
    values.set(key, value);
    return { raw, key, prefix: match[1], value, quote, suffix, eol };
  });
  // Native release builds and API storage imports read some of the same
  // assignments via Node. Don't approve a value interpreted two ways.
  if (!manager && !next && !duplicates.size && (!systemd || file)) {
    const node = parseEnv(content);
    for (const [key, value] of values) {
      const shared = file === "web" || file === "resources" || (file === "cms" && key.startsWith("STORAGE_"));
      if ((!systemd || shared) && node[key] !== value) throw invalid("Node 与配置文件解析结果不一致，请检查引号、空格或续行。");
    }
  }
  return { content, lines, values, duplicates: [...duplicates], inlineNotes, systemd, next };
}

function formatEnvValue(value, quote, parsed) {
  if (typeof value !== "string" || !value.isWellFormed() || /[\r\n\0]/.test(value)) throw invalid("环境变量必须是单行字符串。");
  // Next expands even single-quoted $NAME references. Input is literal text.
  if (parsed.next) value = value.replace(/\$/g, "\\$");
  if (!quote && /^[A-Za-z0-9_./:-]*$/.test(value)) return value;
  if ((quote === "'" || (parsed.systemd && /["\\]/.test(value))) && !value.includes("'")) return "'" + value + "'";
  if (parsed.systemd) return '"' + value.replace(/["\\]/g, "\\$&") + '"';
  if (!/["]|\\[nr]/.test(value)) return '"' + value + '"';
  if (!value.includes("'")) return "'" + value + "'";
  throw invalid("此值无法用单行 .env 引号安全表示。");
}

function rewriteEnv(parsed, changes) {
  if (parsed.duplicates.length) throw invalid("重复变量，请先消除冲突：" + parsed.duplicates.join(", "));
  const pending = new Map(Object.entries(changes));
  const eol = parsed.content.match(/\r?\n/)?.[0] || "\n";
  let output = parsed.lines.map(line => {
    if (!pending.has(line.key)) return line.raw;
    const value = pending.get(line.key);
    pending.delete(line.key);
    if (value === null) return "";
    if (value === line.value) return line.raw;
    // Node can consume the following line after a space-only assignment.
    const quote = !value && /[ \t]$/.test(line.prefix + line.suffix) ? "'" : line.quote;
    return line.prefix + formatEnvValue(value, quote, parsed) + line.suffix + line.eol;
  }).join("");
  for (const [key, value] of pending) {
    if (!keyPattern.test(key)) throw invalid("无效变量名。");
    if (value === null) continue;
    if (output && !output.endsWith("\n")) output += eol;
    output += key + "=" + formatEnvValue(value, "", parsed) + eol;
  }
  return output;
}

function diffEnv(before, after, isSecret) {
  const diff = [];
  for (const key of new Set([...before.keys(), ...after.keys()])) {
    const from = before.get(key), to = after.get(key);
    if (from === to) continue;
    let kind = "changed";
    if (from === undefined) kind = "added";
    if (to === undefined) kind = "removed";
    if (isSecret(key, from, to)) diff.push({ key, kind, masked: "••• (changed)" });
    else diff.push({ key, kind, from, to });
  }
  return diff;
}

// Shared with the publishing-token and Windows Web mode controls. Stage a
// private file in the destination directory before preserving owner/group.
function atomicWrite(file, content, stat) {
  const temporary = file + "." + crypto.randomUUID();
  try {
    fs.writeFileSync(temporary, content, { flag: "wx", mode: 0o600 });
    if (stat && process.platform !== "win32") {
      fs.chownSync(temporary, stat.uid, stat.gid);
      fs.chmodSync(temporary, stat.mode & 0o640);
    }
    fs.renameSync(temporary, file);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

function setEnvValues(file, updates, systemd = false, source = "") {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.nlink !== 1 || stat.size > maxBytes)) throw invalid("Expected a regular environment file under 1 MiB.");
  const parsed = parseEnvFile(stat ? fs.readFileSync(file, "utf8") : "", systemd, source);
  const next = rewriteEnv(parsed, updates);
  if (Buffer.byteLength(next) > maxBytes) throw invalid("环境文件不能超过 1 MiB。");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  atomicWrite(file, next, stat);
}

function localHistory(root, file) {
  const directory = path.join(root, ".manager-env-history");
  const privateAccess = stat => process.platform === "win32" || (stat.uid === process.getuid() && !(stat.mode & 0o077));
  const filename = id => path.join(directory, file + "-" + id + ".json");
  function inspect() {
    const stat = fs.lstatSync(directory, { throwIfNoEntry: false });
    if (stat && (!stat.isDirectory() || !privateAccess(stat))) {
      throw conflict("历史目录必须是私有目录（0700），不能使用链接。");
    }
    return stat;
  }
  function versions() {
    return fs.readdirSync(directory).filter(name => name.startsWith(file + "-") && name.endsWith(".json"))
      .map(name => name.slice(file.length + 1, -5)).filter(id => versionPattern.test(id)).sort().reverse();
  }
  function read(id) {
    if (!versionPattern.test(id) || !inspect()) throw invalid("历史版本不存在。");
    const name = filename(id);
    const stat = fs.lstatSync(name, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.nlink !== 1 || stat.size > maxBytes * 8) throw invalid("无效的历史版本。");
    if (!privateAccess(stat)) throw conflict("历史文件权限应为 0600。");
    const text = fs.readFileSync(name, "utf8");
    let record;
    try { record = JSON.parse(text); }
    catch { throw invalid("历史记录损坏。"); } // JSON diagnostics can quote previous secrets.
    if (typeof record?.content !== "string" || !Array.isArray(record.keys) ||
        !record.keys.every(key => typeof key === "string" && keyPattern.test(key))) throw invalid("历史记录损坏。");
    return record;
  }
  return {
    list() {
      if (!inspect()) return [];
      return versions().slice(0, historyLimit).map(id => ({ id, keys: read(id).keys }));
    },
    version: id => read(id).content,
    save(content, keys) {
      if (!inspect()) fs.mkdirSync(directory, { mode: 0o700 });
      const ids = versions();
      const stamp = Math.max(Date.now(), ids.length ? Number(ids[0].slice(0, 13)) + 1 : 0);
      const id = stamp + "-" + crypto.randomBytes(8).toString("hex");
      atomicWrite(filename(id), JSON.stringify({ content, keys }));
      for (const expired of ids.slice(historyLimit - 1)) fs.unlinkSync(filename(expired));
    }
  };
}

module.exports = { invalid, conflict, digest, versionPattern, parseEnvFile, rewriteEnv, diffEnv, atomicWrite, setEnvValues, localHistory };
