// Newspapers on the home desk, as convex quads in one pixel space.
export type Point = { x: number; y: number };
export type Quad = Point[];

// Durations (ms) and curves of each beat, option C「从容」 in
// docs/home-paper-switch.md. Every curve starts from rest (y1 = 0) and ends
// at rest (y2 = 1), so beats that follow each other meet without a jolt.
export const PAPER_MOTION = {
  // Out of the pile and off the desk: a choice, or a hovered rear sheet.
  lift: { ms: 380, ease: "cubic-bezier(.3,0,.2,1)" },
  // The chosen sheet on its way to the centre.
  carry: { ms: 1250, ease: "cubic-bezier(.55,0,.25,1)" },
  // Put down after a change of newspaper.
  land: { ms: 860, ease: "cubic-bezier(.35,0,.2,1)" },
  // The other sheets sliding aside on the desk.
  slide: { ms: 1050, ease: "cubic-bezier(.35,0,.2,1)" },
  // A hovered sheet settling over the pile, or back under it.
  hover: { ms: 600, ease: "cubic-bezier(.35,0,.2,1)" },
} as const;

// Between sheets that start sliding one after another, and the wait of the old
// front sheet when it has to clear the way for the new one.
export const PAPER_STAGGER_MS = 55;
export const PAPER_YIELD_MS = 240;

// How long one change of newspaper moves, including the stagger and the
// delayed outgoing sheet. The chosen sheet changes layers at `PAPER_SWAP_MS`,
// while it is lifted and furthest from the sheet it passes over. A hovered
// sheet changes layers at the same point of its own lift.
export const PAPER_SWAP_MS = PAPER_MOTION.lift.ms;
export const PAPER_SWITCH_MS = Math.max(
  PAPER_MOTION.carry.ms,
  PAPER_SWAP_MS + PAPER_MOTION.land.ms,
  PAPER_MOTION.slide.ms + Math.max(2 * PAPER_STAGGER_MS, PAPER_YIELD_MS),
) + 10;

// The CSS custom properties the desk stylesheet reads its timing from.
export const paperMotionStyle = Object.fromEntries(Object.entries(PAPER_MOTION).flatMap(([beat, { ms, ease }]) =>
  [[`--${beat}-ms`, ms + "ms"], [`--${beat}-ease`, ease]]));

/**
 * The hover phases of a rear sheet. It is pulled `out` from under the pile,
 * comes `up` over it once it is clear, is pulled out `away` over the pile when
 * the pointer leaves, and goes `down` under it again. Each phase starts from
 * wherever the last one left the sheet, so any change of mind is smooth.
 */
export type HoverPhase = "out" | "up" | "away" | "down";

// What a phase turns into on its own, and after how long.
export const HOVER_NEXT: Record<HoverPhase, [number, HoverPhase | null] | null> = {
  out: [PAPER_SWAP_MS, "up"],
  up: null,
  away: [PAPER_SWAP_MS, "down"],
  down: [PAPER_MOTION.hover.ms, null],
};

// The phase a sheet moves to when the pointer arrives on it or leaves it.
export function hoverPhase(phase: HoverPhase | undefined, pointed: boolean, reduced = false): HoverPhase | null | undefined {
  if (reduced) return pointed ? (phase === "up" ? undefined : "up") : (phase ? null : undefined);
  if (pointed) return phase === "away" ? "up" : phase === "up" || phase === "out" ? undefined : "out";
  return phase === "up" ? "away" : phase === "out" ? "down" : undefined;
}

