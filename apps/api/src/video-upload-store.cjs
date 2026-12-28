const fsp = require("node:fs/promises");
const path = require("node:path");
const crypto = require("node:crypto");
const { createTaskFeed, appendEvent } = require("./video-task-events.cjs");
const { lockSpool, saveJournal, appendChunk, linkOrCopy } = require("./video-spool.cjs");
const { validRelative, validateHlsPaths, WORKER_IDLE_MS, DIRECT_CHUNK, LEGACY_CHUNK } = require("./video-worker-protocol.cjs");

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
// Only pre-publication transfers can be replayed. CMS writes may have committed even if the response was lost.
const REMOTE_PHASES = new Set(["waiting_worker", "sending", "remote_processing", "retrieving", "verifying_delivery"]);
const FIELDS = new Set(["uploadPath", "processingServerId", "projectId", "replaceMasterId", "sourceKind", "storageTargetId", "dolbyXmlClipName", "title", "slug",
  "description", "tags", "masterType", "label", "mode", "notes", "published", "isDefault", "overwrite"]);
const fail = (statusCode, message) => Object.assign(new Error(message), { statusCode });
const inside = (root, target) => {
  const relative = path.relative(root, target);
  return !relative || (!relative.startsWith("..") && !path.isAbsolute(relative));
};

