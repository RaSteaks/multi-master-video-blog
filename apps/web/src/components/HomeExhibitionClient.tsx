"use client";

import Image from "next/image";
import {
  useEffect, useEffectEvent, useLayoutEffect, useRef, useState,
  type CSSProperties, type MouseEvent, type PointerEvent, type ReactNode, type RefObject, type WheelEvent,
} from "react";
import { HOME_LIMITS } from "../../../../shared/home-curation.cjs";
import type { ContactFrame } from "@/lib/contact-sheet";
import { paperPose } from "@/lib/match-cut";
import { portfolioImage } from "@/lib/home-portfolio";
import { readPortfolioFeed } from "@/lib/portfolio-playback";
import scenes from "../../public/home/scenes.json";
import { anchor, ExhibitionScene } from "./ExhibitionScene";
import { IntentLink } from "./IntentLink";
import styles from "./HomeExhibition.module.css";

type Photo = { key: string; title: string; album?: string; href: string; cover: string; large: string };
type Work = { title: string; href: string; cover: string | null };

// The server renders the section and its heading outside the streamed stage.
// Listen on that section so a PageDown landing and its header links work too.
function useWorkKeys(stage: RefObject<HTMLElement | null>, count: number, move: (step: number) => void, close?: () => void) {
  const onClose = useEffectEvent(() => close?.());
  const onMove = useEffectEvent(move);
  const dismissible = Boolean(close);
  useEffect(() => {
    if (count < 2) return;
    const room = stage.current?.closest("section");
    if (!room) return;
    function keyDown(event: KeyboardEvent) {
      if (stage.current?.closest("[inert]")) return;
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight" && !(dismissible && event.key === "Escape")) return;
      if (event.defaultPrevented || event.isComposing || event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return;
      if (event.target instanceof HTMLElement && (event.target.isContentEditable ||
        event.target.closest("input, textarea, select, [role=slider]"))) return;
      event.preventDefault();
      if (event.key === "Escape") onClose();
      else onMove(event.key === "ArrowLeft" ? -1 : 1);
    }
    room.addEventListener("keydown", keyDown);
    return () => room.removeEventListener("keydown", keyDown);
  }, [stage, count, dismissible]);
}

export function WorkControls({ index, count, unit, move, children }: {
  index: number; count: number; unit: string; move: (step: number) => void; children?: ReactNode;
}) {
  if (count < 2 && !children) return null;
  return <div className={styles.controls}>
    {count > 1 && <>
      <button type="button" onClick={() => move(-1)} aria-label={"上一" + unit}><span aria-hidden="true">‹</span></button>
      <span aria-live="polite">{index + 1} / {count}</span>
      <button type="button" onClick={() => move(1)} aria-label={"下一" + unit}><span aria-hidden="true">›</span></button>
    </>}
    {children}
  </div>;
}

export function ambient(image: HTMLImageElement) {
  // Downsample the SDR proxy once. The rendered alpha mask confines reflected light to the room.
  const buffer = document.createElement("canvas");
  buffer.width = buffer.height = 16;
  const ctx = buffer.getContext("2d", { willReadFrequently: true });
  if (!ctx || !image.naturalWidth) return "";
  ctx.drawImage(image, 0, 0, 16, 16);
  const pixels = ctx.getImageData(0, 0, 16, 16).data;
  const sums = [0, 0, 0];
  let weight = 0;
  for (let i = 0; i < pixels.length; i += 4) {
    const r = pixels[i], g = pixels[i + 1], b = pixels[i + 2];
    const w = (12 + Math.max(r, g, b) - Math.min(r, g, b)) * pixels[i + 3];
    weight += w;
    sums[0] += r * w;
    sums[1] += g * w;
    sums[2] += b * w;
  }
  return weight ? `rgb(${sums.map(value => Math.round(value / weight)).join(" ")})` : "";
}

async function reflectPhoto(image: HTMLImageElement, setTone: (color: string) => void) {
  // The responsive img may load before WebKit has pixels for drawImage.
  // A switch or resize can replace the source while decode is in flight.
  const src = image.currentSrc;
  const decoded = await image.decode().then(() => true, () => false);
  if (image.isConnected && image.currentSrc === src) setTone(decoded ? ambient(image) : "");
}

export function useWorkGestures(count: number, move: (step: number) => void) {
  const pointer = useRef<{ id: number; x: number; y: number } | null>(null);
  const swiped = useRef(false);
  const wheel = useRef({ time: -Infinity, distance: 0, moved: false });
  // Horizontal gestures select works. Native vertical panning and
  // pinch zoom remain available, including diagonals that start on a frame.
  return {
    onPointerDown(event: PointerEvent) {
      swiped.current = false;
      if (!event.isPrimary || count < 2 || event.button !== 0) {
        pointer.current = null;
        return;
      }
      pointer.current = { id: event.pointerId, x: event.clientX, y: event.clientY };
    },
    onPointerCancel() { pointer.current = null; },
    onPointerUp(event: PointerEvent) {
      const start = pointer.current;
      pointer.current = null;
      if (!start || event.pointerId !== start.id || count < 2) return;
      const dx = event.clientX - start.x;
      if (Math.abs(dx) < 44 || Math.abs(dx) < 1.5 * Math.abs(event.clientY - start.y)) return;
      swiped.current = true;
      move(dx < 0 ? 1 : -1);
    },
    onClickCapture(event: MouseEvent) {
      if (!swiped.current || !event.detail) return;
      event.preventDefault();
      event.stopPropagation();
      swiped.current = false;
    },
    onWheel(event: WheelEvent) {
      if (event.ctrlKey || event.metaKey || count < 2 || Math.abs(event.deltaX) <= Math.abs(event.deltaY) * 1.5) return;
      const motion = wheel.current;
      if (event.timeStamp - motion.time > 180) {
        motion.distance = 0;
        motion.moved = false;
      }
      motion.time = event.timeStamp;
      motion.distance += event.deltaX;
      if (!motion.moved && Math.abs(motion.distance) >= 48) {
        motion.moved = true;
        move(motion.distance > 0 ? 1 : -1);
      }
    },
  };
}

export function Gallery({ albums, fallback = true }: { albums: ContactFrame[]; fallback?: boolean }) {
  const room = useRef<HTMLDivElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const [selection, select] = useState("");
  const [zoomed, zoom] = useState(false);
  const [picks, setPicks] = useState<Photo[] | null>(null);
  const [tone, setTone] = useState("");
  const focusCenter = useRef(false);

  useEffect(() => {
    let request: AbortController | undefined;
    const saved = history.state?.homeExhibit;
    if (saved?.path === location.href && saved.room === "photography" && saved.photo) select(saved.photo);
    const covers = albums.flatMap(album => album.cover ? [{
      key: album.key, title: album.title, href: album.href, cover: album.cover,
      large: album.cover.replace("?key=post-card", "?key=portfolio-screen"),
    }] : []);
    function refresh() {
      request?.abort();
      request = new AbortController();
      const signal = request.signal;
      readPortfolioFeed(signal, true).then(feed => {
        if (signal.aborted) return;
        const photos: Photo[] = feed.frames.slice(0, HOME_LIMITS.photos).map(frame => ({
          key: "photo-" + frame.id, title: frame.caption || frame.albumTitle || "摄影作品",
          album: frame.albumTitle,
          href: frame.albumSlug ? `/albums/${frame.albumSlug}` : "/albums",
          cover: portfolioImage(frame, "medium"), large: portfolioImage(frame, "large"),
        }));
        // When album covers are the automatic source, fill after the pins
        // without showing the same public file as both a pin and a cover.
        if (feed.allowAlbumCovers) {
          const pinned = new Set(photos.map(item => item.large));
          photos.push(...covers.filter(item => !pinned.has(item.large)));
        }
        setPicks(photos.slice(0, HOME_LIMITS.photos));
      }, () => {
        // Published album covers remain a usable gallery during a feed outage.
        if (!signal.aborted) setPicks(fallback ? covers : []);
      });
    }
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting) return;
      observer.disconnect();
      refresh();
    }, { rootMargin: "85% 0px" });
    observer.observe(room.current!);
    window.addEventListener("home-portfolio-saved", refresh);
    return () => {
      observer.disconnect();
      request?.abort();
      window.removeEventListener("home-portfolio-saved", refresh);
    };
  }, [albums, fallback]);
  const photos = picks ?? [];
  // Keep a still that survived a selection refresh; never reset by array index.
  const selected = Math.max(0, photos.findIndex(photo => photo.key === selection));
  const current = photos[selected];
  function move(step: number) {
    // With two works the selected side button becomes a blank mount.
    // Restore focus after the centre button has its new accessible name.
    focusCenter.current = photos.length === 2 && Boolean(room.current?.querySelector('[data-frame]:not([data-frame="0"]):focus'));
    select(photos[(selected + step + photos.length) % photos.length].key);
  }
  useLayoutEffect(() => {
    if (!focusCenter.current) return;
    focusCenter.current = false;
    room.current?.querySelector<HTMLButtonElement>('button[data-frame="0"]')?.focus({ preventScroll: true });
  }, [selected]);
  useWorkKeys(room, photos.length, move);
  const gestures = useWorkGestures(photos.length, move);
  function openLarge() {
    zoom(true);
    dialog.current?.showModal();
  }
  const controls = { index: selected, count: photos.length, unit: "张照片", move };
  return <>
    <div ref={room} className={styles.wall} {...gestures}>
      <ExhibitionScene room="gallery" tone={tone}>
        {!current && <span data-mount="" style={anchor(scenes.gallery.anchors.frame0)} />}
        {current && ([-1, 0, 1] as const).map(step => {
          const box = anchor(scenes.gallery.anchors[`frame${step}`]);
          const photo = photos[(selected + step + photos.length) % photos.length];
          // With two photos, show the companion on its own side of the
          // sequence instead of displaying it twice around the centre.
          if (photos.length < 3 && !photos[selected + step]) return <span key={step} data-frame={step} style={box} />;
          return <button type="button" key={step} data-frame={step} style={box}
            aria-label={step ? "切换到" + photo.title : "全屏查看" + photo.title}
            onClick={step ? () => move(step) : openLarge}>
            {/* Only the centre needs a high-density candidate. */}
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img key={photo.cover} src={photo.cover} alt={photo.title} draggable={false} decoding="async"
              srcSet={step ? undefined : `${photo.cover} ${photo.key.startsWith("album-") ? 960 : 1200}w, ${photo.large} 2560w`}
              sizes={step ? undefined : "max(29vw, min(35vw, 51svh))"}
              onLoad={step === 0 ? event => void reflectPhoto(event.currentTarget, setTone) : undefined} />
          </button>;
        })}
      </ExhibitionScene>
    </div>
    {current ? <div className={styles.caption} data-photo-key={current.key}>
      <IntentLink href={current.href} aria-label={`查看 ${current.title} 所在相簿`}>
        <strong>{current.title}</strong>
        {current.album && current.album !== current.title && <span className={styles.album}>{current.album}</span>}
        <span>所在相簿 <span aria-hidden="true">→</span></span>
      </IntentLink>
      <WorkControls {...controls}><button type="button" onClick={openLarge}>全屏</button></WorkControls>
    </div> : <IntentLink className={styles.empty} href="/albums">浏览相簿 <span aria-hidden="true">→</span></IntentLink>}
    <dialog {...gestures} className={styles.lightbox} aria-label="摄影作品大图" ref={dialog} onClose={() => zoom(false)}>
      {zoomed && current && <Image src={current.large} alt={current.title} draggable={false} unoptimized fill loading="eager" />}
      <WorkControls {...controls}><button type="button" onClick={() => dialog.current?.close()}>关闭</button></WorkControls>
    </dialog>
  </>;
}

