"use client";

import { useSyncExternalStore } from "react";
import {
  albumApiRequest,
  AlbumRequestError,
  fetchAlbumWorkspace,
  type ManagedAlbum,
  type ManagedAlbumResponse,
  type ManagedPhoto,
} from "./album-management";
import { AuthorSessionError, requestAuthorSignIn } from "./author-session";
import {
  applyChange,
  changeAction,
  changesNothing,
  completeOrder,
  describeFailure,
  inverseOf,
  mergeChanges,
  replacePhoto,
  savedMessage,
  type Change,
  type WorkspaceData,
} from "./album-workspace";

export type WorkspaceStatus =
  | { kind: "idle" }
  | { kind: "saving" }
  | { kind: "saved"; message: string; undo?: () => void }
  | { kind: "notice"; message: string }
  | { kind: "error"; message: string; retry?: () => void }
  /** Nothing was lost: the changes wait on the page until the author resumes. */
  | { kind: "held"; message: string; resume: () => void };

export type WorkspaceSnapshot = { data: WorkspaceData; status: WorkspaceStatus; pending: number };

type Entry = { change: Change; before: WorkspaceData; sendAfter: number; sending: boolean; undo: boolean };

// Dragging with the keyboard or ticking several photos sends one request.
const SETTLE_MS: Partial<Record<Change["kind"], number>> = { order: 500, home: 400 };
const SAVED_VISIBLE_MS = 8000;

// Only unsaved work lives here, in this tab. Reopening still requires an authenticated album read.
const pendingAlbums = new Map<number, AlbumWorkspaceStore>();

function workspaceData(response: ManagedAlbumResponse): WorkspaceData {
  return {
    album: response.album,
    home: response.homeError ? undefined : response.home,
    homeError: response.homeError || "",
  };
}

/**
 * The album workspace's single save pipeline. The page always shows the server's
 * last answer with every unsent change applied on top, so a reload never drops an
 * edit. Changes are sent one at a time, in the order they were made; a rejected one
 * is rolled back alone, and an outage or an expired sign-in holds the rest.
 */
export class AlbumWorkspaceStore {
  private confirmed: WorkspaceData;
  private queue: Entry[] = [];
  private status: WorkspaceStatus = { kind: "idle" };
  private snapshot: WorkspaceSnapshot;
  private listeners = new Set<() => void>();
  private running = false;
  private held = false;
  private disposed = false;
  private serverWork = Promise.resolve();
  private wake?: () => void;
  private statusTimer?: ReturnType<typeof setTimeout>;
  private warnBeforeUnload = (event: BeforeUnloadEvent) => event.preventDefault();

  constructor(initial: WorkspaceData, private token: () => string) {
    this.confirmed = initial;
    this.snapshot = { data: initial, status: this.status, pending: 0 };
  }

  static fromResponse(response: ManagedAlbumResponse, token: string) {
    return new AlbumWorkspaceStore(workspaceData(response), () => token);
  }

