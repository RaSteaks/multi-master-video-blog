const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const crypto = require("node:crypto");
const lockfile = require("proper-lockfile");
const { fail } = require("./video-worker-protocol.cjs");

// An unclean Windows exit can leave a heartbeat behind. Wait through
// its 30 s lease without stealing a live lock or delaying other I/O errors.
async function lockSpool(root, setting) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await lockfile.lock(root, { realpath: true, stale: 30000, update: 10000 });
    } catch (error) {
      if (error.code !== "ELOCKED") throw error;
      if (attempt >= 35) {
        error.message = `${setting} is still locked after waiting 35 seconds: ${root}. Stop the other process using this storage before retrying; do not delete an active lock.`;
        throw error;
      }
      if (attempt === 0) console.warn(`Waiting up to 35 seconds for the previous ${setting} lock to expire.`);
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
  }
}

// Both the primary and direct worker acknowledge a chunk only after its
// bytes and the corresponding offset have reached durable storage.
async function saveJournal(filename, value) {
  // Replace the journal atomically; a failed write never advances the in-memory offset.
  const temporary = filename + ".next";
  const handle = await fsp.open(temporary, "w", 0o600);
  try { await handle.writeFile(JSON.stringify(value)); await handle.sync(); }
  finally { await handle.close(); }
  await fsp.rename(temporary, filename);
  // Persist the directory entry too on POSIX; Windows does not support opening directories.
  if (process.platform !== "win32") {
    const directory = await fsp.open(path.dirname(filename), "r");
    try { await directory.sync(); } finally { await directory.close(); }
  }
}

async function appendChunk(destination, file, req, chunkBytes) {
  const offset = Number(req.headers["upload-offset"]);
  const checksum = String(req.headers["upload-checksum"] || "");
  const length = Math.min(chunkBytes, file.size - file.offset);
  if (!/^\d+$/.test(String(req.headers["upload-offset"] || "")) || offset !== file.offset) {
    throw fail(409, "Upload offset changed. Query the session before retrying.");
  }
  if (!length || !/^[a-f0-9]{64}$/.test(checksum) || req.headers["content-type"] !== "application/octet-stream") {
    throw fail(400, "A binary chunk with its SHA-256 checksum is required.");
  }
  if (req.headers["content-length"] && Number(req.headers["content-length"]) !== length) {
    throw fail(400, "Chunk length does not match the next file range.");
  }
  // The manifest fixes this length (at most 1 MiB), independent of the
  // request headers. Verify in one bounded buffer before touching the file
  // to avoid a second full write/read on the worker's staging disk.
  const data = Buffer.allocUnsafe(length);
  const hash = crypto.createHash("sha256");
  let size = 0;
  for await (const chunk of req) {
    if (size + chunk.length > length) throw fail(413, "Chunk exceeds the allowed size.");
    hash.update(chunk);
    data.set(chunk, size);
    size += chunk.length;
  }
  if (size !== length || hash.digest("hex") !== checksum) throw fail(422, "Chunk checksum or length mismatch.");
  const handle = await fsp.open(destination, file.offset ? "r+" : "w", 0o600);
  try {
    if (file.offset) {
      // A crash after fsync and before the journal rename can leave an
      // uncommitted tail. Never fill a missing confirmed prefix with zeros.
      const previous = (await handle.stat()).size;
      if (previous < file.offset) throw fail(422, "Confirmed file prefix is missing.");
      if (previous > file.offset) await handle.truncate(file.offset);
    }
    let written = 0;
    while (written < length) {
      const result = await handle.write(data, written, length - written, file.offset + written);
      if (!result.bytesWritten) throw fail(507, "Failed to persist upload bytes.");
      written += result.bytesWritten;
    }
    await handle.sync();
  } finally { await handle.close(); }
  return { ...file, offset: file.offset + length, chunks: [...file.chunks, checksum] };
}

async function linkOrCopy(source, target) {
  try { await fsp.link(source, target); }
  catch (error) {
    if (!["EXDEV", "EPERM", "EOPNOTSUPP", "ENOTSUP"].includes(error.code)) throw error;
    await fsp.copyFile(source, target, fs.constants.COPYFILE_FICLONE);
  }
}

module.exports = { lockSpool, saveJournal, appendChunk, linkOrCopy };
