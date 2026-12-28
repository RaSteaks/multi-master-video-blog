import { withDeadline } from "./abort-deadline";
import { AuthorSessionError, authorHeaders, observeAuthorResponse } from "./author-session";

export type UploadFile = {
  field: string; name: string; size: number; type: string; fingerprint: string; offset: number;
};
type TaskEvent = { sequence: number; type: string; at: number; code?: string };
type TaskActivity = {
  stage: string; percent?: number; seconds?: number; remainingSeconds?: number; fps?: number; speed?: number;
  bytesPerSecond?: number; resources?: { cpu?: number; memory?: number; gpu?: number; gpuMemory?: number };
};
export type VideoUploadSession<T = unknown> = {
  events?: TaskEvent[];
  activity?: TaskActivity;
  assigned?: string;
  relayReleasePending?: boolean;
  id: string;
  state: "receiving" | "queued" | "processing" | "completed" | "failed" | "interrupted" | "canceled";
  phase: string;
  canRetryProcessing?: boolean;
  deliveryReview?: "required" | "releasing" | "released";
  offsetsUnavailable?: boolean;
  expiresAt: number;
  chunkBytes: number;
  fields: Record<string, string>;
  files: UploadFile[];
  result: T | null;
  error: string | null;
};
export type UploadProgress = {
  confirmed: number; total: number; bytesPerSecond: number; fileName: string;
  activity: "verifying" | "uploading" | "retrying";
};
export class VideoUploadError extends Error {
  constructor(message: string, public status = 0, public retryAfter = 0) { super(message); }
}
const base = "/api/uploads/video-sessions";
export const VIDEO_UPLOAD_STORAGE_KEY = "video-upload-session-v1";

// The ID alone is not authorization. Never persist tokens or video bytes in browser storage.
export function rememberVideoUpload(id: string | null) {
  try {
    if (id) localStorage.setItem(VIDEO_UPLOAD_STORAGE_KEY, id);
    else localStorage.removeItem(VIDEO_UPLOAD_STORAGE_KEY);
    return true;
  } catch { return false; }
}
export function rememberedVideoUpload() {
  try {
    const value = localStorage.getItem(VIDEO_UPLOAD_STORAGE_KEY);
    return value && /^[a-f0-9-]{36}$/i.test(value) ? value : null;
  } catch { return null; }
}

export async function uploadRequest<T>(id: string, token: string, signal: AbortSignal,
  method = "GET", suffix = "", body?: unknown): Promise<T> {
  signal.throwIfAborted();
  let response: Response;
  try {
    response = await fetch(`${base}/${id}${suffix}`, {
      method, headers: { ...authorHeaders(token), ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined, cache: "no-store",
      signal: withDeadline(signal, 20_000),
    });
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof AuthorSessionError) throw new VideoUploadError(error.message, error.status);
    throw new VideoUploadError(error instanceof Error ? error.message : "Network error");
  }
  const payload = await response.json().catch(() => null);
  observeAuthorResponse(response.status, token);
  if (!response.ok) throw new VideoUploadError(payload?.error || `HTTP ${response.status}`, response.status,
    Math.min(60_000, Math.max(0, Number(response.headers.get("retry-after")) || 0) * 1000));
  if (!payload) throw new VideoUploadError("Invalid upload response", 502);
  return payload as T;
}

// Long polls intentionally omit files and publication results. Fetch the
// authoritative snapshot at completion, on a gap, and from older APIs.
export async function nextVideoStatus<T>(current: VideoUploadSession<T>, token: string, signal: AbortSignal) {
  const after = current.events?.at(-1)?.sequence;
  if (after && !document.hidden) {
    let delta: Pick<VideoUploadSession, "phase" | "state" | "assigned" | "activity"> &
      { reset: boolean; latestSequence: number; events: TaskEvent[] };
    try {
      delta = await uploadRequest(current.id, token, signal, "GET", "/events?after=" + after + "&wait=2500");
    } catch (error) {
      // An API rollback during an open task can remove only the event endpoint.
      if (!(error instanceof VideoUploadError) || ![404, 405].includes(error.status)) throw error;
      const snapshot = await uploadRequest<VideoUploadSession<T>>(current.id, token, signal);
      return { ...snapshot, events: undefined };
    }
    if (["queued", "processing"].includes(delta.state) && !delta.reset && current.events && Array.isArray(delta.events) &&
        delta.events.length + after === delta.latestSequence && delta.events.every((event, i) => event.sequence === after + i + 1)) {
      return { ...current, phase: delta.phase, state: delta.state, assigned: delta.assigned, activity: delta.activity,
        events: current.events.concat(delta.events).slice(-64) };
    }
  } else await uploadDelay(document.hidden ? 15_000 : 3000, signal);
  return uploadRequest<VideoUploadSession<T>>(current.id, token, signal);
}

