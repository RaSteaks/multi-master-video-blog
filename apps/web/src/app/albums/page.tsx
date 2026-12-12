import type { Metadata } from "next";
import Image from "next/image";
import Link from "next/link";
import { AlbumsToolbar } from "@/components/AlbumsToolbar";
import { ListHeader } from "@/components/ListHeader";
import { LIST_PAGE_SIZE, ListPagination, listPageNumber } from "@/components/ListPagination";
import { MediaCard } from "@/components/MediaCard";
import { SortableGrid } from "@/components/SortableGrid";
import { assetUrl, getAlbumOptions, getAlbums } from "@/lib/directus";
import { siteConfig } from "@/lib/site-config";

export const metadata: Metadata = {
  title: `相簿 — ${siteConfig.title}`,
  description: "以 SDR 缩略图浏览相簿，并在支持的显示设备上查看 HDR 原片。",
};

export default async function AlbumsPage({
  searchParams,
}: {
  searchParams: Promise<{ dialog?: string | string[]; page?: string | string[] }>;
}) {
  const query = await searchParams;
  const dialog = query.dialog;
  const page = listPageNumber(query.page);
  const offset = (page - 1) * LIST_PAGE_SIZE;
  const { albums, hasNext } = await getAlbums(LIST_PAGE_SIZE, offset);
  const targets = (dialog === "upload" || dialog === "film") && (page > 1 || hasNext)
    ? await getAlbumOptions() : albums;

  return (
    <main className="shell page-stack album-index">
      <ListHeader title="相簿" lead="SDR 缩略图浏览，HDR 设备上看原片。">
        <AlbumsToolbar
          initialDialog={
            dialog === "upload" || dialog === "create" || dialog === "film" ? dialog : null
          }
          albums={targets.map((album) => ({
            id: album.id,
            title: album.title,
            slug: album.slug,
            description: album.description || "",
            published: true,
          }))}
        />
      </ListHeader>

      {albums.length ? (
        <SortableGrid section="albums" label="相簿" className="content-grid content-grid--wide"
          listProps={{ start: offset + 1, style: { counterReset: `album-frame ${offset}` } }}
          items={albums.map((album, index) => {
            const photos = album.photos ?? [];
            const coverId =
              album.cover_image || photos[0]?.sdr_image || null;
            const cover = assetUrl(coverId, "album-cover");
            // Counts are aggregated server-side; photos contains only the fallback cover.
            const photoCount = album.photo_count ?? photos.length;
            const hdrCount = album.hdr_photo_count ?? photos.filter((photo) => photo.hdr_image).length;

            return { id: album.id, title: album.title, content: (
                <Link
                  className="content-card content-card--film"
                  href={`/albums/${album.slug}`}
                  aria-label={`打开相簿“${album.title}”，共 ${photoCount} 张照片`}
                >
                  <MediaCard
                    meta={`${photoCount} 张照片${hdrCount ? ` · ${hdrCount} 组 HDR` : " · SDR"}`}
                    title={album.title}
                    description={album.description}
                    media={
                      <div className="album-card-frame">
                        <span className="album-frame-index" aria-hidden="true" />
                        {cover ? (
                          <Image
                            src={cover}
                            alt=""
                            width={960}
                            height={640}
                            unoptimized
                            loading={index < 2 ? "eager" : "lazy"}
                            fetchPriority={index === 0 ? "high" : "auto"}
                            decoding="async"
                          />
                        ) : (
                          <div className="album-card-placeholder" aria-hidden="true">
                            <span>等待第一张底片</span>
                          </div>
                        )}
                        {hdrCount ? (
                          <span className="album-hdr-badge">
                            <span className="album-hdr-glow">HDR</span> <b>{hdrCount}</b>
                          </span>
                        ) : null}
                      </div>
                    }
                  />
                </Link>
            ) };
          })} />
      ) : page > 1 ? (
        <div className="empty-state" role="status">这一页没有相簿了。</div>
      ) : (
        <section className="album-empty-state" role="status">
          <span className="album-empty-mark" aria-hidden="true">
            00
          </span>
          <div>
            <h2>接触印样还是空的</h2>
            <p>相簿整理中，照片将在这里陆续展出。</p>
          </div>
        </section>
      )}
      <ListPagination basePath="/albums" page={page} hasNext={hasNext} />
    </main>
  );
}
