import { clamp, fade } from "./monitor-geometry";

// Rectangles use their centre in CSS pixels, relative to the pinned stage.
export type Aperture = { x: number; y: number; width: number; height: number };
type Point = Pick<Aperture, "x" | "y">;
type Size = Pick<Aperture, "width" | "height">;

function geometric(a: number, b: number, t: number) {
  return a * Math.pow(b / a, t);
}

// The camera answers the first pixels of scrolling, and slows to a halt on the
// work, where the rooms dissolve. The way back out is the same, reversed.
function approach(x: number) {
  return x * x * (3 - 2 * x) + .4 * x * (1 - x) ** 2;
}

export function matchCut(from: Aperture, to: Aperture, viewport: Size, t: number): Aperture {
  const a = from.width / from.height, b = to.width / to.height;
  const middle = {
    x: viewport.width / 2, y: viewport.height / 2,
    height: .94 * Math.min(viewport.height, viewport.width / Math.sqrt(a * b)),
  };
  const start = t < .5 ? from : middle;
  const end = t < .5 ? middle : to;
  const p = t < .5 ? approach(2 * t) : 1 - approach(2 - 2 * t);
  const height = geometric(start.height, end.height, p);
  // Change the crop only while both rooms dissolve. Elsewhere all four
  // edges stay registered with a uniformly magnified physical opening.
  return {
    x: start.x + (end.x - start.x) * p, y: start.y + (end.y - start.y) * p,
    width: height * geometric(a, b, fade(t, .4, .6)), height,
  };
}

// The film moves with the bottom edge of the home page until it lifts.
// It lands before the side lights come up, without enlarging the home UI.
export function liftFilm(film: Aperture, frame: Aperture, scroll: number, t: number): Aperture {
  const p = fade(t, .025, .76);
  const height = geometric(film.height, frame.height, p);
  return {
    x: film.x + (frame.x - film.x) * p,
    y: (film.y - scroll) * (1 - p) + frame.y * p + Math.sin(p * Math.PI) * frame.height * .55,
    width: geometric(film.width, frame.width, p), height,
  };
}

export function projectRoom(anchor: Aperture, target: Aperture, principal: Point,
  depth: { stage: number; foreground: number }) {
  const scale = target.height / anchor.height;
  const x = target.x - principal.x - scale * (anchor.x - principal.x);
  const y = target.y - principal.y - scale * (anchor.y - principal.y);
  const advance = depth.stage * (1 - 1 / scale);
  const gap = depth.foreground - advance;
  // The foreground lives inside the transformed plate. Factor out the
  // parent's translation and scale, and stop before the camera crosses it.
  const opacity = fade(gap / depth.foreground, .12, .32);
  const offset = opacity ? (depth.stage / scale / gap - 1) / scale : 0;
  return {
    x, y, scale,
    foreground: { x: x * offset, y: y * offset, scale: opacity ? depth.foreground / gap / scale : 1, opacity },
  };
}

// Two fixed buffers share a clipping rectangle. Only their transforms
// change as the crop goes from the DOM image's fit to full bleed.
export function matchCrop(image: Size, aperture: Size, fill: number) {
  const x = aperture.width / image.width, y = aperture.height / image.height;
  const scale = geometric(Math.min(x, y), Math.max(x, y), fill);
  return { x: scale / x, y: scale / y };
}

// The last still and the live site share one screen. A straight wipe, like
// the display's own comparison mode, keeps them apart: one side of the line
// is the lab, the other the desk. Snap to a pixel so the halves always meet.
export function wipeEdge(width: number, t: number) {
  return Math.round(width * clamp((t - .34) / .32));
}

export function paperPose(count: number, index: number, selected: number | null, narrow: boolean) {
  if (selected === null) {
    if (!index) return { angle: 0, x: 0, y: 0, order: count };
    const side = index % 2 ? 1 : -1;
    const rank = Math.ceil(index / 2);
    const angle = side * Math.min(9, 3 + 2 * rank + (side < 0 ? 1 : 0));
    // A fourth 44px target cannot fit beside a centred phone-sized sheet.
    // Stagger its masthead above the pile, clear of the page header.
    const upper = narrow && rank === 2;
    const stagger = side < 0 ? .024 : -.025;
    return {
      angle,
      x: side * (upper ? .06 : rank * .19),
      y: upper ? -.32 : stagger + (rank - 1) * .05,
      order: count - index,
    };
  }
  const distance = (index - selected + count) % count;
  const slot = distance > count / 2 ? distance - count : distance;
  const rank = Math.abs(slot);
  const degrees = count === 2 ? 15 : [0, 13, 23, 31, 37][rank];
  const angle = Math.sign(slot) * degrees * (narrow ? .65 : 1);
  const radians = angle * Math.PI / 180;
  // Express the arc in paper widths/heights so a resize needs no JS.
  const drop = .575 * (1 - Math.cos(radians));
  return { angle, x: 1.15 * Math.sin(radians) / .72, y: narrow && rank === 2 ? -.2 : drop, order: count - rank };
}
