const os = require("node:os");
const { execFile } = require("node:child_process");
const { fail } = require("./video-worker-protocol.cjs");

// A checkpoint and its event tail are committed in the same journal rename.
// Percentages and host samples only live in memory, never in the retry log.
const MESSAGING = "video-blog/events/1";
const stages = new Set(["probing", "packaging", "transcoding", "converting_sdr", "converting_imf", "checking_media"]);
const workerEvents = new Set([...stages, "receiving", "sealed", "processing", "ready", "failed", "recovered"]);
const limit = 64;

function appendEvent(record, type, at, code) {
  const events = record.events || [];
  const event = { sequence: (events.at(-1)?.sequence || 0) + 1, type, at };
  if (code) event.code = code;
  return [...events.slice(1 - limit), event];
}

function metrics(sample) {
  if (!stages.has(sample?.stage)) return;
  const value = { stage: sample.stage };
  for (const key of ["percent", "fps", "speed", "remainingSeconds", "seconds", "bytesPerSecond"]) {
    const n = sample[key];
    if (Number.isFinite(n) && n >= 0 && n <= (key === "percent" ? 100 : Number.MAX_SAFE_INTEGER)) value[key] = n;
  }
  return value;
}

function resources(input) {
  const result = {};
  for (const key of ["cpu", "memory", "gpu", "gpuMemory"]) {
    const n = input?.[key];
    if (Number.isFinite(n) && n >= 0 && n <= 100) result[key] = n;
  }
  return result;
}

// Host-wide counters, sampled on demand. Multiple jobs share one sample.
// Missing vendor tooling leaves the GPU fields absent, never a synthetic 0%.
function createResourceSampler(now = Date.now) {
  let last, sampled, next = 0, probing = false;
  let gpu = {};
  return () => {
    const time = now();
    if (sampled && time < next) return sampled;
    next = time + 3000;
    let idle = 0, total = 0;
    for (const { times } of os.cpus()) {
      idle += times.idle;
      total += Object.values(times).reduce((a, b) => a + b, 0);
    }
    sampled = { memory: Math.round(100 * (1 - os.freemem() / os.totalmem())), ...gpu };
    if (last && total > last.total) sampled.cpu = Math.round(100 * (1 - (idle - last.idle) / (total - last.total)));
    last = { idle, total };
    if (!probing && process.platform !== "darwin") {
      probing = true;
      execFile("nvidia-smi", ["--query-gpu=utilization.gpu,memory.used,memory.total", "--format=csv,noheader,nounits"],
        { windowsHide: true, timeout: 1500, maxBuffer: 8192 }, (error, stdout) => {
          probing = error?.code === "ENOENT";
          gpu = {};
          if (error) return;
          for (const line of stdout.trim().split(/\r?\n/)) {
            const [usage, used, size] = line.split(",").map(Number);
            if (Number.isFinite(usage) && usage >= 0 && usage <= 100) gpu.gpu = Math.max(gpu.gpu || 0, usage);
            if (size > 0 && used >= 0 && used <= size) gpu.gpuMemory = Math.max(gpu.gpuMemory || 0, Math.round(100 * used / size));
          }
        });
    }
    return sampled;
  };
}

