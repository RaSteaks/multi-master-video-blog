import { CARD_COLUMNS, CARD_ROWS, type CardSpanRange } from "../../../../shared/project-card-size.cjs";

/** A laboratory card's size in 自由网格: whole cells of the 12-column grid. */
export type CardSize = { columns: number; rows: number };

export const GRID_COLUMNS = 12;

export function cardSize(project: { card_columns: number | null; card_rows: number | null }): CardSize {
  return { columns: project.card_columns ?? CARD_COLUMNS.initial, rows: project.card_rows ?? CARD_ROWS.initial };
}

export function sameSize(a: CardSize, b: CardSize) {
  return a.columns === b.columns && a.rows === b.rows;
}

/**
 * The span whose far edge lies on the grid line nearest to `length` px from the near edge.
 * A span of n cells measures n cells plus the n - 1 gaps between them.
 */
export function snapSpan(length: number, cell: number, gap: number, range: CardSpanRange) {
  const span = Math.round((length + gap) / (cell + gap));
  return Math.min(range.max, Math.max(range.min, span));
}

/** Arrow keys step one cell: ←/→ the width, ↑/↓ the height. Null for other keys. */
export function steppedSize(size: CardSize, key: string): CardSize | null {
  const step = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[key];
  if (!step) return null;
  return {
    columns: Math.min(CARD_COLUMNS.max, Math.max(CARD_COLUMNS.min, size.columns + step[0])),
    rows: Math.min(CARD_ROWS.max, Math.max(CARD_ROWS.min, size.rows + step[1])),
  };
}

/** "6 栏 × 5 行", shown on the card while it is being resized. */
export function cardSizeLabel(size: CardSize) {
  return `${size.columns} 栏 × ${size.rows} 行`;
}

/** What a screen reader hears after a change. */
export function spokenCardSize(title: string, size: CardSize) {
  return `“${title}”宽 ${size.columns} 栏（共 ${GRID_COLUMNS} 栏），高 ${size.rows} 行`;
}
