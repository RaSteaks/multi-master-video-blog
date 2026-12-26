import { notFound } from "next/navigation";
import { BackLink } from "@/components/BackLink";
import { TitlePhrases } from "@/components/TitlePhrases";
import { AnalyticsTracker } from "@/components/AnalyticsTracker";
import { MediaPlayer, VideoEditLink } from "@/components/MediaPlayer";
import { calendarDate } from "@/lib/calendar-date";
import { assetUrl, getVideoProject } from "@/lib/directus";
import { isPlayableMaster, unavailablePlayback } from "@/lib/video-playback";
import { playbackLinkTime } from "@/lib/viewing";
import { siteConfig } from "@/lib/site-config";

type VideoPageProps = {
  params: Promise<{
    slug: string;
  }>;
  searchParams: Promise<{ t?: string | string[]; master?: string | string[] }>;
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

export default async function VideoPage({ params, searchParams }: VideoPageProps) {
  const { slug } = await params;
  const video = await getVideoProject(slug);

  if (!video) {
    notFound();
  }

  const poster = assetUrl(video.cover_image, "content-hero");
  // The count matches the bar: masters still processing or unverified are not offered yet.
  const masterCount = (video.masters ?? []).filter(isPlayableMaster).length;
  const date = calendarDate(video.created_at);
  const query = await searchParams;
  const startTime = playbackLinkTime(query.t);
  const linkedMaster = startTime !== undefined && typeof query.master === "string" ? query.master : undefined;

  return (
    <main className="shell shell-with-back-link page-stack video-detail">
      <BackLink href="/videos" label="返回视频" />
      <AnalyticsTracker itemType="video" itemId={video.id} />
      <header className="page-header video-title">
        <h1 data-vt="title"><TitlePhrases title={video.title} /></h1>
        <div className="video-title-meta">
          <p className="meta-line">
            {video.category ? <>{video.category} · </> : null}
            {masterCount ? <><data value={masterCount}>{masterCount}</data> 个版本</> : unavailablePlayback(video.masters).label}
            {date ? <> · <time dateTime={date}>{date}</time></> : null}
          </p>
          <VideoEditLink projectId={video.id} />
        </div>
      </header>

      {/* Bind follow-up uploads to this project's stable ID instead of re-entering its metadata. */}
      <MediaPlayer
        key={`${video.id}:${linkedMaster ?? ""}:${startTime ?? ""}`}
        startTime={startTime}
        linkedMaster={linkedMaster}
        masters={video.masters || []}
        poster={poster}
        videoProjectId={video.id}
        addMaster={{
          href: `/upload?projectId=${video.id}`,
          label: video.masters.length && video.masters.every(master => master.processing_mode !== "bilibili" && master.type !== "sdr")
            ? "补充 SDR 母版" : "添加播放版本",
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
