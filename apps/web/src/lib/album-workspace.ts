import type { ManagedAlbum, ManagedPhoto } from "./album-management";

/** The album's homepage choice: null shows the whole album, including photos
 * published later; a list shows only those photos; [] keeps it off the homepage. */
export type HomeChoice = number[] | null;

export type WorkspaceData = {
  album: ManagedAlbum;
  /** undefined: the CMS cannot store the choice yet, so the control is off. */
  home: HomeChoice | undefined;
  homeError: string;
};

export type AlbumPatch = { title?: string; description?: string; published?: boolean };
export type PhotoPatch = { caption?: string; altText?: string; published?: boolean };

/** Every edit in the workspace is one of these, saved in the order it was made. */
export type Change =
  | { kind: "album"; patch: AlbumPatch }
  | { kind: "order"; photoIds: number[] }
  | { kind: "cover"; photoId: number }
  | { kind: "home"; photoIds: HomeChoice }
  | { kind: "photo"; photoId: number; patch: PhotoPatch }
  | { kind: "delete"; photoId: number };

function withPhotos(album: ManagedAlbum, photos: ManagedPhoto[]): ManagedAlbum {
  return {
    ...album,
    photos,
    photoCount: photos.length,
    publishedPhotoCount: photos.filter(photo => photo.published).length,
    hdrPhotoCount: photos.filter(photo => photo.hdrImage).length,
  };
}

/** The given order, limited to photos that still exist, then any photo it misses. */
export function completeOrder(photoIds: number[], photos: ReadonlyArray<{ id: number }>) {
  const known = new Set(photos.map(photo => photo.id));
  const ordered = [...new Set(photoIds)].filter(id => known.has(id));
  const placed = new Set(ordered);
  return [...ordered, ...photos.map(photo => photo.id).filter(id => !placed.has(id))];
}

export function applyChange(data: WorkspaceData, change: Change): WorkspaceData {
  const { album } = data;
  switch (change.kind) {
    case "album":
      return { ...data, album: { ...album, ...change.patch } };
    case "order": {
      const byId = new Map(album.photos.map(photo => [photo.id, photo]));
      const photos = completeOrder(change.photoIds, album.photos)
        .map((id, sortOrder) => ({ ...byId.get(id)!, sortOrder }));
      return { ...data, album: { ...album, photos } };
    }
    case "cover": {
      const photo = album.photos.find(item => item.id === change.photoId);
      return photo ? { ...data, album: { ...album, coverImage: photo.sdrImage } } : data;
    }
    case "home":
      return { ...data, home: change.photoIds === null ? null : [...change.photoIds] };
    case "photo":
      return { ...data, album: withPhotos(album, album.photos.map(photo =>
        photo.id === change.photoId ? { ...photo, ...change.patch } : photo)) };
    case "delete": {
      const removed = album.photos.find(photo => photo.id === change.photoId);
      const home = Array.isArray(data.home) ? data.home.filter(id => id !== change.photoId) : data.home;
      return {
        ...data,
        home,
        album: {
          ...withPhotos(album, album.photos.filter(photo => photo.id !== change.photoId)),
          // The server picks another cover for a deleted one; show none until it answers.
          coverImage: removed && album.coverImage === removed.sdrImage ? null : album.coverImage,
        },
      };
    }
  }
}

/** Two edits of the same thing waiting to be sent become one request. */
export function mergeChanges(earlier: Change, later: Change): Change | null {
  if (earlier.kind !== later.kind) return null;
  switch (later.kind) {
    case "album":
      return { kind: "album", patch: { ...(earlier as typeof later).patch, ...later.patch } };
    case "photo":
      return (earlier as typeof later).photoId === later.photoId
        ? { kind: "photo", photoId: later.photoId, patch: { ...(earlier as typeof later).patch, ...later.patch } }
        : null;
    case "delete":
      return null;
    default:
      return later;
  }
}

/** The change that restores `before`, or null when the edit cannot be undone. */
export function inverseOf(before: WorkspaceData, change: Change): Change | null {
  const { album } = before;
  switch (change.kind) {
    case "album": {
      const patch: AlbumPatch = {};
      for (const key of Object.keys(change.patch) as Array<keyof AlbumPatch>) {
        (patch as Record<string, unknown>)[key] = album[key];
      }
      return { kind: "album", patch };
    }
    case "order":
      return { kind: "order", photoIds: album.photos.map(photo => photo.id) };
    case "cover": {
      // The API sets a cover from a published photo; an empty or foreign cover has no way back.
      const previous = album.photos.find(photo => photo.sdrImage === album.coverImage && photo.published);
      return previous ? { kind: "cover", photoId: previous.id } : null;
    }
    case "home":
      return before.home === undefined ? null : { kind: "home", photoIds: before.home };
    case "photo": {
      const photo = album.photos.find(item => item.id === change.photoId);
      if (!photo) return null;
      const patch: PhotoPatch = {};
      for (const key of Object.keys(change.patch) as Array<keyof PhotoPatch>) {
        (patch as Record<string, unknown>)[key] = photo[key];
      }
      return { kind: "photo", photoId: change.photoId, patch };
    }
    case "delete":
      return null;
  }
}

