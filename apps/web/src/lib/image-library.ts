import { withDeadline } from "./abort-deadline";
import { AuthorSessionError, authorHeaders, observeAuthorResponse } from "./author-session";

const libraryPaths = { article: "articles", album: "albums", video: "uploads" };
export type ImageScope = keyof typeof libraryPaths;
export type ImageUsage = { created: number; reused: number };
type ImageMatch = { exists: boolean; previewId?: string };
export type ImageLibraryPage = { ids: string[]; nextCursor: string | null };
export const IMAGE_LIBRARY_UPDATED = "image-library-updated";

function isFileId(value: unknown): value is string {
  return typeof value === "string" && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(value);
}

async function libraryRequest(scope: ImageScope, token: string, path: string, signal: AbortSignal, body?: object): Promise<unknown> {
  const response = await fetch(`/api/${libraryPaths[scope]}/${path}`, {
    method: body ? "POST" : "GET", cache: "no-store", redirect: "error",
    headers: { ...authorHeaders(token, scope === "article" ? "article" : "upload"), ...(body && { "Content-Type": "application/json" }) },
    body: body && JSON.stringify(body), signal: withDeadline(signal, 60_000),
  });
  observeAuthorResponse(response.status, token);
  if ([401, 403].includes(response.status)) throw new AuthorSessionError(response.status, "请检查登录状态或令牌");
  if (!response.ok) throw new Error("图库暂不可用");
  return response.json();
}

export async function readImageLibraryPage(scope: ImageScope, token: string, cursor: string | null, signal: AbortSignal): Promise<ImageLibraryPage> {
  const query = cursor ? "?" + new URLSearchParams({ cursor }) : "";
  const page = await libraryRequest(scope, token, "image-library" + query, signal);
  if (!page || typeof page !== "object" || !("ids" in page) || !Array.isArray(page.ids) ||
      !page.ids.every(isFileId) || !("nextCursor" in page) || !(page.nextCursor === null ||
        (typeof page.nextCursor === "string" && page.nextCursor.length > 0 && page.nextCursor !== cursor))) {
    throw new Error("图库预览结果无效");
  }
  return { ids: page.ids, nextCursor: page.nextCursor };
}

export function imageUsageText(usage?: ImageUsage) {
  if (!usage || !(usage.created || usage.reused)) return "";
  return `新增 ${usage.created} 份原图，复用 ${usage.reused} 次。`;
}

const digests = new WeakMap<File, string>();
let previousCheck = Promise.resolve();

export async function imageFileSha256(file: File, signal: AbortSignal) {
  signal.throwIfAborted();
  const cached = digests.get(file);
  if (cached) return cached;
  // Album originals can reach 256 MiB. Read one chunk at a time, including on
  // HTTP LAN editors where Web Crypto's secure-context digest is unavailable.
  const { sha256 } = await import("@noble/hashes/sha2.js");
  signal.throwIfAborted();
  const hash = sha256.create();
  const reader = file.stream().getReader();
  // A WebKit document can lose access to local blobs on navigation. Cancel
  // the actual pending read as well as any queued checks for that document.
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    for (;;) {
      const chunk = await reader.read();
      signal.throwIfAborted();
      if (chunk.done) break;
      hash.update(chunk.value);
    }
  } finally {
    signal.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
  const digest = Array.from(hash.digest(), byte => byte.toString(16).padStart(2, "0")).join("");
  digests.set(file, digest);
  return digest;
}

export function checkImageFile(file: File, scope: ImageScope, token: string, signal: AbortSignal) {
  // Each selected row has its own lifetime. A whole folder must not start
  // dozens of full-file reads or legacy CMS lookups at once.
  const check = previousCheck.then(async () => {
    signal.throwIfAborted();
    // One extra metadata request avoids reading a large original when the CMS
    // size index can already rule it out. Small files take one round trip.
    if (file.size >= 8 * 1024 ** 2 && !digests.has(file)) {
      const candidate = await lookup();
      if (candidate !== "needsHash") return candidate;
    }
    const sha256 = await imageFileSha256(file, signal);
    const match = await lookup(sha256);
    if (match === "needsHash") throw new Error("图库核对结果无效");
    return match;
  });
  previousCheck = check.then(() => {}, () => {});
  return check;

  async function lookup(sha256?: string): Promise<ImageMatch | "needsHash"> {
    signal.throwIfAborted();
    const result = await libraryRequest(scope, token, "image-check", signal, {
      ...(sha256 && { sha256, preview: true }), size: file.size, mimeType: file.type,
    });
    if (result && typeof result === "object") {
      if ("exists" in result && result.exists === false) return { exists: false };
      if (sha256 && "exists" in result && result.exists === true) {
        if (!("previewId" in result)) return { exists: true };
        if (isFileId(result.previewId)) return { exists: true, previewId: result.previewId };
      }
      if (!sha256 && "needsHash" in result && result.needsHash === true) return "needsHash";
    }
    throw new Error("图库核对结果无效");
  }
}
