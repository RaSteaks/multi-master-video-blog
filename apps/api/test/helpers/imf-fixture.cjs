const fs = require("node:fs/promises");
const path = require("node:path");
const execFile = require("node:util").promisify(require("node:child_process").execFile);
const id = n => `urn:uuid:00000000-0000-0000-0000-${String(n).padStart(12, "0")}`;

async function createImfFixture(root, ffmpeg, real = false) {
  // Deliberately misleading filenames: ASSETMAP UUID references must win over heuristics.
  const videoPath = path.join(root, "AUDIO_named_video.mxf"), audioPath = path.join(root, "VIDEO_named_audio.mxf");
  if (real) {
    await execFile(ffmpeg, ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc=size=160x96:rate=24",
      "-t", "1", "-c:v", "jpeg2000", "-pix_fmt", "rgb48le", "-color_primaries", "smpte432", "-color_trc", "smpte2084", videoPath]);
    await execFile(ffmpeg, ["-v", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000",
      "-t", "1", "-c:a", "pcm_s24le", "-f", "mxf_opatom", audioPath]);
  } else {
    await fs.writeFile(videoPath, "video"); await fs.writeFile(audioPath, "audio");
  }
  const descriptor = `<RGBADescriptor><PixelLayout>${["Red", "Green", "Blue"].map(c => `<RGBAComponent><Code>Comp${c}</Code><ComponentSize>16</ComponentSize></RGBAComponent>`).join("")}</PixelLayout>
    <ComponentMinRef>0</ComponentMinRef><ComponentMaxRef>65535</ComponentMaxRef>
    <ColorPrimaries>urn:smpte:ul:060e2b34.0401010d.04010101.03060000</ColorPrimaries>
    <TransferCharacteristic>urn:smpte:ul:060e2b34.0401010d.04010101.010a0000</TransferCharacteristic>
    <StoredWidth>160</StoredWidth><StoredHeight>96</StoredHeight><DisplayWidth>160</DisplayWidth><DisplayHeight>80</DisplayHeight><DisplayYOffset>8</DisplayYOffset><ImageAspectRatio>2/1</ImageAspectRatio>
    <MasteringDisplayPrimaries>${[[34000,16000],[13250,34500],[7500,3000]].map(([x,y]) => `<ColorPrimary><X>${x}</X><Y>${y}</Y></ColorPrimary>`).join("")}</MasteringDisplayPrimaries>
    <MasteringDisplayWhitePointChromaticity><X>15635</X><Y>16450</Y></MasteringDisplayWhitePointChromaticity>
    <MasteringDisplayMinimumLuminance>1</MasteringDisplayMinimumLuminance><MasteringDisplayMaximumLuminance>10000000</MasteringDisplayMaximumLuminance></RGBADescriptor>`;
  const resource = (track, encoding, rate, intrinsic, entry, duration) => `<ResourceList><Resource><TrackFileId>${id(track)}</TrackFileId><SourceEncoding>${id(encoding)}</SourceEncoding><EditRate>${rate} 1</EditRate><IntrinsicDuration>${intrinsic}</IntrinsicDuration><EntryPoint>${entry}</EntryPoint><SourceDuration>${duration}</SourceDuration></Resource></ResourceList>`;
  const cpl = `<c:CompositionPlaylist xmlns:c="urn:cpl" xmlns:e="urn:extensions"><Id>${id(1)}</Id><EditRate>24 1</EditRate>
    <EssenceDescriptorList><EssenceDescriptor><Id>${id(10)}</Id>${descriptor}</EssenceDescriptor><EssenceDescriptor><Id>${id(11)}</Id><WAVEPCMDescriptor/></EssenceDescriptor></EssenceDescriptorList>
    <ExtensionProperties><e:MaxCLL>961</e:MaxCLL><e:MaxFALL>34</e:MaxFALL></ExtensionProperties>
    <SegmentList><Segment><SequenceList><MainImageSequence>${resource(2,10,24,24,2,12)}</MainImageSequence><MainAudioSequence>${resource(3,11,48000,48000,4000,24000)}</MainAudioSequence></SequenceList></Segment></SegmentList></c:CompositionPlaylist>`;
  await fs.writeFile(path.join(root, "composition.xml"), cpl);
  const assetMap = `<AssetMap><AssetList>${await Promise.all([[2,videoPath],[3,audioPath],[1,path.join(root,"composition.xml")]].map(async ([n,p]) => `<Asset><Id>${id(n)}</Id><ChunkList><Chunk><Path>${path.basename(p)}</Path><Length>${(await fs.stat(p)).size}</Length></Chunk></ChunkList></Asset>`)).then(a=>a.join(""))}</AssetList></AssetMap>`;
  await fs.writeFile(path.join(root, "ASSETMAP.xml"), assetMap);
  const files = (await fs.readdir(root)).map(filename => ({ filename: `中文文件夹/${filename}`, packagePath: path.join(root,filename) }));
  async function changeCpl(transform) {
    const next = transform(cpl);
    await fs.writeFile(path.join(root,"composition.xml"), next);
    await fs.writeFile(path.join(root,"ASSETMAP.xml"), assetMap.replace(`<Length>${Buffer.byteLength(cpl)}</Length>`, `<Length>${Buffer.byteLength(next)}</Length>`));
  }
  return { root, files, cpl, assetMap, changeCpl };
}

module.exports = { id, createImfFixture };
