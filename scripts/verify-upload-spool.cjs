#!/usr/bin/node
// Also installed as a fixed, read-only command running as the API service user.
const fs = require("node:fs/promises");
const { createReadStream } = require("node:fs");
const crypto = require("node:crypto");
const path = require("node:path");
const JOB_ID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const reasons = {
  busy: "请先停止使用该续传目录的 Upload API，再核对并切换目录。",
  copy: "新目录缺少匹配的续传数据、节点登记或交付记录。请先完整迁移再应用。",
  read: "无法核对续传目录。请检查 API 服务账号对两个目录的读取权限。"
};

function refusal(reason) {
  return Object.assign(new Error(reasons[reason]), { reason, statusCode: 409 });
}

// The API is the only writer. With it stopped, an existing migration can be
// verified without moving or deleting an operator's files. Skip disposable
// work links; keep resumable bytes, delivery receipts and both sibling outboxes.
async function verifyUploadSpoolMove(previous, next) {
  if (typeof previous !== "string" || typeof next !== "string" || !path.isAbsolute(previous) || !path.isAbsolute(next)) {
    throw new Error("Invalid upload directories.");
  }
  if (previous === next) return false;
  const optional = async operation => operation.catch(error => {
    if (error.code !== "ENOENT") throw error;
  });
  const from = await optional(fs.realpath(previous));
  const to = await optional(fs.realpath(next));
  // The outboxes use the lexical parent of VIDEO_UPLOAD_ROOT, including when
  // different symlinks reach the same spool from different parent directories.
  if (from && from === to && path.dirname(previous) === path.dirname(next)) return false;
  for (const root of [from, to]) {
    // Match the API's 30-second proper-lockfile lease without loading
    // modules from a writable checkout in the installed service helper.
    const lease = root && await optional(fs.stat(root + ".lock"));
    if (lease && lease.mtimeMs >= Date.now() - 30000) throw refusal("busy");
  }
  async function digest(file) {
    const hash = crypto.createHash("sha256");
    for await (const part of createReadStream(file)) hash.update(part);
    return hash.digest("hex");
  }
  async function compare(source, target, accepts) {
    if (source === target) return;
    const entries = await optional(fs.readdir(source, { withFileTypes: true })) || [];
    for (const entry of entries.filter(item => accepts(item.name))) {
      const a = path.join(source, entry.name), b = path.join(target, entry.name);
      const original = await fs.lstat(a, { bigint: true }), copy = await optional(fs.lstat(b, { bigint: true }));
      if (!copy || original.isSymbolicLink() || copy.isSymbolicLink() || original.isDirectory() !== copy.isDirectory()) {
        throw refusal("copy");
      }
      if (entry.isDirectory()) {
        await compare(a, b, name => name !== "work" && !name.endsWith(".next"));
      } else if (!original.isFile() || !copy.isFile() || original.size !== copy.size ||
          ((original.dev !== copy.dev || !original.ino || original.ino !== copy.ino) && await digest(a) !== await digest(b))) {
        throw refusal("copy");
      }
    }
  }
  if (!from || from !== to) await compare(previous, next, name => JOB_ID.test(name) || name === "processing-servers.json");
  for (const name of ["video-oss", "content-archive"]) {
    await compare(path.join(previous, "..", name), path.join(next, "..", name), entry => entry.endsWith(".json"));
  }
  return true;
}

async function main() {
  // Return just the comparison result. The Manager never needs to read a
  // different account's registry tokens, journals or video bytes.
  if (process.argv.length !== 3 || process.argv[2] !== "api") throw refusal("read");
  let input = "";
  for await (const chunk of process.stdin.setEncoding("utf8")) {
    input += chunk;
    if (input.length > 16384) throw refusal("read");
  }
  const { previous, next } = JSON.parse(input);
  const moved = await verifyUploadSpoolMove(previous, next);
  process.stdout.write(JSON.stringify({ ok: true, moved }));
}

if (require.main === module) main().catch(error => {
  process.stdout.write(JSON.stringify({ ok: false, reason: error.reason || "read" }));
});

module.exports = { verifyUploadSpoolMove, refusal };
