const crypto = require("node:crypto");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const { Readable, Transform } = require("node:stream");
const { pipeline } = require("node:stream/promises");
const { setTimeout: pause } = require("node:timers/promises");
const { transferMeter } = require("./video-task-events.cjs");
const { saveJournal, linkOrCopy } = require("./video-spool.cjs");
const { DELIVERY, CONTENT_LIMITS, JOB_ID, fail, workerFailure, validRelative, batches, receiveFiles, sourceDigests } = require("./video-worker-protocol.cjs");

const hash = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);

function verifyReport(part, transcode) {
  const report = part?.verification?.content;
  const variants = part?.verification?.hlsVariants;
  if (report?.status !== "passed" || !Array.isArray(report.video) || !Array.isArray(report.audio) ||
      !Array.isArray(variants) || !variants.length) throw fail(502, "缺少完整的视频内容校验报告。");
  const intermediate = Boolean(part.imfProbe || part.kind === "derivative");
  const expected = variants.length + Number(intermediate);
  const videos = report.video.filter(item => !item?.alternate);
  if (videos.length !== expected || (intermediate && (videos[0]?.uri || videos[0]?.frames !== videos[1]?.frames))) {
    throw fail(502, "视频校验记录与交付版本不匹配。");
  }
  // The intermediate MP4, when present, has its own audio check. Do not
  // allow it or an alternate audio group to stand in for the HLS track.
  const audio = report.audio.filter(item => !item?.alternate);
  const tracks = part.outputProbe?.audio_streams?.length || 0;
  let cursor = 0;
  for (let i = 0; i < expected; i++) {
    const index = i - Number(intermediate);
    const variant = variants[index];
    const count = index < 0 ? (part.imfProbe || part.probe)?.audio_streams?.length ?? 0 : variant?.audioTracks;
    if (index >= 0 && (!variant?.uri || videos[i]?.uri !== variant.uri)) {
      throw fail(502, "播放列表路径与节点校验记录不符。");
    }
    if (!Number.isSafeInteger(count) || count < 0 || (index === 0 && count !== tracks) || count > audio.length - cursor) {
      throw fail(502, "节点校验记录缺少交付的音视频轨道。");
    }
    for (let track = 0; track < count; track++) {
      const item = audio[cursor++];
      if (item?.uri !== variant?.uri || item?.track !== track) throw fail(502, "节点音频校验记录与轨道不匹配。");
    }
  }
  if (cursor !== audio.length) throw fail(502, "节点音频校验记录与轨道数量不符。");
  for (const [i, check] of report.video.entries()) {
    if (!Number.isSafeInteger(check?.frames) || check.frames < 1 ||
        !Number.isFinite(check.maxSkew) || check.maxSkew < 0 || check.maxSkew > CONTENT_LIMITS.maxSkew + 1e-7) {
      throw fail(502, "视频帧数或时间轴校验不合格。");
    }
    const variant = variants[i - Number(intermediate)];
    // Only the generated secondary AVC variant can use a reference comparison
    // beside an exact copy. A conversion field cannot downgrade the original.
    const compatibility = Boolean(variant?.conversion);
    if (compatibility && (i !== 1 || intermediate || transcode || variant.conversion.intent !== "sdr_to_bt709" ||
        variant.uri !== "avc/media.m3u8" || !/^avc1\./.test(variant.attributes?.CODECS) ||
        check.uri !== variant.uri || check.frames !== videos[0].frames || variant.audioTracks !== tracks)) {
      throw fail(502, "H.264 兼容流与原始视频的校验记录不一致。");
    }
    if (transcode || (intermediate && i === 0) || compatibility) {
      if (check.method !== "reference" || !Number.isFinite(check.minPsnr) || check.minPsnr < CONTENT_LIMITS.minPsnr) {
        throw fail(502, "缺少有效的转码参考画面校验。");
      }
    } else if (check.method !== "decoded-sha256" || !hash(check.sequenceSha256)) {
      throw fail(502, "缺少解码像素序列摘要。");
    }
  }
  if (report.audio.some(item => !Number.isSafeInteger(item?.channels) || item.channels < 1 ||
      !Number.isSafeInteger(item.samples) || item.samples < 1 ||
      !Number.isFinite(item.maxSkew) || item.maxSkew < 0 || item.maxSkew > CONTENT_LIMITS.maxSkew ||
      !Number.isFinite(item.minCorrelation) || item.minCorrelation < CONTENT_LIMITS.minCorrelation || item.minCorrelation > 1)) {
    throw fail(502, "缺少有效的音频校验报告。");
  }
}

