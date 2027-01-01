const crypto = require("node:crypto");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { mediaInputArgs, mediaThreadArgs } = require("./resource-io.cjs");
const { CONTENT_LIMITS, fail } = require("./video-worker-protocol.cjs");

function mismatch(message, workerIssue) {
  const error = fail(422, "Media content check failed: " + message);
  if (workerIssue) error.workerIssue = workerIssue;
  throw error;
}

// A verifier can run for hours. Backpressure keeps only a few frames or
// audio blocks in memory. Killing both decoders on an early mismatch also
// prevents a blocked stdout pipe from holding a worker slot indefinitely.
async function* decode(context, file, args, onInfo) {
  const hls = path.extname(file).toLowerCase() === ".m3u8";
  const input = hls ? path.basename(file) : file;
  const command = mediaThreadArgs(["-nostdin", "-nostats", "-hide_banner", "-v", onInfo ? "info" : "error", "-xerror",
    ...mediaInputArgs(input, true), ...args(input)], context.threads);
  context.signal.throwIfAborted();
  const child = spawn(context.ffmpeg, command, { windowsHide: true, ...(hls ? { cwd: path.dirname(file) } : {}) });
  const stop = () => child.kill("SIGKILL");
  context.signal.addEventListener("abort", stop, { once: true });
  let failure, tail = "";
  const closed = new Promise(resolve => {
    child.on("error", error => { failure = error; });
    child.on("close", resolve);
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", data => {
    if (!onInfo) { tail = (tail + data).slice(-1200); return; }
    const lines = (tail + data).split("\n");
    tail = lines.pop().slice(-4096);
    for (const line of lines) {
      const match = /showinfo.*\bn:\s*\d+\s+pts:\s*(-?\d+)/.exec(line);
      if (match) onInfo(Number(match[1]), Number(/\bnb_samples:\s*(\d+)/.exec(line)?.[1]));
    }
  });
  try {
    for await (const chunk of child.stdout) yield chunk;
    const code = await closed;
    context.signal.throwIfAborted();
    if (failure) throw failure;
    if (code !== 0) mismatch("decoder exited " + code + " " + tail.slice(-400));
  } finally {
    context.signal.removeEventListener("abort", stop);
    if (child.exitCode === null && child.signalCode === null) stop();
    await closed;
  }
}

async function* hashes(context, file, format, clock) {
  // FFmpeg 6 and newer builds use different names for the demuxer's
  // clock. Use the probed rational directly instead of rounding to FPS.
  const timeBase = /^[1-9]\d*\/[1-9]\d*$/.test(clock) ? clock.replace("/", ":") : "1:90000";
  const output = decode(context, file, input => ["-noautorotate", "-i", input, "-map", "0:v:0", "-fps_mode", "passthrough",
    "-enc_time_base:v", timeBase, "-c:v", "rawvideo", "-pix_fmt", "+" + format, "-f", "framehash", "-hash", "sha256", "pipe:1"]);
  let rest = "", tick, first;
  for await (const bytes of output) {
    const lines = (rest + bytes.toString("ascii")).split("\n");
    rest = lines.pop();
    for (const line of lines) {
      const base = /^#tb 0:\s*(\d+)\/(\d+)/.exec(line);
      if (base) tick = Number(base[1]) / Number(base[2]);
      if (!line || line.startsWith("#")) continue;
      const parts = line.split(",").map(part => part.trim());
      const pts = Number(parts[2]), duration = Number(parts[3]);
      if (!(tick > 0) || !Number.isSafeInteger(pts) || !Number.isSafeInteger(duration) ||
          !/^[a-f0-9]{64}$/.test(parts[5])) mismatch("invalid decoded frame record");
      first ??= pts;
      yield { digest: parts[5], time: (pts - first) * tick, duration: duration * tick, tick };
    }
  }
  if (rest.trim()) mismatch("truncated frame record");
}

async function* blocks(stream, size, allowTail = false) {
  const block = Buffer.allocUnsafe(size);
  let filled = 0;
  for await (const bytes of stream) {
    let offset = 0;
    while (offset < bytes.length) {
      const length = Math.min(size - filled, bytes.length - offset);
      bytes.copy(block, filled, offset, offset + length);
      offset += length;
      filled += length;
      if (filled === size) {
        yield block;
        filled = 0;
      }
    }
  }
  if (filled && !allowTail) mismatch("incomplete frame");
  if (filled) yield block.subarray(0, filled);
}

async function compareStreams(left, right, compare) {
  let count = 0;
  try {
    while (true) {
      const [a, b] = await Promise.all([left.next(), right.next()]);
      if (a.done && b.done) break;
      compare(a.value, b.value, count++);
    }
  } finally { await Promise.all([left.return(), right.return()]); }
  if (!count) mismatch("empty track");
  return count;
}

