"use client";

import { usePathname } from "next/navigation";
import { useEffect, useState, type ReactNode } from "react";
import { AlbumGallery, managedAlbumToGallery } from "@/components/AlbumGallery";
import { AlbumWorkspaceStore } from "@/lib/album-workspace-store";
import { requestAuthorSignIn, useAuthorDevice, useAuthorSession } from "@/lib/author-session";

/**
 * A draft album has no public page, so its address answers 404. The author sees
 * the album's workspace at the same address instead; everyone else keeps the 404.
 */
export function DraftAlbum({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const slug = decodeURIComponent(pathname.match(/^\/albums\/([^/]+)\/?$/)?.[1] ?? "");
  const author = useAuthorSession();
  const csrf = author.author ? author.csrf : null;
  const device = useAuthorDevice();
  const [found, setFound] = useState<{ slug: string; csrf: string; workspace: AlbumWorkspaceStore } | null>(null);

  useEffect(() => {
    if (!csrf || !slug) return;
    const controller = new AbortController();
    AlbumWorkspaceStore.load("", { slug }, controller.signal)
      .then(workspace => { if (!controller.signal.aborted) setFound({ slug, csrf, workspace }); })
      .catch(() => {});
    return () => controller.abort();
  }, [csrf, slug]);

  const workspace = found?.slug === slug ? found.workspace : null;
  // An expired session hides the draft. Its author can still recover a waiting edit.
  if (!csrf && device && workspace?.getSnapshot().pending) {
    return <main className="shell page-stack">
      <h1>相簿改动待保存</h1>
      <p>作者登录已过期，改动已保留在当前标签页。</p>
      <button className="album-action-button" onClick={() => requestAuthorSignIn(workspace.resume)}>
        重新登录并继续保存
      </button>
    </main>;
  }
  if (!csrf || found?.csrf !== csrf || !workspace) return children;
  const album = workspace.getSnapshot().data.album;
  return (
    <AlbumGallery
      key={album.id}
      initialAlbum={managedAlbumToGallery(album)}
      workspace={workspace}
      draft
    />
  );
}
