import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ManagedAlbum, ManagedPhoto } from "./album-management";
import {
  applyChange,
  changesNothing,
  describeFailure,
  homeShown,
  inverseOf,
  mergeChanges,
  toggleHome,
  type Change,
  type WorkspaceData,
} from "./album-workspace";
import { AlbumWorkspaceStore } from "./album-workspace-store";

function photo(id: number, published = true): ManagedPhoto {
  return {
    id, albumId: 7, sdrImage: `f${id}`, width: 1200, height: 800, hdrImage: null, caption: `作品 ${id}`, altText: "",
    hdrTransfer: null, hdrPrimaries: null, hdrBitDepth: null, hlgImage: null, filmScanFrameId: null, filmStock: null,
    filmProcess: null, filmScanner: null, filmFrameFormat: null, renditions: [], published, sortOrder: id,
    createdAt: null, updatedAt: null,
  };
}

function album(photos = [photo(1), photo(2), photo(3), photo(4, false)]): ManagedAlbum {
  return {
    id: 7, title: "相簿", slug: "album", description: "", coverImage: "f1", published: true,
    photoCount: photos.length, publishedPhotoCount: photos.filter(item => item.published).length, hdrPhotoCount: 0,
    photos, createdAt: null, updatedAt: null, url: "",
  };
}

const data = (home: WorkspaceData["home"] = null): WorkspaceData => ({ album: album(), home, homeError: "" });
const order = (value: WorkspaceData) => value.album.photos.map(item => item.id);

describe("album workspace changes", () => {
  it("applies and undoes each kind of edit", () => {
    const before = data([1, 2]);
    for (const change of [
      { kind: "album", patch: { title: "新标题", published: false } },
      { kind: "order", photoIds: [3, 1, 2, 4] },
      { kind: "cover", photoId: 2 },
      { kind: "home", photoIds: [3] },
      { kind: "photo", photoId: 2, patch: { caption: "新说明", published: false } },
    ] satisfies Change[]) {
      const after = applyChange(before, change);
      expect(changesNothing(before, change)).toBe(false);
      const inverse = inverseOf(before, change);
      expect(inverse).not.toBeNull();
      expect(applyChange(after, inverse!)).toMatchObject({ home: before.home, album: { title: before.album.title, coverImage: "f1" } });
      expect(order(applyChange(after, inverse!))).toEqual(order(before));
    }
  });

  it("keeps an order complete when photos changed since the drag", () => {
    expect(order(applyChange(data(), { kind: "order", photoIds: [3, 9, 1] }))).toEqual([3, 1, 2, 4]);
  });

  it("cannot undo a delete or a cover that was never a published photo", () => {
    expect(inverseOf(data(), { kind: "delete", photoId: 1 })).toBeNull();
    const foreign = { ...data(), album: { ...album(), coverImage: "elsewhere" } };
    expect(inverseOf(foreign, { kind: "cover", photoId: 2 })).toBeNull();
  });

  it("merges waiting edits of the same thing only", () => {
    expect(mergeChanges({ kind: "album", patch: { title: "a" } }, { kind: "album", patch: { description: "b" } }))
      .toEqual({ kind: "album", patch: { title: "a", description: "b" } });
    expect(mergeChanges({ kind: "order", photoIds: [1] }, { kind: "order", photoIds: [2] })).toEqual({ kind: "order", photoIds: [2] });
    expect(mergeChanges({ kind: "photo", photoId: 1, patch: {} }, { kind: "photo", photoId: 2, patch: {} })).toBeNull();
    expect(mergeChanges({ kind: "delete", photoId: 1 }, { kind: "delete", photoId: 1 })).toBeNull();
    expect(mergeChanges({ kind: "cover", photoId: 1 }, { kind: "home", photoIds: [] })).toBeNull();
  });

  it("turns one photo off a whole album into a fixed list of the rest", () => {
    expect([...homeShown(data(null))]).toEqual([1, 2, 3]);
    expect(toggleHome(data(null), 2, false)).toEqual([1, 3]);
    expect(toggleHome(data(null), 2, true)).toBeNull();
    expect(toggleHome(data([1]), 3, true)).toEqual([1, 3]);
    // A picked photo that went back to draft keeps its pick for when it is republished.
    expect(toggleHome(data([1, 4]), 2, true)).toEqual([1, 2, 4]);
    expect(toggleHome(data([1, 4]), 1, false)).toEqual([4]);
    // Drafts and unpublished albums never count as shown.
    expect([...homeShown(data([1, 4]))]).toEqual([1]);
    expect([...homeShown({ ...data(null), album: { ...album(), published: false } })]).toEqual([]);
  });

  it("explains failures in Chinese, keeping Chinese server wording", () => {
    expect(describeFailure(400, "请先公开相簿，再选择首页作品。")).toBe("请先公开相簿，再选择首页作品。");
    expect(describeFailure(404, "Album management endpoint not found.")).toMatch(/重启 npm run dev:api/);
    expect(describeFailure(401, "")).toMatch(/重新登录/);
    expect(describeFailure(502, "Directus GET failed")).toMatch(/^服务器暂时无法完成操作/);
  });
});