function displayMatrix(stream) {
  const matrix = stream.side_data_list?.find(item => /display matrix/i.test(item.side_data_type));
  return matrix?.displaymatrix?.replace(/^\s*\d+:/gm, "").match(/-?\d+/g)?.map(Number);
}

// Raw frame hashes deliberately disable autorotation. Verify the display
// transform separately, including mirroring and non-square source pixels.
function checkCopiedDisplay(before, after) {
  function geometry(stream) {
    const matrix = stream.side_data_list?.find(item => /display matrix/i.test(item.side_data_type));
    const angle = Number(matrix?.rotation ?? stream.tags?.rotate ?? 0);
    const values = displayMatrix(stream);
    const [x, y] = String(stream.sample_aspect_ratio || "").split(":").map(Number);
    return {
      rotation: (angle % 360 + 360) % 360,
      aspect: x > 0 && y > 0 ? x / y : 1,
      matrix: values ?? [65536, 0, 0, 0, 65536, 0, 0, 0, 1073741824]
    };
  }
  const a = geometry(before), b = geometry(after);
  if (a.rotation !== b.rotation || a.matrix.length !== 9 || b.matrix.length !== 9 ||
      a.matrix.some((v, i) => v !== b.matrix[i])) mismatch("display matrix or rotation", "rotation");
  if (a.aspect !== b.aspect) mismatch("sample aspect ratio");
}

async function exactVideo(context, source, output, before, after) {
  checkCopiedDisplay(before, after);
  const format = before.pix_fmt;
  const digest = crypto.createHash("sha256");
  let maxSkew = 0;
  const input = hashes(context, source, format, before.time_base);
  const encoded = hashes(context, output, format, after.time_base);
  const frames = await compareStreams(input, encoded, (a, b, i) => {
    if (!a || !b || a.digest !== b.digest) mismatch("decoded pixels at frame " + i);
    // A muxer can change the time base and apply a constant start offset.
    // Compare actual presentation time, never packet order or nominal FPS.
    const skew = Math.abs(a.time - b.time);
    const tolerance = Math.min(CONTENT_LIMITS.maxSkew, Math.max(a.tick, b.tick)) + 1e-7;
    if (skew > tolerance || (a.duration && b.duration && Math.abs(a.duration - b.duration) > tolerance)) {
      mismatch("timeline at frame " + i);
    }
    maxSkew = Math.max(maxSkew, skew);
    digest.update(a.digest);
  });
  return { method: "decoded-sha256", frames, pixelFormat: format, sequenceSha256: digest.digest("hex"), maxSkew };
}

async function referenceVideo(context, source, output, conversion) {
  // Apply the *same* colour transform and crop to the source. Compare
  // every frame in a common YUV space. This is a gross-content guard for
  // lossy delivery, not a claim of pixel equality or a mastering score.
  const size = 96 * 54 * 3;
  const leftTimes = [], rightTimes = [];
  function samples(file, recipe, times) {
    const filters = [recipe?.filter, "scale=96:54:flags=area", "format=yuv444p", "settb=AVTB",
      "setpts=PTS-STARTPTS", "showinfo=checksum=0"].filter(Boolean);
    return blocks(decode(context, file, input => [
      ...(recipe?.engine === "libplacebo" ? ["-init_hw_device", "vulkan"] : []),
      ...(recipe?.clip ? ["-ss", String(recipe.clip.start), "-t", String(recipe.clip.seconds)] : []),
      "-i", input, "-map", "0:v:0", "-vf", filters.join(","), "-fps_mode", "passthrough",
      "-c:v", "rawvideo", "-pix_fmt", "yuv444p", "-f", "rawvideo", "pipe:1"
    ], pts => times.push(pts)), size);
  }
  let minPsnr = 100, worstFrame = 0;
  const previous = conversion.engine === "libplacebo" ? Buffer.allocUnsafe(size) : null;
  const recheck = new Map();
  function compareFrame(a, b, i, firstPass) {
    let sum = 0;
    for (let j = 0; j < size; j++) sum += (a[j] - b[j]) ** 2;
    const psnr = 10 * Math.log10(255 ** 2 * size / sum);
    if (psnr < CONTENT_LIMITS.minPsnr) {
      // GPU readback can repeat the previous reference at a new PTS.
      // Freeze the actual delivered pixels (at most 1 MiB total). Never
      // shift frames, relax the threshold or re-encode the target.
      if (firstPass && i > 0 && previous?.equals(a) && (recheck.size + 1) * size <= 1024 ** 2) {
        recheck.set(i, Buffer.from(b));
        return;
      }
      mismatch(`reference image at frame ${i} (${psnr.toFixed(2)} dB)`);
    }
    if (psnr < minPsnr) { minPsnr = psnr; worstFrame = i; }
  }
  const frames = await compareStreams(samples(source, conversion, leftTimes), samples(output, null, rightTimes), (a, b, i) => {
    if (!a || !b) mismatch("frame count at " + i);
    compareFrame(a, b, i, true);
    if (previous) a.copy(previous);
  });
  if (leftTimes.length !== frames || rightTimes.length !== frames) mismatch("incomplete presentation timestamps");
  let maxSkew = 0;
  for (let i = 0; i < frames; i++) {
    const skew = Math.abs(leftTimes[i] - rightTimes[i]) / 1e6;
    if (skew > CONTENT_LIMITS.maxSkew) mismatch("reference timeline at frame " + i);
    maxSkew = Math.max(maxSkew, skew);
  }
  // Adaptive tone mapping depends on preceding frames. Recreate its
  // history from the beginning twice and require both independent checks
  // to pass at exactly the original timestamps, including for stills.
  for (let pass = 0; recheck.size && pass < 2; pass++) {
    const times = [];
    let index = 0, found = 0;
    for await (const reference of samples(source, conversion, times)) {
      const target = recheck.get(index);
      if (target) {
        compareFrame(reference, target, index, false);
        if (++found === recheck.size) break;
      }
      index++;
    }
    if (found !== recheck.size || [...recheck.keys()].some(i => times[i] !== leftTimes[i])) mismatch("reference recheck timing");
  }
  return { method: "reference", frames, minPsnr, worstFrame, maxSkew, grid: "96x54", engine: conversion.engine,
    recheckedFrames: recheck.size };
}

