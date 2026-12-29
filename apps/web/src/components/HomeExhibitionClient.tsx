"use client";

import Image from "next/image";
import {
  useEffect, useEffectEvent, useLayoutEffect, useRef, useState,
  type CSSProperties, type MouseEvent, type PointerEvent, type ReactNode, type RefObject, type WheelEvent,
} from "react";
import { HOME_LIMITS } from "../../../../shared/home-curation.cjs";
import type { ContactFrame } from "@/lib/contact-sheet";
import { cssRgb, reflectedSrgb } from "@/lib/color-math";
import { paperPose } from "@/lib/match-cut";
import {
  HOVER_NEXT, PAPER_STAGGER_MS, PAPER_SWAP_MS, PAPER_SWITCH_MS, PAPER_YIELD_MS,
  hoverPhase, paperLayers, paperMotionStyle, type HoverPhase, type Quad,
} from "@/lib/paper-motion";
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
      if (stage.current?.closest("[data-busy]")) return;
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
    {count > 1 && <div className={styles.stepper}>
      <button type="button" onClick={() => move(-1)} aria-label={"上一" + unit}><Chevron path="M14.7 6.5 9.2 12l5.5 5.5" /></button>
      <span aria-live="polite">{index + 1} / {count}</span>
      <button type="button" onClick={() => move(1)} aria-label={"下一" + unit}><Chevron path="M9.3 6.5l5.5 5.5-5.5 5.5" /></button>
    </div>}
    {children}
  </div>;
}

// Drawn, because the ‹ › of a text font hang below the middle of a button.
function Chevron({ path }: { path: string }) {
  return <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7"
    strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={path} /></svg>;
}

// Decode before sampling. A change of selection or responsive source
// while WebKit is decoding must not tint the next work.
async function reflectArtwork(image: HTMLImageElement, opening: number[], url: string,
  setTone: (tone: { url: string; color: string }) => void) {
  const src = image.currentSrc;
  const decoded = await image.decode().then(() => true, () => false);
  if (!image.isConnected || image.currentSrc !== src) return;
  const buffer = document.createElement("canvas");
  buffer.width = buffer.height = 32;
  const ctx = buffer.getContext("2d", { willReadFrequently: true });
  if (!ctx || !decoded || !image.naturalWidth) return;
  // Take sparse samples before averaging. Browser image smoothing would
  // blend encoded channels before we can integrate them in linear light.
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(image, 0, 0, buffer.width, buffer.height);
  const pixels = ctx.getImageData(0, 0, buffer.width, buffer.height).data;
  // The aperture is normalized to a 16:9 plate. object-fit: contain leaves
  // the rest of the screen or mount unlit by the selected artwork.
  const ratio = (image.naturalWidth / image.naturalHeight) / (opening[2] * 16 / (opening[3] * 9));
  const color = cssRgb(reflectedSrgb(pixels, Math.min(ratio, 1 / ratio)));
  setTone({ url, color });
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
  const [tone, setTone] = useState({ url: "", color: "" });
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
    }, { rootMargin: "185% 0px" });
    // The wall is pinned above its section, which clips it out of the observer's sight.
    observer.observe(room.current!.closest("section")!);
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
  useEffect(() => {
    if (!zoomed) return;
    const { style } = document.documentElement;
    const previous = style.overflow;
    style.overflow = "hidden";
    return () => { style.overflow = previous; };
  }, [zoomed]);
  const controls = { index: selected, count: photos.length, unit: "张照片", move };
  return <>
    <div ref={room} className={styles.wall} {...gestures}>
      <ExhibitionScene room="gallery" tone={tone.url === current?.cover ? tone.color : ""}>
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
              onLoad={step === 0 ? event => void reflectArtwork(event.currentTarget, scenes.gallery.anchors.frame0, photo.cover, setTone) : undefined} />
          </button>;
        })}
      </ExhibitionScene>
    </div>
    {current ? <div className={styles.caption} data-controls="" data-photo-key={current.key}>
      <IntentLink href={current.href} aria-label={`查看 ${current.title} 所在相簿`}>
        <strong>{current.title}</strong>
        {current.album && current.album !== current.title && <span className={styles.album}>{current.album}</span>}
        <span>所在相簿 <span aria-hidden="true">→</span></span>
      </IntentLink>
      <WorkControls {...controls}><button type="button" onClick={openLarge}>全屏</button></WorkControls>
    </div> : <IntentLink className={styles.empty} data-controls="" href="/albums">浏览相簿 <span aria-hidden="true">→</span></IntentLink>}
    <dialog {...gestures} className={styles.lightbox} aria-label="摄影作品大图" ref={dialog} onClose={() => zoom(false)}>
      {zoomed && current && <Image src={current.large} alt={current.title} draggable={false} unoptimized fill loading="eager" />}
      <WorkControls {...controls}><button type="button" onClick={() => dialog.current?.close()}>关闭</button></WorkControls>
    </dialog>
  </>;
}