  static load(token: string, album: { id: number } | { slug: string }, signal: AbortSignal) {
    const pending = [...pendingAlbums.values()].find(store => store.token() === token &&
      ("id" in album ? store.confirmed.album.id === album.id : store.confirmed.album.slug === album.slug));
    const read = async () => {
      const response = await fetchAlbumWorkspace(token, album, signal);
      if (!pending || pending.disposed || pending.confirmed.album.id !== response.album.id) {
        return AlbumWorkspaceStore.fromResponse(response, token);
      }
      pending.accept(response);
      return pending;
    };
    // On re-entry, overlay the held changes on a fresh, authorized read in the same save queue.
    return pending ? pending.withServerState(read) : read();
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  getSnapshot = () => this.snapshot;

  private display() {
    return this.queue.reduce((data, entry) => applyChange(data, entry.change), this.confirmed);
  }

  private setStatus(status: WorkspaceStatus) {
    clearTimeout(this.statusTimer);
    this.status = status;
    if (status.kind === "saved") {
      this.statusTimer = setTimeout(() => {
        if (this.status === status) this.setStatus({ kind: "idle" });
      }, SAVED_VISIBLE_MS);
    }
    this.emit();
  }

  private emit() {
    if (this.queue.length && !this.snapshot.pending) {
      pendingAlbums.set(this.confirmed.album.id, this);
      window.addEventListener("beforeunload", this.warnBeforeUnload);
    } else if (!this.queue.length && this.snapshot.pending) {
      this.releasePending();
    }
    this.snapshot = { data: this.display(), status: this.status, pending: this.queue.length };
    this.listeners.forEach(listener => listener());
  }

  private releasePending() {
    if (pendingAlbums.get(this.confirmed.album.id) === this) pendingAlbums.delete(this.confirmed.album.id);
    window.removeEventListener("beforeunload", this.warnBeforeUnload);
  }

  // An upload refresh and a mutation both replace confirmed state. Commit them
  // in request order, including after a failed request, while edits stay optimistic.
  private withServerState<T>(work: () => Promise<T>) {
    const result = this.serverWork.then(work);
    this.serverWork = result.then(() => {}, () => {});
    return result;
  }

  private accept(response: ManagedAlbumResponse) {
    this.confirmed = workspaceData(response);
    this.emit();
  }

  /** Apply a change on the page at once and save it in turn. */
  edit = (change: Change, options: { undo?: boolean } = {}) => {
    if (this.disposed) return;
    const sendAfter = performance.now() + (SETTLE_MS[change.kind] ?? 0);
    const undo = Boolean(options.undo);
    // Merge only into the newest unsent change. Merging past a change of another
    // kind would send this edit before it, e.g. a homepage pick ahead of the
    // publish it depends on.
    const last = this.queue.at(-1);
    const merged = last && !last.sending ? mergeChanges(last.change, change) : null;
    if (last && merged) {
      if (changesNothing(last.before, merged)) this.queue.pop();
      else Object.assign(last, { change: merged, sendAfter, undo });
      this.afterEdit();
      return;
    }
    const current = this.display();
    if (changesNothing(current, change)) return;
    this.queue.push({ change, before: current, sendAfter, sending: false, undo });
    this.afterEdit();
  };

  private afterEdit() {
    if (this.held) {
      this.emit();
      return;
    }
    this.setStatus(this.queue.length ? { kind: "saving" } : { kind: "idle" });
    this.wake?.();
    void this.pump();
  }

  resume = () => {
    if (this.disposed) return;
    this.held = false;
    this.setStatus(this.queue.length ? { kind: "saving" } : { kind: "idle" });
    void this.pump();
  };

  dismiss = () => this.setStatus({ kind: "idle" });

  notice(message: string) {
    if (!this.held && this.status.kind !== "error") this.setStatus({ kind: "notice", message });
  }

  /** Send waiting changes now; true once everything is saved without a new rejection. */
  async flush() {
    const before = this.status;
    for (const entry of this.queue) entry.sendAfter = 0;
    this.wake?.();
    void this.pump();
    return new Promise<boolean>(resolve => {
      const check = () => {
        if (this.queue.length && !this.held && !this.disposed) return;
        unsubscribe();
        resolve(!this.queue.length && !(this.status.kind === "error" && this.status !== before));
      };
      const unsubscribe = this.subscribe(check);
      check();
    });
  }

  /** Read the album again, e.g. after an upload; unsent changes stay on top. */
  reload() {
    return this.withServerState(async () => {
      if (this.disposed) return false;
      try {
        const response = await fetchAlbumWorkspace(this.token(), { id: this.confirmed.album.id });
        if (this.disposed) return false;
        this.accept(response);
        return true;
      } catch (error) {
        if (!this.disposed && !this.held) this.setStatus({ kind: "error", message: `刷新相簿失败：${this.reason(error)}`, retry: () => void this.reload() });
        return false;
      }
    });
  }

  dispose() {
    this.disposed = true;
    this.releasePending();
    clearTimeout(this.statusTimer);
    this.wake?.();
    this.listeners.clear();
  }

  private sleep(ms: number) {
    return new Promise<void>(resolve => {
      const done = () => {
        clearTimeout(timer);
        if (this.wake === done) this.wake = undefined;
        resolve();
      };
      const timer = setTimeout(done, ms);
      this.wake = done;
    });
  }

  private reason(error: unknown) {
    if (error instanceof AlbumRequestError) return describeFailure(error.status, error.message, error.code);
    if (error instanceof AuthorSessionError) return error.message;
    return "网络连接中断，请检查网络后重试。";
  }

  private async pump() {
    if (this.running) return;
    this.running = true;
    try {
      while (this.queue.length && !this.held && !this.disposed) {
        const entry = this.queue[0];
        const wait = entry.sendAfter - performance.now();
        if (wait > 0) {
          await this.sleep(wait);
          continue;
        }
        entry.sending = true;
        let notice = "";
        try {
          notice = await this.withServerState(async () => {
            const [confirmed, message] = await this.send(entry.change);
            this.confirmed = confirmed;
            return message;
          });
        } catch (error) {
          entry.sending = false;
          if (this.disposed) return;
          const status = error instanceof AlbumRequestError || error instanceof AuthorSessionError ? error.status : undefined;
          if (status === undefined || status === 401) {
            // Keep this and every later change; nothing is rolled back.
            this.held = true;
            this.setStatus(status === undefined
              ? { kind: "held", message: "网络中断，改动已保留在页面上，恢复网络后点继续保存。", resume: this.resume }
              : { kind: "held", message: "登录已过期，改动已保留。重新登录后继续保存。",
                resume: () => requestAuthorSignIn(this.resume) });
            return;
          }
          this.queue.shift();
          this.setStatus({
            kind: "error",
            message: `${changeAction(entry.change)}失败：${this.reason(error)}`,
            retry: entry.change.kind === "delete" ? undefined : () => this.edit(entry.change),
          });
          continue;
        }
        this.queue.shift();
        if (this.disposed) return;
        if (notice) this.setStatus({ kind: "notice", message: notice });
        // A rejected change stays reported until the author edits again or dismisses it.
        else if (this.status.kind === "error") this.emit();
        else if (this.queue.length) this.setStatus({ kind: "saving" });
        else {
          const inverse = entry.undo ? null : inverseOf(entry.before, entry.change);
          this.setStatus({
            kind: "saved",
            message: savedMessage(entry.change, entry.undo),
            undo: inverse ? () => this.edit(inverse, { undo: true }) : undefined,
          });
        }
      }
    } finally {
      this.running = false;
    }
  }

  /** One request per change; returns the server's state and an optional notice. */
  private async send(change: Change): Promise<[WorkspaceData, string]> {
    const base = this.confirmed;
    const path = `/api/albums/${base.album.id}`;
    const token = this.token();
    const json = (method: string, body: unknown) => ({ method, body: JSON.stringify(body) });
    switch (change.kind) {
      case "album": {
        const { album } = await albumApiRequest<{ album: ManagedAlbum }>(path, token, json("PATCH", change.patch));
        return [{ ...base, album }, ""];
      }
      case "order": {
        // Photos uploaded or deleted since the drag still form one complete order.
        const photoIds = completeOrder(change.photoIds, base.album.photos);
        await albumApiRequest(`${path}/photos/reorder`, token, json("POST", { photoIds }));
        return [applyChange(base, { kind: "order", photoIds }), ""];
      }
      case "cover": {
        const { coverImage } = await albumApiRequest<{ coverImage: string }>(`${path}/cover`, token, json("PUT", { photoId: change.photoId }));
        return [{ ...base, album: { ...base.album, coverImage } }, ""];
      }
      case "home": {
        const known = new Set(base.album.photos.map(photo => photo.id));
        const photoIds = change.photoIds === null ? null : change.photoIds.filter(id => known.has(id));
        const saved = await albumApiRequest<{ photoIds: number[] | null }>(`${path}/home-portfolio`, token, json("PUT", { photoIds }));
        window.dispatchEvent(new Event("home-portfolio-saved"));
        return [{ ...base, home: saved.photoIds }, ""];
      }
      case "photo": {
        const result = await albumApiRequest<{ photo: ManagedPhoto; coverImage: string | null }>(`${path}/photos/${change.photoId}`, token, json("PATCH", change.patch));
        return [replacePhoto(base, result.photo, result.coverImage), ""];
      }
      case "delete": {
        const result = await albumApiRequest<{ cleanupRequired?: boolean; orphanFileIds?: string[] }>(
          `${path}/photos/${change.photoId}`, token, { method: "DELETE" });
        const notice = result.cleanupRequired
          ? `照片已删除。请在 Directus 核对文件 ${(result.orphanFileIds ?? []).join("、")} 的引用后再决定是否清理。`
          : "";
        // The server may have chosen another cover; read it rather than guess.
        try {
          return [workspaceData(await fetchAlbumWorkspace(token, { id: base.album.id })), notice];
        } catch {
          return [applyChange(base, change), notice];
        }
      }
    }
  }
}

const idle: WorkspaceSnapshot | null = null;
const noop = () => () => {};

export function useAlbumWorkspace(store: AlbumWorkspaceStore | null) {
  return useSyncExternalStore(store?.subscribe ?? noop, () => store?.getSnapshot() ?? idle, () => idle);
}
