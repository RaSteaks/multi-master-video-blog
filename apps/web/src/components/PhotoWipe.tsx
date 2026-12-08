"use client";

import { useState, type PointerEvent } from "react";
import { assetUrl } from "@/lib/asset-url";
import type { AlbumVersion } from "@/lib/album-versions";
import { AuthenticatedAssetImage } from "./AuthenticatedAssetImage";
import styles from "./AlbumLightbox.module.css";

// A side's label fades once that side has shrunk below this share of the frame.
const LABEL_FADE_AT = 14;

/**
 * Still-frame wipe: A is drawn over B and clipped at the divider. The parent keys this
 * component by the unordered pair, so swapping A and B keeps both loaded originals and
 * the divider position.
 */
export function PhotoWipe({ a, b, token, axis, visitor }: {
  a: AlbumVersion; b: AlbumVersion; token?: string; axis: "x" | "y"; visitor: boolean;
}) {
  const [aspects, setAspects] = useState<Record<string, number>>({});
  const [position, setPosition] = useState(50);
  const [dragging, setDragging] = useState(false);
  const [loaded, setLoaded] = useState<Set<string>>(() => new Set());
  const [failed, setFailed] = useState<Set<string>>(() => new Set());
  const aspect = aspects[a.file] ?? aspects[b.file] ?? 1;
  const ready = loaded.has(a.file) && loaded.has(b.file);
  const failure = [a, b].find(version => failed.has(version.file));
  function move(event: PointerEvent<HTMLDivElement>) {
    const rect = event.currentTarget.getBoundingClientRect();
    const fraction = axis === "x" ? (event.clientX - rect.left) / rect.width : (event.clientY - rect.top) / rect.height;
    setPosition(Math.max(0, Math.min(100, Math.round(fraction * 1000) / 10)));
  }
  const clip = axis === "x" ? `inset(0 ${100 - position}% 0 0)` : `inset(0 0 ${100 - position}% 0)`;
  const sides = [
    { side: "a" as const, version: a, share: position },
    { side: "b" as const, version: b, share: 100 - position },
  ];
  return <div className={styles.wipeViewport}>
    <div className={styles.wipeFrame} data-axis={axis} data-dragging={dragging || undefined}
    data-media-save={visitor ? "surface" : undefined}
    style={{ width: `min(100cqw, calc(100cqh * ${aspect}))`, aspectRatio: aspect }}
    onPointerDown={event => {
      if (!ready || !event.isPrimary || event.button !== 0) return;
      event.currentTarget.setPointerCapture(event.pointerId);
      setDragging(true);
      move(event);
    }}
    onPointerMove={event => { if (event.currentTarget.hasPointerCapture(event.pointerId)) move(event); }}
    onPointerUp={() => setDragging(false)}
    onPointerCancel={() => setDragging(false)}
    onLostPointerCapture={() => setDragging(false)}
    onDoubleClick={() => { if (ready) setPosition(50); }}>
    {[b, a].map(version => <AuthenticatedAssetImage key={version.file} src={assetUrl(version.file)!}
      token={token} alt={version.name} draggable={false}
      style={{ visibility: ready ? "visible" : "hidden", clipPath: version.file === a.file ? clip : undefined }}
      onLoad={event => {
        const image = event.currentTarget;
        if (image.naturalHeight) {
          const ratio = image.naturalWidth / image.naturalHeight;
          setAspects(previous => previous[version.file] === ratio ? previous : { ...previous, [version.file]: ratio });
        }
        setLoaded(previous => new Set(previous).add(version.file));
      }}
      onError={() => setFailed(previous => new Set(previous).add(version.file))} />)}
    {ready && !failure ? <>
      {sides.map(({ side, version, share }) => <span key={side} className={styles.wipeLabel} data-side={side}
        data-hidden={share < LABEL_FADE_AT || undefined} aria-hidden="true">
        <b>{side.toUpperCase()}</b>
        <span>{version.name}</span>
        {version.tags.length ? <small>{version.tags.join(" · ")}</small> : null}
      </span>)}
      <input className={styles.wipeRange} type="range" min="0" max="100" step="any" value={position}
        aria-label="对比分界线" aria-orientation={axis === "x" ? "horizontal" : "vertical"}
        aria-valuetext={`A ${a.name} ${Math.round(position)}% · B ${b.name} ${Math.round(100 - position)}%`}
        onChange={event => setPosition(Number(event.target.value))}
        onKeyDown={event => {
          if (event.key === "Home" || event.key === "End") {
            event.preventDefault();
            setPosition(event.key === "Home" ? 0 : 100);
            return;
          }
          if (!["ArrowLeft","ArrowRight","ArrowUp","ArrowDown"].includes(event.key)) return;
          event.preventDefault();
          const step = event.shiftKey ? 10 : 1;
          const delta = ["ArrowLeft","ArrowUp"].includes(event.key) ? -step : step;
          setPosition(current => Math.min(100, Math.max(0, Math.round(current) + delta)));
        }} />
      <span className={styles.wipeLine} style={axis === "x" ? { left: position + "%" } : { top: position + "%" }} aria-hidden="true">
        <span className={styles.wipeKnob}>
          <svg viewBox="0 0 20 12" width="20" height="12" fill="none" stroke="currentColor" strokeWidth="1.6"
            strokeLinecap="round" strokeLinejoin="round"><path d="M6 2 2 6l4 4M14 2l4 4-4 4" /></svg>
        </span>
      </span>
    </> : <span className={styles.wipeStatus} role="status">
      {failure ? failure.name + " 加载失败，请重新选版或结束对比。" : "正在载入对比原图…"}
    </span>}
    </div>
  </div>;
}