// Keep the full-size transform on a transparent wrapper so both axles
// share the projector's principal point. Only the two ellipses need pixels.
const reelPlates = scenes.cinema.anchors.reels.map(([x, y, rx, ry]) => ({
  width: Math.ceil(2 * rx * scenes.cinema.size[0]),
  height: Math.ceil(2 * ry * scenes.cinema.size[1]),
  style: anchor([x - rx, y - ry, 2 * rx, 2 * ry]),
}));

function Reels() {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const node = ref.current!;
    const room = node.closest("section")!;
    const wheels = Array.from(node.querySelectorAll("canvas"));
    for (const canvas of wheels) {
      const ctx = canvas.getContext("2d");
      if (!ctx) continue;
      const { width, height } = canvas;
      ctx.setTransform(width / 2, 0, 0, height / 2, width / 2, height / 2);
      ctx.clearRect(-1, -1, 2, 2);
      ctx.lineWidth = .068;
      ctx.strokeStyle = "#998771";
      ctx.beginPath();
      for (let j = 0; j < 6; j++) {
        ctx.rotate(Math.PI / 3);
        ctx.moveTo(.21, 0);
        ctx.lineTo(.93, 0);
      }
      ctx.stroke();
    }
    // The wheels are seen at an angle. Turn the painted ellipse in its own
    // plane, which costs a transform instead of a repaint in every frame.
    function turn(event: Event) {
      const angle = event instanceof CustomEvent ? event.detail : 0;
      const cos = Math.cos(angle), sin = Math.sin(angle);
      for (const { width, height, style } of wheels) {
        style.transform = `matrix(${cos}, ${sin * height / width}, ${-sin * width / height}, ${cos}, 0, 0)`;
      }
    }
    room.addEventListener("reels", turn);
    return () => room.removeEventListener("reels", turn);
  }, []);
  return <div className={`${styles.foreground} ${styles.reels}`} ref={ref} aria-hidden="true">
    {reelPlates.map((plate, i) => <canvas key={i} {...plate} />)}
  </div>;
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
              onLoad={event => void reflectArtwork(event.currentTarget, scenes.cinema.anchors.screen, video.cover!, setTone)} />}
          </IntentLink>}
        </div>
      </ExhibitionScene>
    </div>
    {video ? <div className={styles.playlist} data-controls="">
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
    </div> : <p className={styles.empty} data-controls="">暂无可放映的作品</p>}
  </>;
}

type Issue = Work & { date: string | null; minutes: number; excerpt: string; body: string };

