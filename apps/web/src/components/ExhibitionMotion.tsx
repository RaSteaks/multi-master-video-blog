"use client";

import { useEffect, useRef, useState } from "react";
import { glide, settlesForward, type Camera } from "@/lib/exhibition-scroll";
import { clamp, fade, monitorTravel } from "@/lib/monitor-geometry";
import { liftFilm, matchCrop, matchCut, projectRoom, wipeEdge, type Aperture } from "@/lib/match-cut";
import scenes from "../../public/home/scenes.json";
import styles from "./HomeExhibition.module.css";

const rooms = [["home", "首页"], ["photography", "摄影"], ["cinema", "视频"], ["journal", "文章"], ["laboratory", "实验室"], ["profile", "简介"]];
const editors = "input, textarea, select, [role=slider], .bg-control-panel, [contenteditable=true]";
const dialogs = "dialog[open], [role=dialog][aria-modal=true], .action-menu[data-open=true], html[data-portfolio]";

function set(node: HTMLElement | null | undefined, name: string, value: number | string) {
  const next = String(value);
  if (node && node.style.getPropertyValue(name) !== next) node.style.setProperty(name, next);
}

// WebKit lays out and repaints a whole room when it gains or loses its transform.
// At rest it keeps one that does nothing.
const identity = "translate(0px, 0px) scale(1)";

type Anchor = Aperture & { image?: HTMLImageElement; cover?: boolean };
const sets = [scenes.gallery, scenes.cinema, scenes.journal, scenes.lab] as const;

// Read the unprojected plates in one batch. New images, a streamed section
// or a resize can invalidate these measurements at any point in either cut.
function measure(home: HTMLElement, sections: HTMLElement[]) {
  const width = document.documentElement.clientWidth;
  const height = innerHeight;
  const planes = sections.map(room => room.querySelector<HTMLElement>("[data-scene]")!);
  for (const plane of planes) if (hydrated(plane)) set(plane, "transform", identity);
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
    // The bench and the projector stand nearer the camera than the works.
    const nearby = plane.querySelectorAll<HTMLElement>("." + styles.foreground);
    const controls = room.querySelectorAll<HTMLElement>(hydrated(plane) ? "[data-controls]" : "header[data-controls]");
    return { top, rest, stage, plane, origin, principal, nearby, controls };
  });
  const cuts = stops.map((stop, i) => {
    // The gallery begins a pixel early. The top of the page is never inside its cut.
    const start = i ? stop.top : Math.max(0, stop.top - height);
    // Behind the first cut lies the end of the home screen, which can be longer than the window.
    return { start, end: stop.rest, previous: i ? stops[i - 1].rest : start };
  });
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
  const source = strip.find(frame => file(frame.image) === file(photo)) ??
    strip.sort((a, b) => Math.abs(a.x - width / 2) - Math.abs(b.x - width / 2))[0];
  const frames: Anchor[] = [
    { ...opening(mount, stops[0].origin), image: photo },
    { ...opening(screen, stops[1].origin), image: loaded(screen) },
    { ...opening(picture ?? paper ?? planes[2].querySelector("[data-desk]") ?? planes[2], stops[2].origin), image: picture, cover: true },
    opening(planes[3].querySelector("[data-glass]")!, stops[3].origin),
  ];
  return { width, height, stops, cuts, frames, source, parts: lights(sections) };
}

type Layout = ReturnType<typeof measure>;

function hydrated(plane: HTMLElement) {
  return plane.dataset.hydrated !== undefined;
}

