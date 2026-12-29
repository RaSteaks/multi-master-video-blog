import { describe, expect, it } from "vitest";
import { liftFilm, matchCrop, matchCut, paperPose, projectRoom, wipeEdge } from "./match-cut";

const photo = { x: 720, y: 320, width: 420, height: 260 };
const paper = { x: 720, y: 418, width: 360, height: 500 };
const view = { width: 1440, height: 836 };

describe("match cuts", () => {
  it("meets in the centre, contains the crop, and retraces the same path", () => {
    const mid = matchCut(photo, paper, view, .5);
    expect(mid).toMatchObject({ x: 720, y: 418 });
    expect(mid.height).toBeCloseTo(785.84);
    expect(mid.width).toBeLessThan(view.width);
    expect(matchCut(photo, paper, { width: 390, height: 844 }, .5).width).toBeCloseTo(366.6);
    // Halfway to the work, a little over half of the enlargement is done.
    expect(matchCut(photo, paper, view, .25).height).toBeCloseTo(260 * (mid.height / 260) ** .55);
    for (let i = 0; i <= 100; i++) {
      const t = i / 100;
      const rect = matchCut(photo, paper, view, t);
      const reversed = matchCut(paper, photo, view, 1 - t);
      for (const key of ["x", "y", "width", "height"] as const) expect(rect[key]).toBeCloseTo(reversed[key], 8);
    }
  });

  it("answers the first pixels of scrolling, and stands still where the rooms dissolve", () => {
    const height = (t: number) => matchCut(photo, paper, view, t).height;
    expect(height(.01) - photo.height).toBeGreaterThan(1.5);
    expect(height(.99) - paper.height).toBeGreaterThan(1.5);
    expect(height(.5) - height(.49)).toBeLessThan(1);
    expect(height(.5) - height(.51)).toBeLessThan(1);
  });

  it("registers both corners and moves a nearer foreground faster without crossing infinity", () => {
    const principal = { x: 720, y: 390 };
    const depth = { stage: 10, foreground: 6 };
    const screen = { x: 560, y: 370, width: 320, height: 200 };
    const target = { x: 690, y: 400, width: 480, height: 300 };
    const camera = projectRoom(screen, target, principal, depth);
    expect(720 + camera.x + (400 - 720) * camera.scale).toBeCloseTo(450);
    expect(390 + camera.y + (470 - 390) * camera.scale).toBeCloseTo(550);
    expect(camera.foreground.scale * camera.scale).toBeCloseTo(2.25);
    expect(camera.foreground.x * camera.scale + camera.x).toBeCloseTo(525);
    expect(projectRoom(screen, { ...target, height: 500 }, principal, depth).foreground)
      .toEqual({ x: 0, y: 0, scale: 1, opacity: 0 });
  });

  it("lifts from a moving strip and lands before the gallery controls appear", () => {
    const film = { x: 410, y: 798, width: 93, height: 62 };
    expect(liftFilm(film, photo, 14, .01)).toEqual({ ...film, y: 784 });
    expect(liftFilm(film, photo, 890, .8).y).toBeCloseTo(photo.y);
  });

  it("preserves the image proportions from contain to cover", () => {
    const portrait = { width: 600, height: 900 };
    const frame = { width: 400, height: 300 };
    expect(matchCrop(portrait, frame, 0)).toEqual({ x: .5, y: 1 });
    expect(matchCrop(portrait, frame, 1)).toEqual({ x: 1, y: 2 });
    expect(matchCrop(portrait, frame, .5).y).toBeCloseTo(Math.SQRT2);
  });

  it("wipes the lab in on whole pixels while the camera is closest", () => {
    expect([0, .34, .5, .66, 1].map(t => wipeEdge(1440, t))).toEqual([0, 0, 720, 1440, 1440]);
    expect(wipeEdge(390, .47)).toBe(Math.round(390 * .13 / .32));
  });
});

describe("newspaper desk", () => {
  it("keeps the lead upright, opens two papers to the right and wraps the previous issue left", () => {
    expect(paperPose(4, 0, null, false)).toMatchObject({ angle: 0, y: 0, order: 4 });
    expect(paperPose(2, 0, 1, false).angle).toBe(15);
    expect(paperPose(4, 3, 0, false).angle).toBe(-13);
    expect(paperPose(4, 2, 0, true).angle).toBeCloseTo(14.95);
  });

  it("has distinct positions and an upright centre for up to eight papers", () => {
    for (let n = 1; n <= 8; n++) {
      const positions = Array.from({ length: n }, (_, i) => paperPose(n, i, n - 1, false));
      expect(new Set(positions.map(p => p.angle)).size).toBe(n);
      expect(positions.at(-1)).toEqual({ angle: 0, x: 0, y: 0, order: n });
    }
  });
});