const AUDIO_RATE = 8000;
function correlation(a, b, stride, channel, lag, step) {
  let aa = 0, bb = 0, ab = 0, n = 0;
  const end = Math.min(a.length / stride, b.length / stride - lag);
  for (let i = Math.max(0, -lag); i < end; i += step) {
    const u = a.readInt16LE(i * stride + channel * 2);
    const v = b.readInt16LE((i + lag) * stride + channel * 2);
    aa += u * u;
    bb += v * v;
    ab += u * v;
    n++;
  }
  // Silence has no meaningful correlation or alignment peak.
  if (!n || Math.max(aa, bb) < n * 48 ** 2) return null;
  return aa && bb ? 2 * ab / (aa + bb) : 0;
}

function alignment(a, b, stride, channel, bound, expected) {
  let best = -Infinity, delay = 0;
  // A tone has many equivalent peaks. Try the measured audio/video offset
  // first, allowing a half millisecond for container timestamp rounding.
  const radius = Math.ceil(AUDIO_RATE / 2000);
  for (let shift = Math.max(-bound, expected - radius); shift <= Math.min(bound, expected + radius); shift++) {
    const score = correlation(a, b, stride, channel, shift, 1);
    if (score != null && score > best) { best = score; delay = shift; }
  }
  if (best >= .9) return delay;
  for (let shift = -bound; shift <= bound; shift++) {
    const score = correlation(a, b, stride, channel, shift, 4);
    if (score != null && score > best) { best = score; delay = shift; }
  }
  return delay;
}

