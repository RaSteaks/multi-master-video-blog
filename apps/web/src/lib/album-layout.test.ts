import { describe, expect, it } from "vitest";
import { justifyRows, viewportRowCeiling } from "./album-layout";

/** Row heights, photo counts and widths, read back from the placement. */
function rows(ratios: number[], width = 1120, gap = 16, target = 300, max = 440) {
  const placed = justifyRows(ratios, width, gap, target, max);
  const result: { count: number; height: number; used: number; end: number; widths: number[] }[] = [];
  let widths: number[] = [];
  let used = 0;
  ratios.forEach((ratio, index) => {
    widths.push(placed[index * 2]);
    used += placed[index * 2] + (widths.length > 1 ? gap : 0);
    if (placed[index * 2 + 1] < 0) return;
    result.push({ count: widths.length, height: placed[index * 2] / ratio, used, end: placed[index * 2 + 1], widths });
    widths = [];
    used = 0;
  });
  return result;
}

const landscape = 3 / 2;
const portrait = 2 / 3;

describe("justifyRows", () => {
  it("fills every row but the last and never exceeds the list width", () => {
    const layout = rows([landscape, landscape, portrait, landscape, portrait, landscape, landscape]);
    for (const row of layout.slice(0, -1)) {
      expect(row.used + row.end).toBeLessThanOrEqual(1120);
      expect(row.used).toBeGreaterThan(1118);
    }
    const last = layout.at(-1)!;
    expect(last.used + last.end).toBeLessThanOrEqual(1120);
  });

  it("gives a portrait about the area of a landscape: portrait rows are taller", () => {
    const landscapes = rows(Array(9).fill(landscape));
    const portraits = rows(Array(8).fill(portrait));
    expect(landscapes.map(row => row.count)).toEqual([3, 3, 3]);
    expect(portraits.map(row => row.count)).toEqual([4, 4]);
    const area = (row: { height: number }, ratio: number) => row.height * row.height * ratio;
    expect(portraits[0].height).toBeGreaterThan(landscapes[0].height * 1.5);
    // Same-height rows would give the portrait 44% of the landscape's area.
    expect(area(portraits[0], portrait) / area(landscapes[0], landscape)).toBeGreaterThan(0.8);
  });

  it("gives a panorama its own full-width row, wherever it falls", () => {
    const layout = rows([landscape, landscape, 3.2, landscape, landscape, landscape]);
    const panorama = layout.find(row => row.widths.length === 1 && row.widths[0] > 1118);
    expect(panorama).toBeDefined();
    expect(panorama!.height).toBeCloseTo(350, 0);
    // Also as the last photo, where other rows stop at their ideal height.
    const last = rows([landscape, landscape, landscape, 4]).at(-1)!;
    expect(last.count).toBe(1);
    expect(last.used).toBeGreaterThan(1118);
  });

  it("never squeezes a photo narrower than half the target into a shared row", () => {
    // A phone: a portrait between landscapes takes the full width instead.
    const layout = rows([landscape, portrait, landscape], 350, 10, 230, 560);
    expect(layout.map(row => row.count)).toEqual([1, 1, 1]);
    expect(layout[1].used).toBeGreaterThan(348);
    for (const row of rows([landscape, portrait, landscape, portrait, landscape, 9 / 16, 1, landscape], 1120)) {
      if (row.count > 1) for (const width of row.widths) expect(width).toBeGreaterThanOrEqual(150);
    }
  });

  it("pairs portraits on a phone and gives each landscape the full width", () => {
    const layout = rows([landscape, portrait, portrait, landscape, portrait, portrait, landscape], 350, 10, 230, 560);
    expect(layout.map(row => row.count)).toEqual([1, 2, 1, 2, 1]);
    expect(layout[1].height).toBeGreaterThan(240);
  });

  it("does not stretch the last row past its photos' ideal height", () => {
    expect(rows([landscape])[0].height).toBeCloseTo(300 / Math.sqrt(landscape), 0);
    expect(rows([portrait])[0].height).toBeCloseTo(300 / Math.sqrt(portrait), 0);
  });

  it("returns nothing for an empty album", () => {
    expect(justifyRows([], 1120, 16, 260, 360)).toEqual([]);
  });
});

describe("viewportRowCeiling", () => {
  it("keeps every row inside 80% of the window, but never below 160px", () => {
    expect(viewportRowCeiling(440, 1000)).toBe(440);
    expect(viewportRowCeiling(560, 600)).toBe(480);
    expect(viewportRowCeiling(560, 150)).toBe(160);
  });
});
