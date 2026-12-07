import Image from "next/image";
import Link from "next/link";
import { ListHeader } from "@/components/ListHeader";
import { LIST_PAGE_SIZE, ListPagination, listPageNumber } from "@/components/ListPagination";
import { MediaCard, cardMeta } from "@/components/MediaCard";
import { SortableGrid } from "@/components/SortableGrid";
import { calendarDate } from "@/lib/calendar-date";
import { assetUrl, getPosts } from "@/lib/directus";

export default async function PostsPage({
  searchParams,
}: {
  searchParams: Promise<{ page?: string | string[] }>;
}) {
  const page = listPageNumber((await searchParams).page);
  // One extra row says whether a later page exists without a separate count query.
  const rows = await getPosts(LIST_PAGE_SIZE + 1, undefined, (page - 1) * LIST_PAGE_SIZE);
  const posts = rows.slice(0, LIST_PAGE_SIZE);

  return (
    <main className="shell page-stack glass-cards">
      <ListHeader title="文章" lead="记录探索技术的路程" />

      {posts.length > 0 ? (
        <SortableGrid section="posts" label="文章" className="content-grid"
          items={posts.map((post, index) => {
            // Covers often carry lettering, so the uncropped picture fits inside the frame.
            const cover = assetUrl(post.cover_image, "post-card");
            const date = calendarDate(post.created_at);

            return { id: post.id, title: post.title, content: (
              <Link
                className="content-card content-card--whole-cover"
                data-coverless={cover ? undefined : ""}
                href={`/posts/${post.slug}`}
                aria-label={[post.title, post.category, date].filter(Boolean).join("，")}
              >
                <MediaCard
                  morphTitle
                  meta={cardMeta(post.category, date)}
                  title={post.title}
                  media={cover ? (
                    <Image
                      data-vt="cover"
                      alt={`${post.title} 的封面`}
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
                      <span>{post.title}</span>
                    </div>
                  )}
                />
              </Link>
            ) };
          })} />
      ) : (
        <div className="empty-state" role="status">
          {page > 1 ? "这一页没有文章了。" : "暂无文章内容。"}
        </div>
      )}
      <ListPagination basePath="/posts" page={page} hasNext={rows.length > LIST_PAGE_SIZE} />
    </main>
  );
}
