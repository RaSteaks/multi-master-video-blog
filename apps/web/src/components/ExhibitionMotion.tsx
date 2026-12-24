"use client";

import { useEffect, useRef, useState, type CSSProperties } from "react";
import { clamp, fade, monitorTravel } from "@/lib/monitor-geometry";
import styles from "./HomeExhibition.module.css";

const rooms = [["home", "首页"], ["photography", "摄影"], ["cinema", "视频"], ["journal", "文章"], ["laboratory", "实验室"], ["profile", "简介"]];
const editors = "input, textarea, select, [role=slider], .bg-control-panel, [contenteditable=true]";
const dialogs = "dialog[open], [role=dialog][aria-modal=true], .action-menu[data-open=true], html[data-portfolio]";

function set(node: HTMLElement, name: string, value: number | string) {
  const next = String(value);
  if (node.style.getPropertyValue(name) !== next) node.style.setProperty(name, next);
}

type Point = { x: number; y: number };
type Still = Point & { image: HTMLImageElement; width: number; height: number };

// Measurements change only on resize, streaming, work selection or a horizontal
// scroll of the contact strip. Store coordinates relative to the pinned stage,
// so scrubbing never needs layout reads, even on a reverse jump.
function measure(home: HTMLElement, sections: HTMLElement[]) {
  const width = document.documentElement.clientWidth;
  const height = innerHeight;
  // Loading a site mid-cut can trigger another layout read. Firefox can
  // report a translated screen one layout unit (1/60 px) higher or lower.
  // Snap measured anchors to sixteenths, never the interpolated animation.
  const measuredY = (value: number) => Math.round(value * 16) / 16;
  const stages = sections.map(room => room.querySelector<HTMLElement>("[data-stage]")!);
  const stops = sections.map((room, i) => {
    const top = measuredY(room.getBoundingClientRect().top + scrollY);
    const hold = parseFloat(getComputedStyle(room.lastElementChild!).height);
    return { top, rest: top - parseFloat(getComputedStyle(room).scrollMarginTop), end: top + hold, stage: stages[i] };
  });
  const cuts = stops.map((stop, i) => ({
    start: i ? stops[i - 1].end : stop.top - height, end: stop.rest,
    previous: i ? stops[i - 1].rest : home.getBoundingClientRect().top + scrollY,
  }));
  function still(image: HTMLImageElement | null, stage?: HTMLElement): Still | null {
    if (!image?.naturalWidth) return null;
    const rect = image.getBoundingClientRect();
    if (!rect.width || rect.right < 0 || rect.left > width) return null;
    const offset = stage ? stage.getBoundingClientRect().top : stops[0].top - scrollY - height;
    return { image, x: rect.left, y: measuredY(rect.top - offset), width: rect.width, height: measuredY(rect.height) };
  }
  const strip = Array.from(home.querySelectorAll<HTMLImageElement>(".contact-frame-picture img"))
    .map(img => still(img)).filter(frame => frame !== null)
    .sort((a, b) => Math.abs(a.x + (a.width - width) / 2) - Math.abs(b.x + (b.width - width) / 2));
  const photo = still(stages[0].querySelector('[data-frame="0"] img'), stages[0]);
  const screen = still(stages[1].querySelector("." + styles.screenAction + " img"), stages[1]);
  const print = still(stages[2].querySelector("." + styles.leaf + " img"), stages[2]);
  if (print) {
    // object-fit: contain leaves empty space on the right of a left-aligned
    // print. Land on the visible photograph, not on that whole CSS box.
    const scale = Math.min(print.width / print.image.naturalWidth, print.height / print.image.naturalHeight);
    print.width = print.image.naturalWidth * scale;
    print.y += (print.height - print.image.naturalHeight * scale) / 2;
    print.height = print.image.naturalHeight * scale;
  }
  // Measure the stationary DOM aperture. The animated pictures and the
  // GPU surface around it can already be mid-transition during a resize.
  const glass = stages[3].querySelector("[data-glass]")!.getBoundingClientRect();
  const labScreen = { x: glass.left + glass.width / 2,
    y: measuredY(glass.top - stages[3].getBoundingClientRect().top + glass.height / 2),
    width: glass.width, height: glass.height };
  return { width, height, stops, cuts, frames: [strip[0], photo, screen, print], labScreen };
}

type Layout = ReturnType<typeof measure>;

