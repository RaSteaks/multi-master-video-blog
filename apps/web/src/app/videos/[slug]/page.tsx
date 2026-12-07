import { notFound } from "next/navigation";
import { BackLink } from "@/components/BackLink";
import { TitlePhrases } from "@/components/TitlePhrases";
import { AnalyticsTracker } from "@/components/AnalyticsTracker";
import { MediaPlayer } from "@/components/MediaPlayer";
import { calendarDate } from "@/lib/calendar-date";
import { assetUrl, getVideoProject } from "@/lib/directus";
import { isPlayableMaster } from "@/lib/video-playback";
import { siteConfig } from "@/lib/site-config";

type VideoPageProps = {
  params: Promise<{
    slug: string;
  }>;
};

export async function generateMetadata({ params }: VideoPageProps) {
  const { slug } = await params;
  const video = await getVideoProject(slug);
  if (!video) return {};
  return {
    title: `${video.title} — ${siteConfig.title}`,
    description: video.description || video.title,
    openGraph: {
      title: video.title,
      description: video.description || undefined,
      type: "video.other" as const,
      images: video.cover_image ? [assetUrl(video.cover_image, "content-hero")!] : [],
    },
  };
}

export default async function VideoPage({ params }: VideoPageProps) {
  const { slug } = await params;
  const video = await getVideoProject(slug);

  if (!video) {
    notFound();
  }

  const poster = assetUrl(video.cover_image, "content-hero");
  // The count matches the bar: masters still processing or unverified are not offered yet.
  const masterCount = (video.masters ?? []).filter(isPlayableMaster).length;
  const date = calendarDate(video.created_at);

  return (
    <main className="shell shell-with-back-link page-stack video-detail">
      <BackLink href="/videos" label="返回视频" />
      <AnalyticsTracker itemType="video" itemId={video.id} />
      <header className="page-header video-title">
        <h1 data-vt="title"><TitlePhrases title={video.title} /></h1>
        <div className="video-title-meta">
          <p className="meta-line">
            {video.category ? <>{video.category} · </> : null}
            {masterCount ? <><data value={masterCount}>{masterCount}</data> 个母版</> : video.masters?.length ? "母版处理中" : "还没有母版"}
            {date ? <> · <time dateTime={date}>{date}</time></> : null}
          </p>
        </div>
      </header>

      {/* Bind follow-up uploads to this project's stable ID instead of re-entering its metadata. */}
      <MediaPlayer
        masters={video.masters || []}
        poster={poster}
        videoProjectId={video.id}
        addMaster={{
          href: `/upload?projectId=${video.id}`,
          label: video.masters?.some(master => master.type === "sdr") ? "添加母版" : "补充 SDR 母版",
        }}
      />

      {/* The stage leads; the description reads under the picture like a wall label. */}
      {video.description || video.tags?.length ? (
        <section className="video-notes" aria-label="作品说明">
          {video.description ? <p className="summary">{video.description}</p> : null}
          {video.tags?.length ? (
            <p className="video-title-tags">标签：{video.tags.join("、")}</p>
          ) : null}
        </section>
      ) : null}
    </main>
  );
}
