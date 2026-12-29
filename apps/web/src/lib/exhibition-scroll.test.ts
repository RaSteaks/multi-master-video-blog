import { describe, expect, it } from "vitest";
import { glide, settlesForward, type Camera } from "./exhibition-scroll";

function follow(targets: (time: number) => number, seconds: number, rate: number, camera: Camera = { at: 0, speed: 0 }) {
  const path = [camera];
  for (let i = 1; i <= Math.round(seconds * rate); i++) path.push(camera = glide(camera, targets(i / rate), 1 / rate));
  return path;
}

describe("camera glide", () => {
  it("softens a wheel step without passing it", () => {
    const path = follow(() => 100, .5, 120).map(camera => camera.at);
    expect(path[1]).toBeGreaterThan(0);
    // The first frame of a 100 px notch moves a few pixels, not all of them.
    expect(path[1]).toBeLessThan(6);
    expect(path.every((at, i) => !i || at >= path[i - 1])).toBe(true);
    expect(Math.max(...path)).toBeLessThanOrEqual(100);
    expect(path.at(-1)).toBeCloseTo(100, 1);
  });

  it("takes the same path at 60 and 120 frames a second", () => {
    const at = (rate: number) => follow(() => 100, .1, rate).at(-1)!.at;
    expect(at(60)).toBeCloseTo(at(120), 6);
  });

  it("trails steady scrolling by a short, constant time", () => {
    const speed = 1600;
    const path = follow(time => time * speed, 1, 120).map(camera => camera.at);
    const lag = (speed - path.at(-1)!) / speed;
    expect(lag).toBeGreaterThan(.05);
    expect(lag).toBeLessThan(.08);
    expect(path.at(-1)! - path.at(-2)!).toBeCloseTo(speed / 120, 2);
  });

  it("stops smoothly when the page does", () => {
    const moving = follow(time => time * 1600, 1, 120).at(-1)!;
    const path = follow(() => 1600, .4, 120, moving).map(camera => camera.at);
    expect(Math.max(...path)).toBeLessThanOrEqual(1600.01);
    const steps = path.slice(1).map((at, i) => at - path[i]);
    expect(steps.slice(1).every((step, i) => step <= steps[i] + .01)).toBe(true);
  });
});

describe("settling", () => {
  // A 1000 px cut after a hold of 300 px.
  const cut = { previous: 0, start: 300, end: 1300 };
  it("goes on the way the visitor was going", () => {
    expect(settlesForward(cut, 300 + 200, 1)).toBe(true);
    expect(settlesForward(cut, 300 + 800, -1)).toBe(false);
  });
  it("undoes a nudge at either end", () => {
    expect(settlesForward(cut, 300 + 100, 1)).toBe(false);
    expect(settlesForward(cut, 300 + 900, -1)).toBe(true);
  });
  it("takes the nearer stop after a jump", () => {
    expect(settlesForward(cut, 300 + 340, 0)).toBe(false);
    expect(settlesForward(cut, 300 + 360, 0)).toBe(true);
  });
});
