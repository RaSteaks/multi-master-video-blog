const crypto = require("node:crypto");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const { pipeline } = require("node:stream/promises");
const { workerMessages } = require("../../../shared/video-worker-compatibility.cjs");

const PROTOCOL = "video-blog/1";
const DELIVERY = "video-blog/delivery/1";
// Additive features travel separately from the wire versions. A missing
// declaration on an older peer is unknown, never a positive capability.
const WORKER_FEATURES = Object.freeze({
  multiAudio: true, directUpload: true, contentVerification: true, hdrToSdr: true, dolbyVision: true,
  imf: true, sdrTranscode: true, batchTransfer: true, longPolling: true
});
// Older delivery/1 peers and journals omit the size. Their chunk digests
// must keep the original boundaries, including when an upload is resumed.
const LEGACY_CHUNK = 1024 ** 2;
const DIRECT_CHUNK = 4 * 1024 ** 2;
// The primary enforces the same acceptance limits recorded by the decoder.
const CONTENT_LIMITS = { maxSkew: .002, minPsnr: 24, minCorrelation: .72 };
const WORKER_IDLE_MS = 15 * 60_000;
const JOB_ID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const fail = (statusCode, message) => Object.assign(new Error(message), { statusCode });

function workerFailure(issue) {
  return Object.assign(fail(issue === "size" ? 413 : 422, workerMessages.zh[issue]), { workerIssue: issue });
}

function supportedFeatures(declared, tools) {
  const features = Object.fromEntries(Object.keys(WORKER_FEATURES).map(key =>
    [key, typeof declared?.[key] === "boolean" ? declared[key] : null]));
  function requires(...values) {
    if (values.includes(false)) return false;
    return values.every(value => value === true) ? true : null;
  }
  const gpu = requires(tools.libplacebo, tools.vulkan);
  features.imf = requires(features.imf, tools.jpeg2000, tools.zscale, tools.libx265);
  features.dolbyVision = requires(features.dolbyVision, tools.hevc);
  features.hdrToSdr = requires(features.hdrToSdr, gpu, tools.libx264);
  const sdrFilter = tools.zscale === true || gpu === true || (tools.zscale === false && gpu === false ? false : null);
  features.sdrTranscode = requires(features.sdrTranscode, tools.libx264, sdrFilter);
  return features;
}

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

// HLS URIs refer to every directory component by name. Reject ambiguous
// Windows/macOS aliases and file/directory collisions instead of renaming.
function validateHlsPaths(names) {
  const seen = new Map();
  for (const name of names) {
    if (!validRelative(name)) throw fail(400, "HLS 包包含不可用的相对路径，请更名并更新播放列表。");
    let prefix = "";
    for (const part of name.split("/")) {
      prefix = prefix ? prefix + "/" + part : part;
      const key = prefix.normalize("NFC").toLowerCase();
      const directory = prefix !== name;
      const previous = seen.get(key);
      if (previous && (!directory || !previous.directory || previous.name !== prefix)) {
        throw fail(400, "HLS 包的文件或目录名称存在冲突。 / Package filenames collide after normalization.");
      }
      seen.set(key, { directory, name: prefix });
    }
  }
}

// Concatenate only consecutive manifest entries. The already validated
// lengths are the framing, so no filename or archive parser is needed on
// the wire. Large sources keep their original single-file request.
const BATCH_LIMIT = 64;
function* batches(files, enabled, start = 0, limit = files.length) {
  for (let index = start; index < limit;) {
    let end = index + 1, size = files[index].size;
    while (enabled && end < limit && end - index < BATCH_LIMIT && size + files[end].size <= 64 * 1024 ** 2) {
      size += files[end++].size;
    }
    yield { size, files: files.slice(index, end), suffix: index + (end > index + 1 ? "/" + (end - index) : "") };
    index = end;
  }
}

async function* streamFiles(files, signal, digests, measure) {
  for (const file of files) {
    signal.throwIfAborted();
    // Outputs were hashed for the result manifest. Inputs are hashed while
    // sending and compared to the receiver's ordered acknowledgements.
    const hash = digests && crypto.createHash("sha256");
    let remaining = file.size;
    for await (const chunk of fs.createReadStream(file.tempPath, { signal, highWaterMark: 256 * 1024 })) {
      remaining -= chunk.length;
      if (remaining < 0) throw fail(413, "传输内容超过声明的长度。");
      hash?.update(chunk);
      // A peer can reply once Content-Length bytes are on the wire,
      // before fetch asks the iterator for its final done marker.
      if (hash && !remaining) digests.push(hash.digest("hex"));
      measure?.(chunk.length);
      yield chunk;
    }
    if (remaining) throw fail(422, "传输不完整。");
  }
}