// Bring the sheet under a mouse or pen to the top of the pile. Only a real
// movement raises it, never a sheet that scrolls or slides in underneath.
function useRaisedPaper(desk: RefObject<HTMLElement | null>, front: number) {
  const [raised, setRaised] = useState<number | null>(null);
  const pointer = useRef<{ x: number; y: number } | null>(null);
  const rest = useRef<{ x: number; y: number } | null>(null);
  const settling = useRef(0);
  const parked = useRef<number | null>(null);

  function paperOf(target: EventTarget | null) {
    const paper = target instanceof Element ? target.closest<HTMLElement>("[data-paper]") : null;
    return paper && desk.current?.contains(paper) ? Number(paper.dataset.paper) : null;
  }
  function paperAt(at: { x: number; y: number } | null) {
    return at && paperOf(document.elementFromPoint(at.x, at.y));
  }
  function raise(under: number | null) {
    if (settling.current) return;
    if (under !== null && under === parked.current) return;
    parked.current = null;
    setRaised(under);
  }
  const onMove = useEffectEvent((event: globalThis.PointerEvent) => {
    if (event.pointerType === "touch") return;
    const { clientX: x, clientY: y } = event;
    // Browsers may repeat the last position after a scroll or a layout change.
    if (pointer.current?.x === x && pointer.current.y === y) return;
    pointer.current = { x, y };
    const under = paperOf(event.target);
    // Going out to the open desk and back is a fresh approach. A few pixels
    // over a gap between moving sheets are not.
    if (under === null && rest.current && Math.hypot(x - rest.current.x, y - rest.current.y) > 24) rest.current = null;
    if (!event.buttons) raise(under);
  });
  // Follow the pointer across the page, so a choice made from the keyboard
  // knows where it rests even when the desk scrolled in beneath it.
  useEffect(() => {
    const page = document.documentElement;
    function leave() {
      pointer.current = rest.current = null;
      parked.current = null;
      setRaised(null);
    }
    document.addEventListener("pointermove", onMove, { passive: true });
    page.addEventListener("pointerleave", leave);
    return () => {
      document.removeEventListener("pointermove", onMove);
      page.removeEventListener("pointerleave", leave);
      clearTimeout(settling.current);
      settling.current = 0;
    };
  }, []);

  return {
    raised: raised === front ? null : raised,
    lower: () => setRaised(null),
    // A choice makes the sheets trade places. Once they land, the one that slid
    // beneath the resting pointer stays back until the pointer leaves it. A
    // pointer that has since moved on to another sheet raises that one.
    settle() {
      rest.current = pointer.current;
      clearTimeout(settling.current);
      parked.current = null;
      setRaised(null);
      settling.current = window.setTimeout(() => {
        settling.current = 0;
        parked.current = paperAt(rest.current);
        rest.current = null;
        raise(paperAt(pointer.current));
      }, PAPER_SWITCH_MS);
    },
  };
}

type Pose = ReturnType<typeof paperPose>;

// A resting sheet's offset from the centre of the desk. In the pile, the
// rear sheets keep a whole touch target clear on short, landscape viewports.
function paperTransform(p: Pose, i: number, stacked: boolean) {
  if (!p.angle) return "none";
  const offset = p.x * 100 + "%";
  if (!stacked || Math.abs(p.x) < .1) return `translate(${offset}, ${p.y * 100}%) rotate(${p.angle}deg)`;
  const edge = Math.ceil(i / 2) * 50;
  const x = p.x > 0 ? `max(${edge}px, ${offset})` : `min(-${edge}px, ${offset})`;
  return `translate(${x}, ${p.y * 100}%) rotate(${p.angle}deg)`;
}

function paperOutline(paper: HTMLElement, matrix: DOMMatrix): Quad {
  const w = paper.offsetWidth / 2, h = paper.offsetHeight / 2;
  return [[-w, -h], [w, -h], [w, h], [-w, h]].map(([x, y]) => {
    const point = matrix.transformPoint({ x, y });
    return { x: paper.offsetLeft + w + point.x, y: paper.offsetTop + h + point.y };
  });
}

// The outline of a sheet as it is drawn now, mid-transition or lifted too.
function paperQuad(paper: HTMLElement): Quad {
  const sheet = paper.firstElementChild as HTMLElement;
  return paperOutline(paper, new DOMMatrix(getComputedStyle(paper).transform)
    .multiply(new DOMMatrix(getComputedStyle(sheet).transform)));
}

// The outline it will have once it has landed in a pose.
function landedQuad(paper: HTMLElement, p: Pose, i: number, stacked: boolean): Quad {
  const w = paper.offsetWidth, h = paper.offsetHeight;
  let x = p.x * w;
  if (stacked && p.angle && Math.abs(p.x) >= .1) {
    const edge = Math.ceil(i / 2) * 50;
    x = p.x > 0 ? Math.max(edge, x) : Math.min(-edge, x);
  }
  return paperOutline(paper, p.angle ? new DOMMatrix().translate(x, p.y * h).rotate(p.angle) : new DOMMatrix());
}

// One change of newspaper. Until the chosen sheet passes over the pile the
// sheets are stacked `before`, then `after` until they land. `lift` is the
// sheet held up off the desk, `carry` the one that ends on top.
type Shuffle = {
  phase: "lift" | "carry"; before: number[]; after: number[];
  lift: number | null; pull: number; carry: number; delays: number[] | null;
};

