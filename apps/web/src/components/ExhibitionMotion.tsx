"use client";

import { useEffect, useRef, useState, type CSSProperties } from "react";
import { clamp, fade, monitorTravel } from "@/lib/monitor-geometry";
import { liftFilm, matchCrop, matchCut, projectRoom, wipeEdge, type Aperture } from "@/lib/match-cut";
import scenes from "../../public/home/scenes.json";
import styles from "./HomeExhibition.module.css";

const rooms = [["home", "首页"], ["photography", "摄影"], ["cinema", "视频"], ["journal", "文章"], ["laboratory", "实验室"], ["profile", "简介"]];
const editors = "input, textarea, select, [role=slider], .bg-control-panel, [contenteditable=true]";
const dialogs = "dialog[open], [role=dialog][aria-modal=true], .action-menu[data-open=true], html[data-portfolio]";

function set(node: HTMLElement, name: string, value: number | string) {
  const next = String(value);
  if (node.style.getPropertyValue(name) !== next) node.style.setProperty(name, next);
}

type Anchor = Aperture & { image?: HTMLImageElement; cover?: boolean };
const sets = [scenes.gallery, scenes.cinema, scenes.journal, scenes.lab] as const;

// Read the unprojected plates in one batch. New images, a streamed section
// or a resize can invalidate these measurements at any point in either cut.
function measure(home: HTMLElement, sections: HTMLElement[]) {
  const width = document.documentElement.clientWidth;
  const height = innerHeight;
  const planes = sections.map(room => room.querySelector<HTMLElement>("[data-scene]")!);
  for (const plane of planes) if (plane.style.transform) plane.style.removeProperty("transform");
  const snap = (value: number) => Math.round(value * 16) / 16;
  const stops = sections.map((room, i) => {
    const stage = room.querySelector<HTMLElement>("[data-stage]")!;
    const plane = planes[i];
    const top = snap(room.getBoundingClientRect().top + scrollY);
    const rest = top - parseFloat(getComputedStyle(room).scrollMarginTop);
    const origin = stage.getBoundingClientRect().top;
    const rect = plane.getBoundingClientRect();
    const camera = sets[i]?.camera;
    const horizon = camera && "horizon" in camera ? camera.horizon : .5;
    const principal = { x: snap(rect.left + rect.width / 2), y: snap(rect.top - origin + rect.height * horizon) };
    return { top, rest, stage, plane, origin, principal };
  });
  const cuts = stops.map((stop, i) => ({
    start: i ? stop.top : stop.top - height, end: stop.rest,
    previous: i ? stops[i - 1].rest : home.getBoundingClientRect().top + scrollY,
  }));
  function opening(node: Element, origin: number): Aperture {
    const rect = node.getBoundingClientRect();
    return { x: snap(rect.left + rect.width / 2), y: snap(rect.top - origin + rect.height / 2),
      width: snap(rect.width), height: snap(rect.height) };
  }
  function loaded(node: Element) {
    const image = node.querySelector("img");
    return image?.naturalWidth ? image : undefined;
  }
  const mount = planes[0].querySelector('[data-frame="0"], [data-mount]')!;
  const screen = planes[1].querySelector("." + styles.screenAction)!;
  const paper = planes[2].querySelector('[data-front="true"]');
  const picture = paper ? loaded(paper) : undefined;
  const photo = loaded(mount);
  const strip = Array.from(home.querySelectorAll<HTMLImageElement>(".contact-frame-picture > img"))
    .filter(image => image.naturalWidth)
    .map(image => ({ ...opening(image, cuts[0].start - scrollY), image, cover: true }))
    .filter(frame => frame.x >= 0 && frame.x <= width && frame.width);
  // Directus serves different density presets for the strip and the wall.
  const source = strip.find(frame => frame.image.src.split("?")[0] === photo?.src.split("?")[0]) ??
    strip.sort((a, b) => Math.abs(a.x - width / 2) - Math.abs(b.x - width / 2))[0];
  const frames: Anchor[] = [
    { ...opening(mount, stops[0].origin), image: photo },
    { ...opening(screen, stops[1].origin), image: loaded(screen) },
    { ...opening(picture ?? paper ?? planes[2].querySelector("[data-desk]") ?? planes[2], stops[2].origin), image: picture, cover: true },
    opening(planes[3].querySelector("[data-glass]")!, stops[3].origin),
  ];
  return { width, height, stops, cuts, frames, source };
}

