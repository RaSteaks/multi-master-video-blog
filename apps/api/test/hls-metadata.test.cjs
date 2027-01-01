const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const { prepareVideoInit } = require("../src/hls-timing.cjs");
const { videoCodecFromProbe, audioCodecFromProbe, codecStringFromProbe, hlsAttributesFromProbe } = require("../src/hls-metadata.cjs");

test("only the empty video sample dependency table becomes equal-sized padding", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hls-init-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "init.mp4");
  function box(type, ...payload) {
    const bytes = Buffer.concat([Buffer.alloc(8), ...payload]);
    bytes.writeUInt32BE(bytes.length);
    bytes.write(type, 4, "ascii");
    return bytes;
  }
  const empty = box("sdtp", Buffer.alloc(4));
  function track(handler, table) {
    return box("trak", box("tkhd", Buffer.alloc(84)), box("mdia",
      box("hdlr", Buffer.alloc(8), Buffer.from(handler)), box("minf", box("stbl", table))));
  }
  const init = table => box("moov", track("soun", empty), track("vide", table), box("udta", empty));
  await fs.writeFile(file, init(empty));
  await prepareVideoInit(file);
  assert.deepEqual(await fs.readFile(file), init(box("free", Buffer.alloc(4))));
  const populated = init(box("sdtp", Buffer.from([0, 0, 0, 0, 0x20, 0x10])));
  await fs.writeFile(file, populated);
  await prepareVideoInit(file);
  assert.deepEqual(await fs.readFile(file), populated);
  await fs.writeFile(file, populated.subarray(0, -2));
  await assert.rejects(prepareVideoInit(file), /box size/);
});

test("AVC uses configuration/SPS bytes, including constraint flags and the actual level", () => {
  assert.equal(videoCodecFromProbe({ codec_name: "h264", extradata: Buffer.from("0164001eff", "hex") }), "avc1.64001E");
  assert.equal(videoCodecFromProbe({ codec_name: "h264", extradata: "\n00000000: 0000 0167 42c0 1e80  ...gB...\n" }), "avc1.42C01E");
});

test("HEVC derives Main10, reversed compatibility flags, tier, level and constraints from hvcC or SPS", () => {
  const config = "2220000000b0000000000078";
  assert.equal(videoCodecFromProbe({ codec_name: "hevc", extradata: Buffer.from(`01${config}`, "hex") }), "hvc1.2.4.H120.B0");
  assert.equal(videoCodecFromProbe({ codec_name: "hevc", codec_tag_string: "hev1", extradata: Buffer.from(`00000001420101${config.replace("2220", "0220")}`, "hex") }), "hev1.2.4.L120.B0");
});

test("audio declarations reflect present streams and AAC object types; unknown codecs fail verification", () => {
  const video = { codec_name: "h264", extradata: Buffer.from("01640028", "hex") };
  assert.equal(codecStringFromProbe(video), "avc1.640028");
  assert.equal(codecStringFromProbe({ ...video, audio_streams: [{ codec_name: "aac", profile: "LC" }] }), "avc1.640028,mp4a.40.2");
  assert.equal(audioCodecFromProbe({ codec_name: "aac", extradata: Buffer.from("2b92", "hex") }), "mp4a.40.5");
  assert.equal(audioCodecFromProbe({ codec_name: "aac", profile: "HE-AACv2" }), "mp4a.40.29");
  assert.equal(audioCodecFromProbe({ codec_name: "aac", profile: "HE-AAC", extradata: Buffer.from("1190", "hex") }), "mp4a.40.5");
  assert.throws(() => audioCodecFromProbe({ codec_name: "aac" }), { statusCode: 422 });
  assert.throws(() => codecStringFromProbe({ ...video, audio_streams: [{ codec_name: "pcm_s16le" }] }), /Unsupported audio codec/);
  assert.throws(() => videoCodecFromProbe({ codec_name: "hevc", profile: "Main 10", level: 120 }), /configuration\/SPS is missing/);
});

test("AV1 does not assume ten-bit Main profile or a fixed level", () => {
  assert.equal(videoCodecFromProbe({ codec_name: "av1", extradata: Buffer.from("81080000", "hex") }), "av01.0.08M.08");
  assert.equal(videoCodecFromProbe({ codec_name: "av1", extradata: Buffer.from("812dc000", "hex") }), "av01.1.13H.10");
});

test("embedded P8.4 advertises its HLG base and Dolby supplemental codec; SDR never inherits that declaration", () => {
  const video = {
    codec_name: "hevc", codec_tag_string: "hvc1", width: 1920, height: 1080,
    avg_frame_rate: "24000/1001", color_transfer: "arib-std-b67",
    extradata: Buffer.from("010220000000b0000000000078", "hex"),
    side_data_list: [{ side_data_type: "DOVI configuration record", dv_profile: 8, dv_level: 3, rpu_present_flag: 1, dv_bl_signal_compatibility_id: 4 }]
  };
  const attributes = hlsAttributesFromProbe(video);
  assert.equal(attributes.CODECS, "hvc1.2.4.L120.B0");
  assert.equal(attributes["SUPPLEMENTAL-CODECS"], "dvh1.08.03/db4h");
  assert.throws(() => hlsAttributesFromProbe({ ...video, codec_tag_string: "dvh1" }), /HEVC base-layer sample entry/);
  assert.equal(attributes["VIDEO-RANGE"], "HLG");
  assert.equal(attributes["FRAME-RATE"], "23.976");
  const p5 = { ...video, side_data_list: [{ ...video.side_data_list[0], dv_profile: 5 }] };
  assert.throws(() => videoCodecFromProbe(p5), /requires a dvh1\/dvhe/);
  assert.equal(videoCodecFromProbe({ ...p5, codec_tag_string: "dvh1" }), "dvh1.05.03");
  const sdr = hlsAttributesFromProbe({ ...video, codec_name: "h264", extradata: Buffer.from("01640028", "hex"), side_data_list: [], color_transfer: "bt709" }, { hlsVideoRange: "HLG" });
  assert.equal(sdr["VIDEO-RANGE"], "SDR");
  assert.equal(sdr["SUPPLEMENTAL-CODECS"], undefined);
});