async function sendWorkerFiles(files, req, res, signal) {
  const size = files.reduce((sum, file) => sum + file.size, 0);
  // A missing segment after restart is a bad cache, not a transient
  // socket reset. Fail before committing a successful HTTP response.
  for (const file of files) {
    const stat = await fsp.lstat(file.tempPath).catch(error => {
      if (error.code !== "ENOENT") throw error;
    });
    if (!stat?.isFile() || stat.size !== file.size) throw fail(410, "Delivery file missing or truncated.");
  }
  const headers = { "Content-Type": "application/octet-stream", "Content-Length": size, "Accept-Ranges": "bytes" };
  if (req.headers.range) {
    const start = Number(/^bytes=(\d+)-$/.exec(req.headers.range)?.[1]);
    if (files.length !== 1 || !Number.isSafeInteger(start) || start >= size) throw fail(416, "Invalid byte range.");
    res.writeHead(206, { ...headers, "Content-Length": size - start, "Content-Range": "bytes " + start + "-" + (size - 1) + "/" + size });
    await pipeline(fs.createReadStream(files[0].tempPath, { start }), res, { signal });
    return;
  }
  res.writeHead(200, headers);
  await pipeline(streamFiles(files, signal), res, { signal });
}

async function receiveFiles(readable, files, signal, durable = false, measure) {
  const digests = [];
  await pipeline(readable, async source => {
    const chunks = source[Symbol.asyncIterator]();
    let pending = Buffer.alloc(0);
    for (const file of files) {
      signal.throwIfAborted();
      const hash = file.chunkRoot ? sourceHasher(file.chunkBytes) : crypto.createHash("sha256");
      const handle = await fsp.open(file.target, "wx", 0o600);
      try {
        let remaining = file.size;
        while (remaining) {
          if (!pending.length) {
            const next = await chunks.next();
            if (next.done) throw fail(422, "传输不完整。");
            pending = next.value;
          }
          const bytes = pending.subarray(0, remaining);
          pending = pending.subarray(bytes.length);
          remaining -= bytes.length;
          hash.update(bytes);
          await handle.writeFile(bytes, { signal });
          measure?.(bytes.length);
        }
        if (durable) await handle.sync();
      } finally { await handle.close(); }
      const proof = file.chunkRoot ? hash.digest() : { sha256: hash.digest("hex") };
      const digest = proof.sha256;
      if ((file.sha256 && digest !== file.sha256) || (file.chunkRoot && proof.chunkRoot !== file.chunkRoot)) {
        await fsp.rm(file.target, { force: true });
        throw fail(502, "处理结果校验失败，未发布视频。");
      }
      digests.push(digest);
    }
    if (pending.length || !(await chunks.next()).done) throw fail(413, "传输内容超过声明的长度。");
  }, { signal });
  return digests;
}

// The browser can hash bounded chunks with Web Crypto even for multi-GiB
// sources. A digest of the ordered hex receipts binds every byte to its
// manifest position. A separate full-file SHA-256 follows the archive.
function chunkRoot(chunks) {
  return crypto.createHash("sha256").update(chunks.join("")).digest("hex");
}

function sourceHasher(chunkBytes = DIRECT_CHUNK) {
  const digest = crypto.createHash("sha256");
  const root = crypto.createHash("sha256");
  let block = crypto.createHash("sha256"), used = 0;
  return {
    update(data) {
      digest.update(data);
      // TCP, file reads and browser chunks have independent boundaries.
      for (let i = 0; i < data.length;) {
        const length = Math.min(data.length - i, chunkBytes - used);
        block.update(data.subarray(i, i + length));
        i += length;
        used += length;
        if (used === chunkBytes) {
          root.update(block.digest("hex"));
          block = crypto.createHash("sha256");
          used = 0;
        }
      }
    },
    digest() {
      if (used) root.update(block.digest("hex"));
      return { sha256: digest.digest("hex"), chunkRoot: root.digest("hex") };
    }
  };
}

async function sourceDigests(filename, size, signal, chunkBytes) {
  const hash = sourceHasher(chunkBytes);
  let bytes = 0;
  for await (const chunk of fs.createReadStream(filename, { signal, highWaterMark: 256 * 1024 })) {
    bytes += chunk.length;
    hash.update(chunk);
  }
  if (bytes !== size) throw fail(422, "原片长度与清单不符。");
  return hash.digest();
}

module.exports = { PROTOCOL, DELIVERY, WORKER_FEATURES, supportedFeatures, workerFailure, DIRECT_CHUNK, LEGACY_CHUNK, CONTENT_LIMITS,
  WORKER_IDLE_MS, JOB_ID, fail, validToken, validRelative, validateHlsPaths, BATCH_LIMIT, batches, streamFiles, sendWorkerFiles, receiveFiles,
  chunkRoot, sourceDigests };
