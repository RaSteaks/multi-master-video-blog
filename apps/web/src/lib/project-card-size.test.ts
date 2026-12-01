import { describe, expect, it } from "vitest";
import { CARD_COLUMNS, CARD_ROWS } from "../../../../shared/project-card-size.cjs";
import { cardSize, snapSpan, spokenCardSize, steppedSize } from "./project-card-size";

// A 1120px list: 12 columns of 71.33px with 24px gaps.
const cell = (1120 - 11 * 24) / 12;
const gap = 24;
const length = (span: number) => span * cell + (span - 1) * gap;

describe("snapSpan", () => {
  it("lands on the grid line nearest the dragged edge", () => {
    expect(snapSpan(length(6), cell, gap, CARD_COLUMNS)).toBe(6);
    // Just short of halfway to the next line stays; just past it moves.
    expect(snapSpan(length(6) + (cell + gap) * 0.49, cell, gap, CARD_COLUMNS)).toBe(6);
    expect(snapSpan(length(6) + (cell + gap) * 0.51, cell, gap, CARD_COLUMNS)).toBe(7);
    expect(snapSpan(length(9) - 10, cell, gap, CARD_COLUMNS)).toBe(9);
  });

  it("keeps a card inside the grid's limits", () => {
    expect(snapSpan(0, cell, gap, CARD_COLUMNS)).toBe(CARD_COLUMNS.min);
    expect(snapSpan(5000, cell, gap, CARD_COLUMNS)).toBe(12);
    expect(snapSpan(-200, cell, gap, CARD_ROWS)).toBe(CARD_ROWS.min);
    expect(snapSpan(5000, cell, gap, CARD_ROWS)).toBe(CARD_ROWS.max);
  });
});

describe("card sizes", () => {
  it("starts at half the width and five rows, the old two-column card", () => {
    expect(cardSize({ card_columns: null, card_rows: null })).toEqual({ columns: 6, rows: 5 });
    expect(cardSize({ card_columns: 4, card_rows: 8 })).toEqual({ columns: 4, rows: 8 });
  });

  it("steps one cell per arrow key and stops at the limits", () => {
    expect(steppedSize({ columns: 6, rows: 5 }, "ArrowRight")).toEqual({ columns: 7, rows: 5 });
    expect(steppedSize({ columns: 6, rows: 5 }, "ArrowDown")).toEqual({ columns: 6, rows: 6 });
    expect(steppedSize({ columns: 3, rows: 4 }, "ArrowLeft")).toEqual({ columns: 3, rows: 4 });
    expect(steppedSize({ columns: 12, rows: 10 }, "ArrowUp")).toEqual({ columns: 12, rows: 9 });
    expect(steppedSize({ columns: 6, rows: 5 }, "Enter")).toBeNull();
  });

  it("names the size for screen readers", () => {
    expect(spokenCardSize("光谱观察器", { columns: 8, rows: 6 })).toBe("“光谱观察器”宽 8 栏（共 12 栏），高 6 行");
  });
});