// The sheet under the pointer, in hover phases. A rear sheet comes over the
// pile only once it is pulled clear of it, and goes back under the same way.
// Each phase is a transition from wherever the sheet is, so moving quickly
// between sheets, or back again, never makes one jump.
function useHoverLift(target: number | null) {
  const phases = useRef(new Map<number, HoverPhase>());
  const timers = useRef(new Map<number, number>());
  const pointed = useRef<number | null>(null);
  const [view, setView] = useState<ReadonlyMap<number, HoverPhase>>(() => new Map());

  function put(i: number, phase: HoverPhase | null) {
    clearTimeout(timers.current.get(i));
    timers.current.delete(i);
    if (phase) phases.current.set(i, phase);
    else phases.current.delete(i);
    // One sheet over the pile: the one leaving goes under as this one comes up.
    if (phase === "up") for (const [k, p] of phases.current) if (k !== i && p === "away") put(k, "down");
    const next = phase && HOVER_NEXT[phase];
    if (next) timers.current.set(i, window.setTimeout(() => put(i, next[1]), next[0]));
    setView(new Map(phases.current));
  }
  const point = useEffectEvent((target: number | null) => {
    const from = pointed.current;
    pointed.current = target;
    if (from === target) return;
    const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
    for (const [i, on] of [[from, false], [target, true]] as const) {
      if (i === null) continue;
      const next = hoverPhase(phases.current.get(i), on, reduced);
      if (next !== undefined) put(i, next);
    }
  });
  useLayoutEffect(() => point(target), [target]);
  useEffect(() => () => timers.current.forEach(clearTimeout), []);

  return {
    phase: (i: number) => view.get(i),
    // A choice takes over from hovering: its own lift starts where this one is.
    reset() {
      timers.current.forEach(clearTimeout);
      timers.current.clear();
      phases.current.clear();
      pointed.current = null;
      setView(new Map());
    },
  };
}

