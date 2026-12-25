const crypto = require("node:crypto");
const fs = require("node:fs");
const { Transform } = require("node:stream");
const { pipeline } = require("node:stream/promises");

const PROTOCOL = "video-blog/1";
const WORKER_IDLE_MS = 15 * 60_000;
const JOB_ID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const fail = (statusCode, message) => Object.assign(new Error(message), { statusCode });

function validToken(value) {
  return typeof value === "string" && /^[a-zA-Z0-9_-]{32,256}$/.test(value) && !value.startsWith("__REPLACE");
}

// Worker names are relative, portable paths. Reject drive paths, ADS, dot
// segments, reserved devices and aliases that Windows silently normalizes.
function validRelative(value) {
  return typeof value === "string" && value.length > 0 && value.length <= 1024 &&
    !/[\\:\x00-\x1f<>"|?*]/.test(value) && value.split("/").every(part =>
      part && !/[. ]$/.test(part) && !/^(?:con|nul|prn|aux|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part));
}

async function receiveFile(readable, target, size, signal) {
  let bytes = 0;
  const hash = crypto.createHash("sha256");
  await pipeline(readable, new Transform({
    transform(chunk, encoding, done) {
      bytes += chunk.length;
      if (bytes > size) return done(fail(413, "传输内容超过声明的长度。"));
      hash.update(chunk);
      done(null, chunk);
    }
  }), fs.createWriteStream(target, { flags: "wx", mode: 0o600 }), { signal });
  if (bytes !== size) throw fail(422, "传输不完整。");
  return hash.digest("hex");
}

module.exports = { PROTOCOL, WORKER_IDLE_MS, JOB_ID, fail, validToken, validRelative, receiveFile };