async function sha256(blob: Blob) {
  const digest = await crypto.subtle.digest("SHA-256", await blob.arrayBuffer());
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}
async function fingerprint(file: File) {
  // Quick selection identity; confirmed prefix checks below also verify every resumed byte.
  return sha256(new Blob([String(file.size), file.slice(0, 65536), file.slice(Math.max(0, file.size - 65536))]));
}

export async function uploadManifest(form: FormData, signal: AbortSignal) {
  const fields: Record<string, string> = {};
  const files: Omit<UploadFile, "offset">[] = [];
  const sources: File[] = [];
  for (const [field, value] of form.entries()) {
    signal.throwIfAborted();
    if (typeof value === "string") fields[field] = value;
    else {
      files.push({ field, name: value.name, size: value.size, type: value.type, fingerprint: await fingerprint(value) });
      sources.push(value);
    }
  }
  return { body: { fields, files }, sources };
}

export async function matchUploadFiles(files: UploadFile[], selected: File[], signal: AbortSignal) {
  const candidates = [...selected];
  const result: File[] = [];
  for (const file of files) {
    signal.throwIfAborted();
    let index = -1;
    for (let i = 0; i < candidates.length; i++) {
      const candidate = candidates[i];
      const name = candidate.webkitRelativePath || candidate.name;
      if (candidate.size === file.size && name === file.name && await fingerprint(candidate) === file.fingerprint) {
        index = i; break;
      }
    }
    if (index < 0) throw new VideoUploadError(`请选择原文件 / Select the original file: ${file.name}`, 400);
    result.push(candidates.splice(index, 1)[0]);
  }
  return result;
}

export function uploadDelay(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    signal.throwIfAborted();
    const abort = () => { clearTimeout(timer); reject(signal.reason); };
    const timer = setTimeout(() => { signal.removeEventListener("abort", abort); resolve(); }, ms);
    signal.addEventListener("abort", abort, { once: true });
  });
}
export const isRetryableVideoUploadError = (error: unknown) => error instanceof VideoUploadError &&
  [0, 408, 409, 429, 500, 502, 503, 504].includes(error.status);

type ChunkReceipt = { offset: number; chunks: string[]; chunkBytes: number };
type DirectGrant = { url: string; token: string; challenge: string; expiresAt: number };
type DirectChunk = { chunk: Blob; offset: number; checksum: string };

