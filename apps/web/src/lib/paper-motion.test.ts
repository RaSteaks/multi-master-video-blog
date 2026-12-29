import { describe, expect, it } from "vitest";
import {
  HOVER_NEXT, PAPER_MOTION, PAPER_SWAP_MS, PAPER_SWITCH_MS, hoverPhase, paperLayers, paperMotionStyle, sharedRegion, type Quad,
} from "./paper-motion";

const sheet = (x: number, y = 0, w = 100, h = 140): Quad =>
  [{ x, y }, { x: x + w, y }, { x: x + w, y: y + h }, { x, y: y + h }];

const above = (z: number[], a: number, b: number) => z[a] > z[b] || (z[a] === z[b] && a > b);

describe("paper layers", () => {
  it("measures the region two sheets share, whatever their winding", () => {
    const region = sharedRegion(sheet(0), sheet(60, 40).reverse());
    const xs = region.map(p => p.x), ys = region.map(p => p.y);
    expect([Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)]).toEqual([60, 100, 40, 140]);
    expect(sharedRegion(sheet(0), sheet(200))).toHaveLength(0);
  });

  it("passes the chosen sheet over the front one at the swap, not before", () => {
    // 0 is in front, 1 is chosen; they overlap at both ends.
    const { before, after } = paperLayers([4, 2], [2, 4], [sheet(0), sheet(40)], [sheet(40), sheet(0)], 1);
    expect(above(before, 0, 1)).toBe(true);
    expect(above(after, 1, 0)).toBe(true);
  });

  it("reorders sheets right away where they do not meet", () => {
    const { before } = paperLayers([2, 1], [2, 4], [sheet(0), sheet(300)], [sheet(0), sheet(40)], 1);
    expect(above(before, 1, 0)).toBe(true);
  });

  it("reorders right away under a sheet that covers where they meet", () => {
    // 0 and 1 overlap only beneath 2, which stays on top of both.
    const quads = [sheet(0), sheet(90), sheet(-20, -20, 220, 200)];
    const { before } = paperLayers([2, 1, 3], [2, 4, 6], quads, quads, 2);
    expect(above(before, 1, 0)).toBe(true);
    expect(above(before, 2, 1) && above(before, 2, 0)).toBe(true);
  });

  it("lets a tie stand by document order", () => {
    // Equal z: the later sheet is on top. It must stay there while they overlap.
    const { before } = paperLayers([4, 4], [6, 2], [sheet(0), sheet(40)], [sheet(0), sheet(40)], 0);
    expect(above(before, 1, 0)).toBe(true);
  });

  it("leaves other sheets to trade places once they land apart", () => {
    // 1 is chosen. 0 and 2 overlap all the way to the swap, but they end on
    // opposite sides with only the chosen sheet between them.
    const from = [sheet(0), sheet(300), sheet(40)];
    const to = [sheet(-90), sheet(0, -10, 100, 160), sheet(90)];
    const { before, after } = paperLayers([6, 2, 4], [4, 6, 5], from, to, 1);
    expect(above(before, 0, 2)).toBe(true);
    expect(above(after, 0, 2)).toBe(true);
    expect(above(after, 1, 0) && above(after, 1, 2)).toBe(true);
    expect(new Set(after).size).toBe(3);
  });
});

describe("paper motion", () => {
  it("lasts until every sheet has landed, and starts and ends every beat at rest", () => {
    expect(PAPER_SWAP_MS).toBe(380);
    expect(PAPER_SWITCH_MS).toBe(1300);
    for (const { ease } of Object.values(PAPER_MOTION)) {
      const [, y1, , y2] = ease.match(/[\d.]+/g)!.map(Number);
      expect([y1, y2]).toEqual([0, 1]);
    }
    expect(paperMotionStyle).toMatchObject({ "--carry-ms": "1250ms", "--hover-ease": "cubic-bezier(.35,0,.2,1)" });
  });

  it("brings a hovered sheet up only once it is clear, and back down the same way", () => {
    expect(hoverPhase(undefined, true)).toBe("out");
    expect(HOVER_NEXT.out).toEqual([PAPER_SWAP_MS, "up"]);
    expect(hoverPhase("up", false)).toBe("away");
    expect(HOVER_NEXT.away).toEqual([PAPER_SWAP_MS, "down"]);
    expect(HOVER_NEXT.down).toEqual([PAPER_MOTION.hover.ms, null]);
  });

  it("changes its mind from wherever the sheet is", () => {
    // Left before it came up: it never crosses the pile.
    expect(hoverPhase("out", false)).toBe("down");
    // Back while it is leaving: it stays over the pile.
    expect(hoverPhase("away", true)).toBe("up");
    // Back while it is going down: it comes out again.
    expect(hoverPhase("down", true)).toBe("out");
    for (const phase of ["out", "up"] as const) expect(hoverPhase(phase, true)).toBeUndefined();
    for (const phase of [undefined, "away", "down"] as const) expect(hoverPhase(phase, false)).toBeUndefined();
  });

  it("changes layers at once with reduced motion", () => {
    expect(hoverPhase(undefined, true, true)).toBe("up");
    expect(hoverPhase("up", true, true)).toBeUndefined();
    expect(hoverPhase("up", false, true)).toBeNull();
    expect(hoverPhase(undefined, false, true)).toBeUndefined();
  });
});