function cross(o: Point, a: Point, b: Point) {
  return (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
}

// Wind the corners so the inside is on the left of every edge.
function oriented(quad: Quad) {
  let sum = 0;
  for (let i = 0; i < quad.length; i++) sum += cross(quad[0], quad[i], quad[(i + 1) % quad.length]);
  return sum < 0 ? quad.slice().reverse() : quad;
}

function area(polygon: Point[]) {
  let sum = 0;
  for (let i = 0; i < polygon.length; i++) {
    const a = polygon[i], b = polygon[(i + 1) % polygon.length];
    sum += a.x * b.y - b.x * a.y;
  }
  return Math.abs(sum) / 2;
}

// Sutherland–Hodgman: the region two convex sheets share.
export function sharedRegion(a: Quad, b: Quad): Point[] {
  let out = oriented(a);
  const clip = oriented(b);
  for (let i = 0; i < clip.length && out.length; i++) {
    const p = clip[i], q = clip[(i + 1) % clip.length];
    const input = out;
    out = [];
    for (let j = 0; j < input.length; j++) {
      const s = input[j], e = input[(j + 1) % input.length];
      const sIn = cross(p, q, s) >= 0, eIn = cross(p, q, e) >= 0;
      if (sIn !== eIn) {
        const ds = cross(p, q, s), de = cross(p, q, e);
        const t = ds / (ds - de);
        out.push({ x: s.x + (e.x - s.x) * t, y: s.y + (e.y - s.y) * t });
      }
      if (eIn) out.push(e);
    }
  }
  return out;
}

function covers(quad: Quad, point: Point, slack: number) {
  const q = oriented(quad);
  for (let i = 0; i < q.length; i++) {
    const a = q[i], b = q[(i + 1) % q.length];
    const length = Math.hypot(b.x - a.x, b.y - a.y) || 1;
    if (cross(a, b, point) / length < -slack) return false;
  }
  return true;
}

function permutations(items: number[]): number[][] {
  if (items.length < 2) return [items];
  return items.flatMap((item, i) =>
    permutations([...items.slice(0, i), ...items.slice(i + 1)]).map(rest => [item, ...rest]));
}

// Equal z-indices tie, and then the later sheet in the document is on top.
function above(z: number[], a: number, b: number) {
  return z[a] > z[b] || (z[a] === z[b] && a > b);
}

// Whether anyone could see two sheets trade places: they share part of the
// desk, and no sheet above both covers all of it.
function inView(z: number[], quads: Quad[], a: number, b: number) {
  const shared = sharedRegion(quads[a], quads[b]);
  if (shared.length < 3 || area(shared) < 1) return false;
  return !quads.some((quad, k) => k !== a && k !== b && above(z, k, a) && above(z, k, b) &&
    shared.every(point => covers(quad, point, .5)));
}

function rankOf(bottomToTop: number[]) {
  const rank = new Array<number>(bottomToTop.length);
  bottomToTop.forEach((sheet, i) => { rank[sheet] = i + 1; });
  return rank;
}

/**
 * Stacking for one change of newspaper, in two steps. `start` and `end` are
 * z-indices, `from` and `to` the outlines of the sheets as the change begins
 * and once they have landed. `before` holds until the chosen sheet is carried
 * over the pile, `after` until the sheets land. Sheets in view of each other
 * keep their start order before the swap and already have their end order
 * after it, so a sheet only goes over or under another one where nobody sees
 * it: apart, beneath a third sheet, or at the swap, the chosen sheet held up
 * over the pile. Others trade places at the swap only when they cannot wait.
 * Returns z-indices from 1.
 */
export function paperLayers(start: number[], end: number[], from: Quad[], to: Quad[], chosen: number) {
  const n = start.length;
  const sheets = Array.from({ length: n }, (_, i) => i);
  const byZ = (z: number[]) => rankOf(sheets.slice().sort((a, b) => above(z, a, b) ? 1 : -1));
  // Four sheets at most on the page; the geometry allows eight. Past five,
  // trade places at the swap without searching.
  if (n > 5) return { before: byZ(start), after: byZ(end) };
  const pairs = sheets.flatMap(a => sheets.slice(a + 1).map(b => [a, b] as const));
  const keep = pairs.filter(([a, b]) => inView(start, from, a, b));
  const land = pairs.filter(([a, b]) => inView(end, to, a, b));
  const orders = permutations(sheets).map(rankOf);
  const befores = orders.filter(r => keep.every(([a, b]) => (r[a] > r[b]) === above(start, a, b)));
  const afters = orders.filter(r => land.every(([a, b]) => (r[a] > r[b]) === above(end, a, b)));
  let best = { before: byZ(start), after: byZ(end) }, lowest = Infinity;
  for (const before of befores) {
    for (const after of afters) {
      let cost = 0;
      for (const [a, b] of pairs) {
        const first = before[a] > before[b], then = after[a] > after[b];
        // Unseen changes are free; at the swap, the chosen sheet is expected.
        if (first !== then) cost += a === chosen || b === chosen ? n ** 2 : n ** 4;
        if (first !== above(start, a, b)) cost++;
        if (then !== above(end, a, b)) cost++;
      }
      if (cost < lowest) { best = { before, after }; lowest = cost; }
    }
  }
  return best;
}
