"use client";

import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import scenes from "../../public/home/scenes.json";
import styles from "./HomeExhibition.module.css";

type Variants = typeof scenes.gallery.files.closed;
type Scene = {
  states: string[];
  files: Record<string, Variants>;
  layers: { back: Record<string, string>; bench?: Record<string, string>; projector?: Record<string, string>;
    chair?: Record<string, string>; monitor?: Record<string, string>; beam?: string };
  masks: { bounce?: string };
};

export function anchor([x, y, w, h]: number[]): CSSProperties {
  return { left: x * 100 + "%", top: y * 100 + "%", width: w * 100 + "%", height: h * 100 + "%" };
}

function Plate({ files, className }: { files: Variants; className?: string }) {
  const srcSet = (format: "avif" | "webp") => Object.entries(files)
    .map(([width, pair]) => pair[format].path + " " + width + "w").join(", ");
  // A phone uses the 1280 plate even at 3x. Wider displays select by the
  // rendered width of the 16:9 cover, including its cropped sides.
  const sizes = "(min-aspect-ratio: 16/9) 100vw, 178svh";
  return <picture className={className}>
    <source media="(max-width: 799px)" type="image/avif" srcSet={files[1280].avif.path} />
    <source media="(max-width: 799px)" type="image/webp" srcSet={files[1280].webp.path} />
    <source type="image/avif" srcSet={srcSet("avif")} sizes={sizes} />
    <source type="image/webp" srcSet={srcSet("webp")} sizes={sizes} />
    {/* WebKit can fetch the fallback from a detached React img before it
        sees the surrounding sources. Defer discovery until insertion. */}
    <img alt="" loading="lazy" decoding="async" src={files[1280].webp.path} />
  </picture>;
}

// One coordinate plane for the Blender plates, projected anchors and WebGL.
// The cover is repeated inside the opaque exposures, underneath the light shaft.
// There is only one interactive link, on the plane above them.
export function ExhibitionScene({ room, children, cover, tone }: {
  room: keyof typeof scenes; children?: ReactNode; cover?: ReactNode; tone?: string;
}) {
  const scene: Scene = scenes[room];
  const plane = useRef<HTMLDivElement>(null);
  const [mode, setMode] = useState<"near" | "still" | null>(null);
  const foreground = scene.layers.bench ?? scene.layers.projector ?? scene.layers.chair ?? scene.layers.monitor;

  useEffect(() => {
    const node = plane.current!;
    const reduced = matchMedia("(prefers-reduced-motion: reduce)");
    const load = () => setMode(reduced.matches ? "still" : "near");
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting) return;
      observer.disconnect();
      load();
      reduced.addEventListener("change", load);
    }, { rootMargin: innerHeight + "px 0px" });
    observer.observe(node.closest("section")!);
    return () => { observer.disconnect(); reduced.removeEventListener("change", load); };
  }, []);

  // Only release a complete exposure. A responsive source change can
  // interrupt decode(), in which case the replacement fires its own load.
  function decode(image: HTMLImageElement, layer: HTMLDivElement) {
    const src = image.currentSrc;
    void image.decode().then(() => {
      if (image.currentSrc !== src) return;
      image.dataset.decoded = "";
      if (!layer.querySelector("picture img:not([data-decoded])")) layer.dataset.ready = "";
    }, () => {
      if (image.currentSrc === src && image.isConnected) console.warn("场景图解码失败", src);
    });
  }

  const lit = scene.states.at(-1)!;
  const camera = scenes[room].camera;
  const horizon = "horizon" in camera ? camera.horizon : .5;
  // WebKit expands inline transform-origin into three longhands when
  // the style attribute changes before a streamed room hydrates.
  return <div className={styles.scene} ref={plane} data-scene={room}
    style={{ "--horizon": horizon * 100 + "%" } as CSSProperties}>
    <noscript>
      <Plate files={scene.files[scene.layers.back[lit]]} />
      {cover}
      {foreground && <Plate files={scene.files[foreground[lit]]} />}
    </noscript>
    {mode && scene.states.map((state, i) => {
      if (mode === "still" && i < scene.states.length - 1) return null;
      return <div key={state} data-state={state} aria-hidden="true" className={styles.exposure}
        onLoad={event => {
          const image = event.target;
          if (image instanceof HTMLImageElement && image.parentElement?.tagName === "PICTURE") decode(image, event.currentTarget);
        }}
        style={{ "--light": i && mode === "near" ? `var(--${state}, 1)` : 1 } as CSSProperties}>
        <Plate files={scene.files[scene.layers.back[state]]} />
        {cover}
        {scene.layers.beam && i > 0 && <Plate className={styles.shaft} files={scene.files[scene.layers.beam]} />}
        {foreground && <Plate className={styles.foreground} files={scene.files[foreground[state]]} />}
      </div>;
    })}
    {mode && scene.masks.bounce && <div aria-hidden="true" data-bounce="" className={styles.bounce} style={{ backgroundColor: tone }}
      onLoad={event => {
        const image = event.target;
        const layer = event.currentTarget;
        if (image instanceof HTMLImageElement) {
          void image.decode().then(() => layer.style.setProperty("--mask", `url("${image.currentSrc}")`),
            () => layer.style.removeProperty("--mask"));
        }
      }}>
      <Plate files={scene.files[scene.masks.bounce]} />
    </div>}
    {children}
  </div>;
}
