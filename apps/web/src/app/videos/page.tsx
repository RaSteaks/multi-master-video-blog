import Image from "next/image";
import Link from "next/link";
import { ListHeader } from "@/components/ListHeader";
import { LIST_PAGE_SIZE, ListPagination, listPageNumber } from "@/components/ListPagination";
import { MediaCard, cardMeta } from "@/components/MediaCard";
import { SortableGrid } from "@/components/SortableGrid";
import { calendarDate } from "@/lib/calendar-date";
import { assetUrl, getVideoProjects } from "@/lib/directus";
import { masterFormatLabels } from "@/lib/video-format";
import { isPlayableMaster, unavailablePlayback } from "@/lib/video-playback";

export default async function VideosPage({
  searchParams,
}: {
  searchParams: Promise<{ page?: string | string[] }>;
}) {
  const page = listPageNumber((await searchParams).page);
  // One extra row says whether a later page exists without a separate count query.
  const rows = await getVideoProjects(LIST_PAGE_SIZE + 1, undefined, (page - 1) * LIST_PAGE_SIZE);
  const videos = rows.slice(0, LIST_PAGE_SIZE);

  return (
    <main className="shell page-stack">
      <ListHeader title="视频与作品集" lead="切换同一作品的不同播放版本。" />

      {videos.length > 0 ? (
        <SortableGrid section="videos" label="视频作品" className="content-grid"
          items={videos.map((video, index) => {
            const cover = assetUrl(video.cover_image, "content-card");
            // Masters still processing or unverified are not offered yet, so they are not counted.
            const playable = (video.masters ?? []).filter(isPlayableMaster);
            const masterCount = playable.length;
            const formats = masterFormatLabels(playable);
            const date = calendarDate(video.created_at);

            return { id: video.id, title: video.title, content: (
              <Link
                className="content-card"
                data-coverless={cover ? undefined : ""}
                href={`/videos/${video.slug}`}
                aria-label={`${video.title}，${masterCount ? `${masterCount} 个版本：${formats.join("、")}` : unavailablePlayback(video.masters).label}`}
              >
                <MediaCard
                  morphTitle
                  meta={cardMeta(video.category, date)}
                  title={video.title}
                  description={video.description}
                  media={cover ? (
                    <Image
                      data-vt="cover"
                      alt={`${video.title} 的封面`}
                      src={cover}
                      width={960}
                      height={540}
                      unoptimized
                      loading={index < 3 ? "eager" : "lazy"}
                      fetchPriority={index === 0 ? "high" : "auto"}
                      decoding="async"
                    />
                  ) : (
                    // Wider grids print the title in the empty frame. Phones use the caption alone.
                    <div className="media-placeholder" aria-hidden="true">
                      <span>{video.title}</span>
                    </div>
                  )}
                  footer={formats.length ? (
                    <ul className="format-chips" aria-hidden="true">
                      {formats.map((format) => <li key={format}>{format}</li>)}
                    </ul>
                  ) : null}
                />
              </Link>
            ) };
          })} />
      ) : (
        <div className="empty-state" role="status">
          {page > 1 ? "这一页没有视频了。" : "暂无视频内容。"}
        </div>
      )}
      <ListPagination basePath="/videos" page={page} hasNext={rows.length > LIST_PAGE_SIZE} />
    </main>
  );
}