function Reels() {
  const ref = useRef<HTMLCanvasElement>(null);
  const [width, height] = scenes.cinema.size;
  useEffect(() => {
    const canvas = ref.current!;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const room = canvas.closest("section")!;
    // Draw in the uncropped projection. Erase only the two wheel ellipses'
    // bounding boxes. The spokes stop exactly when the scroll stops.
    function paint(event?: Event) {
      if (!ctx) return;
      const angle = event instanceof CustomEvent ? event.detail : 0;
      for (const [cx, cy, rx, ry] of scenes.cinema.anchors.reels) {
        ctx.save();
        ctx.translate(cx * width, cy * height);
        ctx.scale(rx * width, ry * height);
        ctx.clearRect(-1, -1, 2, 2);
        ctx.rotate(angle);
        ctx.lineWidth = .068;
        ctx.strokeStyle = "#998771";
        for (let j = 0; j < 6; j++) {
          ctx.rotate(Math.PI / 3);
          ctx.beginPath(); ctx.moveTo(.21, 0); ctx.lineTo(.93, 0); ctx.stroke();
        }
        ctx.restore();
      }
    }
    paint();
    room.addEventListener("reels", paint);
    return () => room.removeEventListener("reels", paint);
  }, [width, height]);
  return <canvas ref={ref} width={width} height={height} aria-hidden="true" />;
}

