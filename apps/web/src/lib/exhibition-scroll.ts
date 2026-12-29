/** The camera's place on the page and its speed, in CSS pixels and pixels per second. */
export type Camera = { at: number; speed: number };

// A wheel or trackpad moves the page in steps. The camera trails it by about 70 ms.
const PULL = 28;

/** Where the camera is `seconds` later on its way to `target`. Critically damped: it carries on from
 * the speed it has, never jumps with a wheel step, and lands without passing the target. */
export function glide(camera: Camera, target: number, seconds: number): Camera {
  const distance = camera.at - target;
  const drive = camera.speed + PULL * distance;
  const decay = Math.exp(-PULL * seconds);
  return {
    at: target + (distance + drive * seconds) * decay,
    speed: (camera.speed - PULL * drive * seconds) * decay,
  };
}

export type Cut = { start: number; end: number; previous: number };

/** Whether a cut left half-done finishes forward. Once it has visibly begun it goes on the way the
 * visitor was going (`heading` 1 or -1); after a jump (0) it takes the nearer stop, holds included. */
export function settlesForward(cut: Cut, y: number, heading: number) {
  const t = (y - cut.start) / (cut.end - cut.start);
  if (heading) return t > (heading > 0 ? .15 : .85);
  return y - cut.previous >= cut.end - y;
}
