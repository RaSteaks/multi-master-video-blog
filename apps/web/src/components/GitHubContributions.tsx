"use client";

import { useMemo, useRef, useState, type CSSProperties, type KeyboardEvent } from "react";
import type { ContributionCalendar } from "@/lib/github-contributions";
import styles from "./GitHubContributions.module.css";

function displayDays(calendar: ContributionCalendar) {
  const dayMs = 86_400_000;
  const start = Date.parse(calendar.through + "T00:00:00Z") - (calendar.counts.length - 1) * dayMs;
  // GitHub's levels are count ranges. Splitting each at its midpoint gives eight shades
  // that never cross GitHub's own level boundaries.
  const ranges = Array.from({ length: 5 }, () => ({ min: Infinity, max: -Infinity }));
  calendar.counts.forEach((count, index) => {
    const range = ranges[calendar.levels[index]];
    range.min = Math.min(range.min, count);
    range.max = Math.max(range.max, count);
  });
  return calendar.counts.map((count, index) => {
    const date = new Date(start + index * dayMs);
    const level = calendar.levels[index], { min, max } = ranges[level];
    const lowerHalf = min < max && count * 2 <= min + max;
    return { date: date.toISOString().slice(0, 10), weekday: date.getUTCDay(), count, shade: level && level * 2 - Number(lowerHalf) };
  });
}

function dayIndex(target: EventTarget | null) {
  return target instanceof HTMLButtonElement && target.dataset.day !== undefined ? Number(target.dataset.day) : null;
}

export function GitHubContributions({ calendar }: { calendar: ContributionCalendar }) {
  const days = useMemo(() => displayDays(calendar), [calendar]);
  const [selection, setSelection] = useState<number | null>(null);
  const [hover, setHover] = useState<number | null>(null);
  // Set on pointerdown, before focus selects the day, so a second tap can clear it.
  const pressedSelected = useRef(false);
  const active = selection ?? days.length - 1;
  const inspected = hover ?? selection;
  const firstWeekday = days[0].weekday;
  const weeks = Math.ceil((firstWeekday + days.length) / 7);

  function selectDay(target: EventTarget | null) {
    const index = dayIndex(target);
    if (index !== null) {
      setHover(null);
      setSelection(index);
    }
  }

  function toggleDay(target: EventTarget | null) {
    if (pressedSelected.current) {
      pressedSelected.current = false;
      setSelection(null);
    } else selectDay(target);
  }

  function navigate(event: KeyboardEvent<HTMLDivElement>) {
    const index = dayIndex(event.target);
    if (index !== null && event.key === "Escape") {
      setSelection(null);
      return;
    }
    if (index === null || event.altKey || event.ctrlKey || event.metaKey) return;
    const steps: Record<string, number> = { ArrowLeft: -7, ArrowRight: 7, ArrowUp: -1, ArrowDown: 1 };
    let next = index;
    if (event.key === "Home") next = 0;
    else if (event.key === "End") next = days.length - 1;
    else if (Object.hasOwn(steps, event.key)) next = Math.max(0, Math.min(days.length - 1, index + steps[event.key]));
    else return;
    event.preventDefault();
    event.currentTarget.querySelector<HTMLButtonElement>(`[data-day="${next}"]`)?.focus();
  }

  return <section className={styles.calendar} aria-labelledby="github-contributions-title"
    style={{ "--weeks": weeks } as CSSProperties}>
    <header className={styles.heading}>
      <h2 id="github-contributions-title">GitHub 贡献</h2>
      <span className={styles.asOf}>截至 <time dateTime={calendar.through}>{calendar.through}</time></span>
      <a href={`https://github.com/${calendar.login}`} target="_blank" rel="noreferrer">
        @{calendar.login} <span aria-hidden="true">↗</span>
      </a>
    </header>
    <div className={styles.chart}>
      <div className={styles.axis} aria-hidden="true"><span>月</span><span>一</span><span>三</span><span>五</span></div>
      <div className={styles.scroll}>
        <div className={styles.sheet}>
          <div className={styles.months} aria-hidden="true">
            {days.map((day, index) => {
              if (!day.date.endsWith("-01")) return null;
              const column = Math.floor((firstWeekday + index) / 7) + 1;
              return <span key={day.date} style={{ gridColumn: column, justifySelf: column === weeks ? "end" : undefined }}>
                {Number(day.date.slice(5, 7))}</span>;
            })}
          </div>
          <div className={styles.days} role="group" aria-label="每日 GitHub 贡献" onKeyDown={navigate}
            onFocus={e => selectDay(e.target)} onClick={e => toggleDay(e.target)}
            onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) setSelection(null); }}
            onPointerDown={e => { pressedSelected.current = selection !== null && dayIndex(e.target) === selection; }}
            onPointerOver={e => { if (e.pointerType !== "touch") setHover(dayIndex(e.target)); }}
            onPointerLeave={() => setHover(null)}>
            {Array.from({ length: firstWeekday }, (_, i) => <span key={i} aria-hidden="true" />)}
            {days.map((day, index) => <button type="button" key={day.date} data-day={index} data-shade={day.shade}
              tabIndex={index === active ? 0 : -1} aria-label={`${day.date} · ${day.count} 次贡献`}
              title={`${day.date} · ${day.count} 次贡献`} />)}
          </div>
        </div>
      </div>
    </div>
    {/* The yearly summary shares the legend's row and gives way to the inspected day. */}
    <footer className={styles.footer}>
      {inspected === null
        ? <p className={styles.summary}><span className={styles.period}>近一年 </span><strong>{calendar.counts.reduce((a, b) => a + b, 0).toLocaleString("zh-CN")}</strong> 次贡献
          <span aria-hidden="true"> · </span>{calendar.counts.filter(count => count > 0).length} 个活跃日</p>
        : <span><time dateTime={days[inspected].date}>{days[inspected].date}</time> · {days[inspected].count} 次贡献</span>}
      <div className={styles.legend} aria-label="贡献量从少到多">
        少{Array.from({ length: 9 }, (_, shade) => <i key={shade} data-shade={shade} aria-hidden="true" />)}多
      </div>
    </footer>
  </section>;
}
