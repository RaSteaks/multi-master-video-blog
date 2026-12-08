"use client";

import { useCallback, useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import styles from "./DockSelect.module.css";

export type DockSelectOption = {
  value: string;
  label: string;
  disabled?: boolean;
  /** Short reason shown beside a disabled option, e.g. 载入失败. */
  hint?: string;
};

type Props = {
  label: string;
  value: string;
  options: DockSelectOption[];
  onChange: (value: string) => void;
  /** Visual lead-in inside the trigger (a text label or a side badge); hidden from assistive tech. */
  prefix?: ReactNode;
  placeholder?: string;
  disabled?: boolean;
  className?: string;
  /** Which trigger edge the list lines up with; use "end" for controls near the right edge. */
  align?: "start" | "end";
  "data-side"?: string;
  "data-empty"?: boolean;
};

/**
 * A select-only combobox (WAI-ARIA APG pattern): focus stays on the trigger and
 * aria-activedescendant marks the highlighted option. It replaces a native <select>
 * whose option list is a system popup that ignores the page's styles.
 */
export function DockSelect({ label, value, options, onChange, prefix, placeholder = "选择", disabled, className, align = "start", ...data }: Props) {
  const id = useId();
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const typeahead = useRef({ text: "", at: 0 });
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const selectedIndex = options.findIndex(option => option.value === value);
  const selected = options[selectedIndex];

  const enabled = useCallback((index: number) => index >= 0 && index < options.length && !options[index].disabled, [options]);
  const step = useCallback((from: number, delta: 1 | -1) => {
    for (let index = from + delta; index >= 0 && index < options.length; index += delta) if (enabled(index)) return index;
    return from;
  }, [enabled, options.length]);
  const edge = (end: boolean) => step(end ? options.length : -1, end ? -1 : 1);

  const show = (index = selectedIndex) => {
    setActive(enabled(index) ? index : edge(false));
    setOpen(true);
  };
  const close = (refocus = false) => {
    setOpen(false);
    if (refocus) triggerRef.current?.focus();
  };
  const choose = (index: number) => {
    if (!enabled(index)) return;
    close(true);
    if (options[index].value !== value) onChange(options[index].value);
  };

  // Safari never focuses a clicked button, so blur alone can't detect an outside click.
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => document.removeEventListener("pointerdown", onPointerDown, true);
  }, [open]);

  useEffect(() => {
    if (open && active >= 0) listRef.current?.children[active]?.scrollIntoView({ block: "nearest" });
  }, [open, active]);

  useEffect(() => { if (disabled) setOpen(false); }, [disabled]);

  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    const { key } = event;
    const handled = (next: () => void) => {
      event.preventDefault();
      // Keep the lightbox from paging photos or closing while the list owns the keys.
      event.stopPropagation();
      next();
    };
    if (!open) {
      if (key === "ArrowDown" || key === "ArrowUp" || key === "Enter" || key === " ") handled(() => show());
      else if (key === "Home" || key === "End") handled(() => show(edge(key === "End")));
      return;
    }
    if (key === "ArrowDown" || key === "ArrowUp") handled(() => setActive(index => step(index, key === "ArrowDown" ? 1 : -1)));
    else if (key === "Home" || key === "End") handled(() => setActive(edge(key === "End")));
    else if (key === "PageDown" || key === "PageUp") handled(() => setActive(edge(key === "PageDown")));
    else if (key === "Enter" || key === " ") handled(() => choose(active));
    else if (key === "Escape") handled(() => close());
    else if (key === "Tab") setOpen(false);
    else if (key.length === 1 && !event.metaKey && !event.ctrlKey && !event.altKey) {
      handled(() => {
        const now = Date.now();
        const memo = typeahead.current;
        memo.text = (now - memo.at > 600 ? "" : memo.text) + key.toLowerCase();
        memo.at = now;
        const order = options.map((_, index) => (active + 1 + index) % options.length);
        const match = order.find(index => enabled(index) && options[index].label.toLowerCase().startsWith(memo.text));
        if (match !== undefined) setActive(match);
      });
    } else event.stopPropagation();
  };

  return (
    <div ref={rootRef} className={`${styles.root}${className ? ` ${className}` : ""}`} data-open={open || undefined} data-align={align} {...data}>
      <button
        ref={triggerRef}
        type="button"
        role="combobox"
        className={styles.trigger}
        aria-label={label}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={`${id}-list`}
        aria-activedescendant={open && active >= 0 ? `${id}-${active}` : undefined}
        data-value={value}
        disabled={disabled}
        onClick={() => {
          if (open) close();
          else {
            triggerRef.current?.focus();
            show();
          }
        }}
        onKeyDown={onKeyDown}
        // Space already acted on keydown; its keyup would otherwise click the button again.
        onKeyUp={event => { if (event.key === " ") event.preventDefault(); }}
        onBlur={() => setOpen(false)}
      >
        {prefix && <span className={styles.prefix} aria-hidden="true">{prefix}</span>}
        <span className={styles.value} data-placeholder={!selected || undefined}>{selected?.label ?? placeholder}</span>
        <svg className={styles.chevron} aria-hidden="true" viewBox="0 0 12 8" width="10" height="7" fill="none"
          stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
          <path d="M1 1.5l5 5 5-5" />
        </svg>
      </button>
      {open && (
        <ul
          ref={listRef}
          id={`${id}-list`}
          role="listbox"
          aria-label={label}
          className={styles.list}
          // Keep focus (and the keyboard) on the trigger while the pointer picks.
          onMouseDown={event => event.preventDefault()}
        >
          {options.map((option, index) => (
            <li
              key={option.value}
              data-value={option.value}
              id={`${id}-${index}`}
              role="option"
              aria-selected={index === selectedIndex}
              aria-disabled={option.disabled || undefined}
              data-active={index === active || undefined}
              className={styles.option}
              onPointerMove={() => { if (enabled(index) && index !== active) setActive(index); }}
              onClick={() => choose(index)}
            >
              <svg className={styles.check} aria-hidden="true" viewBox="0 0 16 16" width="14" height="14" fill="none"
                stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                <path d="M3.5 8.5l3 3 6-7" />
              </svg>
              <span className={styles.optionLabel}>{option.label}</span>
              {option.disabled && option.hint && <small className={styles.hint}>{option.hint}</small>}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