// A worker gets only the short-lived write grant. Never forward the blog
// session, CSRF header, upload token, referrer or a redirect to another host.
function directRequest(grant: DirectGrant, index: number, signal: AbortSignal): Promise<ChunkReceipt>;
function directRequest(grant: DirectGrant, index: number, signal: AbortSignal, part: DirectChunk): Promise<{ offset: number }>;
async function directRequest(grant: DirectGrant, index: number, signal: AbortSignal, part?: DirectChunk) {
  let response: Response;
  try {
    const headers = new Headers({ Authorization: "Bearer " + grant.token });
    if (part) {
      headers.set("Content-Type", "application/octet-stream");
      headers.set("Upload-Offset", String(part.offset));
      headers.set("Upload-Checksum", part.checksum);
    }
    response = await fetch(grant.url + "/" + index, {
      method: part ? "PATCH" : "GET", headers, body: part?.chunk, credentials: "omit", redirect: "error",
      referrerPolicy: "no-referrer", cache: "no-store", signal: withDeadline(signal, part ? 300_000 : 20_000),
    });
  } catch {
    signal.throwIfAborted();
    throw new VideoUploadError("无法直连处理节点，请检查上传地址、HTTPS 和网络。 / Direct upload unavailable.");
  }
  // A lost worker process also loses its short-lived grants. Renew via
  // the primary, independent of the author's login state.
  if (response.status === 401 || response.status === 403) throw new VideoUploadError("Renew upload grant", 409);
  if (!response.ok) throw new VideoUploadError("Direct upload HTTP " + response.status, response.status);
  const result: Partial<ChunkReceipt> & { challenge?: string } = await response.json().catch(() => ({}));
  if (typeof result?.offset !== "number" || !Number.isSafeInteger(result.offset) || result.offset < 0) {
    throw new VideoUploadError("Invalid worker receipt", 502);
  }
  if (part) return { offset: result.offset };
  // Confirm the browser route terminates at the worker selected by the
  // primary before uploading any source bytes, including after a renewal.
  if (result.challenge !== grant.challenge) throw new VideoUploadError("直收地址与所选节点不匹配。 / Worker mismatch.", 422);
  if (!Array.isArray(result.chunks) || typeof result.chunkBytes !== "number") throw new VideoUploadError("Invalid worker receipt", 502);
  return { offset: result.offset, chunks: result.chunks, chunkBytes: result.chunkBytes };
}

function sendChunk(id: string, index: number, offset: number, chunk: Blob, checksum: string,
  token: string, signal: AbortSignal, onBytes: (bytes: number) => void) {
  return new Promise<void>((resolve, reject) => {
    signal.throwIfAborted();
    const xhr = new XMLHttpRequest();
    const abort = () => { xhr.abort(); reject(signal.reason); };
    const finish = (error?: Error) => {
      signal.removeEventListener("abort", abort);
      if (error) reject(error); else resolve();
    };
    xhr.open("PATCH", `${base}/${id}/files/${index}`);
    for (const [name, value] of Object.entries(authorHeaders(token))) xhr.setRequestHeader(name, value);
    xhr.setRequestHeader("Content-Type", "application/octet-stream");
    xhr.setRequestHeader("Upload-Offset", String(offset));
    xhr.setRequestHeader("Upload-Checksum", checksum);
    // Per-chunk deadline supports very slow links without an unlimited hung request.
    xhr.timeout = 300_000;
    xhr.upload.onprogress = event => onBytes(event.loaded);
    xhr.onload = () => {
      observeAuthorResponse(xhr.status, token);
      let payload;
      try { payload = JSON.parse(xhr.responseText); } catch { /* Report invalid responses as retryable. */ }
      if (xhr.status >= 200 && xhr.status < 300 && payload?.offset === offset + chunk.size) finish();
      else finish(new VideoUploadError(payload?.error || `HTTP ${xhr.status}`,
        xhr.status >= 200 && xhr.status < 300 ? 502 : xhr.status || 502,
        Math.min(60_000, Number(xhr.getResponseHeader("retry-after") || 0) * 1000)));
    };
    xhr.onerror = () => finish(new VideoUploadError("Network error"));
    xhr.ontimeout = () => finish(new VideoUploadError("Upload timed out", 408));
    xhr.onabort = () => finish(new DOMException("Upload paused", "AbortError"));
    signal.addEventListener("abort", abort, { once: true });
    xhr.send(chunk);
  });
}

