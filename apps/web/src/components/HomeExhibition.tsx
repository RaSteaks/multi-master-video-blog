import { Suspense, type CSSProperties, type ReactNode } from "react";
import { unstable_rethrow } from "next/navigation";
import { assetUrl, getHomeCuration, getHomeWorks, isPublished } from "@/lib/directus";
import { isWebsiteUrl } from "@/lib/external-projects";
import { HOME_LIMITS, type HomeCuration } from "../../../../shared/home-curation.cjs";
import type { ContactFrame } from "@/lib/contact-sheet";
import { masterFormatLabels } from "@/lib/video-format";
import { isPlayableMaster } from "@/lib/video-playback";
import { readableText, readingMinutes } from "@/lib/reading-time";
import { calendarDate } from "@/lib/calendar-date";
import { siteConfig } from "@/lib/site-config";
import { IntentLink } from "./IntentLink";
import { ExhibitionMotion } from "./ExhibitionMotion";
import { Gallery, ScreeningRoom, ReadingDesk } from "./HomeExhibitionClient";
import scenes from "../../public/home/scenes.json";
import { ExhibitionScene } from "./ExhibitionScene";
import { LabMonitor } from "./LabMonitor";
import bench from "./LabMonitor.module.css";
import styles from "./HomeExhibition.module.css";

type FrameProps = { frames: Promise<ContactFrame[]> };

function RoomHeader({ id, label, title, link }: {
  id: string; label: string; title: string; link?: { href: string; text: string };
}) {
  return <header>
    <div className={styles.heading}>
      <span aria-hidden="true">{label}</span>
      <h2 id={id}>{title}</h2>
    </div>
    {link && <IntentLink href={link.href}>{link.text} <span aria-hidden="true">→</span></IntentLink>}
  </header>;
}

const order = ["gallery", "cinema", "journal", "lab", "studio"] as const;

function Room({ id, scene, title, children }: {
  id: string; scene: keyof typeof scenes; title: string; children: ReactNode;
}) {
  const seam = scenes[scene].seam;
  const next = order[order.indexOf(scene) + 1];
  return <section tabIndex={-1} id={id} aria-labelledby={title + "-title"} className={scene === "lab" ? bench.laboratory : styles[id]}
    style={{ "--seam-top": seam.top, "--seam-bottom": seam.bottom,
      "--next-seam": next ? scenes[next].seam.top : seam.bottom } as CSSProperties}>
    <div className={styles.stage} data-stage="">{children}</div>
    <div aria-hidden="true" className={styles.travel} />
  </section>;
}

// Intersect the projected paper rectangle with the visible part of the
// cover. On phones most of the desk is outside the viewport.
const [px, py, pw, ph] = scenes.journal.anchors.paper;
const paperBounds = {
  left: `max(${px * 100}%, (100% - 100cqw) / 2)`,
  top: `max(${py * 100}%, (100% - 100cqh) / 2)`,
  right: `max(${(1 - px - pw) * 100}%, (100% - 100cqw) / 2)`,
  bottom: `max(${(1 - py - ph) * 100}%, (100% - 100cqh) / 2)`,
};

export function HomeExhibition({ frames }: FrameProps) {
  // Leave the stage stream independent of the optional rooms. The small CMS
  // connection pool services counts, then the strip, then the three exhibit lists.
  const curation = process.env.RESOURCE_PROFILE === "low-2gb" ? frames.then(getHomeCuration) : getHomeCuration();
  return (
    <div className={styles.exhibition} data-exhibition="">
      <ExhibitionMotion />
      <Room id="photography" scene="gallery" title="gallery">
        <RoomHeader id="gallery-title" label="01 摄影" title="摄影作品" link={{ href: "/albums", text: "全部相簿" }} />
        <Suspense fallback={<Gallery albums={[]} />}>
          <PhotoSelection frames={frames} curation={curation} />
        </Suspense>
      </Room>
      <Room id="cinema" scene="cinema" title="cinema">
        <RoomHeader id="cinema-title" label="02 视频" title="放映厅" link={{ href: "/videos", text: "全部视频" }} />
        <Suspense fallback={<ScreeningRoom videos={[]} />}>
          <Videos curation={curation} />
        </Suspense>
      </Room>
      <Room id="journal" scene="journal" title="journal">
        <ExhibitionScene room="journal">
          <div className={styles.paperBounds} style={paperBounds}>
            <div className={styles.paperStack}>
              <div className={styles.paper}>
                <RoomHeader id="journal-title" label="03 文章" title="影像手记" link={{ href: "/posts", text: "全部文章" }} />
                <Suspense fallback={null}><Posts curation={curation} /></Suspense>
              </div>
            </div>
          </div>
        </ExhibitionScene>
      </Room>
      <Room id="laboratory" scene="lab" title="lab">
        <RoomHeader id="lab-title" label="04 实验室" title="精选站点" link={{ href: "/project", text: "全部项目" }} />
        <Suspense fallback={<LabMonitor pending projects={[]} />}><Projects curation={curation} /></Suspense>
      </Room>
      <Room id="profile" scene="studio" title="profile">
        <div className={styles.window}>
          <div className={styles.studioArt}><ExhibitionScene room="studio" /></div>
          <div className={styles.bio}>
            <RoomHeader id="profile-title" label="05 简介" title={siteConfig.home.profileName} />
            <Suspense fallback={null}><Biography curation={curation} /></Suspense>
            <a href="#home" className={styles.back}>回到顶部 <span aria-hidden="true">↑</span></a>
          </div>
        </div>
      </Room>
    </div>
  );
}