function checkDelivery(result, direct, inputs, outputLimit, transcode) {
  if (result?.version !== DELIVERY || result.id !== direct.id || !JOB_ID.test(result.receipt) ||
      !Array.isArray(result.sources) || result.sources.length !== inputs.length ||
      !Array.isArray(result.outputs) || !result.outputs.length || result.outputs.length > 50000) {
    throw fail(502, "交付清单版本、任务或文件数量不匹配。");
  }
  for (const [index, source] of result.sources.entries()) {
    const input = inputs[index];
    if (source?.field !== input.field || source.name !== input.name || source.size !== input.size ||
        !hash(source.sha256) || source.chunkRoot !== direct.roots[index]) throw fail(502, "交付的原片与浏览器确认的素材不一致。");
  }
  const paths = new Map();
  let total = 0;
  for (const output of result.outputs) {
    if (!["primary", "secondary"].includes(output?.group) || !validRelative(output.name) ||
        !Number.isSafeInteger(output.size) || output.size < 0 || !hash(output.sha256)) throw fail(502, "无效的交付文件。");
    const key = output.group + "/" + output.name.toLowerCase().normalize("NFC");
    if (paths.has(key)) throw fail(502, "交付文件重复。");
    paths.set(key, output);
    total += output.size;
    if (!Number.isSafeInteger(total) || total > outputLimit) throw fail(413, "交付文件超过主站接收上限。");
  }
  if (result.secondary?.failed || (!result.secondary && result.outputs.some(file => file.group === "secondary"))) {
    throw fail(502, "交付的版本不完整。");
  }
  for (const group of result.secondary ? ["primary", "secondary"] : ["primary"]) {
    const part = result[group];
    const master = paths.get(group + "/master.m3u8");
    if (master?.name !== "master.m3u8" || !master.size || master.sha256 !== part?.verification?.playlistSha256) {
      throw fail(502, "交付缺少与校验记录对应的主播放列表。");
    }
    verifyReport(part, group === "primary" && transcode);
  }
}

async function verifyFile(file, signal) {
  if (file.chunkRoot) {
    const hashes = await sourceDigests(file.target, file.size, signal, file.chunkBytes);
    return hashes.chunkRoot === file.chunkRoot && hashes.sha256 === file.sha256;
  }
  const hash = crypto.createHash("sha256");
  for await (const chunk of fs.createReadStream(file.target, { signal, highWaterMark: 256 * 1024 })) hash.update(chunk);
  return hash.digest("hex") === file.sha256;
}

async function resumeFile(file, length, index, fetchFiles, signal, measure) {
  if (length < file.size) {
    const response = await fetchFiles(String(index), length);
    if (length && (response.status !== 206 ||
        response.headers.get("content-range") !== "bytes " + length + "-" + (file.size - 1) + "/" + file.size)) {
      await response.body?.cancel();
      throw fail(502, "节点不支持从已确认的位置恢复回传。");
    }
    let bytes = length;
    await pipeline(Readable.fromWeb(response.body), new Transform({
      transform(data, _, done) {
        bytes += data.length;
        measure?.(data.length);
        if (bytes > file.size) return done(fail(413, "节点返回了超出清单的字节。"));
        done(null, data);
      }
    }), fs.createWriteStream(file.target, { flags: "a", mode: 0o600, flush: true }), { signal });
    if (bytes !== file.size) throw Object.assign(fail(502, "回传中断。"), { workerTemporary: true });
  }
  if (length > file.size || !await verifyFile(file, signal)) {
    await fsp.rm(file.target, { force: true });
    throw fail(502, "交付文件摘要不符，已阻止发布。");
  }
}