// Consumers that missed the bounded history recover from the current snapshot.
// Re-read after waiting: a completion may have replaced the whole record.
function createTaskFeed(sampleHost = createResourceSampler()) {
  const listeners = new Map();
  const live = new Map();
  function wake(id, type) {
    // A waiting reader resumes before the awaiting reporter. Replace the
    // previous phase's sample in the same turn that publishes the journal.
    if (stages.has(type)) live.set(id, { stage: type });
    else if (type === "ready" || type === "failed") live.delete(id);
    for (const done of listeners.get(id) || []) done();
  }
  function clear(id) {
    live.delete(id);
    wake(id);
  }
  function sample(id) {
    const item = live.get(id);
    if (!item) return;
    return { ...item, resources: item.resources || sampleHost() };
  }
  function reporter(id, onStage) {
    return {
      stage: onStage,
      update(data) {
        live.set(id, data);
      }
    };
  }
  async function read(id, current, params, res) {
    const after = Number(params.get("after") ?? 0);
    const wait = Number(params.get("wait") ?? 0);
    if (!Number.isSafeInteger(after) || after < 0 || !Number.isSafeInteger(wait) || wait < 0 || wait > 10000) {
      throw fail(400, "Invalid task event cursor or wait.");
    }
    const initial = current();
    if (!initial) throw fail(404, "Unknown task.");
    const pending = ["queued", "processing"].includes(initial.state);
    if (wait && pending && after === (initial.events?.at(-1)?.sequence || 0) && !res.destroyed) {
      const set = listeners.get(id) || new Set();
      if (set.size >= 32) throw fail(429, "Too many task subscriptions.");
      listeners.set(id, set);
      await new Promise(resolve => {
        const timer = setTimeout(done, wait);
        function done() {
          clearTimeout(timer);
          res.off("close", done);
          set.delete(done);
          if (!set.size) listeners.delete(id);
          resolve();
        }
        set.add(done);
        res.once("close", done);
      });
    }
    const record = current();
    if (!record) throw fail(404, "Unknown task.");
    const events = record.events || [];
    const latestSequence = events.at(-1)?.sequence || 0;
    const reset = after > latestSequence || after < (events[0]?.sequence || 1) - 1;
    return { state: record.state, phase: record.phase, assigned: record.assigned, latestSequence, reset,
      events: reset ? events : events.filter(e => e.sequence > after), activity: sample(id) };
  }
  return { reporter, read, wake, clear, sample, sampleHost, live };
}

// The peer only supplies allowlisted event names and numeric measurements.
// A remote event never authorizes storage, deletion or a CMS transition.
function remoteDelta(data, after) {
  if (!Array.isArray(data?.events) || data.events.length > limit || !Number.isSafeInteger(data.latestSequence) ||
      data.latestSequence < 0 || typeof data.reset !== "boolean") throw fail(502, "节点事件格式无效。");
  let cursor = data.reset ? data.latestSequence - data.events.length : after;
  const events = [];
  for (const event of data.events) {
    if (!workerEvents.has(event?.type) || event.sequence !== ++cursor || cursor < 1 || (!Number.isSafeInteger(event.at) || event.at < 0 || event.at > 8640000000000000)) {
      throw fail(502, "节点事件顺序或类型无效。");
    }
    events.push({ type: event.type, at: event.at });
  }
  if (cursor !== data.latestSequence) throw fail(502, "节点事件缺失。");
  const activity = metrics(data.activity);
  if (activity) activity.resources = resources(data.activity.resources);
  return { cursor, events, activity, reset: data.reset };
}

function transferMeter(reporter, stage, total) {
  if (!reporter || total <= 0) return;
  const start = performance.now();
  let previous = start, transferred = 0;
  return bytes => {
    transferred += bytes;
    const now = performance.now();
    if (now - previous < 500 && transferred < total) return;
    previous = now;
    const bytesPerSecond = transferred * 1000 / Math.max(1, now - start);
    reporter.update({ stage, percent: Math.min(100, Math.floor(transferred * 100 / total)),
      bytesPerSecond, remainingSeconds: Math.ceil(Math.max(0, total - transferred) / bytesPerSecond) });
  };
}

function trackFfmpeg(stream, reporter, stage, duration) {
  let pending = "", fields = {};
  stream.setEncoding("utf8");
  stream.on("data", chunk => {
    const lines = (pending + chunk).split(/\r?\n/);
    pending = lines.pop().slice(-1024);
    for (const line of lines) {
      const [name, raw] = line.split("=");
      if (name === "progress") {
        const seconds = Math.max(0, fields.out_time_us / 1e6);
        const percent = duration > 0 ? Math.min(100, Math.floor(100 * seconds / duration)) : undefined;
        const remainingSeconds = duration > 0 && fields.speed > 0 ? Math.ceil(Math.max(0, duration - seconds) / fields.speed) : undefined;
        reporter.update(metrics({ stage, seconds, fps: fields.fps, speed: fields.speed, percent, remainingSeconds }));
        fields = {};
      } else if (["out_time_us", "fps", "speed"].includes(name)) fields[name] = Number(raw?.trim().replace(/x$/, ""));
    }
  });
}

module.exports = { MESSAGING, appendEvent, createTaskFeed, remoteDelta, resources, trackFfmpeg, transferMeter };
