const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");

function invalidMetadata(message) {
  return Object.assign(new Error(message), { statusCode: 422 });
}

// ffprobe's demuxed stream can combine container and codec metadata. Keep the
// actual ISO video sample description separate from elementary and decoded data.
async function withVideoTrack(filePath, streamId, byteRange, mode, visit) {
  const file = await fs.open(filePath, mode);
  try {
    const { size } = await file.stat();
    const start = byteRange?.start ?? 0;
    const end = byteRange ? start + byteRange.length : size;
    if (end > size) throw invalidMetadata("HLS initialization byte range exceeds its file.");
    async function read(at, count) {
      const data = Buffer.alloc(count);
      if ((await file.read(data, 0, count, at)).bytesRead !== count) throw invalidMetadata("Incomplete MP4 metadata.");
      return data;
    }
    // An HLS map may hold MPEG-TS program tables. Check packet sync within the
    // selected byte range since the URI need not have a transport-stream suffix.
    const tsPacketSize = 188;
    if (end - start >= 2 * tsPacketSize && (end - start) % tsPacketSize === 0) {
      const prefix = await read(start, tsPacketSize + 1);
      if (prefix[0] === 0x47 && prefix[tsPacketSize] === 0x47) return null;
    }
    // Seek past mdat and sample tables. Even a multi-gigabyte master needs
    // only small fixed-size reads at the boxes belonging to the video track.
    async function* boxes(from, to) {
      for (let at = from; at + 8 <= to;) {
        const header = await read(at, 8);
        const type = header.toString("latin1", 4);
        let length = header.readUInt32BE();
        let headerSize = 8;
        if (length === 1) {
          length = Number((await read(at + 8, 8)).readBigUInt64BE());
          headerSize = 16;
        } else if (length === 0) length = to - at;
        if (!Number.isSafeInteger(length) || length < headerSize || length > to - at) {
          throw invalidMetadata(`Invalid MP4 box size for ${type}.`);
        }
        yield { type, start: at, data: at + headerSize, end: at + length };
        at += length;
      }
    }
    async function child(parent, type) {
      for await (const box of boxes(parent.data, parent.end)) if (box.type === type) return box;
    }
    const moov = await child({ data: start, end }, "moov");
    if (!moov) return null;
    for await (const trak of boxes(moov.data, moov.end)) {
      if (trak.type !== "trak") continue;
      const mdia = await child(trak, "mdia");
      const hdlr = mdia && await child(mdia, "hdlr");
      if (!hdlr || hdlr.end - hdlr.data < 12 || (await read(hdlr.data + 8, 4)).toString() !== "vide") continue;
      const tkhd = await child(trak, "tkhd");
      if (!tkhd || tkhd.end - tkhd.data < 24) throw invalidMetadata("Incomplete MP4 video track header.");
      const track = await read(tkhd.data, 24);
      const trackId = track.readUInt32BE(track[0] === 1 ? 20 : 12);
      if (streamId > 0 && trackId !== streamId) continue;
      const minf = await child(mdia, "minf");
      const stbl = minf && await child(minf, "stbl");
      if (!stbl) return null;
      return await visit({ file, trackId, tkhd, stbl, read, boxes, child });
    }
    return null;
  } finally { await file.close(); }
}

async function readVideoSampleEntries(filePath, streamId, byteRange) {
  return await withVideoTrack(filePath, streamId, byteRange, "r", async ({ trackId, stbl, read, boxes, child }) => {
    const stsd = await child(stbl, "stsd");
    if (!stsd) return [];
    const entries = [];
    for await (const sample of boxes(stsd.data + 8, stsd.end)) {
      const entry = { trackId, sampleEntry: sample.type, colr: null, amve: null };
      // VisualSampleEntry has a fixed 78-byte header before its child boxes.
      for await (const box of boxes(sample.data + 78, sample.end)) {
        const bytes = box.end - box.data;
        if (box.type === "amve") {
          if (bytes !== 8) throw invalidMetadata("Invalid ambient viewing environment (amve) box.");
          const data = await read(box.data, 8);
          entry.amve = { illuminanceLux: data.readUInt32BE() / 10000,
            x: data.readUInt16BE(4) / 50000, y: data.readUInt16BE(6) / 50000 };
        } else if (box.type === "colr" && bytes >= 4) {
          const data = await read(box.data, Math.min(bytes, 11));
          const type = data.toString("latin1", 0, 4);
          if (!["nclc", "nclx"].includes(type)) continue;
          if (bytes < (type === "nclx" ? 11 : 10)) throw invalidMetadata("Incomplete MP4 colr box.");
          entry.colr = { type, primaries: data.readUInt16BE(4), transfer: data.readUInt16BE(6),
            matrix: data.readUInt16BE(8), fullRange: type === "nclx" ? Boolean(data[10] & 128) : null };
        }
      }
      entries.push(entry);
    }
    return entries;
  }) ?? [];
}

