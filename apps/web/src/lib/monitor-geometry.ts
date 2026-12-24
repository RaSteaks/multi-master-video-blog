import scenes from "../../public/home/scenes.json";

export function clamp(t: number) {
  return Math.max(0, Math.min(1, t));
}

export function fade(t: number, start: number, end: number) {
  return .5 - .5 * Math.cos(Math.PI * clamp((t - start) / (end - start)));
}

type Screen = { x: number; y: number; width: number; height: number };

export type MonitorFrame = {
  width: number; height: number; plane: number;
  cx: number; cy: number; zoom: number;
};

// Use the measured DOM opening, including the mobile crop. The monitor moves
// to the centre while the camera crosses the glass. The back wall, 55 cm behind
// the display, moves more slowly. Both fallback and GPU use this same framing.
export function monitorTravel(screen: Screen, width: number, height: number, exit: number) {
  const t = fade(exit, .18, .87);
  const zoom = Math.pow(Math.max(width / screen.width, height / screen.height) * 1.02, t);
  const dx = (width / 2 - screen.x) * t;
  const dy = (height / 2 - screen.y) * t;
  const cx = screen.x + dx, cy = screen.y + dy;
  const focus = scenes.lab.camera.focus;
  const backZoom = (focus + .55) / (focus / zoom + .55);
  const frame = { width, height, plane: screen.width / scenes.lab.anchors.screen[2], cx, cy, zoom };
  const left = cx - screen.width * zoom / 2;
  const top = cy - screen.height * zoom / 2;
  const right = 2 * cx - left;
  const bottom = 2 * cy - top;
  // A biography may extend below the viewport. Express the four edges in
  // pixels relative to its top rather than percentages of the whole article.
  const portal = `polygon(${left}px ${top}px,${right}px ${top}px,${right}px ${bottom}px,${left}px ${bottom}px)`;
  return { frame, dx, dy, backZoom, portal };
}