export function useWorkSelection(items: Pick<Work, "href">[]) {
  const stage = useRef<HTMLDivElement>(null);
  const focusStage = useRef(false);
  const [selected, setSelected] = useState(0);
  const index = items[selected] ? selected : 0;
  useEffect(() => {
    const saved = history.state?.homeExhibit;
    if (saved?.path === location.href) {
      const item = items.findIndex(work => work.href === saved.href);
      if (item >= 0) setSelected(item);
    }
  }, [items]);

  // The selected thumbnail and site preview can both be replaced.
  // Keep keyboard input in the room when the focused node disappears.
  useLayoutEffect(() => {
    if (!focusStage.current) return;
    focusStage.current = false;
    stage.current?.querySelector("a")?.focus({ preventScroll: true });
  }, [index]);
  function select(i: number, focus = true) {
    focusStage.current = focus;
    setSelected(i);
  }
  function move(step: number) {
    const next = (index + step + items.length) % items.length;
    if (document.activeElement?.closest("[data-selected], [data-picture]")) select(next);
    else setSelected(next);
  }
  useWorkKeys(stage, items.length, move);
  return { stage, index, select, move };
}

function WorkChoice({ work, action, selected, onSelect, children }: {
  work: Work; action: string; selected: boolean; onSelect: () => void; children: ReactNode;
}) {
  return <div data-selected={selected}>
    {selected
      ? <IntentLink href={work.href} aria-label={action + " " + work.title} aria-current="true">{children}</IntentLink>
      : <button type="button" aria-label={"切换到 " + work.title} onClick={onSelect}>{children}</button>}
  </div>;
}