/** One API process owns this durable spool. Confirmed offsets only advance after fsync. */
function createVideoUploadStore({ root, mediaRoot, maxFileBytes, maxCoverBytes,
  maxTotalBytes = 8 * 1024 ** 3, quotaBytes = 20 * 1024 ** 3, maxSessions = 32,
  chunkBytes = DIRECT_CHUNK, ttlMs = 7 * 24 * 3600_000, processUpload, completeStorage,
  canProcess = () => true, now = Date.now, remoteConcurrency = 2, checkWorker, candidates, discardRelay, directUploads }) {
  const sessions = new Map();
  const feed = createTaskFeed();
  const processorOf = item => item.assigned || item.fields.processingServerId || "local";
  let assigning = false;
  const legacyReservations = new Map();
  const busy = new Set();
  const draining = new Set();
  const activeProjects = new Set();
  let closed = false, timer, unlock, sweeping;
  const folder = id => path.join(root, id);
  const dataPath = (id, index) => path.join(folder(id), `${index}.bin`);

  async function save(session, remote) {
    const previous = sessions.get(session.id);
    const changed = previous?.state !== session.state || previous?.phase !== session.phase;
    if (changed) {
      // The source is still on the primary. Keep the worker's ready output
      // recoverable until our own result or storage checkpoint is durable.
      const relay = session.relayId || (session.admissionUncertain && session.attempt);
      if (discardRelay && relay && (session.phase === "storing" ||
          ["completed", "failed", "interrupted", "canceled"].includes(session.state))) {
        session.pendingRelay = { id: relay, processor: processorOf(session), until: now() + WORKER_IDLE_MS };
        delete session.relayId;
        delete session.admissionUncertain;
      }
      const type = ["failed", "interrupted"].includes(session.state) ? session.state : session.phase;
      session.events = appendEvent(session, type, now(), session.failureCode);
    } else if (previous?.direct && !session.direct && session.sourcesReleased) {
      session.events = appendEvent(session, "released", now());
    }
    await saveJournal(path.join(folder(session.id), "session.json"), session);
    sessions.set(session.id, session);
    if (remote) {
      if (remote.activity) feed.live.set(session.id, remote.activity);
      else feed.live.delete(session.id);
    }
    if (session.state !== "processing") feed.clear(session.id);
    else if (changed || session.events !== previous?.events) feed.wake(session.id, session.events.at(-1).type);
  }

  function get(id) {
    if (!UUID.test(id)) throw fail(404, "Upload session not found.");
    const session = sessions.get(id);
    if (!session) throw fail(404, "Upload session not found or expired.");
    if (session.expiresAt <= now() && !["queued", "processing"].includes(session.state) && !session.direct) {
      throw fail(410, "Upload session expired. Start a new upload.");
    }
    return session;
  }

  function canRetry(session) {
    return session.state === "failed" && (session.phase === "storing" || REMOTE_PHASES.has(session.phase) ||
      (Boolean(session.direct) && ["queued", "processing"].includes(session.phase)));
  }

  function deliveryReview(session) {
    if (session.reviewedAt !== undefined) return session.direct ? "releasing" : "released";
    if (!session.direct) return;
    // A confirmed primary can coexist with an uncertain secondary. Never
    // infer archive ownership from timeout, TTL or the browser bookmark.
    if (session.state === "interrupted" || (session.state === "failed" && session.phase === "derivatives")) return "required";
    const result = session.result;
    if (session.state === "completed" && (result?.processingInterrupted || result?.sourcesRetained ||
        result?.companionSdr?.status === "failed" || result?.sdrDerivative?.status === "failed")) return "required";
  }

  function view(session) {
    return { id: session.id, state: session.state, phase: session.phase,
      assigned: session.assigned, activity: feed.sample(session.id), events: session.events || [],
      relayReleasePending: Boolean(session.pendingRelay),
      canRetryProcessing: canRetry(session), deliveryReview: deliveryReview(session),
      expiresAt: session.expiresAt, chunkBytes: session.chunkBytes, fields: session.fields,
      files: session.files.map(({ chunks, ...file }) => file),
      result: session.result || null, error: session.error || null };
  }

  async function exclusive(id, operation) {
    if (busy.has(id)) throw fail(409, "This upload is being updated. Refresh its offset and retry.");
    busy.add(id);
    try { return await operation(); } finally { busy.delete(id); }
  }

  function manifest(input) {
    if (!input || !input.fields || typeof input.fields !== "object" || Array.isArray(input.fields) ||
        !Array.isArray(input.files) || !input.files.length || input.files.length > 500) {
      throw fail(400, "A video upload requires metadata and 1–500 files.");
    }
    const fields = {};
    for (const key of Object.keys(input.fields).sort()) {
      if (!FIELDS.has(key) || typeof input.fields[key] !== "string" || input.fields[key].length > 65536) {
        throw fail(400, "Invalid upload metadata.");
      }
      fields[key] = input.fields[key];
    }
    if (fields.processingServerId === "auto" && (!candidates || fields.uploadPath)) {
      throw fail(400, "自动分配仅适用于主站中转任务。");
    }
    const counts = {};
    if (fields.uploadPath !== undefined && (fields.uploadPath !== "direct" || !directUploads ||
        !fields.processingServerId || fields.processingServerId === "local")) {
      throw fail(400, "节点直收需要选择已配置的处理节点。");
    }
    const files = input.files.map(file => {
      if (!file || !["video", "sdrVideo", "cover", "masterPackage"].includes(file.field) ||
          typeof file.name !== "string" || !file.name || file.name.length > 1024 ||
          /[\\:\0]/.test(file.name) || file.name.split("/").some(part => !part || part === "." || part === "..") ||
          (file.field !== "masterPackage" && file.name.includes("/")) ||
          !Number.isSafeInteger(file.size) || file.size < 1 ||
          file.size > (file.field === "cover" ? maxCoverBytes : maxFileBytes) ||
          typeof file.fingerprint !== "string" || !/^[a-f0-9]{64}$/.test(file.fingerprint)) {
        throw fail(400, "Invalid upload file, path, fingerprint or size.");
      }
      // Renaming package members could break playlist and ASSETMAP references.
      if (file.field === "masterPackage" && fields.sourceKind !== "hls_package" &&
          fields.processingServerId && fields.processingServerId !== "local" && !validRelative(file.name)) {
        throw fail(400, "素材包包含处理节点不支持的文件路径，请先更名并更新包内引用。");
      }
      counts[file.field] = (counts[file.field] || 0) + 1;
      return { field: file.field, name: file.name, size: file.size,
        type: String(file.type || "").slice(0, 200), fingerprint: file.fingerprint };
    });
    if ((counts.video || 0) > 2 || (counts.sdrVideo || 0) > 1 || (counts.cover || 0) > 1 ||
        (counts.video && counts.masterPackage) || (counts.video === 2 && counts.sdrVideo) ||
        (fields.sourceKind === "embedded" ? !counts.video : !counts.masterPackage)) {
      throw fail(400, "Invalid video/package file combination.");
    }
    if (fields.sourceKind === "hls_package") {
      validateHlsPaths(files.filter(file => file.field === "masterPackage").map(file => file.name));
    }
    const total = files.reduce((sum, file) => sum + file.size, 0);
    if (!Number.isSafeInteger(total) || total > maxTotalBytes) throw fail(413, "Upload exceeds the session size limit.");
    return { fields, files, total };
  }

  async function cleanup(retryDelivery = false) {
    for (let session of sessions.values()) {
      if (closed) break;
      if (session.pendingRelay && !busy.has(session.id)) {
        if (retryDelivery || session.pendingRelay.until <= now()) {
          await exclusive(session.id, () => releaseRelay(session));
          session = sessions.get(session.id);
        }
      }
      if (retryDelivery && session.direct && session.state === "receiving" &&
          session.expiresAt <= now() && !busy.has(session.id)) {
        await exclusive(session.id, async () => {
          // A disappeared browser can otherwise occupy an empty reservation
          // forever. Any received media or valid grant prevents expiration.
          const empty = await directUploads.expireEmpty(session).catch(error => {
            console.error("[video-upload] Could not verify empty worker inbox:", error.message);
            return false;
          });
          if (!empty) return save({ ...session, expiresAt: now() + ttlMs });
          await fsp.rm(folder(session.id), { recursive: true, force: true });
          sessions.delete(session.id);
        });
        continue;
      }
      if (!busy.has(session.id) && !["receiving", "queued", "processing"].includes(session.state)) {
        if (session.state === "canceled" && session.prepared) {
          await exclusive(session.id, async () => {
            if (!await discardUnpublishedFiles(session)) return;
            const empty = session.fields.uploadPath === "direct" && !session.files.some(file => file.field === "cover" && file.offset);
            await save({ ...session, prepared: undefined, sourcesReleased: empty || session.sourcesReleased });
          });
          continue;
        }
        if (session.cleanupPublications || (session.state === "completed" && !session.sourcesReleased &&
            !session.direct && ["oss", "nas"].includes(session.result?.storage))) {
          await exclusive(session.id, () => cleanCompletedUpload(session));
        }
        if (retryDelivery && session.direct && !busy.has(session.id)) {
          await exclusive(session.id, () => releaseDirect(sessions.get(session.id)));
        }
      }
      // Never discard the sole reference to an unacknowledged inbox.
      if (session.direct || session.pendingRelay) continue;
      // The session may still hold the sole durable copy of an unqueued cleanup receipt.
      if (sessions.get(session.id)?.cleanupPublications) continue;
      // Never expire queued or running jobs. Failed/interrupted sources retain the same TTL.
      if (session.expiresAt > now() || ["queued", "processing"].includes(session.state) || busy.has(session.id)) continue;
      await exclusive(session.id, async () => {
        if (!await discardUnpublishedFiles(sessions.get(session.id))) return;
        await fsp.rm(folder(session.id), { recursive: true, force: true });
        sessions.delete(session.id);
      });
    }
  }

  async function discardUnpublishedFiles(session) {
    // The publishing checkpoint drops this private record before the first
    // CMS mutation. Only these uniquely generated local copies can be reclaimed.
    const stage = session.prepared;
    if (!stage) return true;
    const companion = stage.companionInput?.prepared;
    const targets = [stage.archiveDir || stage.sourcePath, companion?.sourcePath];
    for (const part of [stage.finalized, companion?.finalized, stage.remoteSdr?.finalized]) {
      if (part) targets.push(path.dirname(part.playlistPath));
    }
    const project = path.resolve(mediaRoot, stage.metadata.slug);
    try {
      for (const target of new Set(targets.filter(Boolean))) {
        const relative = path.relative(project, target);
        if (!inside(mediaRoot, project) || project === mediaRoot || !inside(project, target) ||
            relative.split(path.sep).length < 2) throw fail(500, "Invalid unpublished staging path.");
        await fsp.rm(target, { recursive: true, force: true });
      }
      return true;
    } catch (error) {
      // Keep this cleanup journal for the next sweep. A temporarily unavailable
      // directory must not stop unrelated uploads or prevent API startup.
      console.error("[video-upload] Unpublished staging cleanup deferred:", session.id, error.message);
      return false;
    }
  }

  async function releaseRelay(session) {
    const pending = session.pendingRelay;
    try {
      // A disconnected relay has a bounded idle lease. A direct inbox has
      // no such timeout and must always receive its separate receipt.
      if (pending.until > now()) await discardRelay(pending.processor, pending.id);
      await save({ ...session, pendingRelay: undefined });
    } catch (error) {
      console.error("[video-upload] Relay cleanup pending:", session.id, error.message);
    }
  }

  async function releaseDirect(session) {
    if (!session.direct || (session.state !== "completed" && session.reviewedAt === undefined) ||
        deliveryReview(session) === "required") return;
    try {
      await directUploads.release(session);
      await fsp.rm(path.join(folder(session.id), "delivery"), { recursive: true, force: true });
      const cover = session.files.findIndex(file => file.field === "cover");
      if (cover >= 0) await fsp.rm(dataPath(session.id, cover), { force: true });
      await save({ ...session, direct: undefined, sourcesReleased: true, expiresAt: now() + ttlMs,
        result: session.result?.sourcesRetained ? { ...session.result, sourcesRetained: false } : session.result });
    } catch (error) {
      // The decision is durable. Only this idempotent ACK is retried.
      console.error("[video-upload] Delivery acknowledgement pending:", error.message);
    }
  }

  async function reviewDelivery(id, confirmation) {
    return exclusive(id, async () => {
      const session = get(id);
      if (session.reviewedAt !== undefined) return view(session);
      if (deliveryReview(session) !== "required" || !session.direct.receipt) {
        throw fail(409, "只有待人工核对且已验收的节点交付可以释放。");
      }
      if (confirmation?.checkedPublication !== true || confirmation?.archivedOriginals !== true) {
        throw fail(400, "请先核对发布结果，确认原片和需要的版本已有独立副本。");
      }
      // Persist the operator's decision before removing either copy. Keep
      // the actual CMS outcome, even when the publication was interrupted.
      await save({ ...session, reviewedAt: now(), expiresAt: now() + ttlMs });
      await releaseDirect(get(id));
      return view(get(id));
    });
  }

  async function cleanCompletedUpload(session) {
    if (session.cleanupPublications) {
      try {
        if (!completeStorage) throw new Error("Re-enable OSS to queue the video cleanup receipt.");
        const localCleanupPending = await completeStorage(session.cleanupPublications, session.id);
        session = { ...session, cleanupPublications: undefined, result: { ...session.result, localCleanupPending } };
        await save(session);
      } catch (error) {
        console.error(`[video-upload] Cleanup receipt deferred: ${error.message}`);
        return;
      }
    }
    // OSS receipts only describe successfully published files. The direct
    // inbox and its staging copies are released separately after an ACK.
    if (session.direct || session.sourcesReleased || session.result?.sourcesRetained || session.result?.processingInterrupted) return;
    // Completion is durable before deleting bytes. A restart retries an interrupted
    // deletion while retaining offsets, checksums and the completed result for tabs.
    for (const [index] of session.files.entries()) await fsp.rm(dataPath(session.id, index), { force: true });
    await save({ ...session, sourcesReleased: true });
  }

  async function create(id, input, beforeCreate) {
    if (!UUID.test(id)) throw fail(400, "Upload ID must be a UUID v4.");
    const validated = manifest(input);
    const signature = crypto.createHash("sha256").update(JSON.stringify(validated)).digest("hex");
    // Pin the negotiated size before the browser uploads a cover or any media.
    const directChunkBytes = sessions.has(id) ? undefined : await beforeCreate?.(validated);
    // Serialize reservations too: concurrent creators cannot overbook the disk quota.
    return exclusive("create", async () => {
      await cleanup();
      if (sessions.has(id)) {
        const existing = get(id);
        if (existing.signature !== signature) throw fail(409, "Upload ID already belongs to different files or metadata.");
        return view(existing);
      }
      const storedSessions = [...sessions.values()].filter(item => !item.sourcesReleased);
      const reserved = storedSessions.reduce((sum, item) => sum + item.total, 0)
        + [...legacyReservations.values()].reduce((sum, bytes) => sum + bytes, 0);
      if (storedSessions.length + legacyReservations.size >= maxSessions || reserved + validated.total > quotaBytes) {
        throw fail(503, "Upload storage is full. Retry after existing sessions expire.");
      }
      const disk = await fsp.statfs(root);
      // Processing can need a second source copy on filesystems without hard links.
      if (disk.bavail * disk.bsize < (reserved + validated.total) * 2 + 64 * 1024 ** 2) {
        throw fail(507, "Insufficient free disk space for this upload.");
      }
      await fsp.mkdir(folder(id), { mode: 0o700 });
      const session = { id, signature, ...validated, chunkBytes: directChunkBytes ?? chunkBytes, state: "receiving", phase: "uploading",
        expiresAt: now() + ttlMs, files: validated.files.map(file => ({ ...file, offset: 0, chunks: [] })) };
      if (session.fields.uploadPath === "direct") {
        // This private ID is independent of the browser-selected session ID.
        session.direct = { id: crypto.randomUUID(), attempt: crypto.randomUUID() };
      }
      try { await save(session); }
      catch (error) { await fsp.rm(folder(id), { recursive: true, force: true }); throw error; }
      return view(session);
    });
  }

  // Legacy multipart uses the same quota and reservation lock as resumable sessions.
  // Reserve before reading a body; keep ownership until its temporary files are gone.
  async function reserveLegacy(bytes, storagePath = root) {
    if (!Number.isSafeInteger(bytes) || bytes <= 0 || bytes > maxTotalBytes) throw fail(413, "Upload exceeds the session size limit.");
    return exclusive("create", async () => {
      await cleanup();
      const storedSessions = [...sessions.values()].filter(item => !item.sourcesReleased);
      const reserved = storedSessions.reduce((sum, item) => sum + item.total, 0)
        + [...legacyReservations.values()].reduce((sum, value) => sum + value, 0);
      if (storedSessions.length + legacyReservations.size >= maxSessions || reserved + bytes > quotaBytes) throw fail(503, "Upload storage is full.");
      const disk = await fsp.statfs(root);
      if (disk.bavail * disk.bsize < (reserved + bytes) * 2 + 64 * 1024 ** 2) throw fail(507, "Insufficient free disk space.");
      // Native/Docker installs can put the legacy spool on another filesystem.
      await fsp.mkdir(storagePath, { recursive: true });
      const spool = await fsp.statfs(storagePath);
      const legacyBytes = [...legacyReservations.values()].reduce((sum, value) => sum + value, 0) + bytes;
      if (spool.bavail * spool.bsize < legacyBytes + 64 * 1024 ** 2) throw fail(507, "Insufficient free upload-spool space.");
      const id = crypto.randomUUID(); legacyReservations.set(id, bytes);
      return () => legacyReservations.delete(id);
    });
  }

  async function append(id, index, req) {
    return exclusive(id, async () => {
      const session = get(id), file = session.files[index];
      if (session.state !== "receiving" || !file) throw fail(409, "This file is not accepting chunks.");
      if (session.direct && file.field !== "cover") throw fail(409, "此任务的媒体分块只能上传到指定节点。");
      const nextFile = await appendChunk(dataPath(id, index), file, req, session.chunkBytes);
      const next = { ...session, expiresAt: now() + ttlMs, files: session.files.slice() };
      next.files[index] = nextFile;
      await save(next);
      return { offset: nextFile.offset };
    });
  }

  async function directGrant(id, origin) {
    return exclusive(id, async () => {
      const session = get(id);
      if (!session.direct || session.state !== "receiving") throw fail(409, "此任务不接受节点直收。");
      const grant = await directUploads.grant(session, origin);
      await save({ ...session, expiresAt: now() + ttlMs });
      return grant;
    });
  }

  async function complete(id, roots) {
    // A repeated completion must return the existing job even while its worker owns the lock.
    const existing = get(id);
    if (existing.state !== "receiving") return view(existing);
    return exclusive(id, async () => {
      const session = get(id);
      if (session.state !== "receiving") return view(session);
      if (session.files.some(file => (!session.direct || file.field === "cover") && file.offset !== file.size)) {
        throw fail(409, "Upload is incomplete.");
      }
      const next = { ...session, attempt: crypto.randomUUID(), state: "queued", phase: "queued", expiresAt: now() + ttlMs };
      if (session.direct) {
        if (!Array.isArray(roots) || roots.length !== session.files.filter(file => file.field !== "cover").length ||
            roots.some(root => typeof root !== "string" || !/^[a-f0-9]{64}$/.test(root))) throw fail(400, "缺少原片分块摘要。");
        await directUploads.seal(session, roots);
        next.direct = { ...session.direct, roots };
        next.files = session.files.map(file => ({ ...file, offset: file.size }));
      }
      await save(next);
      setImmediate(() => void drain());
      return view(next);
    });
  }

  function canCancel(session) {
    return ["receiving", "queued"].includes(session.state) || canRetry(session);
  }

  async function retryProcessing(id, messageId) {
    // A redelivered command can arrive while the new attempt owns the lock
    // or even after that attempt has failed. Return the authoritative state.
    if (messageId !== undefined) {
      if (typeof messageId !== "string" || !UUID.test(messageId)) throw fail(400, "Invalid retry command ID.");
      if (get(id).retryCommands?.includes(messageId)) return view(get(id));
    }
    return exclusive(id, async () => {
      const current = get(id);
      if (!canRetry(current)) {
        throw fail(409, "Only failed pre-publication processing or storage transfers can be retried.");
      }
      const next = { ...current, state: "queued", phase: "queued", error: undefined, failureCode: undefined, result: undefined, expiresAt: now() + ttlMs };
      if (messageId) next.retryCommands = [...(current.retryCommands || []).slice(-63), messageId];
      if (current.prepared) next.phase = "storing";
      else {
        // The attempt ID changes on manual retry, but an automatic assignment
        // which previously accepted bytes must retain its original worker.
        if (current.assigned && current.admittedAt !== undefined) next.pinned = true;
        next.attempt = crypto.randomUUID();
        next.relayId = undefined;
        next.admittedAt = undefined;
        next.admissionUncertain = undefined;
        if (current.direct) next.direct = { ...current.direct, attempt: next.attempt };
        else next.workerSequence = 0;
      }
      await save(next);
      setImmediate(() => void drain());
      return view(next);
    });
  }

  async function parsedInput(session) {
    const work = path.join(folder(session.id), "work");
    await fsp.rm(work, { recursive: true, force: true });
    await fsp.mkdir(work);
    const files = {};
    const originals = [];
    for (const [index, file] of session.files.entries()) {
      const tempPath = path.join(work, String(index));
      // Storage retries only need a working link for the cover or a local
      // paired SDR which will be packaged after the primary is published.
      const companion = session.prepared?.companionInput;
      const needsInput = !session.prepared || (companion && !companion.prepared && !companion.error &&
        (file.field === "sdrVideo" || (file.field === "video" && companion.videoIndex === (files.videos?.length || 0))));
      if (file.field === "cover" || (!session.direct && needsInput)) await linkOrCopy(dataPath(session.id, index), tempPath);
      const item = { field: file.field, filename: file.name, originalName: file.name,
        size: file.size, mimeType: file.type, tempPath, tempDir: work };
      if (file.field !== "cover") originals.push(item);
      if (file.field === "video") {
        (files.videos ||= []).push(item); files.video ||= item;
      } else if (file.field === "masterPackage") (files.masterPackage ||= []).push(item);
      else files[file.field] = item;
    }
    const id = session.id;
    const reporter = feed.reporter(id, async stage => {
      const current = get(id);
      await save({ ...current, events: appendEvent(current, stage, now()) });
    });
    const messages = {
      attempt: session.direct?.attempt || session.attempt,
      managedRelease: Boolean(discardRelay),
      admitted: Boolean(session.relayId),
      admittedAt: session.admittedAt,
      get cursor() { return get(id).workerSequence || 0; },
      async admit(relayId) {
        const current = get(id);
        if (!current.relayId) await save({ ...current, relayId, admittedAt: now(), admissionUncertain: undefined,
          events: appendEvent(current, "admitted", now()) });
      },
      async accept(delta) {
        const current = get(id);
        if (delta.reset || delta.cursor !== this.cursor) {
          const next = { ...current, workerSequence: delta.cursor };
          if (delta.reset) next.events = appendEvent(next, "resynced", now());
          for (const event of delta.events) next.events = appendEvent(next, "worker." + event.type, event.at);
          return save(next, delta);
        }
        if (delta.activity) reporter.update(delta.activity);
        else feed.live.delete(id);
      }
    };
    const fields = session.assigned ? { ...session.fields, processingServerId: session.assigned } : session.fields;
    return { fields, reporter, messages, files, file: files.video || null, tempDir: work, prepared: session.prepared,
      direct: session.direct && { ...session.direct, chunkBytes: session.chunkBytes, originals, directory: path.join(folder(session.id), "delivery") } };
  }

  async function assignWaiting() {
    if (assigning || !candidates) return;
    assigning = true;
    // Each dispatch pass reserves at most one task per idle processor.
    // A later pass can move an automatic task only before acknowledgement.
    const reserved = new Set(draining);
    for (const session of sessions.values()) {
      if (session.state === "queued" && processorOf(session) !== "auto") reserved.add(processorOf(session));
    }
    const probes = new Map();
    let slots = remoteConcurrency - draining.size + Number(draining.has("local"));
    try {
      for (const item of sessions.values()) {
        if (closed || !canProcess() || slots <= 0) break;
        if (item.state !== "queued" || processorOf(item) !== "auto" || busy.has(item.id)) continue;
        let available;
        try { available = await candidates(item.fields, item.files, probes); }
        catch (error) {
          if (sessions.get(item.id) === item && !busy.has(item.id)) {
            await exclusive(item.id, () => failProcessing({ ...item, phase: "sending" }, error));
          }
          continue;
        }
        if (closed || sessions.get(item.id) !== item || busy.has(item.id)) continue;
        const choice = available.find(node => !reserved.has(node.id) && !draining.has(node.id));
        if (choice) {
          reserved.add(choice.id);
          slots--;
        }
        if (!choice && item.phase === "waiting_worker") continue;
        await exclusive(item.id, () => save({ ...item, assigned: choice?.id, phase: choice ? "queued" : "waiting_worker" }));
      }
    } finally { assigning = false; }
  }

  async function drain() {
    if (closed || !canProcess()) return;
    // Keep the original local queue. Each selected remote can independently
    // make progress without occupying the primary's image/video compute slot.
    const processors = new Set();
    for (const item of sessions.values()) {
      if (item.state === "queued") processors.add(processorOf(item));
    }
    const local = processors.delete("local") ? drainProcessor("local") : null;
    if (processors.delete("auto")) {
      try { await assignWaiting(); }
      catch (error) { console.error("[video-upload] Automatic assignment paused:", error.message); }
      for (const item of sessions.values()) if (item.state === "queued" && item.assigned) processors.add(item.assigned);
    }
    // Share one pass over the pending nodes. When admission fails on a busy
    // or offline node, give the freed slot to the next node in this pass.
    const remaining = processors.values();
    const slots = Array.from({ length: Math.min(remoteConcurrency, processors.size) }, async () => {
      for (const processor of remaining) await drainProcessor(processor);
    });
    await Promise.all([local, ...slots]);
  }

  async function drainProcessor(processor) {
    if (draining.has(processor)) return;
    const remoteCount = draining.size - Number(draining.has("local"));
    if (processor !== "local" && remoteCount >= remoteConcurrency) return;
    draining.add(processor);
    try {
      // A new task can finish uploading before a reserved task reconnects.
      // Check the owner first or its own busy response blocks both tasks.
      const pending = [...sessions.values()].filter(item => item.state === "queued" && processorOf(item) === processor);
      const reserved = item => Number(Boolean(item.relayId || item.admissionUncertain));
      pending.sort((a, b) => reserved(b) - reserved(a));
      for (const queued of pending) {
        if (closed || !canProcess()) break;
        if (sessions.get(queued.id) !== queued || busy.has(queued.id) || (queued.pendingRelay && !queued.prepared)) continue;
        if (queued.phase === "waiting_worker" && checkWorker) {
          // Rebuilding the work directory can require copying the entire
          // source. Probe first even on recovery, but the busy slot may be
          // our own. Direct jobs can also have an already prepared result.
          try {
            const status = await checkWorker(processor, queued.admittedAt);
            if (status.busy && !queued.direct && !reserved(queued)) break;
          } catch (error) {
            if (!error.workerTemporary && sessions.get(queued.id) === queued && !busy.has(queued.id)) {
              await exclusive(queued.id, () => failProcessing(queued, error));
            }
            break;
          }
          if (closed || !canProcess()) break;
          if (sessions.get(queued.id) !== queued || busy.has(queued.id)) continue;
        }
        // Concurrent publications of two versions of the same project can
        // conflict when choosing a default. Keep them ordered across nodes.
        const keys = [queued.fields.projectId && "id:" + queued.fields.projectId, queued.fields.slug && "slug:" + queued.fields.slug].filter(Boolean);
        if (keys.some(key => activeProjects.has(key))) continue;
        keys.forEach(key => activeProjects.add(key));
        await exclusive(queued.id, async () => {
          try {
            if (!queued.attempt) await save({ ...queued, attempt: crypto.randomUUID() });
            const parsed = await parsedInput(get(queued.id));
            const checkpoint = async (phase, result, cleanupPublications, receipt) => {
              if (["remote_processing", "retrieving", "verifying_delivery", "storing", "publishing"].includes(phase)) feed.live.delete(queued.id);
              if (phase === "storing") {
                // Private staging details include paths and probes. Never return them in the public job result.
                await save({ ...get(queued.id), state: "processing", phase, prepared: result });
                if (get(queued.id).pendingRelay) await releaseRelay(get(queued.id));
                return;
              }
              if (phase === "stored") {
                // Publication is final. Commit its result and cleanup work together,
                // before returning to the caller or attempting media/spool eviction.
                await save({ ...get(queued.id), state: "completed", phase: "completed",
                  result, cleanupPublications, expiresAt: now() + ttlMs });
                return;
              }
              await save({ ...get(queued.id), state: "processing", phase,
                ...(phase === "publishing" && { prepared: undefined }),
                ...(receipt ? { direct: { ...get(queued.id).direct, receipt } } : {}),
                ...(cleanupPublications?.length ? { cleanupPublications } : {}),
                ...(result ? { result } : {}) });
            };
            const result = await processUpload(parsed, checkpoint);
            const current = get(queued.id);
            if (current.state !== "completed") {
              await save({ ...current, state: "completed", phase: "completed", result, expiresAt: now() + ttlMs });
            }
            if (["oss", "nas"].includes(result.storage)) {
              await cleanCompletedUpload(get(queued.id)).catch(error =>
                console.error(`[video-upload] Completed upload cleanup deferred: ${error.message}`));
            }
            if (queued.direct) await releaseDirect(get(queued.id));
          } catch (error) {
            const current = get(queued.id);
            if (current.state === "completed") {
              console.error(`[video-upload] Post-publication cleanup deferred: ${error.message}`);
              return;
            }
            // Admission failure is recoverable and retains the completed upload.
            if (current.state === "queued" && error.statusCode === 503) return;
            if (error.workerResume || (current.phase === "sending" && (error.workerBusy || error.workerUnavailable)) ||
                (current.direct && REMOTE_PHASES.has(current.phase) && error.workerTemporary)) {
              // A later credentials check can fail before reopening the IMF.
              const uncertain = error.admissionUncertain || (current.admissionUncertain && !error.workerBusy);
              await save({ ...current, state: "queued", phase: "waiting_worker", admissionUncertain: uncertain,
                assigned: current.pinned || current.relayId || uncertain ? current.assigned : undefined,
                waitingSourceFormat: error.uploadResult?.sourceFormat || undefined });
              return;
            }
            await failProcessing(current, error);
          } finally {
            feed.clear(queued.id);
            keys.forEach(key => activeProjects.delete(key));
            const current = sessions.get(queued.id);
            if (current?.pendingRelay) await releaseRelay(current);
            await fsp.rm(path.join(folder(queued.id), "work"), { recursive: true, force: true });
          }
        });
        // Do not submit every queued manifest to an unavailable node. The next drain
        // will retry the head task, while other processors remain available.
        if (sessions.get(queued.id)?.phase === "waiting_worker") break;
      }
    } catch (error) {
      console.error("[video-upload] Worker paused:", error.message);
    } finally { draining.delete(processor); }
  }

  function failProcessing(current, error) {
    const message = String(error.message).slice(0, 2000);
    const result = current.result || error.uploadResult;
    return save({ ...current, state: current.phase === "publishing" ? "interrupted" : "failed",
      failureCode: error.workerIssue || (error.statusCode ? "http_" + error.statusCode : "processing"),
      error: message, result: result || (current.waitingSourceFormat
        ? { status: "error", error: message, sourceFormat: current.waitingSourceFormat } : undefined),
      expiresAt: now() + ttlMs });
  }

  async function init() {
    if (inside(mediaRoot, root) || inside(root, mediaRoot)) throw new Error("VIDEO_UPLOAD_ROOT must be separate from MEDIA_ROOT.");
    await fsp.mkdir(root, { recursive: true, mode: 0o700 });
    await fsp.mkdir(mediaRoot, { recursive: true });
    const [realRoot, realMedia] = await Promise.all([fsp.realpath(root), fsp.realpath(mediaRoot)]);
    if (inside(realMedia, realRoot) || inside(realRoot, realMedia)) throw new Error("Video upload storage must not resolve into public media.");
    unlock = await lockSpool(root, "VIDEO_UPLOAD_ROOT");
    try {
      for (const entry of await fsp.readdir(root, { withFileTypes: true })) {
        if (!UUID.test(entry.name) || !entry.isDirectory() || entry.isSymbolicLink()) continue;
        const filename = path.join(root, entry.name, "session.json");
        let session;
        try { session = JSON.parse(await fsp.readFile(filename, "utf8")); }
        catch (error) { if (error.code === "ENOENT") continue; throw error; }
        if (session.id !== entry.name) throw new Error("Invalid video upload journal.");
        session.chunkBytes ??= LEGACY_CHUNK;
        if (!Number.isSafeInteger(session.chunkBytes) || session.chunkBytes < 1 || session.chunkBytes > DIRECT_CHUNK) {
          throw new Error("Invalid video upload chunk size.");
        }
        if (session.state === "processing") {
          session.events = appendEvent(session, "recovered", now());
          // Before publication replay is safe; after publication use the saved primary result.
          if (session.phase === "storing") session = { ...session, state: "queued" };
          else if (session.phase === "processing" || REMOTE_PHASES.has(session.phase)) session = { ...session, state: "queued", phase: "queued" };
          else if (["derivatives", "stored"].includes(session.phase) && session.result) {
            session = { ...session, state: "completed", phase: "completed",
              result: { ...session.result, ...(session.phase === "stored" ? {} : { processingInterrupted: true }) } };
          } else session = { ...session, state: "interrupted",
            error: "Publication was interrupted. Check the project's saved masters before starting another upload." };
          await save(session);
        } else sessions.set(session.id, session);
      }
      await cleanup();
      timer = setInterval(() => {
        // A remote acknowledgement can outlast the timer interval. Keep
        // one sweep and hold the spool lock until it finishes on shutdown.
        sweeping ??= cleanup(true).catch(console.error).finally(() => { sweeping = undefined; });
        void drain();
      }, 5000);
      timer.unref();
    } catch (error) { await unlock(); throw error; }
  }

  return { init, create, append, complete, directGrant, retryProcessing, reviewDelivery, drain, reserveLegacy,
    workerInUse: id => [...sessions.values()].some(session => session.pendingRelay?.processor === id ||
      (processorOf(session) === id && (session.direct || ["receiving", "queued", "processing"].includes(session.state) || canRetry(session)))),
    // Older clients omit the processor when the original default was local.
    // Replaying their PUT after pairing a node must keep the existing manifest.
    previousProcessor: id => sessions.has(id) ? sessions.get(id).fields.processingServerId || "local" : undefined,
    status: id => view(get(id)),
    events: (id, params, res) => feed.read(id, () => get(id), params, res),
    monitor: () => ({ resources: feed.sampleHost(), tasks: [...sessions.values()]
      .filter(item => item.pendingRelay || ["queued", "processing"].includes(item.state)).map(item => ({
        id: item.id, state: item.state, phase: item.pendingRelay ? "releasing" : item.phase,
        processor: processorOf(item), activity: feed.sample(item.id)
      })) }),
    async progress(id) {
      const session = get(id);
      if (!session.direct || session.state !== "receiving") return view(session);
      // The node alone knows the last synced offset. A stale summary must
      // never prevent the user from recovering a disconnected session.
      const offsets = await directUploads.offsets(session).catch(error => {
        if (!error.statusCode) throw error;
        return null;
      });
      const result = view(get(id));
      if (result.state === "receiving" && !offsets) result.offsetsUnavailable = true;
      if (result.state === "receiving" && offsets?.length) {
        let index = 0;
        for (const file of result.files) if (file.field !== "cover") file.offset = offsets[index++];
      }
      return result;
    },
    receipts(id, index) {
      const session = get(id);
      const file = session.files[index];
      if (!file) throw fail(404, "Upload file not found.");
      // An acknowledged job no longer has an inbox, but its route stays
      // pinned. Linux has never issued per-chunk receipts for this media.
      if (session.fields.uploadPath === "direct" && file.field !== "cover") throw fail(409, "主站没有节点直收文件的分块回执。");
      return { offset: file.offset, chunks: file.chunks, chunkBytes: session.chunkBytes };
    },
    async cancel(id) {
      if (get(id).state === "canceled") return view(get(id));
      if (!canCancel(get(id))) throw fail(409, "This upload can no longer be canceled.");
      return exclusive(id, async () => {
        const current = get(id);
        if (!canCancel(current)) throw fail(409, "Processing has already started.");
        // Direct cancellation explicitly releases the remote inbox.
        // Local bytes stay until expiry so another tab can finish its read.
        if (current.direct) {
          await directUploads.cancel(current);
          await fsp.rm(path.join(folder(id), "delivery"), { recursive: true, force: true });
        }
        const next = { ...current, direct: undefined, state: "canceled", phase: "canceled", expiresAt: now() + ttlMs };
        if (current.direct && !current.prepared && !current.files.some(file => file.field === "cover" && file.offset)) next.sourcesReleased = true;
        await save(next);
        if (next.pendingRelay) await releaseRelay(next);
        return view(get(id));
      });
    },
    snapshot: () => ({ sessions: sessions.size, active: draining.size > 0,
      queued: [...sessions.values()].filter(s => s.state === "queued").length }),
    taskSummaries: () => [...sessions.values()].filter(session => session.direct || (session.reviewedAt === undefined &&
      (session.expiresAt > now() || ["queued", "processing"].includes(session.state)))).reverse().map(session => ({
      id: `video:${session.id}`, kind: "video", label: session.fields.title || "视频上传",
      state: deliveryReview(session) ? "delivery_review" : session.state,
      // A phase percentage describes just the current FFmpeg invocation.
      progress: session.state === "receiving" && !session.direct ? Math.round(session.files.reduce((sum, file) => sum + file.offset, 0) / session.total * 100)
        : session.state === "completed" ? 100 : feed.sample(session.id)?.percent ?? null,
    })),
    async close() {
      closed = true; clearInterval(timer);
      await sweeping;
      while (assigning || draining.size) await new Promise(resolve => setTimeout(resolve, 20));
      await unlock?.();
    }
  };
}

module.exports = { createVideoUploadStore };