// What a cut lights and moves, room by room. Every value goes to the layer that
// shows it: a variable on a room is inherited, and restyles all of it each frame.
function lights([gallery, cinema, journal, lab, studio]: HTMLElement[]) {
  const part = (room: HTMLElement, selector: string) => room.querySelector<HTMLElement>("[data-hydrated] " + selector);
  const parts = (room: HTMLElement, selector: string) => room.querySelectorAll<HTMLElement>("[data-hydrated] " + selector);
  return {
    center: part(gallery, '[data-state="center"]'), lit: part(gallery, '[data-state="lit"]'), wall: part(gallery, "[data-bounce]"),
    print: part(gallery, ':is([data-frame="0"], [data-mount])'), left: part(gallery, '[data-frame="-1"]'), right: part(gallery, '[data-frame="1"]'),
    shaft: part(cinema, "." + styles.shaft), house: part(cinema, '[data-state="house"]'), glow: part(cinema, "[data-bounce]"),
    lamp: part(journal, '[data-state="lamp"]'), night: parts(journal, "[data-night]"),
    signal: part(lab, '[data-state="signal"]'), glass: part(lab, "[data-glass]"),
    walls: parts(lab, "[data-state] > picture:first-of-type"), monitors: parts(lab, "[data-state] > picture:last-of-type"),
    morning: part(studio, '[data-state="morning"]'),
    // These belong to the shell, which hydrates before any of the rooms.
    window: studio.querySelector<HTMLElement>("." + styles.window), bio: studio.querySelector<HTMLElement>("." + styles.bio),
  };
}

// Fade one lamp of a room up over the darker one below. What stands in front is
// cut out of its plate, and two cut-outs one on the other harden its edge. The
// darker one goes as soon as the brighter one hides it, which takes loaded plates.
function shine(lamp: HTMLElement | null, value: number) {
  set(lamp, "--light", value);
  const below = lamp?.previousElementSibling;
  if (below instanceof HTMLElement && below.dataset.state) {
    set(below, "--front", lamp?.dataset.ready === undefined ? 1 : clamp((1 - value) * 10));
  }
}

function file(image?: HTMLImageElement) {
  return image?.src.split("?")[0];
}

function transform(pose: { x: number; y: number; scale: number }) {
  return `translate(${pose.x}px, ${pose.y}px) scale(${pose.scale})`;
}

function dolly(layout: Layout, index: number, target?: Aperture) {
  const { plane, principal, nearby } = layout.stops[index];
  if (!hydrated(plane)) return;
  const pose = target && projectRoom(layout.frames[index], target, principal, sets[index].depth);
  set(plane, "transform", pose ? transform(pose) : identity);
  // The trip through the screen moves the lab's own foreground.
  if (index > 1) return;
  // A narrow crop would expose the edge of a foreground that moves by itself.
  // On phones it stays with its room, and with its own contact shadow.
  const parallax = layout.width >= 800 ? pose?.foreground : undefined;
  for (const node of nearby) {
    set(node, "transform", parallax ? transform(parallax) : identity);
    set(node, "--near", parallax ? parallax.opacity : 1);
  }
}