type Layout = ReturnType<typeof measure>;

function transform(pose: { x: number; y: number; scale: number }) {
  return `translate(${pose.x}px, ${pose.y}px) scale(${pose.scale})`;
}

function dolly(layout: Layout, index: number, target?: Aperture) {
  const stop = layout.stops[index];
  const plane = stop.plane;
  if (!target) {
    if (plane.style.transform) plane.style.removeProperty("transform");
    if (plane.style.willChange) {
      plane.style.removeProperty("will-change");
      plane.style.removeProperty("--foreground");
      plane.style.removeProperty("--near");
    }
    return;
  }
  const pose = projectRoom(layout.frames[index], target, stop.principal, sets[index].depth);
  set(plane, "will-change", "transform");
  set(plane, "transform", transform(pose));
  if (index < 2 && layout.width >= 800) {
    set(plane, "--foreground", transform(pose.foreground));
    set(plane, "--near", pose.foreground.opacity);
  }
}

// Paint each decoded work once, without ever reading its pixels back.
// Contain/cover and the two dissolves then cost only transforms and opacity.
function projectionLayer(layer: HTMLDivElement) {
  const buffers = Array.from(layer.querySelectorAll("canvas"));
  let negative: HTMLImageElement | undefined;
  return (layout: Layout, cut: number, t: number, rect?: Aperture) => {
    const from = cut === 0 ? layout.source : layout.frames[cut - 1];
    const to = layout.frames[cut];
    // The lab is wiped in over the still, which stays on its page throughout
    // instead of taking the crop of the display, and goes with the desk.
    const wiped = cut === 3;
    const edge = wiped ? wipeEdge(layout.width, t) : 0;
    if (wiped && rect && from) {
      rect = edge < layout.width ? { ...rect, width: rect.height * from.width / from.height } : undefined;
    }
    const source = cut === 0 && rect ? from?.image : undefined;
    if (negative !== source) {
      negative?.style.removeProperty("opacity");
      negative = source;
    }
    if (!rect || (!from?.image && !to?.image)) {
      if (!layer.hidden) {
        layer.hidden = true;
        layer.style.removeProperty("transform");
      }
      return;
    }
    const id = rooms[cut + 1][0];
    if (layer.dataset.cut !== id) layer.dataset.cut = id;
    if (layer.hidden) layer.hidden = false;
    const mix = wiped ? 0 : fade(t, .42, .58);
    const lift = fade(t, 0, .1);
    const land = fade(t, .9, 1);
    if (negative) set(negative, "opacity", 1 - lift);
    set(layer, "transform", `translate(${rect.x - rect.width / 2}px, ${rect.y - rect.height / 2}px) scale(${rect.width / layout.width}, ${rect.height / layout.height})`);
    set(layer, "opacity", lift * (1 - land));
    // The clip is in the layer's own, scaled coordinates.
    const cleared = clamp((edge - rect.x + rect.width / 2) / rect.width);
    set(layer, "clip-path", edge && cleared ? `inset(0px 0px 0px ${cleared * 100}%)` : "none");
    for (const [i, frame] of [from, to].entries()) {
      const canvas = buffers[i];
      const image = frame?.image;
      if (!image) {
        set(canvas, "opacity", 0);
        continue;
      }
      if (canvas.dataset.source !== image.currentSrc) {
        canvas.width = image.naturalWidth;
        canvas.height = image.naturalHeight;
        canvas.getContext("2d")?.drawImage(image, 0, 0, canvas.width, canvas.height);
        canvas.dataset.source = image.currentSrc;
      }
      const fill = frame.cover ? 1 : fade(t, .1, .4) * (1 - fade(t, .6, .9));
      const crop = matchCrop(canvas, rect, fill);
      set(canvas, "transform", `scale(${crop.x}, ${crop.y})`);
      // Once the destination returns to contain, its clear margins must
      // reveal the mount, never the previous work underneath.
      set(canvas, "opacity", i ? mix : 1 - mix);
    }
  };
}

