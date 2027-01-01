const fs = require("node:fs/promises");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { mediaInputArgs, mediaThreadArgs } = require("./resource-io.cjs");
const { withVideoTrack } = require("./video-color-evidence.cjs");
const { displayMatrix } = require("./video-content-check.cjs");
const { probeExtraData } = require("./hls-metadata.cjs");
const { CONTENT_LIMITS, fail } = require("./video-worker-protocol.cjs");

// Only touch the muxer's private, newly created init file, before probing or
// hashing it. Equal-size replacements leave box sizes and fragment offsets intact.
async function prepareVideoInit(filename, source) {
  const found = await withVideoTrack(filename, 0, null, "r+", async ({ file, read, child, stbl, tkhd }) => {
    const dependency = await child(stbl, "sdtp");
    if (dependency && dependency.end - dependency.data === 4 &&
        (await read(dependency.data, 4)).readUInt32BE() === 0) {
      // FFmpeg 6 can emit a FullBox with no dependency entries. WebKit
      // rejects this init even though every media sample is intact.
      await file.write(Buffer.from("free"), 0, 4, dependency.start + 4);
    }
    const matrix = source && displayMatrix(source);
    if (matrix) {
      // A stream copy can drop the display matrix. Restore all nine fixed-point
      // values, including reflection and translation. Never rotate a transcode twice.
      const version = (await read(tkhd.data, 1))[0];
      const start = tkhd.data + (version === 1 ? 52 : 40);
      if (version > 1 || start + 36 > tkhd.end || matrix.length !== 9 ||
          matrix.some(n => !Number.isInteger(n) || n < -2147483648 || n > 2147483647)) {
        throw Object.assign(fail(422, "Invalid display matrix or rotation."), { workerIssue: "rotation" });
      }
      const bytes = Buffer.alloc(36);
      matrix.forEach((value, i) => bytes.writeInt32BE(value, i * 4));
      if (!bytes.equals(await read(start, 36))) await file.write(bytes, 0, 36, start);
    }
    return true;
  });
  if (!found) throw fail(422, "Missing video track in generated HLS initialization.");
}

// Keep packet inspection streaming. Collecting -show_packets as JSON can exceed
// the process output limit for long videos and would buffer both entire tracks.
async function* packets(context, filename) {
  const hls = path.extname(filename).toLowerCase() === ".m3u8";
  const input = hls ? path.basename(filename) : filename;
  const args = mediaThreadArgs([...mediaInputArgs(input, true), "-v", "error", "-select_streams", "v:0",
    "-show_entries", "packet=pts_time,duration_time,pos,flags,size", "-of", "compact=p=0", input
  ], context.threads, true);
  context.signal.throwIfAborted();
  const proc = spawn(context.ffprobe, args, { windowsHide: true, signal: context.signal, killSignal: "SIGKILL",
    ...(hls ? { cwd: path.dirname(filename) } : {}) });
  let failure, rest = "", tail = "";
  proc.on("error", error => { failure = error; });
  const closed = new Promise(resolve => proc.once("close", resolve));
  proc.stderr.on("data", bytes => { tail = (tail + bytes).slice(-400); });
  try {
    for await (const bytes of proc.stdout) {
      const lines = (rest + bytes.toString("ascii")).split("\n");
      rest = lines.pop();
      for (const line of lines) {
        if (!line.startsWith("pts_time=")) continue;
        const values = Object.fromEntries(line.trim().split("|").map(field => field.split("=")));
        yield { time: Number(values.pts_time), duration: Number(values.duration_time),
          pos: Number(values.pos), size: Number(values.size), key: values.flags.startsWith("K"),
          discard: values.flags.includes("D") };
      }
    }
    const code = await closed;
    context.signal.throwIfAborted();
    if (failure) throw failure;
    if (code !== 0 || rest.trim()) throw fail(422, "Cannot read HLS packet timestamps. " + tail);
  } finally {
    if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL");
    await closed;
  }
}

// A keyframe flag alone includes CRA pictures whose leading pictures can
// depend on the preceding GOP. Read the first VCL NAL, skipping SEI and headers.
async function startsWithIdr(part, packet, probe) {
  const hevc = ["hevc", "h265"].includes(probe.codec_name);
  if (!packet.key || (!hevc && probe.codec_name !== "h264")) return false;
  const config = probeExtraData(probe);
  const lengthSize = config[0] === 1 ? (config[hevc ? 21 : 4] & 3) + 1 : 4;
  const file = await fs.open(part.file, "r");
  try {
    const prefix = Buffer.alloc(lengthSize + 1);
    let offset = packet.pos - part.start;
    const end = offset + packet.size;
    while (offset + prefix.length <= end) {
      const { bytesRead } = await file.read(prefix, 0, prefix.length, offset);
      if (bytesRead !== prefix.length) return false;
      const length = prefix.readUIntBE(0, lengthSize);
      if (!length || offset + lengthSize + length > end) return false;
      const type = hevc ? (prefix[lengthSize] >> 1) & 63 : prefix[lengthSize] & 31;
      if (hevc && type < 32) return type === 19 || type === 20;
      if (!hevc && type >= 1 && type <= 5) return type === 5;
      offset += lengthSize + length;
    }
    return false;
  } finally { await file.close(); }
}