/** Sequential session-sized chunks bound memory and contention; retries always reconcile server receipts. */
export async function transferVideoUpload<T>(initial: VideoUploadSession<T>, sources: File[],
  token: string, signal: AbortSignal, onProgress: (progress: UploadProgress) => void) {
  const session = initial;
  const total = session.files.reduce((sum, file) => sum + file.size, 0);
  let confirmed = session.files.reduce((sum, file) => sum + file.offset, 0);
  const direct = session.fields.uploadPath === "direct";
  const roots: string[] = [];
  let grant: DirectGrant | undefined;
  for (let index = 0; index < session.files.length; index++) {
    const source = sources[index], file = session.files[index];
    if (!source) throw new VideoUploadError(`Missing original file: ${file.name}`, 400);
    // Covers stay with the primary. The node numbers only media files.
    const toNode = direct && file.field !== "cover";
    const hashes: string[] = [];
    let verified = 0, attempts = 0, reconcile = true;
    while (true) {
      signal.throwIfAborted();
      try {
        if (toNode && !grant) {
          grant = await uploadRequest<DirectGrant>(session.id, token, signal, "POST", "/direct", {});
          reconcile = true;
        }
        const destination = toNode ? grant : undefined;
        // Validate all confirmed prefix hashes on re-selection, including same-name changed files.
        if (reconcile) {
          const receipt = destination ? await directRequest(destination, roots.length, signal)
            : await uploadRequest<ChunkReceipt>(session.id, token, signal, "GET", `/files/${index}`);
          if (receipt.chunkBytes !== session.chunkBytes || receipt.offset > file.size ||
              (receipt.offset !== file.size && receipt.offset % session.chunkBytes !== 0) ||
              !Array.isArray(receipt.chunks) || receipt.chunks.length !== Math.ceil(receipt.offset / session.chunkBytes)) {
            throw new VideoUploadError("Invalid confirmed file range", 422);
          }
          if (receipt.offset < verified) throw new VideoUploadError("Server upload offset moved backwards", 409);
          while (verified < receipt.offset) {
            signal.throwIfAborted();
            onProgress({ confirmed, total, bytesPerSecond: 0, fileName: file.name, activity: "verifying" });
            const end = Math.min(verified + receipt.chunkBytes, source.size);
            const digest = await sha256(source.slice(verified, end));
            if (digest !== receipt.chunks[Math.floor(verified / receipt.chunkBytes)]) {
              throw new VideoUploadError(`文件内容已改变 / File contents changed: ${file.name}`, 422);
            }
            if (toNode) hashes.push(digest);
            verified = end;
          }
          confirmed += receipt.offset - file.offset; file.offset = receipt.offset;
          reconcile = false;
        }
        if (file.offset === file.size) break;
        const chunk = source.slice(file.offset, Math.min(file.size, file.offset + session.chunkBytes));
        const checksum = await sha256(chunk), started = performance.now();
        if (destination) {
          const ack = await directRequest(destination, roots.length, signal, { offset: file.offset, chunk, checksum });
          if (ack.offset !== file.offset + chunk.size) throw new VideoUploadError("Invalid chunk acknowledgement", 409);
          hashes.push(checksum);
        } else {
          await sendChunk(session.id, index, file.offset, chunk, checksum, token, signal, bytes => {
            onProgress({ confirmed, total, bytesPerSecond: bytes / Math.max(0.1, (performance.now() - started) / 1000),
              fileName: file.name, activity: "uploading" });
          });
        }
        confirmed += chunk.size; file.offset += chunk.size; verified = file.offset; attempts = 0;
        onProgress({ confirmed, total, bytesPerSecond: chunk.size / Math.max(0.1, (performance.now() - started) / 1000),
          fileName: file.name, activity: "uploading" });
      } catch (error) {
        signal.throwIfAborted();
        if (!isRetryableVideoUploadError(error) || attempts++ >= 5) throw error;
        reconcile = true;
        if (toNode) grant = undefined;
        onProgress({ confirmed, total, bytesPerSecond: 0, fileName: file.name, activity: "retrying" });
        await uploadDelay(Math.max((error as VideoUploadError).retryAfter,
          Math.min(30_000, 1000 * 2 ** (attempts - 1)) + Math.random() * 400), signal);
      }
    }
    if (toNode) roots.push(await sha256(new Blob(hashes)));
  }
  // Completing a session is idempotent, including a lost 202 response.
  for (let attempt = 0; ; attempt++) {
    try { return await uploadRequest<VideoUploadSession<T>>(session.id, token, signal, "POST", "/complete", direct ? { roots } : undefined); }
    catch (error) {
      signal.throwIfAborted();
      if (!isRetryableVideoUploadError(error) || attempt >= 5) throw error;
      await uploadDelay(Math.min(30_000, 1000 * 2 ** attempt), signal);
    }
  }
}
