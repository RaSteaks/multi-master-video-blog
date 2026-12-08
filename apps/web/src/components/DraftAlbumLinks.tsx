"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { fetchManagedAlbums, type ManagedAlbum } from "@/lib/album-management";
import { useAuthorSession } from "@/lib/author-session";

/** Draft albums do not appear in the public list; the author reaches them here. */
export function DraftAlbumLinks() {
  const author = useAuthorSession();
  const [drafts, setDrafts] = useState<ManagedAlbum[]>([]);

  useEffect(() => {
    if (!author.author) return;
    let current = true;
    fetchManagedAlbums("")
      .then(albums => { if (current) setDrafts(albums.filter(album => !album.published)); })
      .catch(() => {});
    return () => { current = false; };
  }, [author.author]);

  if (!author.author || !drafts.length) return null;
  return (
    <nav className="album-drafts" aria-label="草稿相簿">
      <span>草稿相簿</span>
      {drafts.map(album => (
        <Link key={album.id} href={`/albums/${encodeURIComponent(album.slug)}?manage`}>
          {album.title}
        </Link>
      ))}
    </nav>
  );
}
