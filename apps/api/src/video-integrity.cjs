const crypto = require("node:crypto");
const { spawn } = require("node:child_process");

function createRpuHasher() {
  const hash = crypto.createHash("sha256");
  const startCode = Buffer.from([0, 0, 1]);
  let tail = Buffer.alloc(0);
  let parts = [], length = 0, count = 0, started = false;

  function append(bytes) {
    if (!bytes.length) return;
    // UNSPEC62 is the only NAL we hash. Keep just its payload, never the
    // multi-megabyte picture preceding it. Still bound every NAL, including
    // a malformed stream with no first delimiter.
    if (parts.length || (started && !length && ((bytes[0] >> 1) & 63) === 62)) parts.push(bytes);
    length += bytes.length;
    if (length > 64 * 1024 * 1024) throw new Error("HEVC NAL exceeds integrity scanner limit.");
  }

  function endNal() {
    if (parts.length && length >= 3) {
      const size = Buffer.alloc(4);
      size.writeUInt32BE(length);
      hash.update(size);
      for (const part of parts) hash.update(part);
      count++;
    }
    parts = [];
    length = 0;
    started = true;
  }

  return {
    write(chunk) {
      // Annex B permits either three or four framing bytes. Only a suffix
      // of up to three zeros is ambiguous across stdout chunk boundaries.
      const data = tail.length ? Buffer.concat([tail, chunk]) : chunk;
      let offset = 0;
      for (let i = data.indexOf(startCode); i !== -1; i = data.indexOf(startCode, offset)) {
        append(data.subarray(offset, i > offset && data[i-1] === 0 ? i-1 : i));
        endNal();
        offset = i + startCode.length;
      }
      let end = data.length;
      while (end > offset && data.length-end < 3 && data[end-1] === 0) end--;
      append(data.subarray(offset, end));
      tail = data.subarray(end);
    },
    finish() {
      append(tail);
      endNal();
      return { count, sha256: hash.digest("hex") };
    }
  };
}

function hashDolbyRpu(ffmpeg, input, { cwd, timeoutMs = 3600000, signal, inputOptions = [] } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const scanner = createRpuHasher();
    const child = spawn(ffmpeg, ["-v", "error", "-nostdin", ...inputOptions, "-i", input, "-map", "0:v:0",
      "-c:v", "copy", "-bsf:v", "hevc_mp4toannexb", "-f", "hevc", "pipe:1"], { cwd, windowsHide: true });
    let failure;
    let stderr = "";
    // Cancellation must stop the full-stream verifier too, not just the encoder.
    const abort = () => { failure = signal.reason; child.kill("SIGKILL"); };
    signal?.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(() => { failure = new Error("Dolby RPU integrity scan timed out."); child.kill("SIGKILL"); }, timeoutMs);
    child.stdout.on("data", chunk => { if (failure) return; try { scanner.write(chunk); } catch (error) { failure = error; child.kill("SIGKILL"); } });
    child.stderr.on("data", chunk => { stderr = (stderr + chunk).slice(-4000); });
    child.on("error", error => { clearTimeout(timer); signal?.removeEventListener("abort", abort); reject(error); });
    child.on("close", code => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      if (failure || code !== 0) return reject(failure || new Error(`Dolby RPU scan failed: ${stderr}`));
      try { resolve(scanner.finish()); } catch (error) { reject(error); }
    });
  });
}

function canonicalMetadata(value) {
  if (Array.isArray(value)) return value.map(canonicalMetadata);
  if (value && typeof value === "object") return Object.fromEntries(Object.keys(value).sort()
    .filter(key => key !== "side_data_type").map(key => [key, canonicalMetadata(value[key])]));
  // Equivalent ffprobe rationals must compare equally across container formats.
  if (typeof value === "string" && /^-?\d+\/\d+$/.test(value)) {
    const [a, b] = value.split("/").map(Number);
    return b ? a / b : value;
  }
  return value;
}

function matchesDeclaredColor(source, output) {
  if (!source) return true;
  if (!output) return false;
  // CICP code 2 means unspecified. An nclc entry also omits the range bit.
  const sameCodes = ["primaries", "transfer", "matrix"]
    .every(key => source[key] === 2 || source[key] === output[key]);
  return sameCodes && (source.fullRange === null || source.fullRange === output.fullRange);
}

function compareHdrMetadata(source, output) {
  const errors = [];
  const before = source.colorEvidence;
  const after = output.colorEvidence;
  if (before?.elementary) {
    for (const [field, value] of Object.entries(before.elementary)) {
      if (value !== null && value !== after?.elementary?.[field]) errors.push(`output: elementary ${field} changed from ${value} to ${after?.elementary?.[field] ?? "unknown"}.`);
    }
  }
  if (before?.container.some(entry => entry.colr)) {
    // nclc has no range bit; writing nclx with a known range is a valid remux.
    const expected = before.container.map(entry => entry.colr);
    const actual = (after?.container || []).map(entry => entry.colr);
    if (!expected.every(declared => actual.some(value => matchesDeclaredColor(declared, value))) ||
        !actual.every(value => expected.some(declared => matchesDeclaredColor(declared, value)))) {
      errors.push("output: sample entry colr changed or was lost.");
    }
  }
  // Frame side data can survive even if the init segment loses the original
  // amve box. Check the declared location independently from effective values.
  if (before?.container.some(entry => entry.amve)) {
    const sequence = entries => (entries || []).map(entry => JSON.stringify(entry.amve))
      .filter((value, index, values) => index === 0 || value !== values[index - 1]);
    if (JSON.stringify(sequence(before.container)) !== JSON.stringify(sequence(after?.container))) {
      errors.push("output: sample entry amve (ambient illuminance or chromaticity) changed or was lost.");
    }
  }
  if (before?.demuxedStream.ambient && JSON.stringify(before.demuxedStream.ambient) !== JSON.stringify(after?.demuxedStream.ambient)) {
    errors.push("output: stream ambient viewing environment changed or was lost.");
  }
  for (const frame of before?.decodedFrames || []) {
    if (frame.ambient && !after?.decodedFrames.some(item => JSON.stringify(item.ambient) === JSON.stringify(frame.ambient))) {
      errors.push("output: decoded frame ambient viewing environment changed or was lost.");
      break;
    }
  }
  for (const field of ["masteringDisplay", "contentLightLevel"]) {
    if (JSON.stringify(canonicalMetadata(source.hdrStaticMetadata?.[field] ?? null)) !==
        JSON.stringify(canonicalMetadata(output.hdrStaticMetadata?.[field] ?? null))) errors.push(`output: HDR ${field} changed or was lost.`);
  }
  for (const field of ["profile", "level", "compatibilityId", "rpuPresent", "elPresent", "blPresent", "rpuCount", "rpuSha256"]) {
    if ((source.dolbyMetadata?.[field] ?? null) !== (output.dolbyMetadata?.[field] ?? null)) errors.push(`output: Dolby ${field} changed or was lost.`);
  }
  return errors;
}

module.exports = { createRpuHasher, hashDolbyRpu, compareHdrMetadata };