export function ExhibitionMotion() {
  const nav = useRef<HTMLElement>(null);
  const [active, setActive] = useState(0);
  const veil = useRef<HTMLDivElement>(null);
  const transfer = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const root = nav.current!.parentElement!;
    const sections = Array.from(root.querySelectorAll<HTMLElement>(":scope > section"));
    const home = document.getElementById("home")!;
    const chapters = [home, ...sections];
    const reduced = matchMedia("(prefers-reduced-motion: reduce)");
    const projection = transfer.current!;
    const events = new AbortController();
    const options = { signal: events.signal };
    const passive = { ...options, passive: true };
    const shutter = veil.current!;
    const project = projectionLayer(projection);
    root.dataset.motion = "";
    let layout = measure(home, sections);
    let frame = 0, dirty = false;
    let lastEnter = -1, lastExit = -1;
    let reels = -1;
    let restorePaper = false;

    function render() {
      frame = 0;
      if (document.hidden) return;
      if (dirty) {
        layout = measure(home, sections);
        dirty = false;
        lastEnter = lastExit = reels = -1;
      }
      const y = scrollY;
      const still = reduced.matches;
      document.documentElement.toggleAttribute("data-exhibition-covered", y >= layout.stops[0].top);
      // Include the subpixel rounding of native fragment jumps in the hold.
      const phases = layout.cuts.map(cut => {
        if (still || y >= cut.end - 1) return 1;
        if (y <= cut.start + 1) return 0;
        return (y - cut.start) / (cut.end - cut.start);
      });
      const next = still
        ? layout.stops.findLastIndex(stop => stop.top <= y + layout.height / 2)
        : phases.findLastIndex(t => t >= .5);
      setActive(next + 1);
      layout.stops.forEach((stop, i) => {
        const enter = phases[i], leave = phases[i + 1] ?? 0;
        const blocked = !still && (enter < 1 || leave > 0);
        if (stop.stage.inert !== blocked) stop.stage.inert = blocked;
        stop.stage.toggleAttribute("data-off", !still && (enter === 0 || leave === 1));
        set(sections[i], "--controls", still ? 1 : fade(enter, .84, 1) * (1 - fade(leave, 0, .1)));
        // Only the incoming room dissolves. The previous room stays opaque
        // behind it, so no third colour leaks through the blend. The lab is
        // wiped in below, never blended.
        if (i > 0 && i < 3) set(stop.stage, "opacity", fade(enter, .4, .6));
      });

      const [gallery, cinema, journal, lab, studio] = sections;
      if (restorePaper && !layout.stops[2].stage.inert) {
        const link = journal.querySelector<HTMLAnchorElement>("[data-paper] a[aria-current]");
        if (link) {
          restorePaper = false;
          link.focus({ preventScroll: true });
        }
      }
      const [a, b, c, d, e] = phases;
      const cut = still ? -1 : phases.findIndex(t => t > 0 && t < 1);
      const t = phases[cut];
      let rect: Aperture | undefined;
      if (cut === 0 && layout.source) rect = liftFilm(layout.source, layout.frames[0], y - layout.cuts[0].start, t);
      if (cut > 0 && cut < 4) rect = matchCut(layout.frames[cut - 1], layout.frames[cut], layout, t);
      for (let i = 0; i < 4; i++) {
        const moving = cut > 0 && cut < 4 && (i === cut || i === cut - 1);
        dolly(layout, i, moving ? rect : undefined);
      }
      project(layout, cut, t, rect);
      const curtain = !still && a < 1 ? Math.max(0, layout.stops[0].top - y) : 0;
      set(layout.stops[0].stage, "clip-path", curtain ? `inset(${curtain}px 0 0)` : "none");

      const lit = fade(a, .72, 1) * (1 - fade(b, 0, .3));
      set(gallery, "--center", still ? 1 : fade(a, .3, .62));
      set(gallery, "--lit", still ? 1 : lit);
      const mounted = layout.source ? fade(a, .78, .92) : fade(a, .3, .62);
      set(gallery, "--centre-print", still ? 1 : mounted);
      set(gallery, "--left-print", still ? 1 : fade(a, .76, .91) * (1 - fade(b, .08, .24)));
      set(gallery, "--right-print", still ? 1 : fade(a, .83, .99) * (1 - fade(b, .02, .18)));

      set(cinema, "--shaft", still ? 1 : fade(b, .70, .92) * (1 - fade(c, 0, .15)));
      set(cinema, "--house", still ? 1 : fade(b, .74, 1) * (1 - fade(c, .08, .32)));
      const angle = still ? 0 : Math.PI * (fade(b, .52, 1) + fade(c, 0, .42));
      if (angle !== reels) {
        reels = angle;
        cinema.dispatchEvent(new CustomEvent("reels", { detail: angle }));
      }

      const lamp = still ? 1 : fade(c, .61, .95) * (1 - fade(d, 0, .3));
      set(journal, "--lamp", lamp);
      set(journal, "--moonlight", .6 * (1 - lamp));

      const bench = layout.stops[3].stage;
      const edge = still ? layout.width : wipeEdge(layout.width, d);
      const wiping = edge > 0 && edge < layout.width;
      set(bench, "clip-path", edge < layout.width ? `inset(0px ${layout.width - edge}px 0px 0px)` : "none");
      bench.toggleAttribute("data-wipe", wiping);
      if (wiping) set(bench, "--wipe", edge + "px");

      const enter = still ? 1 : d;
      const exit = still ? 0 : e;
      if (enter !== lastEnter || exit !== lastExit) {
        lastEnter = enter;
        lastExit = exit;
        const travel = monitorTravel(layout.frames[3], layout.width, layout.height, exit);
        set(lab, "--signal", fade(enter, .57, .92));
        set(lab, "--signal-picture", 1 - fade(exit, .14, .16));
        lab.toggleAttribute("data-zoom", exit > .18 && exit < 1);
        set(lab, "--zoom", travel.frame.zoom);
        set(lab, "--wall-zoom", travel.backZoom);
        set(lab, "--pan-x", travel.dx + "px");
        set(lab, "--pan-y", travel.dy + "px");
        const visible = exit < .16;
        lab.dispatchEvent(new CustomEvent("monitor", { detail: {
          frame: !visible && exit < .87 ? travel.frame : undefined, visible,
        } }));
        // The studio overlays a still-live site before the WebGL handoff.
        set(studio, "--portal", travel.portal);
        set(studio, "--feed", still ? 1 : fade(exit, 0, .14));
        const stacked = layout.width <= layout.height || layout.width < 560;
        set(studio, "--morning", still ? 1 : fade(exit, .2, .9));
        set(studio, "--bio", still ? 1 : fade(exit, stacked ? .28 : .84, stacked ? .56 : 1));
        studio.toggleAttribute("data-open", still || exit >= .87);
      }
    }
    function schedule() {
      if (!frame) frame = requestAnimationFrame(render);
    }
    function refresh() {
      dirty = true;
      schedule();
    }
    function loaded(event: Event) {
      // Plates are absolutely positioned against a surveyed 16:9 plane.
      // Decoding another exposure cannot move an aperture. Art, papers
      // and the live preview still invalidate measurements on load.
      if (event.target instanceof HTMLImageElement && event.target.closest("[data-state] picture, [data-bounce] picture")) return;
      refresh();
    }
    const resize = new ResizeObserver(refresh);
    for (const node of chapters) resize.observe(node);
    const content = new MutationObserver(refresh);
    content.observe(root, { childList: true, subtree: true });
    root.addEventListener("bench-ready", refresh, options);
    root.addEventListener("transitionend", refresh, options);
    root.addEventListener("transitioncancel", refresh, options);
    root.addEventListener("animationend", refresh, options);
    root.addEventListener("load", loaded, true);
    home.addEventListener("load", refresh, true);
    home.addEventListener("scroll", refresh, true);
    window.addEventListener("resize", refresh, options);
    window.addEventListener("scroll", schedule, passive);
    reduced.addEventListener("change", refresh, options);
    document.addEventListener("visibilitychange", refresh, options);

    // A Back navigation can replace the document. WebKit applies the short
    // detail page's scroll position after pageshow, even after hydration.
    // Wait for that native restoration before consuming our room offset.
    const saved = history.state?.homeExhibit;
    let returnFrame = 0;
    function restore() {
      if (saved.path !== location.href) return;
      const section = sections.find(item => item.id === saved.room);
      if (!section) return;
      restorePaper = saved.room === "journal" && saved.href?.startsWith("/posts/");
      schedule();
      window.scrollTo({ top: section.getBoundingClientRect().top + scrollY + saved.offset, behavior: "instant" });
      history.replaceState({ ...history.state, homeExhibit: { ...saved, offset: null } }, "");
    }
    if (saved?.offset != null) {
      const afterNavigation = () => { returnFrame = requestAnimationFrame(restore); };
      if (document.readyState === "complete") afterNavigation();
      else window.addEventListener("pageshow", afterNavigation, { ...options, once: true });
    }
    document.addEventListener("click", event => {
      if (event.defaultPrevented || event.button || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
      const link = event.target instanceof Element ? event.target.closest("a") : null;
      const section = link?.closest("section");
      if (!link || !section || !root.contains(section) || link.target === "_blank" || link.pathname === location.pathname) return;
      // The user may have scrolled past the last fragment. WebKit can
      // reapply it after hydration on Back, overriding the saved offset.
      const returnUrl = new URL(location.href);
      if (chapters.some(chapter => returnUrl.hash === "#" + chapter.id)) returnUrl.hash = section.id;
      const homeExhibit = {
        path: returnUrl.href, room: section.id, offset: -section.getBoundingClientRect().top,
        href: link.pathname + link.search, photo: link.closest<HTMLElement>("[data-photo-key]")?.dataset.photoKey,
      };
      history.replaceState({ ...history.state, homeExhibit }, "", returnUrl);
    }, { ...options, capture: true });
    // Explicit navigation and idle settling share a single cancellable clock.
    // No animation frame is retained after the last position is painted.
    let timer = 0, keyboardUntil = 0;
    let touching = false;
    let motion = 0;
    let written = 0;
    function cancel() {
      clearTimeout(timer);
      cancelAnimationFrame(motion);
      motion = 0;
      set(shutter, "opacity", 0);
    }
    function blocked() {
      return reduced.matches || touching || performance.now() < keyboardUntil || document.hidden ||
        document.activeElement?.closest(editors) || document.querySelector(dialogs);
    }
    function travel(index: number, snap = false) {
      cancel();
      const from = scrollY;
      const target = index ? layout.stops[index - 1].rest : 0;
      const destination = chapters[index];
      const nearest = layout.cuts.findLastIndex(cut => (cut.start + cut.end) / 2 <= from) + 1;
      const jump = !snap && Math.abs(index - nearest) > 1;
      const duration = snap ? 600 + 400 * clamp(Math.abs(target - from) / layout.height) : 1100;
      const start = performance.now();
      const land = () => {
        window.scrollTo({ top: target, behavior: "instant" });
        if (!snap) destination.focus({ preventScroll: true });
      };
      if (reduced.matches || Math.abs(target - from) < 2) return land();
      written = from;
      let crossed = false;
      function advance(now: number) {
        if ((snap && blocked()) || Math.abs(scrollY - written) > 2) return cancel();
        const elapsed = now - start;
        if (jump) {
          if (!crossed && elapsed >= 180) {
            land();
            crossed = true;
          }
          set(shutter, "opacity", fade(elapsed, 0, 180) * (1 - fade(elapsed, 180, 500)));
          if (elapsed >= 500) return cancel();
        } else {
          if (elapsed >= duration || Math.abs(target - from) * (1 - fade(elapsed, 0, duration)) < 2) {
            land();
            return cancel();
          }
          window.scrollTo({ top: from + (target - from) * fade(elapsed, 0, duration), behavior: "instant" });
        }
        written = scrollY;
        motion = requestAnimationFrame(advance);
      }
      motion = requestAnimationFrame(advance);
    }
    function settle() {
      if (blocked()) return;
      const y = scrollY;
      const index = layout.cuts.findIndex(item => y > item.start + 1 && y < item.end - 1);
      if (index < 0) return;
      const cut = layout.cuts[index];
      travel(y - cut.previous < cut.end - y ? index : index + 1, true);
    }
    function scheduleSnap() {
      cancel();
      if (!blocked()) timer = window.setTimeout(settle, 500);
    }
    document.addEventListener("click", event => {
      if (event.defaultPrevented || event.button || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
      const link = event.target instanceof Element ? event.target.closest('a[href^="#"]') : null;
      const index = chapters.findIndex(chapter => link?.getAttribute("href") === "#" + chapter.id);
      if (index < 0) return;
      event.preventDefault();
      const hash = "#" + chapters[index].id;
      if (location.hash !== hash) history.pushState(null, "", hash);
      travel(index);
    }, options);
    document.addEventListener("keydown", event => {
      if ((event.key !== "PageDown" && event.key !== "PageUp") || event.defaultPrevented || event.isComposing
        || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || document.querySelector(dialogs)
        || (event.target instanceof HTMLElement && (event.target.isContentEditable || event.target.closest(editors)))) return;
      const down = event.key === "PageDown";
      const stops = [0, ...layout.stops.map(stop => stop.rest)];
      const index = down ? stops.findIndex(y => y > scrollY + 2) : stops.findLastIndex(y => y < scrollY - 2);
      if (index < 0) return;
      // Long content at either end must remain pageable by native scrolling.
      if ((down && index === 1 && layout.cuts[0].start > scrollY + 4) ||
          (!down && index === stops.length - 1 && scrollY > stops[index] + 4)) return;
      event.preventDefault();
      travel(index);
    }, options);

    render();
    window.addEventListener("scroll", () => {
      // Ignore only our own scroll events, not a scrollbar drag or a new
      // programmatic jump while the animation is still in progress.
      if (motion && Math.abs(scrollY - written) < 2) return;
      scheduleSnap();
    }, passive);
    window.addEventListener("wheel", () => { keyboardUntil = 0; cancel(); }, passive);
    window.addEventListener("pointerdown", cancel, passive);
    window.addEventListener("touchstart", () => { touching = true; keyboardUntil = 0; cancel(); }, passive);
    for (const event of ["touchend", "touchcancel"] as const) {
      window.addEventListener(event, e => {
        touching = e.touches.length > 0;
        // A slow drag can stop before lift-off, with no momentum scroll
        // to wake the timer. Any later scroll restarts the same idle delay.
        if (!touching) scheduleSnap();
      }, passive);
    }
    window.addEventListener("keydown", () => { keyboardUntil = performance.now() + 850; cancel(); }, { ...options, capture: true });
    reduced.addEventListener("change", cancel, options);
    return () => {
      project(layout, -1, 0);
      delete root.dataset.motion;
      document.documentElement.removeAttribute("data-exhibition-covered");
      events.abort();
      cancel();
      resize.disconnect();
      content.disconnect();
      root.removeEventListener("load", loaded, true);
      home.removeEventListener("load", refresh, true);
      home.removeEventListener("scroll", refresh, true);
      cancelAnimationFrame(returnFrame);
      cancelAnimationFrame(frame);
    };
  }, []);

  return <>
    <nav ref={nav} className={styles.index} aria-label="首页展区" hidden={!active}
      style={{ "--step": active } as CSSProperties}>
      {rooms.map(([id, title], i) => <a key={id} href={"#" + id} aria-label={title}
        aria-current={active === i ? "location" : undefined}><span>{title}</span></a>)}
    </nav>
    <div className={styles.transfer} aria-hidden="true" hidden ref={transfer}>
      <canvas /><canvas />
    </div>
    <div className={styles.shutter} data-shutter="" ref={veil} aria-hidden="true" />
  </>;
}