// The works on their way between rooms, off the strip, the wall, the screen and
// the page. Each has a layer of its own, loaded while the page is at rest, so a
// cut only moves, crops and fades it.
function relay(layer: HTMLDivElement) {
  const prints = Array.from(layer.querySelectorAll("img"));
  for (const node of [layer, ...prints]) set(node, "transform", identity);
  let negative: HTMLImageElement | undefined;
  function load({ source, frames }: Layout, ready?: () => void) {
    for (const [i, work] of [source, ...frames.slice(0, 3)].entries()) {
      const src = work?.image?.currentSrc;
      if (!src) prints[i].removeAttribute("src");
      else if (prints[i].src !== src) {
        prints[i].src = src;
        // A cut leaves out a work that never arrives.
        prints[i].decode().then(ready, () => {});
      }
    }
  }
  function show(layout: Layout, cut: number, t: number, rect?: Aperture) {
    const from = cut === 0 ? layout.source : layout.frames[cut - 1];
    // The lab is wiped in over the still, which stays on its page throughout
    // instead of taking the crop of the display, and goes with the desk.
    const wiped = cut === 3;
    const to = wiped ? undefined : layout.frames[cut];
    if (wiped && rect && from) {
      rect = wipeEdge(layout.width, t) < layout.width ? { ...rect, width: rect.height * from.width / from.height } : undefined;
    }
    const source = cut === 0 && rect ? from?.image : undefined;
    if (negative !== source) {
      negative?.style.removeProperty("opacity");
      negative = source;
    }
    if (!rect || (!from?.image && !to?.image)) {
      if (layer.dataset.cut) {
        delete layer.dataset.cut;
        for (const print of prints) set(print, "opacity", 0);
      }
      return;
    }
    const id = rooms[cut + 1][0];
    if (layer.dataset.cut !== id) {
      layer.dataset.cut = id;
      load(layout);
    }
    const lift = fade(t, 0, .1);
    const shown = lift * (1 - fade(t, .9, 1));
    // The strip may already hold the photograph on the wall. Then there is
    // nothing to dissolve: the large file goes all the way.
    const same = cut === 0 && file(from?.image) === file(to?.image) && Boolean(prints[1].naturalWidth);
    const mix = wiped ? 0 : same ? 1 : fade(t, .42, .58);
    set(negative, "opacity", 1 - lift);
    set(layer, "transform", `translate(${rect.x - rect.width / 2}px, ${rect.y - rect.height / 2}px) scale(${rect.width / layout.width}, ${rect.height / layout.height})`);
    for (const [i, print] of prints.entries()) {
      const work = i === cut ? from : i === cut + 1 ? to : undefined;
      if (!work?.image || !print.naturalWidth) {
        set(print, "opacity", 0);
        continue;
      }
      const fill = work.cover ? 1 : (same ? 1 : fade(t, .1, .4)) * (1 - fade(t, .6, .9));
      const crop = matchCrop({ width: print.naturalWidth, height: print.naturalHeight }, rect, fill);
      set(print, "transform", `scale(${crop.x}, ${crop.y})`);
      // The new work covers the old one, so nothing shines through halfway. The old
      // one then goes: the clear margins of the new one must show its own mount.
      const old = to?.image ? Number(mix < 1) : 1 - mix;
      set(print, "opacity", shown * (work === to ? mix : old));
    }
  }
  return { load, show };
}

const idle = typeof window !== "undefined" && "requestIdleCallback" in window
  ? (run: () => void) => { requestIdleCallback(run, { timeout: 500 }); }
  : (run: () => void) => { setTimeout(run, 20); };