export function ScreeningRoom({ videos }: { videos: (Work & { formats: string })[] }) {
  const { stage, index, select, move } = useWorkSelection(videos);
  const video = videos[index];
  const [tone, setTone] = useState({ url: "", color: "" });
  const box = anchor(scenes.cinema.anchors.screen);
  const cover = <div className={styles.screen} style={box}>
    {video && (video.cover ? <Image src={video.cover} fill alt="" unoptimized /> : <span>{video.title}</span>)}
  </div>;
  return <>
    <div className={styles.theatre} ref={stage}>
      <ExhibitionScene room="cinema" cover={cover} tone={tone.url === video?.cover ? tone.color : ""}>
        <Reels />
        <div className={styles.screenAction} style={box}>
          {video && <IntentLink href={video.href} aria-label={"观看 " + video.title}>
            {video.cover && <Image key={video.cover} data-vt="cover" src={video.cover} fill alt={video.title} unoptimized
              onLoad={event => setTone({ url: video.cover!, color: ambient(event.currentTarget) })} />}
          </IntentLink>}
        </div>
      </ExhibitionScene>
    </div>
    {video ? <div className={styles.playlist}>
      <div className={styles.now}>
        <div aria-live="polite">
          <IntentLink href={video.href} aria-label={"观看 " + video.title}>
            <strong>{video.title}</strong><span>观看 <span aria-hidden="true">→</span></span>
          </IntentLink>
          {video.formats && <span className={styles.formats}>{video.formats}</span>}
        </div>
        <WorkControls index={index} count={videos.length} unit="部视频" move={move} />
      </div>
      <div className={styles.film}>
        {videos.map((work, i) => (
          <WorkChoice key={work.href} work={work} action="观看" selected={index === i} onSelect={() => select(i)}>
            {work.cover && <Image src={work.cover} alt="" width={200} height={112} unoptimized data-vt="cover" />}
            <span>{work.title}</span>
          </WorkChoice>
        ))}
      </div>
    </div> : <p className={styles.empty}>暂无可放映的作品</p>}
  </>;
}