// Originals are immutable. Rebuilding a rendition may put different bytes
// at the same ordinal, so only resume outputs with the same expected hash.
async function receiveDelivery(result, direct, files, folder, fetchFiles, signal, reporter) {
  const entries = [...result.sources, ...result.outputs].map((file, index) => ({
    size: file.size, sha256: file.sha256, chunkBytes: direct.chunkBytes, chunkRoot: index < files.length ? file.chunkRoot : undefined,
    target: path.join(direct.directory, index < files.length ? String(index) : index + "-" + file.sha256)
  }));
  await fsp.mkdir(direct.directory, { recursive: true, mode: 0o700 });
  const existing = new Set(await fsp.readdir(direct.directory));
  const originals = new Map(result.sources.map((source, i) => [source.sha256, entries[i]]));
  let reusedBytes = 0;
  let needed = entries.reduce((sum, item) => sum + item.size, 0);
  for (const [index, item] of entries.entries()) {
    const source = originals.get(item.sha256);
    if (index >= files.length && source?.size === item.size) {
      // In an uploaded HLS package the init files and media fragments
      // frequently survive unchanged. Their original bytes are verified
      // first, so Linux can reproduce those outputs without a second GET.
      item.reuse = source.target;
      reusedBytes += item.size;
    } else if (existing.delete(path.basename(item.target))) {
      item.received = (await fsp.stat(item.target)).size;
      needed -= Math.min(item.size, item.received);
    }
  }
  for (const name of existing) {
    if (/^\d+(?:-[a-f0-9]{64})?$/.test(name)) await fsp.rm(path.join(direct.directory, name), { force: true });
  }
  const free = await fsp.statfs(direct.directory);
  if (free.bavail * free.bsize < needed + 64 * 1024 ** 2) throw fail(507, "主站没有足够空间暂存交付包。");
  const measure = transferMeter(reporter, "retrieving", needed - reusedBytes);
  try {
    for (let first = 0; first < entries.length;) {
      const file = entries[first];
      if (file.reuse || file.received !== undefined) {
        if (!file.reuse) await resumeFile(file, file.received, first, fetchFiles, signal, measure);
        first++;
        continue;
      }
      let limit = first + 1;
      while (limit < entries.length && !entries[limit].reuse && entries[limit].received === undefined) limit++;
      for (const batch of batches(entries, true, first, limit)) {
        const response = await fetchFiles(batch.suffix, 0);
        await receiveFiles(Readable.fromWeb(response.body), batch.files, signal, true, measure);
      }
      first = limit;
    }
  } catch (error) {
    if (["UND_ERR_SOCKET", "ECONNRESET", "ERR_STREAM_PREMATURE_CLOSE", "UND_ERR_BODY_TIMEOUT"].includes(
      error.cause?.code ?? error.code)) error.workerTemporary = true;
    throw error;
  }

  const directories = new Set();
  for (const [i, file] of entries.entries()) {
    if (i < files.length) {
      await linkOrCopy(file.target, files[i].tempPath);
      continue;
    }
    const output = result.outputs[i - files.length];
    const target = path.join(folder, output.group, output.name);
    const dir = path.dirname(target);
    if (!directories.has(dir)) {
      await fsp.mkdir(dir, { recursive: true });
      directories.add(dir);
    }
    if (file.reuse) await fsp.copyFile(file.reuse, target, fs.constants.COPYFILE_FICLONE);
    else await linkOrCopy(file.target, target);
  }
  // Keep the transport manifest beside the private session journal. The
  // original filename comes from the browser, even for reserved device names.
  const sources = result.sources.map((source, i) => ({ ...source, originalName: files[i].originalName }));
  const summary = {
    version: DELIVERY, originals: files.length, outputs: result.outputs.length, reusedBytes,
    bytes: entries.reduce((sum, file) => sum + file.size, 0),
    manifestSha256: crypto.createHash("sha256").update(JSON.stringify([sources, result.outputs])).digest("hex")
  };
  await saveJournal(path.join(direct.directory, "..", "delivery.json"), {
    ...summary, id: result.id, receipt: result.receipt, sources, outputs: result.outputs,
    primary: result.primary.verification, secondary: result.secondary?.verification
  });
  return summary;
}

async function retrieveDirect({ direct, events, messages, reporter, inputs, files, folder, request, metadata, generateSdr, checkpoint, timeout, outputLimit, signal }) {
  const jobSignal = AbortSignal.any([AbortSignal.timeout(timeout), ...(signal ? [signal] : [])]);
  const job = "/v1/direct/" + direct.id;
  const status = { signal: jobSignal, limit: 24 * 1024 ** 2 };
  let progress = await request(job + "/run", { ...status, method: "POST", json: { generateSdr, attempt: direct.attempt } });
  if (events && progress?.state !== "processing") progress = await events(request, job, messages, jobSignal, progress);
  while (progress?.state === "processing") {
    // A healthy long poll consumes this interval itself. Bound requests
    // even when an older worker immediately repeats a stale status.
    const started = performance.now();
    progress = events ? await events(request, job, messages, jobSignal) : await request(job + "/wait", status);
    const delay = 1000 - (performance.now() - started);
    if (progress?.state === "processing" && delay > 0) await pause(delay, undefined, { signal: jobSignal });
  }
  // A reboot with unfinished output resets just the computation. The next
  // drain reattaches to the same sealed inbox with the same attempt ID.
  if (progress?.state === "sealed") throw Object.assign(fail(503, "节点正在恢复。"), { workerTemporary: true });
  if (progress?.state !== "ready") {
    if (["encoder", "rotation"].includes(progress?.code)) throw workerFailure(progress.code);
    if (progress?.code === "journal") throw fail(507, "节点无法保存任务日志。请检查工作盘空间和权限，再重试处理。");
    throw fail(422, progress?.code === "verification" ? "节点内容校验未通过，未发布。请检查原片及节点报告。" : "节点处理失败，原片已保留。");
  }
  const result = progress.result;
  checkDelivery(result, direct, inputs, outputLimit, metadata.mode === "transcode");
  await checkpoint("retrieving");
  result.primary.verification.delivery = await receiveDelivery(result, direct, files, folder, (suffix, start) =>
    request(job + "/files/" + suffix, { signal: jobSignal, timeout, binary: true, start }), jobSignal, reporter);
  await checkpoint("verifying_delivery", undefined, undefined, result.receipt);
  return result;
}

module.exports = { retrieveDirect, verifyReport };