describe("album workspace save queue", () => {
  const requests: Array<{ method: string; path: string; body: unknown }> = [];
  let respond: (method: string, path: string) => Response | Promise<Response>;

  beforeEach(() => {
    vi.useFakeTimers();
    requests.length = 0;
    respond = () => Response.json({ status: "ok" });
    vi.stubGlobal("window", new EventTarget());
    vi.stubGlobal("fetch", vi.fn(async (path: string, init: RequestInit) => {
      const method = init.method || "GET";
      requests.push({ method, path, body: init.body ? JSON.parse(String(init.body)) : null });
      return respond(method, path);
    }));
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const store = () => new AlbumWorkspaceStore(data([1, 2]), () => "token");
  const settle = () => vi.advanceTimersByTimeAsync(1000);

  it("sends keyboard-speed moves as one request and offers undo", async () => {
    const workspace = store();
    workspace.edit({ kind: "order", photoIds: [2, 1, 3, 4] });
    workspace.edit({ kind: "order", photoIds: [2, 3, 1, 4] });
    expect(order(workspace.getSnapshot().data)).toEqual([2, 3, 1, 4]);
    await settle();
    expect(requests).toEqual([{ method: "POST", path: "/api/albums/7/photos/reorder", body: { photoIds: [2, 3, 1, 4] } }]);
    const status = workspace.getSnapshot().status;
    expect(status).toMatchObject({ kind: "saved", message: "照片顺序已保存。" });
    if (status.kind === "saved") status.undo?.();
    await settle();
    expect(requests.at(-1)?.body).toEqual({ photoIds: [1, 2, 3, 4] });
    expect(workspace.getSnapshot().status).toMatchObject({ kind: "saved", message: "已撤销，照片顺序已恢复。" });
  });

  it("drops an edit that returns to the saved state before it is sent", async () => {
    const workspace = store();
    workspace.edit({ kind: "home", photoIds: [1] });
    workspace.edit({ kind: "home", photoIds: [1, 2] });
    await settle();
    expect(requests).toEqual([]);
    expect(workspace.getSnapshot().status.kind).toBe("idle");
  });

  it("never merges an edit past a change of another kind", async () => {
    respond = (method, path) => path.endsWith("/home-portfolio")
      ? Response.json({ status: "ok", photoIds: (requests.at(-1)?.body as { photoIds: number[] }).photoIds })
      : Response.json({ status: "ok", photo: photo(4), coverImage: "f1" });
    const workspace = store();
    workspace.edit({ kind: "home", photoIds: [1] });
    workspace.edit({ kind: "photo", photoId: 4, patch: { published: true } });
    workspace.edit({ kind: "home", photoIds: [1, 4] });
    await settle();
    expect(requests.map(request => `${request.method} ${request.path}`)).toEqual([
      "PUT /api/albums/7/home-portfolio",
      "PATCH /api/albums/7/photos/4",
      "PUT /api/albums/7/home-portfolio",
    ]);
    expect(requests.at(-1)?.body).toEqual({ photoIds: [1, 4] });
  });

  it("rolls back only a rejected change and keeps the next one", async () => {
    respond = (method, path) => path.endsWith("/cover")
      ? Response.json({ error: "Only a published photo can be used as the album cover." }, { status: 400 })
      : Response.json({ status: "ok", photoIds: [3] });
    const workspace = store();
    workspace.edit({ kind: "cover", photoId: 2 });
    workspace.edit({ kind: "home", photoIds: [3] });
    expect(workspace.getSnapshot().data.album.coverImage).toBe("f2");
    await settle();
    const snapshot = workspace.getSnapshot();
    expect(snapshot.data.album.coverImage).toBe("f1");
    expect(snapshot.data.home).toEqual([3]);
    expect(snapshot.status).toMatchObject({ kind: "error", message: expect.stringMatching(/^设置封面失败：请求未被接受/) });
  });

  it("holds every change during an outage and resumes in order", async () => {
    let offline = true;
    respond = () => {
      if (offline) throw new TypeError("Failed to fetch");
      return Response.json({ status: "ok", photoIds: [2] });
    };
    const workspace = store();
    workspace.edit({ kind: "order", photoIds: [2, 1, 3, 4] });
    workspace.edit({ kind: "home", photoIds: [2] });
    await settle();
    const held = workspace.getSnapshot();
    expect(held.status.kind).toBe("held");
    expect(held.pending).toBe(2);
    expect(order(held.data)).toEqual([2, 1, 3, 4]);
    offline = false;
    requests.length = 0;
    if (held.status.kind === "held") held.status.resume();
    await settle();
    expect(requests.map(request => request.path)).toEqual(["/api/albums/7/photos/reorder", "/api/albums/7/home-portfolio"]);
    expect(workspace.getSnapshot()).toMatchObject({ pending: 0, data: { home: [2] } });
  });

  it("keeps unsent edits on top of a reload", async () => {
    const workspace = store();
    workspace.edit({ kind: "order", photoIds: [4, 3, 2, 1] });
    respond = () => Response.json({ album: album([photo(1), photo(2), photo(3), photo(4, false), photo(5)]), home: [1, 2] });
    await workspace.reload();
    expect(order(workspace.getSnapshot().data)).toEqual([4, 3, 2, 1, 5]);
  });

  it("keeps an uploaded photo when a refresh overlaps a cover save", async () => {
    const cover = Promise.withResolvers<Response>();
    const uploaded = { ...album([photo(1), photo(2), photo(5)]), coverImage: "f2" };
    respond = method => method === "PUT" ? cover.promise : Response.json({ album: uploaded, home: [] });
    const workspace = store();
    workspace.edit({ kind: "cover", photoId: 2 });
    const refreshed = workspace.reload();
    await vi.advanceTimersByTimeAsync(0);
    expect(requests.map(request => request.method)).toEqual(["PUT"]);
    cover.resolve(Response.json({ coverImage: "f2" }));
    expect(await refreshed).toBe(true);
    expect(workspace.getSnapshot().data.album).toEqual(uploaded);

    // In the opposite order, the pending edit must apply to the reread album.
    const read = Promise.withResolvers<Response>();
    respond = method => method === "GET" ? read.promise : Response.json({ coverImage: "f5" });
    const reread = workspace.reload();
    workspace.edit({ kind: "cover", photoId: 5 });
    read.resolve(Response.json({ album: uploaded, home: [1] }));
    await reread;
    expect(await workspace.flush()).toBe(true);
    expect(workspace.getSnapshot().data).toMatchObject({ album: { coverImage: "f5" }, home: [1] });
    expect(order(workspace.getSnapshot().data)).toEqual([1, 2, 5]);
  });

  it("offers sign-in for a locally expired session and retains its edit", async () => {
    const prompt = vi.fn();
    window.addEventListener("author-sign-in", prompt);
    const workspace = new AlbumWorkspaceStore(data(), () => "");
    workspace.edit({ kind: "cover", photoId: 2 });
    await settle();
    const held = workspace.getSnapshot();
    expect(held).toMatchObject({ pending: 1, status: { kind: "held", message: expect.stringContaining("登录已过期") } });
    if (held.status.kind === "held") held.status.resume();
    expect(prompt).toHaveBeenCalledOnce();
    expect(requests).toHaveLength(0);
    workspace.dispose();
  });
});