export function ExhibitionMotion() {
  const nav = useRef<HTMLElement>(null);
  const [active, setActive] = useState(0);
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
    let layout = measure(home, sections);
    let frame = 0, dirty = true;
    let lastEnter = -1, lastExit = -1;
    let reels = -1;
    let negative: HTMLImageElement | undefined;

    function render() {
      frame = 0;
      if (document.hidden) return;
      if (dirty) {
        layout = measure(home, sections);
        dirty = false;
        lastEnter = lastExit = -1;
        reels = -1;
      }
      const y = scrollY;
      // All five rooms are opaque. Pause the root background once even
      // the last strip of the home page is no longer visible.
      document.documentElement.toggleAttribute("data-exhibition-covered", y >= layout.stops[0].top);
      const still = reduced.matches;
      const phases = layout.cuts.map(cut => clamp((y - cut.start) / Math.max(1, cut.end - cut.start)));
      const next = still
        ? layout.stops.findLastIndex(stop => stop.top <= y + layout.height / 2)
        : phases.findLastIndex(t => t >= .5);
      setActive(next + 1);
      layout.stops.forEach((stop, i) => {
        const blocked = !still && (y < stop.rest - 1 || (i < sections.length - 1 && y > stop.end + 1));
        if (stop.stage.inert !== blocked) stop.stage.inert = blocked;
        const appear = fade(phases[i], .84, 1);
        const leave = fade(phases[i + 1] ?? 0, 0, .1);
        if (i !== 3) set(sections[i], "--controls", still ? 1 : appear * (1 - leave));
      });

      const [gallery, cinema, journal, lab, studio] = sections;
      const [a, b, c, d, e] = phases;
      const mobile = layout.width < 800;
      // Both side lamps share one rendered exposure. Stagger the two prints
      // over the rising wash, then extinguish them in the reverse order.
      const lit = fade(a, .76, 1) * (1 - fade(b, 0, .2));
      set(gallery, "--center", still ? 1 : fade(a, .43, .68) * (1 - fade(b, .22, .42)));
      set(gallery, "--lit", still ? 1 : lit);
      set(gallery, "--centre-print", still ? 1 : fade(a, .48, .58) * (1 - fade(b, .18, .29)));
      set(gallery, "--left-print", still ? 1 : fade(a, .69, .86) * (1 - fade(b, .08, .2)));
      set(gallery, "--right-print", still ? 1 : fade(a, .76, .93) * (1 - fade(b, .02, .15)));
      set(gallery, "--parallax", (still || mobile ? 0 : 2.1 * (1 - lit)) + "%");

      const beam = fade(b, .76, .9) * (1 - fade(c, .05, .16));
      set(cinema, "--beam", still ? 1 : beam);
      set(cinema, "--house", still ? 1 : fade(b, .87, 1) * (1 - fade(c, 0, .1)));
      set(cinema, "--projection", still ? 1 : fade(b, .67, .77) * (1 - fade(c, .13, .24)));
      const angle = still ? 0 : Math.PI * (fade(b, .76, 1) + fade(c, 0, .16));
      if (angle !== reels) {
        reels = angle;
        cinema.dispatchEvent(new CustomEvent("reels", { detail: angle }));
      }

      const lamp = still ? 1 : fade(c, .74, .99) * (1 - fade(d, 0, .19));
      // The paper and ink lose the same fraction of their light. Use the
      // same blue ambient fill on the turning print before it touches down.
      const moonlight = `rgb(1 25 56 / ${.6 * (1 - lamp)})`;
      set(journal, "--turn", still ? 1 : fade(c, .6, .8));
      set(journal, "--lamp", lamp);
      set(journal, "--moonlight", moonlight);

      // Fragment jumps round to a whole pixel, as does the inert boundary.
      const enter = still || y >= layout.stops[3].rest - 1 ? 1 : d;
      const exit = still || y <= layout.stops[3].end + 1 ? 0 : e;
      if (enter !== lastEnter || exit !== lastExit) {
        lastEnter = enter;
        lastExit = exit;
        const travel = monitorTravel(layout.labScreen, layout.width, layout.height, exit);
        set(lab, "--signal", fade(enter, .57, .92));
        set(lab, "--controls", fade(enter, .78, .99) * (1 - fade(exit, 0, .12)));
        set(lab, "--signal-picture", fade(enter, .70, .97) * (1 - fade(exit, .02, .16)));
        set(lab, "--zoom", travel.frame.zoom);
        set(lab, "--wall-zoom", travel.backZoom);
        set(lab, "--pan-x", travel.dx + "px");
        set(lab, "--pan-y", travel.dy + "px");
        // Switch to the projected case on the stationary frame between the
        // live page fading out and the camera starting to move at .18.
        const visible = exit < .16;
        lab.dispatchEvent(new CustomEvent("monitor", { detail: {
          frame: !visible && exit < .87 ? travel.frame : undefined, visible,
        } }));
        // Both rooms stay pinned. Once the page has faded, the next room
        // appears inside this exact screen and fills the viewport with it.
        set(studio, "--portal", exit > .10 ? travel.portal : "inset(50%)");
        set(studio, "--feed", still ? 1 : fade(exit, .10, .25));
        // With a stacked studio the caption is directly below the photograph.
        // Bring it into the light as the opening crosses that edge.
        const stacked = layout.width <= layout.height || layout.width < 560;
        set(studio, "--morning", still ? 1 : fade(exit, stacked ? .12 : .32, stacked ? .54 : .97));
        set(studio, "--bio", still ? 1 : fade(exit, stacked ? .28 : .83, stacked ? .52 : 1));
        studio.toggleAttribute("data-open", still || exit >= .87);
      }
      projectFrame(projection, layout, still ? [] : phases, moonlight);
      const source = !projection.hidden && projection.dataset.cut === "photography" ? layout.frames[0]?.image : undefined;
      if (negative !== source) {
        negative?.style.removeProperty("opacity");
        negative = source;
        if (negative) negative.style.opacity = "0";
      }
    }
    function schedule() {
      if (!frame) frame = requestAnimationFrame(render);
    }
    function refresh() {
      dirty = true;
      schedule();
    }
    const resize = new ResizeObserver(refresh);
    for (const node of chapters) resize.observe(node);
    const content = new MutationObserver(refresh);
    content.observe(root, { childList: true, subtree: true });
    root.addEventListener("bench-ready", refresh, options);
    root.addEventListener("load", refresh, true);
    home.addEventListener("load", refresh, true);
    home.addEventListener("scroll", refresh, true);
    window.addEventListener("resize", refresh, options);
    window.addEventListener("scroll", schedule, passive);
    reduced.addEventListener("change", refresh, options);
    document.addEventListener("visibilitychange", refresh, options);

    // The detail page can be shorter than home when popstate first fires.
    const saved = history.state?.homeExhibit;
    const returnFrame = requestAnimationFrame(() => {
      if (!saved || saved.path !== location.href || saved.offset == null) return;
      const section = sections.find(item => item.id === saved.room);
      if (!section) return;
      window.scrollTo({ top: section.getBoundingClientRect().top + scrollY + saved.offset, behavior: "instant" });
      history.replaceState({ ...history.state, homeExhibit: { ...saved, offset: null } }, "");
    });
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
      const destination = chapters[index];
      destination.focus({ preventScroll: true });
      destination.scrollIntoView({ behavior: reduced.matches ? "instant" : "smooth" });
    }, options);

    schedule();
    // ScrollTrigger keeps a repaint callback alive while idle. Native scroll
    // and resize already drive every cut; only the 760 ms snap needs a clock.
    let timer = 0, keyboardUntil = 0;
    let touching = false;
    let snapFrame = 0;
    let written = 0;
    function cancel() {
      clearTimeout(timer);
      cancelAnimationFrame(snapFrame);
      snapFrame = 0;
    }
    function blocked() {
      return reduced.matches || touching || performance.now() < keyboardUntil || document.hidden ||
        document.activeElement?.closest(editors) || document.querySelector(dialogs);
    }
    function settle() {
      if (blocked()) return;
      const y = scrollY;
      const cut = layout.cuts.find(item => y > item.start + 1 && y < item.end - 1);
      if (!cut) return;
      const target = y - cut.previous < cut.end - y ? cut.previous : cut.end;
      written = y;
      const start = performance.now();
      function advance(now: number) {
        // A programmatic jump can precede its scroll event. Never overwrite it.
        if (blocked() || Math.abs(scrollY - written) > 2) return cancel();
        const progress = fade(now - start, 0, 760);
        written = y + progress * (target - y);
        window.scrollTo({ top: written, behavior: "instant" });
        snapFrame = progress < 1 ? requestAnimationFrame(advance) : 0;
      }
      snapFrame = requestAnimationFrame(advance);
    }
    function scheduleSnap() {
      cancel();
      if (!blocked()) timer = window.setTimeout(settle, 500);
    }
    window.addEventListener("scroll", () => {
      // Ignore only our own scroll events, not a scrollbar drag or a new
      // programmatic jump while the animation is still in progress.
      if (snapFrame && Math.abs(scrollY - written) < 2) return;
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
      negative?.style.removeProperty("opacity");
      document.documentElement.removeAttribute("data-exhibition-covered");
      events.abort();
      cancel();
      resize.disconnect();
      content.disconnect();
      root.removeEventListener("load", refresh, true);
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
      <canvas width="1536" height="1024" />
    </div>
  </>;
}

// A single image travels between the measured anchors. At the match
// cut it changes emulsion in place. The print turns edge-on at its cut.
function projectFrame(layer: HTMLDivElement, layout: Layout, phases: number[], moonlight: string) {
  const spans = [[.02, .58], [.18, .77], [.13, .77]];
  const cut = spans.findIndex(([start, end], i) => phases[i] > start && phases[i] < end);
  const from = layout.frames[cut], to = layout.frames[cut + 1];
  if (cut < 0 || !from || !to) {
    if (!layer.hidden) layer.hidden = true;
    return;
  }
  const [start, end] = spans[cut];
  const t = fade(phases[cut], start, end);
  const mix = (a: number, b: number) => a + (b - a) * t;
  const width = mix(from.width, to.width);
  const height = mix(from.height, to.height);
  const x = mix(from.x, to.x);
  const incoming = Math.max(0, layout.stops[cut].top - scrollY);
  // The destination can still be below the fold. Carry the print above
  // the leading edge until its frame has actually entered the viewport.
  const startY = cut === 0 ? from.y - (layout.height - incoming) * (1 - t) : from.y;
  const y = Math.min(layout.height - height - 12,
    mix(startY, to.y + incoming) - Math.sin(t * Math.PI) * .07 * layout.height);
  const image = t < .5 ? from.image : to.image;
  const canvas = layer.querySelector("canvas")!;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  if (layer.hidden) layer.hidden = false;
  const room = rooms[cut + 1][0];
  if (layer.dataset.cut !== room) layer.dataset.cut = room;
  layer.style.transform = `translate3d(${x}px,${y}px,0) scale(${width / layout.width},${height / layout.height})`;
  ctx.setTransform(canvas.width / width, 0, 0, canvas.height / height, 0, 0);
  ctx.clearRect(0, 0, width, height);
  if (cut === 2) {
    turnPrint(ctx, image, width, height, t);
    // Tint only the curved silhouette. Filling its clear margins would
    // reveal the rectangular drawing buffer as the sheet turns edge-on.
    ctx.save();
    ctx.globalCompositeOperation = "source-atop";
    ctx.globalAlpha = fade(t, .5, .93);
    ctx.fillStyle = moonlight;
    ctx.fillRect(0, 0, width, height);
    ctx.restore();
    return;
  }
  // Keep letterboxing transparent; the mount belongs to the room.
  const scale = Math.min(width / image.naturalWidth, height / image.naturalHeight);
  const w = image.naturalWidth * scale, h = image.naturalHeight * scale;
  ctx.drawImage(image, (width - w) / 2, (height - h) / 2, w, h);
}

function turnPrint(ctx: CanvasRenderingContext2D, image: HTMLImageElement, w: number, h: number, t: number) {
  const density = ctx.canvas.width / w;
  const flip = Math.sin(Math.PI * t);
  // Flatten the sheet as it passes edge-on, before exposing its reverse.
  const bend = .64 * Math.sin(2 * Math.PI * t);
  const angle = Math.PI * (t < .5 ? t : t - 1);
  const margin = Math.min(8, h / 4) * flip;
  const scale = Math.min((w - 2 * margin) / image.naturalWidth, (h - 3 * margin) / image.naturalHeight);
  const iw = image.naturalWidth * scale, ih = image.naturalHeight * scale;
  const left = (w - iw) * .5 * (1 - t);
  const strips = 64;
  let x = 0, depth = 0;
  for (let i = 0; i < strips; i++) {
    const u = i / strips;
    const tilt = angle + (u - .5) * bend;
    const dx = Math.cos(tilt) * w / strips;
    const perspective = 1 / (1 + Math.abs(depth) / 1150);
    const sx = w * (.5 - Math.cos(angle) / 2) + x;
    const sy = h * (1 - perspective) / 2;
    const sw = Math.max(0, dx + 1.25 / density);
    const light = Math.round(237 + 15 * Math.cos(tilt));
    ctx.fillStyle = `rgb(${light} ${light - 4} ${light - 14})`;
    ctx.fillRect(sx, sy, sw, h * perspective);
    const start = Math.max(u * w, left);
    const end = Math.min((i + 1) * w / strips, left + iw);
    if (dx > 0 && end > start) {
      ctx.drawImage(image, (start - left) / scale, 0, (end - start) / scale, image.naturalHeight,
        sx, sy + (h - ih - margin) * perspective / 2, sw, ih * perspective);
    }
    x += dx;
    depth += Math.sin(tilt) * w / strips;
  }
}
