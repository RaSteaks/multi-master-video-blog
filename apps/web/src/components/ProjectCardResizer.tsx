"use client";

import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { CARD_COLUMNS, CARD_ROWS } from "../../../../shared/project-card-size.cjs";
import { cardSizeLabel, GRID_COLUMNS, sameSize, snapSpan, steppedSize, type CardSize } from "@/lib/project-card-size";
import styles from "./ProjectLayouts.module.css";

type Axis = "x" | "y" | "xy";
type Drag = {
  axis: Axis; x: number; y: number; scrolled: number; width: number; height: number; column: number; row: number; gap: number;
  start: CardSize; last: CardSize; frame: number; list: HTMLElement; card: HTMLElement;
};

// Holding an arrow key should send one save, not one per step.
const KEYBOARD_SAVE_DELAY_MS = 500;
// Dragging a bottom edge near the window's edge scrolls the page, as reordering does.
const EDGE_SCROLL_ZONE = 72;
const EDGE_SCROLL_SPEED = 14;
const HEADER_HEIGHT = 76;

/**
 * The author's grips on a 自由网格 card: its right edge, bottom edge and corner. A drag
 * follows how far the pointer has moved (plus any page it scrolls near the window's edge)
 * and snaps the card to the nearest grid
 * line on every move, so later cards reflow live and the result is what visitors see.
 * The corner is also a button: arrow keys step one cell, and Escape cancels a drag.
 */
export function ProjectCardResizer({ title, size, onChange, onCommit }: {
  title: string; size: CardSize;
  /** Shows a size on screen without saving it; null returns to the saved size. */
  onChange: (size: CardSize | null) => void;
  /** Keeps and saves a size, after `delay` ms when given. */
  onCommit: (size: CardSize, delay?: number) => void;
}) {
  const drag = useRef<Drag | null>(null);
  const pointer = useRef({ x: 0, y: 0 });
  const [active, setActive] = useState(false);
  const callbacks = useRef({ onChange, onCommit });
  useEffect(() => { callbacks.current = { onChange, onCommit }; });

  function snap(current: Drag) {
    const dx = pointer.current.x - current.x;
    // Pointer travel plus the page this grip scrolled itself. Other scrolling (the wheel, a
    // refresh settling) leaves the size alone instead of growing the card under a still pointer.
    const dy = pointer.current.y - current.y + current.scrolled;
    const next = {
      columns: current.axis === "y" ? current.start.columns : snapSpan(current.width + dx, current.column, current.gap, CARD_COLUMNS),
      rows: current.axis === "x" ? current.start.rows : snapSpan(current.height + dy, current.row, current.gap, CARD_ROWS),
    };
    if (sameSize(next, current.last)) return;
    current.last = next;
    callbacks.current.onChange(next);
  }

  function tick() {
    const current = drag.current;
    if (!current) return;
    if (current.axis !== "x") {
      // Only a pointer carried toward an edge scrolls, and only while the card can still
      // grow or shrink that way: grabbing a grip that already sits near the edge must
      // not run the card to its limit.
      const moved = pointer.current.y - current.y;
      const above = moved < 0 && current.last.rows > CARD_ROWS.min ? HEADER_HEIGHT + EDGE_SCROLL_ZONE - pointer.current.y : 0;
      const below = moved > 0 && current.last.rows < CARD_ROWS.max ? pointer.current.y - (innerHeight - EDGE_SCROLL_ZONE) : 0;
      const reach = Math.max(above, below) / EDGE_SCROLL_ZONE;
      if (reach > 0) {
        const before = scrollY;
        window.scrollBy({ top: Math.sign(below - above) * Math.ceil(Math.min(reach, 1) * EDGE_SCROLL_SPEED), behavior: "instant" });
        current.scrolled += scrollY - before;
      }
    }
    snap(current);
    current.frame = requestAnimationFrame(tick);
  }

  function begin(event: PointerEvent<HTMLElement>, axis: Axis) {
    if (event.button !== 0 || drag.current) return;
    const card = event.currentTarget.closest("li");
    const list = card?.parentElement;
    if (!card || !list) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    const style = getComputedStyle(list);
    const gap = parseFloat(style.columnGap) || 0;
    const column = (list.clientWidth - gap * (GRID_COLUMNS - 1)) / GRID_COLUMNS;
    const box = card.getBoundingClientRect();
    pointer.current = { x: event.clientX, y: event.clientY };
    drag.current = {
      axis, x: event.clientX, y: event.clientY, scrolled: 0, width: box.width, height: box.height,
      column, row: parseFloat(style.gridAutoRows) || column, gap: parseFloat(style.rowGap) || gap,
      start: size, last: size, frame: requestAnimationFrame(tick), list, card,
    };
    // Outside React's attributes: the grid brightens and this card is outlined.
    list.dataset.resizing = "";
    card.dataset.resizingCard = "";
    // Scroll anchoring would keep the growing card's copy in place by scrolling the page,
    // which moves the pointer further down the page and grows the card again.
    document.documentElement.style.setProperty("overflow-anchor", "none");
    setActive(true);
  }

  function finish(keep: boolean) {
    const current = drag.current;
    if (!current) return;
    // The release point counts even when no frame has run since the last move.
    if (keep) snap(current);
    drag.current = null;
    cancelAnimationFrame(current.frame);
    delete current.list.dataset.resizing;
    delete current.card.dataset.resizingCard;
    document.documentElement.style.removeProperty("overflow-anchor");
    setActive(false);
    if (keep && !sameSize(current.last, current.start)) callbacks.current.onCommit(current.last);
    else callbacks.current.onChange(null);
  }

  useEffect(() => {
    if (!active) return;
    const cancel = (event: globalThis.KeyboardEvent) => { if (event.key === "Escape") finish(false); };
    window.addEventListener("keydown", cancel);
    return () => window.removeEventListener("keydown", cancel);
  });
  // A card removed mid-drag (deleted, list reloaded) must not leave the grid lit.
  useEffect(() => () => {
    const current = drag.current;
    if (!current) return;
    cancelAnimationFrame(current.frame);
    delete current.list.dataset.resizing;
    document.documentElement.style.removeProperty("overflow-anchor");
  }, []);

  function step(event: KeyboardEvent<HTMLButtonElement>) {
    const next = steppedSize(size, event.key);
    if (!next || drag.current) return;
    event.preventDefault();
    if (!sameSize(next, size)) onCommit(next, KEYBOARD_SAVE_DELAY_MS);
  }

  const grip = (axis: Axis) => ({
    onPointerDown: (event: PointerEvent<HTMLElement>) => begin(event, axis),
    onPointerMove: (event: PointerEvent<HTMLElement>) => {
      if (!drag.current) return;
      pointer.current = { x: event.clientX, y: event.clientY };
      snap(drag.current);
    },
    onPointerUp: () => finish(true),
    onPointerCancel: () => finish(false),
    onLostPointerCapture: () => finish(false),
  });

  return <>
    <span className={styles.resizeEdge} data-axis="x" aria-hidden="true" {...grip("x")} />
    <span className={styles.resizeEdge} data-axis="y" aria-hidden="true" {...grip("y")} />
    <button type="button" className={styles.resizeCorner} title="拖动边缘调整尺寸"
      aria-label={`调整“${title}”的尺寸，当前 ${cardSizeLabel(size)}，使用方向键调整`}
      onKeyDown={step} onContextMenu={event => event.preventDefault()} {...grip("xy")} />
    <span className={styles.resizeReadout} aria-hidden="true">{cardSizeLabel(size)}</span>
  </>;
}
