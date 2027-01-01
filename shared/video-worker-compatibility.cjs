function workerJobRequirements(fields, files, generateSdr = !fields.projectId) {
  const imf = fields.sourceKind === "master_package" &&
    files.some(file => /(?:^|\/)ASSETMAP(?:\.xml)?$/i.test(file.name || file.originalName));
  const paired = files.some(file => file.field === "sdrVideo") || files.filter(file => file.field === "video").length > 1;
  const needsSdr = generateSdr && !paired && (imf || ["hdr10", "hlg", "dolby_vision"].includes(fields.masterType));
  return { imf, paired, needsSdr };
}

// The picker and the API use the same admission rules. The browser only has a
// file manifest, so actual streams are checked again before media processing.
function workerJobIssue(status, fields, files, generateSdr = !fields.projectId) {
  if (status.compatibility === "incompatible") return "protocol";
  if (files.reduce((total, file) => total + (file.field === "cover" ? 0 : file.size), 0) > status.maxBytes) return "size";
  const direct = fields.uploadPath === "direct";
  if (direct && !status.direct) return "direct";
  const features = status.features;
  const { imf, paired, needsSdr } = workerJobRequirements(fields, files, generateSdr);
  if (imf && !features.imf) return "imf";
  if (!imf && fields.masterType === "dolby_vision" && !features.dolbyVision) return "dolbyVision";
  if (fields.mode === "transcode" && !imf && !features.sdrTranscode) return "transcode";
  // Relay supports publishing the original when an optional derivative fails.
  // Direct delivery requires every requested rendition to pass verification.
  if (direct && needsSdr && !features.hdrToSdr) return "hdrToSdr";
  if (!features.multiAudio) {
    // HLS playlists can be preserved verbatim. Generating a new SDR from the
    // package remuxes its audio, which a loose-file probe cannot certify.
    if (fields.sourceKind === "master_package" || (fields.sourceKind === "hls_package" && needsSdr)) return "audioUnknown";
    if ((fields.sourceKind === "embedded" || paired) && (direct || !status.primaryProbe)) return "audioUnknown";
  }
  return null;
}

const workerMessages = {
  zh: {
    rotation: "封装后视频的旋转或镜像信息发生变化，已停止发布。请更新节点的 FFmpeg 并重试，SDR 素材也可选择转码。",
    protocol: "节点协议不匹配或缺少 FFmpeg / FFprobe。请升级节点或检查媒体工具。",
    size: "本次上传超过处理服务器的容量限制。请换用容量更大的节点。",
    direct: "节点未确认支持直收及内容校验。请改用主服务器中转，或升级节点并检查直收配置。",
    resumeDirect: "原节点不再支持此任务的直收协议。请恢复兼容版本并保留原工作目录，再继续任务。",
    imf: "此节点无法确认支持 IMF。请升级节点并检查 JPEG 2000、zscale 和 libx265。",
    dolbyVision: "此节点无法确认支持 Dolby Vision。请升级节点或选择支持 Dolby Vision 的处理服务器。",
    transcode: "此节点无法确认支持 SDR 转码。请检查 libx264 和转换滤镜，或换用其他节点。",
    hdrToSdr: "直收需要同时生成 SDR。请提供配对 SDR 或换用支持 HDR 转 SDR 的节点。",
    audioUnknown: "无法确认此节点能保留全部音轨。请升级节点或换用其他处理服务器。",
    retryAudio: "无法确认此节点能保留全部音轨。原片已保留，请升级原节点后重试处理。",
    multiAudio: "素材包含多条音轨，此节点无法确认能完整保留。请升级原节点后重试处理。",
    audioProbe: "主站无法核对原片音轨。请检查 FFprobe 和素材，或升级原节点后重试处理。",
    encoder: "节点缺少该素材所需的编码器或滤镜。请检查 FFmpeg 和 GPU 后重试处理。"
  },
  en: {
    rotation: "The packaged video lost its rotation or reflection. Update the worker's FFmpeg and retry, or transcode the SDR source.",
    protocol: "Worker protocol mismatch or missing FFmpeg / FFprobe. Update the worker or check the media tools.",
    size: "These files exceed the worker’s job limit. Choose a worker with a higher limit.",
    direct: "Verified direct uploads are unavailable. Use the primary relay or update the worker and check its upload URL.",
    resumeDirect: "The original worker no longer supports this delivery protocol. Restore a compatible version with the same work directory and resume.",
    imf: "IMF support is unconfirmed. Update the worker and check JPEG 2000, zscale and libx265.",
    dolbyVision: "Dolby Vision support is unconfirmed. Update the worker or choose one with Dolby Vision support.",
    transcode: "SDR transcoding is unconfirmed. Check libx264 and the conversion filters or choose another worker.",
    hdrToSdr: "Direct upload requires an SDR rendition. Add a matching SDR file or choose a worker with HDR to SDR support.",
    audioUnknown: "This worker may lose audio tracks. Update it or choose another processing server.",
    retryAudio: "The source is saved. Update the original worker to preserve all audio tracks, then retry processing.",
    multiAudio: "This video has multiple audio tracks. Update the original worker to preserve them all, then retry processing.",
    audioProbe: "The primary could not verify audio tracks. Check FFprobe and the source or update the worker, then retry.",
    encoder: "The worker lacks a required encoder or filter. Check FFmpeg and the GPU, then retry."
  }
};

module.exports = { workerJobIssue, workerJobRequirements, workerMessages };