export function ExhibitionMotion() {
  const index = useRef<HTMLElement>(null);
  const [active, setActive] = useState(0);
  const veil = useRef<HTMLDivElement>(null);
  const transfer = useRef<HTMLDivElement>(null);
  const line = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const nav = index.current!;
    const root = nav.parentElement!;
    const sections = Array.from(root.querySelectorAll<HTMLElement>(":scope > section"));
    const home = document.getElementById("home")!;
    const chapters = [home, ...sections];
    const reduced = matchMedia("(prefers-reduced-motion: reduce)");
    const events = new AbortController();
    const options = { signal: events.signal };
    const passive = { ...options, passive: true };
    const shutter = veil.current!;
    const projection = transfer.current!;
    const works = relay(projection);
    let layout = measure(home, sections);
    let phases = layout.cuts.map(() => 0);
    let frame = 0, dirty = false;
    let lastEnter = -1, lastExit = -1;
    let reels = -1;
    let restorePaper = false;
    // The scroll position the rooms are drawn for. It is the page's own, except
    // under a wheel or trackpad, when it glides after it.
    let camera: Camera = { at: scrollY, speed: 0 };
    let gliding = false, painted = 0;
    // The room the visitor is in (-1 on the home screen), the way they are going,
    // and the frame of a move of our own.
    let room = -1, heading = 0, motion = 0;
    let touching = false, touchedAt = 0;
    root.dataset.motion = "";
    if (!reduced.matches) for (const { stage } of layout.stops) stage.dataset.off = "";

    function survey() {
      layout = measure(home, sections);
      dirty = false;
      lastEnter = lastExit = reels = -1;
    }
    function render(now = performance.now()) {
      frame = 0;
      if (document.hidden) return;
      if (dirty) survey();
      const y = scrollY;
      const still = reduced.matches;
      if (gliding && !still) {
        camera = glide(camera, y, clamp((now - painted) / 50) * .05);
        gliding = Math.abs(camera.at - y) > .5 || Math.abs(camera.speed) > 10;
      }
      if (still) gliding = false;
      if (!gliding) camera = { at: y, speed: 0 };
      painted = now;
      const at = camera.at;
      document.documentElement.toggleAttribute("data-exhibition-covered", y >= layout.stops[0].top);
      // Include the subpixel rounding of native fragment jumps in the hold.
      phases = layout.cuts.map(({ start, end }) => {
        if (still || at >= end - 1) return 1;
        return at <= start + 1 ? 0 : (at - start) / (end - start);
      });
      const cut = still ? -1 : phases.findIndex(t => t > 0 && t < 1);
      const next = still
        ? layout.stops.findLastIndex(stop => stop.top <= y + layout.height / 2)
        : phases.findLastIndex(t => t >= .5);
      room = still ? next : phases.findLastIndex(t => t === 1);
      setActive(next + 1);
      // The index leaves its dot as soon as the page moves, holds included, and
      // lands with the camera.
      const place = still ? next + 1 : layout.cuts.reduce((sum, { start, previous }, i) => {
        const hold = i ? .1 * clamp((at - previous) / (start - previous)) : 0;
        return sum + hold + phases[i] * (i ? .9 : 1);
      }, 0);
      set(nav, "--step", place);
      set(nav, "opacity", still ? Number(next >= 0) : fade(phases[0], .45, .6));
      if (cut >= 0) endProofs();
      layout.stops.forEach((stop, i) => {
        const enter = phases[i], leave = phases[i + 1] ?? 0;
        // Rooms join and leave the page while nothing moves (see arrange). One
        // that a fast visitor reaches earlier has to join here.
        if (still || (enter > 0 && leave < 1)) stop.stage.removeAttribute("data-off");
        // Only the room at rest takes input. Pointers are turned away at once
        // (see [data-busy]). Making a room inert repaints all of it in WebKit,
        // so that waits for the camera to stop, or for the Tab key.
        const busy = !still && (enter < 1 || leave > 0);
        stop.stage.toggleAttribute("data-busy", busy);
        if (cut < 0 && stop.stage.inert !== busy) stop.stage.inert = busy;
        for (const node of stop.controls) set(node, "--controls", still ? 1 : fade(enter, .84, 1) * (1 - fade(leave, 0, .1)));
        // Only the incoming room dissolves. The previous room stays opaque
        // behind it, so no third colour leaks through the blend. The lab is
        // wiped in below, never blended.
        if (i === 1 || i === 2) set(stop.stage, "opacity", fade(enter, .4, .6));
      });

      const [, cinema, journal, lab, studio] = sections;
      const { parts, stops } = layout;
      if (restorePaper && !stops[2].stage.inert) {
        const link = journal.querySelector<HTMLAnchorElement>("[data-paper] a[aria-current]");
        if (link) {
          restorePaper = false;
          link.focus({ preventScroll: true });
        }
      }
      const [a, b, c, d, e] = phases;
      const t = phases[cut];
      let rect: Aperture | undefined;
      if (cut === 0 && layout.source) rect = liftFilm(layout.source, layout.frames[0], y - layout.cuts[0].start, t);
      if (cut > 0 && cut < 4) rect = matchCut(layout.frames[cut - 1], layout.frames[cut], layout, t);
      for (let i = 0; i < 4; i++) {
        const moving = cut > 0 && cut < 4 && (i === cut || i === cut - 1);
        dolly(layout, i, moving ? rect : undefined);
      }
      works.show(layout, cut, t, rect);

      const lit = still ? 1 : fade(a, .72, 1) * (1 - fade(b, 0, .3));
      shine(parts.center, still ? 1 : fade(a, .3, .62));
      shine(parts.lit, lit);
      set(parts.wall, "--light", lit);
      set(stops[0].stage, "--surround", lit);
      const mounted = layout.source ? fade(a, .78, .92) : fade(a, .3, .62);
      set(parts.print, "opacity", still ? 1 : mounted);
      set(parts.left, "opacity", still ? 1 : fade(a, .76, .91) * (1 - fade(b, .08, .24)));
      set(parts.right, "opacity", still ? 1 : fade(a, .83, .99) * (1 - fade(b, .02, .18)));

      const house = still ? 1 : fade(b, .74, 1) * (1 - fade(c, .08, .32));
      set(parts.shaft, "--light", still ? 1 : fade(b, .70, .92) * (1 - fade(c, 0, .15)));
      shine(parts.house, house);
      set(parts.glow, "--light", house);
      set(stops[1].stage, "--surround", house);
      const angle = still ? 0 : Math.PI * (fade(b, .52, 1) + fade(c, 0, .42));
      if (angle !== reels) {
        reels = angle;
        cinema.dispatchEvent(new CustomEvent("reels", { detail: angle }));
      }

      const lamp = still ? 1 : fade(c, .61, .95) * (1 - fade(d, 0, .3));
      shine(parts.lamp, lamp);
      for (const node of parts.night) set(node, "opacity", .6 * (1 - lamp));

      const edge = still ? layout.width : wipeEdge(layout.width, d);
      set(stops[3].stage, "clip-path", edge < layout.width ? `inset(0px ${layout.width - edge}px 0px 0px)` : "none");
      set(line.current, "transform", `translateX(${edge - 3}px)`);
      set(line.current, "opacity", Number(edge > 0 && edge < layout.width));

      const enter = still ? 1 : d;
      const exit = still ? 0 : e;
      if (enter !== lastEnter || exit !== lastExit) {
        lastEnter = enter;
        lastExit = exit;
        const travel = monitorTravel(layout.frames[3], layout.width, layout.height, exit);
        shine(parts.signal, fade(enter, .57, .92));
        set(parts.glass, "opacity", 1 - fade(exit, .14, .16));
        const zoomed = exit > .18 && exit < 1;
        for (const [nodes, zoom] of [[parts.walls, travel.backZoom], [parts.monitors, travel.frame.zoom]] as const) {
          for (const node of nodes) set(node, "transform", zoomed ? transform({ x: travel.dx, y: travel.dy, scale: zoom }) : identity);
        }
        const visible = exit < .16;
        lab.dispatchEvent(new CustomEvent("monitor", { detail: {
          frame: !visible && exit < .87 ? travel.frame : undefined, visible,
        } }));
        // The studio overlays a still-live site before the WebGL handoff.
        const open = still || exit >= .87;
        set(parts.window, "clip-path", open ? "none" : travel.portal);
        set(parts.window, "opacity", still ? 1 : fade(exit, 0, .14));
        const stacked = layout.width <= layout.height || layout.width < 560;
        const morning = still ? 1 : fade(exit, -.1, .68);
        shine(parts.morning, morning);
        set(parts.window, "--surround", morning);
        set(parts.bio, "opacity", still ? 1 : fade(exit, stacked ? .28 : .84, stacked ? .56 : 1));
        studio.toggleAttribute("data-open", open);
      }
      if (gliding) schedule();
      // Passing through a hold, get the room ahead ready before its cut.
      if (cut < 0 && !still) arrange();
    }
    function schedule() {
      if (!frame) frame = requestAnimationFrame(render);
    }
    function refresh() {
      dirty = true;
      schedule();
      calm();
    }

    // Whatever a cut needs is loaded, painted and uploaded while the page is at
    // rest. A cut itself then only changes transforms and opacity, which the
    // compositor does without the main thread, a repaint or a new layer.
    let quiet = 0, turn = 0, underway = false;
    const proofs = new Map<HTMLElement, number>();
    function endProof(node: HTMLElement) {
      clearTimeout(proofs.get(node));
      proofs.delete(node);
      delete node.dataset.proof;
    }
    function endProofs() {
      if (proofs.size) for (const node of [...proofs.keys()]) endProof(node);
    }
    // Browsers put off images nobody can see. Show them for a moment at an
    // opacity that rounds to nothing (see [data-proof]).
    function prove(node: HTMLElement) {
      endProof(node);
      node.dataset.proof = "";
      proofs.set(node, window.setTimeout(() => endProof(node), 260));
    }
    // Only the rooms on either side of the visitor stay on the page. Both adding
    // and dropping the layers of a room can take longer than a frame, so change
    // one at a time, the one ahead first.
    function arrange() {
      for (const i of heading < 0 ? [room - 1, room + 1] : [room + 1, room - 1]) {
        const stage = layout.stops[i]?.stage;
        if (!stage?.hasAttribute("data-off")) continue;
        const plates = Array.from(sections[i].querySelectorAll("[data-state]"));
        if (!plates.length || !plates.every(plate => plate.hasAttribute("data-ready"))) continue;
        stage.removeAttribute("data-off");
        prove(sections[i]);
        return true;
      }
      const far = layout.stops.find(({ stage }, i) => Math.abs(i - room) > 1 && !stage.hasAttribute("data-off"));
      far?.stage.setAttribute("data-off", "");
      return Boolean(far);
    }
    const cutting = () => phases.some(t => t > 0 && t < 1);
    function prepare() {
      // A hidden page paints no frame. It is surveyed again once it shows.
      if (document.hidden) return;
      if (frame || gliding || motion) return calm();
      if (cutting()) return;
      works.load(layout, () => { if (!motion && !gliding && !cutting()) prove(projection); });
      // The live site and the monitor's texture wait for a quiet moment too.
      const { frame: view } = monitorTravel(layout.frames[3], layout.width, layout.height, 0);
      sections[3].dispatchEvent(new CustomEvent("rest", { detail: view }));
      // Nearby rooms load at once. The first scroll fetches the others, nearest
      // first, well before a cut could reveal an empty stage.
      const away = (i: number) => Math.abs(i - room - .1);
      const asleep = sections.map((_, i) => i).sort((i, j) => away(i) - away(j))
        .find(i => (underway || away(i) < 2) && !sections[i].querySelector("[data-state]"));
      if (asleep !== undefined) sections[asleep].dispatchEvent(new Event("warm"));
      if (!reduced.matches && arrange()) calm();
    }
    function calm() {
      const mine = ++turn;
      clearTimeout(quiet);
      quiet = window.setTimeout(() => idle(() => {
        if (mine === turn && !events.signal.aborted) prepare();
      }), 160);
    }

    function loaded(event: Event) {
      // Plates are absolutely positioned against a surveyed 16:9 plane.
      // Decoding another exposure cannot move an aperture. Art and papers
      // still invalidate measurements on load.
      if (!(event.target instanceof HTMLImageElement) || event.target.closest(`[data-state] picture, [data-bounce] picture, .${styles.transfer}`)) return;
      refresh();
    }
    // Papers change places. Nothing else that is measured moves on a transition.
    function moved(event: Event) {
      if (event.target instanceof Element && event.target.closest("[data-desk]")) refresh();
    }
    const resize = new ResizeObserver(refresh);
    for (const node of chapters) resize.observe(node);
    const content = new MutationObserver(refresh);
    content.observe(root, { childList: true, subtree: true });
    root.addEventListener("scene-ready", refresh, options);
    root.addEventListener("exposed", () => {
      lastEnter = lastExit = -1;
      schedule();
      calm();
    }, options);
    root.addEventListener("transitionend", moved, options);
    root.addEventListener("transitioncancel", moved, options);
    root.addEventListener("load", loaded, true);
    home.addEventListener("load", refresh, true);
    home.addEventListener("scroll", refresh, true);
    window.addEventListener("resize", refresh, options);
    reduced.addEventListener("change", refresh, options);
    document.addEventListener("visibilitychange", refresh, options);
    // A wheel moves the page in steps, so the camera glides after it. Touch,
    // keys and our own travel already move it smoothly.
    let wheeled = -Infinity, last = scrollY;
    window.addEventListener("scroll", () => {
      const step = scrollY - last;
      const jumped = Math.abs(step) > innerHeight * .9;
      last = scrollY;
      underway = true;
      if (jumped) {
        gliding = false;
        heading = 0;
      } else if (!gliding && !reduced.matches && performance.now() - wheeled < 250) {
        gliding = true;
        painted = performance.now() - 8;
      }
      // Dragging the scrollbar back forgets the way an earlier wheel or swipe went.
      if (!motion && !touching && step * heading < 0 && performance.now() - wheeled > 250) heading = 0;
      schedule();
      calm();
    }, passive);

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
    let written = 0;
    function cancel() {
      clearTimeout(timer);
      cancelAnimationFrame(motion);
      motion = 0;
      set(shutter, "opacity", 0);
    }
    // On a busy page a timer or a key can come before the frame that measures a
    // new window size. Never travel to a stop of the old one. Measuring puts the
    // rooms back in place, so they have to be drawn again before the next paint.
    function current() {
      if (dirty || layout.width !== document.documentElement.clientWidth || layout.height !== innerHeight) {
        survey();
        schedule();
      }
      return layout;
    }
    function blocked() {
      return reduced.matches || touching || performance.now() < keyboardUntil || document.hidden ||
        document.activeElement?.closest(editors) || document.querySelector(dialogs);
    }
    function travel(index: number, snap = false) {
      cancel();
      const { stops, cuts, height } = current();
      const from = scrollY;
      // Settling back into a long home screen returns to its end, not its top.
      const target = index ? stops[index - 1].rest : snap ? cuts[0].start : 0;
      const destination = chapters[index];
      const nearest = cuts.findLastIndex(cut => (cut.start + cut.end) / 2 <= from) + 1;
      const jump = !snap && Math.abs(index - nearest) > 1;
      const duration = snap ? 600 + 400 * clamp(Math.abs(target - from) / height) : 1100;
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
      const { cuts } = current();
      const y = scrollY;
      const index = cuts.findIndex(item => y > item.start + 1 && y < item.end - 1);
      if (index >= 0) travel(index + Number(settlesForward(cuts[index], y, heading)), true);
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
      const { stops: plan, cuts } = current();
      const stops = [0, ...plan.map(stop => stop.rest)];
      const index = down ? stops.findIndex(y => y > scrollY + 2) : stops.findLastIndex(y => y < scrollY - 2);
      if (index < 0) return;
      // Long content at either end must remain pageable by native scrolling.
      if ((down && index === 1 && cuts[0].start > scrollY + 4) ||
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
    window.addEventListener("wheel", event => {
      keyboardUntil = 0;
      cancel();
      if (!event.deltaY || event.ctrlKey || Math.abs(event.deltaX) > Math.abs(event.deltaY)) return;
      wheeled = performance.now();
      heading = Math.sign(event.deltaY);
    }, passive);
    window.addEventListener("pointerdown", cancel, passive);
    window.addEventListener("touchstart", () => {
      if (!touching) touchedAt = scrollY;
      touching = true;
      keyboardUntil = 0;
      cancel();
    }, passive);
    for (const event of ["touchend", "touchcancel"] as const) {
      window.addEventListener(event, e => {
        touching = e.touches.length > 0;
        const drag = scrollY - touchedAt;
        if (!touching) heading = Math.abs(drag) > 8 ? Math.sign(drag) : 0;
        // A slow drag can stop before lift-off, with no momentum scroll
        // to wake the timer. Any later scroll restarts the same idle delay.
        if (!touching) scheduleSnap();
      }, passive);
    }
    window.addEventListener("keydown", event => {
      if (event.key === "Tab") for (const { stage } of layout.stops) stage.inert = stage.hasAttribute("data-busy");
      keyboardUntil = performance.now() + 850;
      heading = 0;
      cancel();
    }, { ...options, capture: true });
    reduced.addEventListener("change", cancel, options);
    return () => {
      works.show(layout, -1, 0);
      endProofs();
      clearTimeout(quiet);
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
    <nav ref={index} className={styles.index} aria-label="首页展区" inert={!active}>
      {rooms.map(([id, title], i) => <a key={id} href={"#" + id} aria-label={title}
        aria-current={active === i ? "location" : undefined}><span>{title}</span></a>)}
    </nav>
    <div className={styles.transfer} aria-hidden="true" ref={transfer}>
      {/* eslint-disable-next-line @next/next/no-img-element -- These follow the sources the rooms have already chosen. */}
      {[0, 1, 2, 3].map(i => <img key={i} alt="" decoding="async" draggable={false} />)}
    </div>
    <div className={styles.wipe} aria-hidden="true" ref={line} />
    <div className={styles.shutter} data-shutter="" ref={veil} aria-hidden="true" />
  </>;
}