export function ReadingDesk({ posts }: { posts: Issue[] }) {
  const desk = useRef<HTMLDivElement>(null);
  const [choice, setChoice] = useState<string | null>(null);
  const [shuffle, setShuffle] = useState<Shuffle | null>(null);
  const shuffling = useRef<{ since: number; timers: number[] }>({ since: -Infinity, timers: [] });
  const focusPaper = useRef(false);
  const index = Math.max(0, posts.findIndex(post => post.href === choice));
  const selected = posts.length === 1 || posts[index]?.href === choice ? index : null;
  const current = posts[index];
  const { raised, lower, settle } = useRaisedPaper(desk, index);
  const hover = useHoverLift(raised);

  useLayoutEffect(() => {
    const saved = history.state?.homeExhibit;
    if (saved?.path === location.href && saved.room === "journal" && posts.some(post => post.href === saved.href)) {
      setChoice(saved.href);
    }
  }, [posts]);
  useEffect(() => () => shuffling.current.timers.forEach(clearTimeout), []);

  // Pick the chosen newspaper up, carry it over the pile and lay it down on
  // top. The rest stay on the desk and slide aside, the inner ones first.
  function shuffleTo(next: number | null) {
    const papers = [...desk.current?.querySelectorAll<HTMLElement>(":scope > [data-paper]") ?? []];
    const run = shuffling.current;
    run.timers.forEach(clearTimeout);
    run.timers = [];
    if (posts.length < 2 || papers.length !== posts.length || desk.current?.closest("[data-busy]") ||
      matchMedia("(prefers-reduced-motion: reduce)").matches) {
      setShuffle(null);
      return;
    }
    const count = posts.length;
    const portrait = matchMedia("(orientation: portrait)").matches;
    const after = (i: number) => paperPose(count, i, next, portrait);
    const chosen = next ?? 0;
    const side = Math.sign(paperPose(count, chosen, selected, false).x);
    const { before, after: carried } = paperLayers(
      papers.map(paper => Number(getComputedStyle(paper).zIndex) || 0),
      papers.map((_, i) => 2 * after(i).order),
      papers.map(paperQuad),
      papers.map((paper, i) => landedQuad(paper, after(i), i, next === null)),
      chosen);
    // Interrupted sheets carry on from where they are, without waiting.
    const resting = performance.now() - run.since > PAPER_SWITCH_MS;
    run.since = performance.now();
    const delays = resting ? papers.map((_, i) => {
      if (i === chosen) return 0;
      // Clear the way first when the old front goes where the new one comes from.
      if (i === index) return side && Math.sign(after(i).x) === side ? PAPER_YIELD_MS : 0;
      return PAPER_STAGGER_MS * Math.max(0, count - after(i).order - 1);
    }) : null;
    // A sheet already over the pile is lifted in place; it need not come out.
    setShuffle({
      phase: "lift", before, after: carried,
      lift: chosen === index ? null : chosen, pull: hover.phase(chosen) === "up" ? 0 : side, carry: chosen, delays,
    });
    run.timers = [
      window.setTimeout(() => setShuffle(s => s && { ...s, phase: "carry", lift: null, delays: null }), PAPER_SWAP_MS),
      window.setTimeout(() => setShuffle(null), PAPER_SWITCH_MS),
    ];
  }

  function choose(next: number | null) {
    const target = next ?? (posts.length === 1 ? 0 : null);
    focusPaper.current = true;
    if (target !== selected) shuffleTo(target);
    hover.reset();
    settle();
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
      <div ref={desk} className={styles.desk} style={{ ...anchor(scenes.journal.anchors.paper), ...paperMotionStyle }}
        data-desk={selected === null ? "stack" : "fan"}
        onDragStart={event => event.preventDefault()} {...gestures} onPointerLeave={lower}
        onFocus={event => { if (event.target.matches(":focus-visible")) lower(); }}>
        {posts.map((post, i) => {
          const pose = paperPose(posts.length, i, selected, false);
          const mobile = paperPose(posts.length, i, selected, true);
          const stacked = selected === null;
          const active = selected === i;
          const lifted = shuffle?.lift === i;
          // The outer box stays put while its sheet slides aside, so it takes
          // the click (the button's own, from a keyboard, bubbles here too).
          return <article key={post.href} onClick={active ? undefined : () => choose(i)} className={styles.paper} data-paper={i} data-selected={active} data-front={index === i} data-right={pose.x > 0}
            data-raised={raised === i || undefined} data-hover={hover.phase(i)} data-shuffle={shuffle ? true : undefined}
            data-lift={lifted || undefined} data-carry={shuffle?.carry === i || undefined}
            style={{
              "--pose": paperTransform(pose, i, stacked), "--mobile-pose": paperTransform(mobile, i, stacked),
              "--z": shuffle ? shuffle[shuffle.phase === "lift" ? "before" : "after"][i] : 2 * pose.order,
              "--delay": shuffle?.delays ? shuffle.delays[i] + "ms" : undefined,
              "--pull": shuffle?.lift === i ? shuffle.pull * 12 + "%" : undefined,
            } as CSSProperties}>
            <div className={styles.sheet}>
              <div className={styles.print} data-illustrated={Boolean(post.cover)}>
                <div className={styles.night} data-night="" aria-hidden="true" />
                <div className={styles.dateline}><time>{post.date}</time><span>约 {post.minutes} 分钟</span></div>
                <div className={styles.masthead} aria-hidden="true">影像手记</div>
                <h3 data-vt="title">{post.title}</h3>
                {post.excerpt && <p>{post.excerpt}</p>}
                {post.cover && <Image src={post.cover} alt="" width={720} height={405} unoptimized data-vt="cover" />}
                {post.body && <div className={styles.columns} aria-hidden="true">{post.body}</div>}
              </div>
              {active
                ? <IntentLink href={post.href} aria-current="true" aria-label={"阅读 " + post.title} />
                : <button type="button" aria-label={"切换到 " + post.title} />}
            </div>
          </article>;
        })}
      </div>
    </ExhibitionScene>
    {current ? <div className={styles.readActions} data-controls="">
      {selected === null
        ? <span>选一份报纸，摊开来读</span>
        : <IntentLink href={current.href} aria-label={"阅读全文 " + current.title}>阅读全文 <span aria-hidden="true">→</span></IntentLink>}
      <WorkControls index={index} count={posts.length} unit="篇文章" move={move} />
    </div> : <p className={styles.empty} data-controls="">暂无文章</p>}
    {posts.length > 1 && <noscript>{posts.map(post => <a key={post.href} href={post.href}>{post.title}</a>)}</noscript>}
  </>;
}