async function audioTrack(context, source, output, before, after, clip, track, outputTrack, skew) {
  const channels = before.channels;
  if (!after || !Number.isInteger(channels) || channels < 1 || channels !== after.channels) mismatch("audio channel count");
  const stride = channels * 2;
  const tolerance = Math.ceil(AUDIO_RATE * CONTENT_LIMITS.maxSkew);
  const leftClock = { count: 0, breaks: [] }, rightClock = { count: 0, breaks: [] };
  function samples(file, range, index, clock) {
    return blocks(decode(context, file, input => [
      "-copyts",
      ...(range ? ["-ss", String(range.start), "-t", String(range.seconds)] : []),
      "-i", input, "-map", "0:a:" + index, "-af", `aresample=${AUDIO_RATE}:async=0,asettb=1/${AUDIO_RATE},ashowinfo`,
      "-ar", String(AUDIO_RATE), "-c:a", "pcm_s16le", "-f", "s16le", "pipe:1"
    ], (pts, count) => {
      // PCM alone erases gaps in the middle of a track. Keep only the
      // changes in its presentation clock relative to the decoded samples.
      clock.first ??= pts;
      const offset = pts - clock.first - clock.count;
      if (Math.abs(offset - (clock.breaks.at(-1)?.offset ?? 0)) > tolerance) {
        clock.breaks.push({ at: clock.count, offset });
      }
      clock.count += count;
    }), AUDIO_RATE * stride, true);
  }
  // AAC priming and trailing padding can add short boundary samples. Estimate
  // one constant lag on the first non-silent block and keep it fixed so
  // a later splice or drift cannot silently re-synchronize itself.
  const sampleRate = Math.min(Number(before.sample_rate), Number(after.sample_rate));
  if (!Number.isFinite(sampleRate) || sampleRate < 1) mismatch("audio sample rate");
  const pad = Math.ceil(AUDIO_RATE * 2048 / sampleRate) + 2;
  const expected = Number.isFinite(skew) && !clip ? Math.round(skew * AUDIO_RATE) : 0;
  const second = AUDIO_RATE * stride;
  let left = 0, right = 0, delay, minimum = 1, block = 0;
  let sourceBytes = Buffer.alloc(0), outputBytes = Buffer.alloc(0);

  function compare(a, b, final) {
    for (let channel = 0; channel < channels; channel++) {
      if (delay == null) {
        // A sound that begins only in the lookahead may not have its
        // delayed counterpart yet. The next window includes both onsets.
        const coreA = final ? a : a.subarray(0, second);
        const coreB = final ? b : b.subarray(0, second);
        if (correlation(coreA, coreB, stride, channel, 0, 1) === null) continue;
        const bound = Math.min(pad, Math.floor(Math.min(a.length, b.length) / (stride * 3)));
        delay = alignment(a, b, stride, channel, bound, expected);
      }
      const score = correlation(a, b, stride, channel, delay ?? 0, 1);
      if (score == null) continue;
      if (score < CONTENT_LIMITS.minCorrelation) mismatch("audio content at second " + block);
      minimum = Math.min(minimum, score);
    }
    block++;
  }

  await compareStreams(samples(source, clip, track, leftClock), samples(output, null, outputTrack, rightClock), (a, b) => {
    if (a) { left += a.length / stride; sourceBytes = Buffer.concat([sourceBytes, a]); }
    if (b) { right += b.length / stride; outputBytes = Buffer.concat([outputBytes, b]); }
    if (Math.abs(left - right) > pad) mismatch("audio duration");
    if (Math.min(sourceBytes.length, outputBytes.length) < 2 * second) return;
    // Overlap adjacent windows by the maximum alignment shift. Hold the
    // last full second for EOF so a short tail is never scored against
    // encoder padding alone. Both queues remain bounded by two seconds.
    const end = second + pad * stride;
    compare(sourceBytes.subarray(0, end), outputBytes.subarray(0, end), false);
    sourceBytes = sourceBytes.subarray(second);
    outputBytes = outputBytes.subarray(second);
  });
  if (!left || !right) mismatch("audio duration");
  compare(sourceBytes, outputBytes, true);
  if (leftClock.count !== left || rightClock.count !== right) mismatch("incomplete audio timestamps");
  if (leftClock.breaks.length !== rightClock.breaks.length) mismatch("audio timeline discontinuity");
  let maxSkew = 0;
  for (const [i, a] of leftClock.breaks.entries()) {
    const b = rightClock.breaks[i];
    // Allow codec priming at the split point, never a different gap size.
    if (Math.abs(a.at - b.at) > pad || Math.abs(a.offset - b.offset) > tolerance) mismatch("audio timeline drift");
    maxSkew = Math.max(maxSkew, Math.abs(a.offset - b.offset) / AUDIO_RATE);
  }
  return { track, channels, rate: AUDIO_RATE, samples: right, offsetSamples: delay || 0, minCorrelation: minimum,
    maxSkew, discontinuities: leftClock.breaks.length };
}

async function checkMediaContent({ source, output, before, after, conversion, audioSource, audioClip, audioOnly, sourceTrack, ...context }) {
  const video = !audioOnly && (conversion ? await referenceVideo(context, source, output, conversion)
    : await exactVideo(context, source, output, before, after));
  const audio = [];
  const sourceAudio = before.audio_streams || [], outputAudio = after.audio_streams || [];
  if ((audioOnly && !sourceAudio.length) || sourceAudio.length !== outputAudio.length) mismatch("audio track count");
  for (const [index, stream] of sourceAudio.entries()) {
    const next = outputAudio[index];
    const skew = (Number(stream.start_time) - Number(before.start_time)) - (Number(next.start_time) - Number(after.start_time));
    const checked = await audioTrack(context, audioSource || source, output, stream, next, audioClip, sourceTrack ?? index, index, skew);
    // At 16 kHz a single AAC priming frame is already 64 ms. Account for
    // padding only when the waveform independently confirms the same lag.
    if (!audioClip && Number.isFinite(skew)) {
      const priming = next.codec_name === "aac" ? 1024 / Number(next.sample_rate) : 0;
      const measured = checked.offsetSamples / checked.rate;
      const compensation = priming && Math.abs(measured - priming) <= CONTENT_LIMITS.maxSkew ? measured : 0;
      if (Math.abs(skew - compensation) > .06) mismatch("audio/video sync");
    }
    audio.push(checked);
  }
  return { video, audio };
}

module.exports = { checkMediaContent, checkCopiedDisplay, displayMatrix };