type SelectionProps = { curation: ReturnType<typeof getHomeCuration> };

async function Biography({ curation }: SelectionProps) {
  const profile = (await curation)?.profile ?? {};
  return <>
    <p>{profile.intro || siteConfig.about.summary}</p>
    {profile.work && <p>{profile.work}</p>}
    {profile.contact && <p>{profile.contact}</p>}
    <div>
      <IntentLink href="/about">关于我 <span aria-hidden="true">→</span></IntentLink>
      <a href={profile.github || siteConfig.home.githubUrl} target="_blank" rel="noreferrer">GitHub <span aria-hidden="true">↗</span></a>
      <a href={profile.bilibili || siteConfig.home.bilibiliUrl} target="_blank" rel="noreferrer">哔哩哔哩 <span aria-hidden="true">↗</span></a>
    </div>
  </>;
}

async function PhotoSelection({ frames, curation }: FrameProps & SelectionProps) {
  const config = await curation;
  const albums = (await frames).filter(frame => frame.key.startsWith("album-") && frame.cover).slice(-HOME_LIMITS.photos).reverse()
    .map(frame => ({ ...frame, cover: frame.cover?.replace("?key=contact-frame", "?key=post-card") ?? null }));
  return <Gallery albums={albums} fallback={config !== null && config.photos.mode !== "manual"} />;
}

async function highlights<K extends "projects" | "videos" | "posts">(section: K, config: HomeCuration | null) {
  if (!config) return [];
  try {
    return await getHomeWorks(section, config[section]);
  } catch (error) {
    unstable_rethrow(error);
    console.warn("首页展区暂时无法读取", section, error);
    return [];
  }
}

async function Projects({ curation }: SelectionProps) {
  const projects = (await highlights("projects", await curation)).filter(project => isWebsiteUrl(project.url));
  return <LabMonitor projects={projects.map(project => {
    const external = project.open_mode === "external";
    return {
      id: project.id, title: project.title, group: project.group_name, description: project.description,
      external, href: external ? project.url : `/project?project=${project.id}`,
      url: project.url, cover_image: project.cover_image,
      published: isPublished(project), preview_enabled: Boolean(project.preview_enabled),
      preview_url: project.preview_url && isWebsiteUrl(project.preview_url) ? project.preview_url : null,
    };
  })} />;
}

async function Videos({ curation }: SelectionProps) {
  const items = await highlights("videos", await curation);
  return <ScreeningRoom videos={items.map(video => {
    const ready = (video.masters ?? []).filter(isPlayableMaster);
    const height = Math.max(0, ...ready.map(master => master.resolution_height || 0));
    return {
      title: video.title, href: `/videos/${video.slug}`, cover: assetUrl(video.cover_image, "post-card"),
      formats: [height ? `${height}p` : "", ...masterFormatLabels(ready)].filter(Boolean).join(" / "),
    };
  })} />;
}

async function Posts({ curation }: SelectionProps) {
  const config = await curation;
  const posts = await highlights("posts", config);
  return <ReadingDesk posts={posts.map(post => {
    const text = readableText(post.content ?? "").replace(/^#{1,6}\s+.*$/gm, "").replace(/\s+/g, " ").trim();
    const excerpt = Array.from(text.slice(0, 210)).slice(0, 104).join("");
    const custom = config && config.posts.mode !== "auto" && config.summaries[post.id];
    return {
      href: `/posts/${post.slug}`, title: post.title, cover: assetUrl(post.cover_image, "post-card"),
      meta: [post.category, calendarDate(post.created_at), `约 ${readingMinutes(post.content)} 分钟`].filter(Boolean).join("　"),
      excerpt: custom || (excerpt.length < text.length ? excerpt + "…" : excerpt),
    };
  })} />;
}