function videoBitDepth(stream) {
  const explicit = Number(stream.bits_per_raw_sample);
  if (Number.isInteger(explicit) && explicit > 0) return explicit;
  const format = stream.pix_fmt || "";
  const depth = /(?:p|gray|xyz|[yp]0|p2|p4)(9|10|12|14|16)(?:be|le)$/.exec(format);
  if (depth) return Number(depth[1]);
  if (/^(?:rgb48|bgr48|rgba64|bgra64)(?:le|be)$/.test(format)) return 16;
  if (/^(?:yuvj?\d+p|yuva\d+p|gbrap?|gbrp|nv12|nv21|gray|ya8|rgb24|bgr24|rgba|bgra|argb|abgr|yuyv422|uyvy422)$/.test(format)) return 8;
  return null;
}

function colorFields(stream) {
  return { primaries: stream.color_primaries ?? null, transfer: stream.color_transfer ?? null,
    matrix: stream.color_space ?? null, range: stream.color_range ?? null,
    pixelFormat: stream.pix_fmt ?? null, bitDepth: videoBitDepth(stream) };
}

function ambientEnvironment(stream) {
  const side = stream.side_data_list?.find(item => item.side_data_type === "Ambient viewing environment");
  if (!side) return null;
  function rational(value) {
    const [n, d = 1] = String(value).split("/").map(Number);
    const result = n / d;
    if (!Number.isFinite(result)) throw invalidMetadata("Invalid ambient viewing environment in media probe.");
    return result;
  }
  return { illuminanceLux: rational(side.ambient_illuminance), x: rational(side.ambient_light_x), y: rational(side.ambient_light_y) };
}

// Strip just the container from the first coded picture. This lets libavcodec
// read VUI/sequence headers independently of an overriding MP4 colr box.
async function probeElementaryColor(input, codec, run, ffmpeg, ffprobe, options) {
  const format = { h264: "h264", hevc: "hevc", h265: "hevc", av1: "ivf" }[codec];
  if (!format) return null;
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "video-color-"));
  try {
    const raw = path.join(dir, `sample.${format}`);
    await run(ffmpeg, ["-v", "error", "-nostdin", "-i", input, "-map", "0:v:0", "-frames:v", "1", "-c:v", "copy",
      ...(format === "ivf" ? [] : ["-bsf:v", `${format}_mp4toannexb`]), "-f", format, raw], options);
    const { stdout } = await run(ffprobe, ["-v", "error", "-f", format, "-show_entries",
      "stream=color_primaries,color_transfer,color_space,color_range,pix_fmt,bits_per_raw_sample", "-of", "json", raw], options);
    const stream = JSON.parse(stdout).streams?.[0];
    return stream ? colorFields(stream) : null;
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
}

const colorCodes = {
  primaries: { bt709: 1, bt470m: 4, bt470bg: 5, smpte170m: 6, smpte240m: 7, film: 8, bt2020: 9, smpte428: 10, smpte431: 11, smpte432: 12 },
  transfer: { bt709: 1, gamma22: 4, gamma28: 5, smpte170m: 6, smpte240m: 7, linear: 8, "iec61966-2-1": 13, smpte2084: 16, smpte428: 17, "arib-std-b67": 18 },
  matrix: { gbr: 0, bt709: 1, fcc: 4, bt470bg: 5, smpte170m: 6, smpte240m: 7, ycgco: 8, bt2020nc: 9, bt2020c: 10, ictcp: 14, "ipt-c2": 15 }
};

function colorEvidence(video, frames, container, elementary) {
  const decodedFrames = [...new Map(frames.map(frame => {
    const fields = { ...colorFields(frame), ambient: ambientEnvironment(frame) };
    return [JSON.stringify(fields), fields];
  })).values()];
  const conflicts = new Set();
  const demuxedStream = { ...colorFields(video), ambient: ambientEnvironment(video) };
  if (elementary) {
    for (const signal of [demuxedStream, ...decodedFrames]) {
      for (const key of ["primaries", "transfer", "matrix", "range", "bitDepth"]) {
        const raw = elementary[key], observed = signal[key];
        if (raw != null && observed != null && raw !== "unknown" && observed !== "unknown" && raw !== observed) {
          const origin = signal === demuxedStream ? "demuxed stream" : "decoded frame";
          conflicts.add(`${origin} ${key}=${observed} conflicts with elementary ${key}=${raw}.`);
        }
      }
    }
  }
  for (const { colr } of container) {
    if (!colr || !elementary) continue;
    for (const [field, codes] of Object.entries(colorCodes)) {
      const code = codes[elementary[field]];
      if (code !== undefined && colr[field] !== 2 && colr[field] !== code) {
        conflicts.add(`colr ${field}=${colr[field]} conflicts with elementary ${field}=${elementary[field]} (${code}).`);
      }
    }
    if (colr.fullRange !== null && ["tv", "pc"].includes(elementary.range) && colr.fullRange !== (elementary.range === "pc")) {
      conflicts.add(`colr fullRange=${colr.fullRange} conflicts with elementary range=${elementary.range}.`);
    }
  }
  return { container, elementary, demuxedStream, decodedFrames, conflicts: [...conflicts] };
}

module.exports = { withVideoTrack, readVideoSampleEntries, videoBitDepth, probeElementaryColor, colorEvidence };