async function inspectTimeline(context, playlist, parts, source, probe) {
  const input = source && packets(context, source);
  let originalStart, outputStart, keyTime, index = 0, count = 0;
  let independent = true, leading = false;
  try {
    for await (const packet of packets(context, playlist)) {
      if (!Number.isFinite(packet.time) || !Number.isSafeInteger(packet.pos)) throw fail(422, "Missing HLS packet time or position.");
      while (index + 1 < parts.length && packet.pos >= parts[index + 1].start) index++;
      const part = parts[index];
      if (part.first === undefined) {
        part.first = packet.time;
        if (source && independent) independent = await startsWithIdr(part, packet, probe);
      }
      part.first = Math.min(part.first, packet.time);
      if (part.last === undefined || packet.time > part.last) {
        part.last = packet.time;
        part.tail = packet.duration;
      }
      if (packet.key) keyTime = packet.time;
      else if (packet.time < keyTime) leading = true;

      // Decoders can synthesize a monotonic timestamp at a broken GOP boundary.
      // Check the actual packet clock too, without counting a constant mux offset.
      if (input) {
        const original = (await input.next()).value;
        if (!original) throw fail(422, "HLS contains extra video packets.");
        // A MOV edit list can hide preroll frames. The same bytes and PTS
        // would still expose trimmed content if the muxer lost that edit.
        if (original.discard !== packet.discard) throw fail(422, "HLS changed the visibility of a trimmed frame.");
        originalStart ??= original.time;
        outputStart ??= packet.time;
        if (Math.abs((original.time - originalStart) - (packet.time - outputStart)) > CONTENT_LIMITS.maxSkew + 1e-7) {
          throw fail(422, "HLS presentation timestamp changed at packet " + count);
        }
      }
      count++;
    }
    if (input && !(await input.next()).done) throw fail(422, "HLS is missing video packets.");
  } finally { await input?.return(); }
  return { independent: independent && !leading, leading };
}

// This is called only for our generated VOD playlists, before cache stamps.
// FFprobe's local HLS demuxer reports offsets in the concatenated init + media
// files. Use actual presentation boundaries, including reordered leading frames.
async function normalizeGeneratedHls(output, source, probe, context) {
  context.signal ??= AbortSignal.timeout(context.timeout);
  const playlist = output.mediaPlaylistPath;
  const dir = path.dirname(playlist);
  const text = await fs.readFile(playlist, "utf8");
  const init = /^#EXT-X-MAP:URI="([^"]+)"/m.exec(text)?.[1];
  let offset = 0;
  if (init) {
    const file = path.join(dir, init);
    await prepareVideoInit(file, source && probe);
    offset = (await fs.stat(file)).size;
  }
  const parts = [];
  for (const name of text.split(/\r?\n/)) {
    if (!name || name.startsWith("#")) continue;
    const file = path.join(dir, name);
    parts.push({ file, start: offset });
    offset += (await fs.stat(file)).size;
  }
  if (!parts.length) throw fail(422, "Empty generated HLS playlist.");
  const timeline = await inspectTimeline(context, playlist, parts, source, probe);
  const [rate, scale] = String(probe.r_frame_rate).split("/").map(Number);
  let target = 1;
  for (const [i, part] of parts.entries()) {
    // FFprobe 4.4 may omit the duration on a one-frame fragment.
    const end = parts[i + 1]?.first ?? part.last + (part.tail > 0 ? part.tail : scale / rate);
    const seconds = end - part.first;
    if (!Number.isFinite(seconds) || seconds <= 0) throw fail(422, "Invalid HLS video segment timing.");
    part.seconds = seconds;
    target = Math.max(target, Math.round(seconds));
  }
  const tag = "#EXT-X-INDEPENDENT-SEGMENTS";
  const tags = output.masterTags || ["#EXTM3U", "#EXT-X-VERSION:7"];
  output.masterTags = tags.filter(line => line !== tag);
  if (timeline.independent) output.masterTags.splice(2, 0, tag);
  let index = 0;
  if ((text.match(/^#EXTINF:/gm) || []).length !== parts.length) throw fail(422, "Incomplete generated HLS playlist.");
  const media = text.replace(/#EXT-X-TARGETDURATION:\d+/, "#EXT-X-TARGETDURATION:" + target)
    .replace(/^#EXTINF:[^,]+,/gm, () => "#EXTINF:" + parts[index++].seconds.toFixed(6) + ",");
  await fs.writeFile(playlist, timeline.independent ? media : media.replace(/^#EXT-X-INDEPENDENT-SEGMENTS\r?\n/m, ""));
  return timeline;
}

// A sparse keyframe track can require a longer target than its AVC or audio
// counterpart. Set a common target without changing individual durations.
async function alignTargetDurations(output) {
  const dir = path.dirname(output.masterPlaylistPath);
  const paths = [output.mediaPlaylistPath, ...(output.audioPlaylists || []).map(uri => path.join(dir, uri))];
  for (const variant of output.variants || []) {
    if (variant.conversion) paths.push(path.join(dir, variant.uri));
  }
  if (paths.length < 2) return;
  const playlists = await Promise.all(paths.map(file => fs.readFile(file, "utf8")));
  const tag = /^#EXT-X-TARGETDURATION:(\d+)/m;
  const target = Math.max(...playlists.map(text => Number(tag.exec(text)?.[1])));
  if (!Number.isSafeInteger(target) || target < 1) throw fail(422, "Invalid HLS target duration.");
  for (const [index, text] of playlists.entries()) {
    const updated = text.replace(tag, "#EXT-X-TARGETDURATION:" + target);
    if (updated !== text) await fs.writeFile(paths[index], updated);
  }
}

module.exports = { normalizeGeneratedHls, prepareVideoInit, alignTargetDurations };
