import { withDeadline } from "./abort-deadline";
import { authorHeaders, observeAuthorResponse } from "./author-session";
import { IMAGE_LIBRARY_UPDATED } from "./image-library";

export type ManagedPhoto = {
  id: number;
  albumId: number;
  sdrImage: string;
  /** Directus supplies the display dimensions after accounting for EXIF orientation. */
  width: number | null;
  height: number | null;
  hdrImage: string | null;
  caption: string;
  altText: string;
  hdrTransfer: "pq" | "hlg" | null;
  hdrPrimaries: string | null;
  hdrBitDepth: number | null;
  hlgImage: string | null;
  filmScanFrameId: number | null;
  filmStock: string | null;
  filmProcess: string | null;
  filmScanner: string | null;
  filmFrameFormat: string | null;
  renditions: Array<{
    id: number;
    kind: "sdr" | "pq" | "hlg" | "custom";
    versionName?: string | null;
    tags?: string[] | null;
    file: string;
    transfer: string | null;
    primaries: string | null;
    bitDepth: number | null;
    isDefault: boolean;
  }>;
  published: boolean;
  sortOrder: number;
  createdAt: string | null;
  updatedAt: string | null;
};

export type ManagedAlbum = {
  id: number;
  title: string;
  slug: string;
  description: string;
  coverImage: string | null;
  published: boolean;
  photoCount: number;
  publishedPhotoCount: number;
  hdrPhotoCount: number;
  photos: ManagedPhoto[];
  createdAt: string | null;
  updatedAt: string | null;
  url: string;
};

export type NamedFile = {
  name: string;
};

export type AlbumFilePair<T extends NamedFile = NamedFile> = {
  key: string;
  sdr: T;
  hdr: T | null;
};

export function albumFileKey(filename: string) {
  const basename = filename.split(/[\\/]/).at(-1)?.normalize("NFC") ?? "";
  const extensionIndex = basename.lastIndexOf(".");
  const stem = (extensionIndex > 0 ? basename.slice(0, extensionIndex) : basename)
    .trim()
    .toLocaleLowerCase("en-US");
  if (!stem) {
    throw new Error("文件名必须包含非空的主体名称。");
  }
  return stem;
}

export function pairAlbumFileSelections<T extends NamedFile>(
  sdrFiles: T[],
  hdrFiles: T[],
) {
  const errors: string[] = [];
  const sdrByKey = indexFiles(sdrFiles, "SDR", errors);
  const hdrByKey = indexFiles(hdrFiles, "HDR", errors);

  for (const key of hdrByKey.keys()) {
    if (!sdrByKey.has(key)) {
      errors.push(`HDR 文件“${key}”没有同名 SDR 文件。`);
    }
  }

  const pairs: AlbumFilePair<T>[] = [...sdrByKey].map(([key, sdr]) => ({
    key,
    sdr,
    hdr: hdrByKey.get(key) ?? null,
  }));

  if (!pairs.length) {
    errors.push("请至少选择一张 SDR 照片。");
  }

  const pairedFiles = new Set(pairs.flatMap(pair => pair.hdr ? [pair.sdr, pair.hdr] : [pair.sdr]));
  const unpairedFiles = [...sdrFiles, ...hdrFiles].filter(file => !pairedFiles.has(file));
  return { pairs, errors, unpairedFiles };
}

function indexFiles<T extends NamedFile>(
  files: T[],
  label: string,
  errors: string[],
) {
  const result = new Map<string, T>();
  for (const file of files) {
    try {
      const key = albumFileKey(file.name);
      if (result.has(key)) {
        errors.push(`${label} 文件名“${key}”重复。`);
      } else {
        result.set(key, file);
      }
    } catch (error) {
      errors.push(error instanceof Error ? error.message : "文件名无效。");
    }
  }
  return result;
}

/** A response the API sent back; anything else (offline, timeout) is a plain Error. */
export class AlbumRequestError extends Error {
  constructor(message: string, readonly status: number, readonly code?: string) { super(message); }
}

export async function albumApiRequest<T>(
  pathname: string,
  token: string,
  init: RequestInit = {},
): Promise<T> {
  const response = await fetch(pathname, {
    ...init,
    // A caller can cancel navigation/polling without losing the network deadline.
    signal: withDeadline(init.signal, 15_000),
    redirect: "error",
    headers: {
      ...authorHeaders(token),
      ...(init.body instanceof FormData
        ? {}
        : { "Content-Type": "application/json" }),
      ...(init.headers || {}),
    },
    cache: "no-store",
  });
  const payload = (await response.json().catch(() => null)) as
    | (T & { error?: string; message?: string; code?: string })
    | null;
  if (!response.ok) {
    observeAuthorResponse(response.status, token);
    throw new AlbumRequestError(
      payload?.error ||
        payload?.message ||
        `相簿接口请求失败（${response.status}）。`,
      response.status,
      payload?.code,
    );
  }
  if (!payload) {
    throw new Error("相簿接口返回了空响应。");
  }
  return payload;
}

export function uploadAlbumFormData<T>(
  pathname: string,
  token: string,
  body: FormData,
  onProgress: (progress: number) => void = () => {},
) {
  return new Promise<T>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", pathname);
    for (const [name, value] of Object.entries(authorHeaders(token))) xhr.setRequestHeader(name, value);
    xhr.responseType = "json";
    xhr.upload.addEventListener("progress", (event) => {
      if (event.lengthComputable) {
        onProgress(Math.min(99, Math.round((event.loaded / event.total) * 100)));
      }
    });
    xhr.addEventListener("load", () => {
      observeAuthorResponse(xhr.status, token);
      const payload =
        xhr.response ??
        (() => {
          try {
            return JSON.parse(xhr.responseText);
          } catch {
            return null;
          }
        })();
      if (xhr.status >= 200 && xhr.status < 300 && payload) {
        onProgress(100);
        if (payload.imageUsage) window.dispatchEvent(new Event(IMAGE_LIBRARY_UPDATED));
        resolve(payload as T);
        return;
      }
      reject(
        new Error(
          payload?.error ||
            payload?.message ||
            `上传失败（${xhr.status || "网络错误"}）。`,
        ),
      );
    });
    xhr.addEventListener("error", () => reject(new Error("上传网络连接失败。")));
    xhr.addEventListener("abort", () => reject(new Error("上传已取消。")));
    xhr.send(body);
  });
}

export async function fetchManagedAlbums(token: string) {
  // Picker metadata is paged and contains no expanded photos.
  const albums: ManagedAlbum[] = [];
  for (let page = 1; ; page++) {
    const response = await albumApiRequest<{ albums: ManagedAlbum[]; hasMore: boolean }>(`/api/albums/manage?page=${page}`, token);
    albums.push(...response.albums);
    if (!response.hasMore) return albums;
  }
}

export async function fetchManagedAlbum(token: string, id: number, signal?: AbortSignal) {
  const response = await albumApiRequest<{ album: ManagedAlbum }>(`/api/albums/${id}/manage`, token, { signal });
  return response.album;
}

export type ManagedAlbumResponse = { album: ManagedAlbum; home: number[] | null; homeError?: string };

/** The workspace's one read: the album with drafts, plus its homepage choice.
 * A draft album has no public page, so it is found by its address instead. */
export function fetchAlbumWorkspace(token: string, album: { id: number } | { slug: string }, signal?: AbortSignal) {
  const path = "id" in album
    ? `/api/albums/${album.id}/manage`
    : `/api/albums/manage?slug=${encodeURIComponent(album.slug)}`;
  return albumApiRequest<ManagedAlbumResponse>(path, token, { signal });
}