type Issue = Work & { date: string | null; minutes: number; excerpt: string; body: string };

export function ReadingDesk({ posts }: { posts: Issue[] }) {
  const desk = useRef<HTMLDivElement>(null);
  const [choice, setChoice] = useState<string | null>(null);
  const focusPaper = useRef(false);
  const index = Math.max(0, posts.findIndex(post => post.href === choice));
  const selected = posts.length === 1 || posts[index]?.href === choice ? index : null;
  const current = posts[index];

  useLayoutEffect(() => {
    const saved = history.state?.homeExhibit;
    if (saved?.path === location.href && saved.room === "journal" && posts.some(post => post.href === saved.href)) {
      setChoice(saved.href);
    }
  }, [posts]);

  function choose(next: number | null) {
    focusPaper.current = true;
    setChoice(next === null ? null : posts[next].href);
  }
  function move(step: number) {
    choose((index + step + posts.length) % posts.length);
  }
  useWorkKeys(desk, posts.length, move, () => choose(null));
  const gestures = useWorkGestures(posts.length, move);
  useLayoutEffect(() => {
    if (!focusPaper.current) return;
    focusPaper.current = false;
    desk.current?.querySelector<HTMLElement>('[data-front="true"] :is(a,button)')?.focus({ preventScroll: true });
  }, [selected]);

  return <>
    <ExhibitionScene room="journal">
      <div ref={desk} className={styles.desk} style={anchor(scenes.journal.anchors.paper)}
        data-desk={selected === null ? "stack" : "fan"}
        onDragStart={event => event.preventDefault()} {...gestures}>
        {posts.map((post, i) => {
          const pose = paperPose(posts.length, i, selected, false);
          const mobile = paperPose(posts.length, i, selected, true);
          function transform(p: typeof pose) {
            if (!p.angle) return "none";
            const offset = p.x * 100 + "%";
            if (selected !== null || Math.abs(p.x) < .1) return `translate(${offset}, ${p.y * 100}%) rotate(${p.angle}deg)`;
            // Preserve a whole touch target on short, landscape viewports.
            const edge = Math.ceil(i / 2) * 50;
            const x = p.x > 0 ? `max(${edge}px, ${offset})` : `min(-${edge}px, ${offset})`;
            return `translate(${x}, ${p.y * 100}%) rotate(${p.angle}deg)`;
          }
          const active = selected === i;
          return <article key={post.href} className={styles.paper} data-paper={i} data-selected={active} data-front={index === i} data-right={pose.x > 0}
            style={{ "--pose": transform(pose), "--mobile-pose": transform(mobile), "--order": pose.order } as CSSProperties}>
            <div className={styles.sheet}>
              <div className={styles.print} data-illustrated={Boolean(post.cover)}>
                <div className={styles.dateline}><time>{post.date}</time><span>约 {post.minutes} 分钟</span></div>
                <div className={styles.masthead} aria-hidden="true">影像手记</div>
                <h3 data-vt="title">{post.title}</h3>
                {post.excerpt && <p>{post.excerpt}</p>}
                {post.cover && <Image src={post.cover} alt="" width={720} height={405} unoptimized data-vt="cover" />}
                {post.body && <div className={styles.columns} aria-hidden="true">{post.body}</div>}
              </div>
              {active
                ? <IntentLink href={post.href} aria-current="true" aria-label={"阅读 " + post.title} />
                : <button type="button" aria-label={"切换到 " + post.title} onClick={() => choose(i)} />}
            </div>
          </article>;
        })}
      </div>
    </ExhibitionScene>
    {current ? <div className={styles.readActions}>
      {selected === null
        ? <span>选一份报纸，摊开来读</span>
        : <IntentLink href={current.href} aria-label={"阅读全文 " + current.title}>阅读全文 <span aria-hidden="true">→</span></IntentLink>}
      <WorkControls index={index} count={posts.length} unit="篇文章" move={move} />
    </div> : <p className={styles.empty}>暂无文章</p>}
    {posts.length > 1 && <noscript>{posts.map(post => <a key={post.href} href={post.href}>{post.title}</a>)}</noscript>}
  </>;
}
