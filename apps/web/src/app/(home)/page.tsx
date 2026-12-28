import { Suspense, type CSSProperties } from "react";
import Image from "next/image";
import Link from "next/link";
import { HomePortfolioAvatar } from "@/components/HomePortfolioAvatar";
import { ContactStrip } from "@/components/ContactStrip";
import { GitHubContributions } from "@/components/GitHubContributions";
import { HomeExhibition } from "@/components/HomeExhibition";
import scenes from "../../../public/home/scenes.json";
import styles from "@/components/HomeExhibition.module.css";
import { HomeDiagram } from "@/components/HomeDiagram";
import { IntentLink } from "@/components/IntentLink";
import { getContactSheet, getCounts } from "@/lib/directus";
import { getGitHubContributions, initialContributions } from "@/lib/github-contributions";
import {
  homeLayout,
  type HomeWidgetLayout,
} from "@/lib/home-layout";
import { siteConfig } from "@/lib/site-config";

type HomeWidgetStyle = CSSProperties & Record<`--${string}`, string | number>;

const lowMemory = process.env.RESOURCE_PROFILE === "low-2gb";
const HomeLink = lowMemory ? IntentLink : Link;

export default function Home() {
  // Three count queries fill the small CMS pool. Start the optional strip after
  // they finish on 2 GB hosts; larger profiles can overlap both sets of reads.
  const counts = getCounts();
  const frames = lowMemory ? Promise.all(Object.values(counts)).then(() => getContactSheet()) : getContactSheet();

  return (
    <main aria-label={siteConfig.home.profileName}>
      <div className="orbital-home" tabIndex={-1} id="home">
        <div
          className="orbital-stage"
          style={{ "--home-stage-height": homeLayout.stage.minHeight } as HomeWidgetStyle}
        >
          <div className="orbital-canvas">
            <ProfileHub layout={homeLayout.widgets.profileHub} titleId="home-title" />
            <div className="home-contributions-slot">
              <Suspense fallback={<GitHubContributions calendar={initialContributions} />}>
                <HomeContributions />
              </Suspense>
            </div>
            <div className="home-action-row">
              <LabWidget />
              <GitHubWidget />
              <BilibiliWidget />
            </div>
            <CollectionCard layout={homeLayout.widgets.collection} counts={counts} />
          </div>
        </div>
        <HomeDiagram />
        <div className={`home-contact-slot ${styles.contact}`} style={{ "--seam": scenes.gallery.seam.top } as HomeWidgetStyle}>
          <Suspense fallback={null}>
            <HomeContactStrip frames={frames} />
          </Suspense>
        </div>
      </div>
      <HomeExhibition frames={frames} />
    </main>
  );
}

async function HomeContributions() {
  return <GitHubContributions calendar={await getGitHubContributions()} />;
}

async function HomeContactStrip({ frames }: { frames: ReturnType<typeof getContactSheet> }) {
  const entries = await frames;
  return entries.length ? <ContactStrip frames={entries} /> : null;
}

function ProfileHub({
  className = "",
  layout,
  titleId,
}: {
  className?: string;
  layout?: HomeWidgetLayout;
  titleId: string;
}) {
  return (
    <section
      className={`floating-widget profile-hub${layout ? " home-free-widget" : ""}${className ? ` ${className}` : ""}`}
      style={layout ? homeWidgetStyle(layout) : undefined}
      aria-label="个人介绍"
    >
      <HomePortfolioAvatar>
        {siteConfig.home.avatarUrl ? (
          <Image
            src={siteConfig.home.avatarUrl}
            alt={`${siteConfig.home.profileName} 的头像`}
            width={256}
            height={256}
            unoptimized
            loading="eager"
            fetchPriority="high"
          />
        ) : (
          <span>{siteConfig.home.profileInitials}</span>
        )}
      </HomePortfolioAvatar>

      <h1 id={titleId}>{siteConfig.home.profileName}</h1>
      <p className="profile-role">{siteConfig.home.profileRole}</p>
      <p className="summary">{siteConfig.home.profileBio}</p>
    </section>
  );
}

async function CollectionCount({ count }: { count: Promise<number | null> }) {
  const value = await count;
  return value === null ? <strong aria-label="数量暂不可用">—</strong> : <data value={value}>{value}</data>;
}

function CollectionCard({
  className = "",
  layout,
  counts,
}: {
  className?: string;
  layout?: HomeWidgetLayout;
  counts: ReturnType<typeof getCounts>;
}) {
  return (
    <section
      className={`floating-widget orbit-card orbit-collection${layout ? " home-free-widget" : ""}${className ? ` ${className}` : ""}`}
      style={layout ? homeWidgetStyle(layout) : undefined}
      aria-label="站内栏目"
    >
      <div className={styles.collectionHeading}>
        <h2>{siteConfig.home.collectionTitle}</h2>
        <a href="#photography">往下看作品 <span aria-hidden="true">↓</span></a>
      </div>
      <p>{siteConfig.home.collectionSummary}</p>
      {/* The links remain in the initial HTML even while a single count is pending. */}
      <div className="collection-links">
        <HomeLink href="/albums">
          <span>{siteConfig.home.collectionAlbumLabel}</span>
          <Suspense fallback={<strong>…</strong>}><CollectionCount count={counts.albums} /></Suspense>
        </HomeLink>
        <HomeLink href="/videos">
          <span>{siteConfig.home.collectionBlogLabel}</span>
          <Suspense fallback={<strong>…</strong>}><CollectionCount count={counts.videos} /></Suspense>
        </HomeLink>
        <HomeLink href="/posts">
          <span>{siteConfig.home.collectionPostLabel}</span>
          <Suspense fallback={<strong>…</strong>}><CollectionCount count={counts.posts} /></Suspense>
        </HomeLink>
        <HomeLink href="/about">
          <span>{siteConfig.home.collectionAboutLabel}</span>
          {siteConfig.home.collectionAboutValue ? (
            <strong>{siteConfig.home.collectionAboutValue}</strong>
          ) : (
            <ArrowIcon />
          )}
        </HomeLink>
        <a href="/support" data-native-navigation>
          <span>播放与色彩支持</span>
          <ArrowIcon />
        </a>
      </div>
    </section>
  );
}