/** True when applying the change would leave the album exactly as it is. */
export function changesNothing(data: WorkspaceData, change: Change) {
  const { album } = data;
  switch (change.kind) {
    case "album":
      return Object.entries(change.patch).every(([key, value]) => album[key as keyof AlbumPatch] === value);
    case "order": {
      const next = completeOrder(change.photoIds, album.photos);
      return album.photos.every((photo, index) => photo.id === next[index]);
    }
    case "cover":
      return album.photos.find(photo => photo.id === change.photoId)?.sdrImage === album.coverImage;
    case "home":
      return JSON.stringify(data.home) === JSON.stringify(change.photoIds);
    case "photo": {
      const photo = album.photos.find(item => item.id === change.photoId);
      return !photo || Object.entries(change.patch).every(([key, value]) => photo[key as keyof PhotoPatch] === value);
    }
    case "delete":
      return !album.photos.some(photo => photo.id === change.photoId);
  }
}

export function replacePhoto(data: WorkspaceData, photo: ManagedPhoto, coverImage: string | null): WorkspaceData {
  return { ...data, album: { ...withPhotos(data.album, data.album.photos.map(item => item.id === photo.id ? photo : item)), coverImage } };
}

const publishOnly = (patch: AlbumPatch) => "published" in patch && Object.keys(patch).length === 1;

/** The action a failed change was attempting, as in "保存照片顺序失败：…". */
export function changeAction(change: Change) {
  switch (change.kind) {
    case "album": return publishOnly(change.patch) ? "更改公开状态" : "保存相簿信息";
    case "order": return "保存照片顺序";
    case "cover": return "设置封面";
    case "home": return "更新首页展示";
    case "photo": return "保存照片信息";
    case "delete": return "删除照片";
  }
}

/** The status line after a change reached the server. */
export function savedMessage(change: Change, undone = false) {
  if (undone) return `已撤销，${changeAction(change).replace(/^(保存|更新|设置|更改)/, "")}已恢复。`;
  switch (change.kind) {
    case "album":
      return publishOnly(change.patch) ? (change.patch.published ? "相簿已公开。" : "相簿已转为草稿，访客暂时看不到它。") : "相簿信息已保存。";
    case "order": return "照片顺序已保存。";
    case "cover": return "封面已更新。";
    case "home": return "首页展示已更新。";
    case "photo": return "照片信息已保存。";
    case "delete": return "照片已删除。";
  }
}

/** Photos a visitor could see on the homepage: published, with an SDR image, in a public album. */
export function homeEligible(album: ManagedAlbum) {
  return album.published
    ? album.photos.filter(photo => photo.published && photo.sdrImage).map(photo => photo.id)
    : [];
}

export function homeShown(data: WorkspaceData) {
  const eligible = homeEligible(data.album);
  if (data.home === undefined) return new Set<number>();
  if (data.home === null) return new Set(eligible);
  const picked = new Set(data.home);
  return new Set(eligible.filter(id => picked.has(id)));
}

/** Turning one photo off while the whole album shows keeps the rest as a fixed list. */
export function toggleHome(data: WorkspaceData, photoId: number, on: boolean): HomeChoice {
  const shown = homeShown(data);
  if (on) shown.add(photoId);
  else shown.delete(photoId);
  if (data.home === null && on) return null;
  const eligible = homeEligible(data.album);
  const showable = new Set(eligible);
  // A pick that cannot show right now (a photo back in draft) stays picked.
  const waiting = (data.home ?? []).filter(id => !showable.has(id) && id !== photoId);
  return [...eligible.filter(id => shown.has(id)), ...waiting];
}

const CJK = /[㐀-鿿]/;

/** One readable Chinese sentence for a failed request, keeping the server's
 * own wording when it is already Chinese. */
export function describeFailure(status: number, message: string, code?: string) {
  if (message && (CJK.test(message) || code)) return message;
  const detail = message ? `（${message}）` : "";
  if (status === 401) return "登录已过期，请重新登录后再试。";
  if (status === 403) return `没有权限执行此操作${detail}。`;
  if (status === 404) return `接口或内容不存在：API 可能还是旧版本，请重启 npm run dev:api 后再试${detail}。`;
  if (status === 409) return `内容已被其他操作修改，请刷新后再试${detail}。`;
  if (status === 413) return "请求内容过大。";
  if (status === 429) return "操作太频繁，请稍后再试。";
  if (status >= 500) return `服务器暂时无法完成操作${detail}。`;
  return `请求未被接受${detail}。`;
}
