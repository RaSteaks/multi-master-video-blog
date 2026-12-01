import { AuthorSessionError, authorHeaders, observeAuthorResponse } from "./author-session";

export type ImageScope = "article" | "album";
export type ImageUsage = { created: number; reused: number };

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
      if (candidate === false) return false;
    }
    const sha256 = await imageFileSha256(file, signal);
    return (await lookup(sha256)) === true;
  });
  previousCheck = check.then(() => {}, () => {});
  return check;

  async function lookup(sha256?: string) {
    signal.throwIfAborted();
    const response = await fetch(`/api/${scope === "article" ? "articles" : "albums"}/image-check`, {
      method: "POST", cache: "no-store", redirect: "error",
      headers: { ...authorHeaders(token, scope === "article" ? "article" : "upload"), "Content-Type": "application/json" },
      body: JSON.stringify({ sha256, size: file.size, mimeType: file.type }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(60_000)]),
    });
    observeAuthorResponse(response.status, token);
    if ([401, 403].includes(response.status)) throw new AuthorSessionError(response.status, "请检查登录状态或令牌");
    if (!response.ok) throw new Error("图库核对暂不可用");
    const result: unknown = await response.json();
    if (result && typeof result === "object") {
      if ("exists" in result && (result.exists === false || (sha256 && result.exists === true))) return result.exists;
      if (!sha256 && "needsHash" in result && result.needsHash === true) return "needsHash";
    }
    throw new Error("图库核对结果无效");
  }
}