function LabWidget() {
  return (
    <HomeLink className="floating-widget home-free-widget orbit-card orbit-lab-entry" href="/project">
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
        <rect x="3" y="3" width="18" height="18" rx="2" />
        <path d="M3 8h18M8 12l-3 3 3 3M16 12l3 3-3 3" />
      </svg>
      <strong>实验室</strong>
    </HomeLink>
  );
}

function GitHubWidget({
  className = "floating-widget home-free-widget github-widget",
}: {
  className?: string;
}) {
  return (
    <a
      className={className}
      href={siteConfig.home.githubUrl}
      target="_blank"
      rel="noreferrer"
      aria-label="打开 GitHub 主页"
    >
      <GithubIcon />
      <span>GitHub</span>
    </a>
  );
}

function BilibiliWidget({
  className = "floating-widget home-free-widget bilibili-widget",
}: {
  className?: string;
}) {
  return (
    <a
      className={className}
      href={siteConfig.home.bilibiliUrl}
      target="_blank"
      rel="noreferrer"
      aria-label="打开哔哩哔哩空间"
    >
      <BilibiliIcon />
      <span>Bilibili</span>
    </a>
  );
}

function homeWidgetStyle(layout: HomeWidgetLayout) {
  const style: HomeWidgetStyle = {
    "--x": layout.x,
    "--y": layout.y,
  };

  setCssVar(style, "--w", layout.w);
  setCssVar(style, "--h", layout.h);
  setCssVar(style, "--min-w", layout.minW);
  setCssVar(style, "--max-w", layout.maxW);
  setCssVar(style, "--min-h", layout.minH);
  setCssVar(style, "--max-h", layout.maxH);
  setCssVar(style, "--dx", layout.dx);
  setCssVar(style, "--dy", layout.dy);
  setCssVar(style, "--widget-padding", layout.padding);
  setCssVar(style, "--widget-font-size", layout.fontSize);
  setCssVar(style, "--widget-radius", layout.radius);
  setCssVar(style, "--widget-gap", layout.gap);
  setCssVar(style, "--widget-z", layout.zIndex);

  return style;
}

function setCssVar(
  style: HomeWidgetStyle,
  name: `--${string}`,
  value: string | number | undefined
) {
  if (value !== undefined) {
    style[name] = value;
  }
}

function ArrowIcon() {
  return (
    <svg className="collection-link-arrow" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M5 12h14M13 6l6 6-6 6" />
    </svg>
  );
}

function GithubIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M12 2C6.48 2 2 6.58 2 12.26c0 4.54 2.87 8.39 6.84 9.75.5.1.68-.22.68-.49 0-.24-.01-1.04-.01-1.89-2.78.62-3.37-1.21-3.37-1.21-.45-1.18-1.11-1.49-1.11-1.49-.91-.64.07-.63.07-.63 1 .07 1.53 1.06 1.53 1.06.89 1.57 2.34 1.12 2.91.86.09-.66.35-1.12.63-1.37-2.22-.26-4.55-1.14-4.55-5.07 0-1.12.39-2.04 1.03-2.76-.1-.26-.45-1.31.1-2.72 0 0 .84-.28 2.75 1.05A9.4 9.4 0 0 1 12 6.99c.85 0 1.7.12 2.5.35 1.91-1.33 2.75-1.05 2.75-1.05.55 1.41.2 2.46.1 2.72.64.72 1.03 1.64 1.03 2.76 0 3.94-2.34 4.8-4.57 5.06.36.32.68.94.68 1.9 0 1.37-.01 2.47-.01 2.81 0 .27.18.6.69.49A10.15 10.15 0 0 0 22 12.26C22 6.58 17.52 2 12 2Z" />
    </svg>
  );
}

function BilibiliIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M18.223 3.086a1.25 1.25 0 0 1 0 1.768L17.08 5.996h1.17A3.75 3.75 0 0 1 22 9.747v7.5a3.75 3.75 0 0 1-3.75 3.75H5.75A3.75 3.75 0 0 1 2 17.247v-7.5a3.75 3.75 0 0 1 3.75-3.75h1.166L5.775 4.854a1.25 1.25 0 1 1 1.769-1.768l2.21 2.21h4.49l2.211-2.21a1.25 1.25 0 0 1 1.768 0zM18.25 8.496H5.75A1.25 1.25 0 0 0 4.5 9.747v7.5A1.25 1.25 0 0 0 5.75 18.5h12.5a1.25 1.25 0 0 0 1.25-1.253v-7.5a1.25 1.25 0 0 0-1.25-1.251zM9.5 10.5a1.5 1.5 0 0 1 1.5 1.5v1a1.5 1.5 0 0 1-3 0v-1a1.5 1.5 0 0 1 1.5-1.5zm5 0a1.5 1.5 0 0 1 1.5 1.5v1a1.5 1.5 0 0 1-3 0v-1a1.5 1.5 0 0 1 1.5-1.5z" />
    </svg>
  );
}
