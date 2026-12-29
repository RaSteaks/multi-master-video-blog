"use client";

import { useEffect, type ReactNode, type RefObject } from "react";
import type { WebsitePreview } from "@/lib/external-projects";
import type { MonitorFrame } from "@/lib/monitor-geometry";
import type { MonitorRenderer } from "@/lib/monitor-renderer";
import { useWebsitePreviews } from "@/lib/use-website-previews";
import scenes from "../../public/home/scenes.json";
import { anchor, ExhibitionScene } from "./ExhibitionScene";
import { useWorkGestures, useWorkSelection, WorkControls } from "./HomeExhibitionClient";
import { IntentLink } from "./IntentLink";
import { ProjectPreview } from "./ProjectPreview";
import styles from "./LabMonitor.module.css";

type Project = WebsitePreview & {
  id: number; group?: string; description?: string; href: string; external: boolean;
};

function ProjectLink({ project, children }: { project: Project; children?: ReactNode }) {
  const props = {
    href: project.href, className: children ? styles.action : styles.open,
    "aria-label": (project.external ? "访问网站 " : "打开项目 ") + project.title,
    "aria-current": !children || undefined,
  };
  return project.external
    ? <a {...props} target="_blank" rel="noreferrer">{children}</a>
    : <IntentLink {...props}>{children}</IntentLink>;
}

// The monitor's test signal stays in place while the iframe is pending and
// when there is no cover. A cross-origin load event cannot certify success.
function TestSignal({ label }: { label?: string }) {
  return <div className={styles.chart} aria-hidden="true">
    <svg viewBox="0 0 160 100" preserveAspectRatio="none" fill="none">
      {["#ced1cd", "#d1b452", "#49b3b8", "#5da87a", "#ae6686", "#c15c48", "#44568b"].map((color, i) =>
        <rect key={color} x={i * 160/7} width="23" height={label ? 65 : 85} fill={color} />)}
      {["#14191e", "#2b3035", "#464a4d", "#66676a", "#858689", "#a4a6a7", "#c8c9c9", "#e1e2e2"].map((color, i) =>
        <rect key={color} x={i * 20} y={label ? 65 : 85} width="20" height={label ? 10 : 15} fill={color} />)}
      <path d="M8 9V6H13 M147 6H152V9 M8 91V94H13 M147 94H152V91" stroke="#fff" strokeWidth=".42" />
    </svg>
    {label && <span>{label}</span>}
  </div>;
}

function useMonitor(stage: RefObject<HTMLDivElement | null>) {
  const [live, observeBudget] = useWebsitePreviews<boolean>();
  useEffect(() => {
    const node = stage.current!;
    const section = node.closest("section")!;
    const canvas = node.querySelector("canvas")!;
    const reduced = matchMedia("(prefers-reduced-motion: reduce)");
    const events = new AbortController();
    const options = { signal: events.signal };
    let near = false, visible = true, requested = false;
    let frame: MonitorFrame | undefined, view: MonitorFrame | undefined;
    let renderer: MonitorRenderer | null = null;
    const budget = observeBudget(() => near && visible ? [true] : []);
    const plate = () => node.querySelector<HTMLImageElement>('[data-state="signal"] picture:last-child img');

    function paint() {
      const image = plate();
      // At rest the decoded foreground is already pixel-aligned with the DOM.
      // Hand off to the projected case only during the trip through the screen.
      if (!frame || !renderer || node.dataset.live !== "true" ||
          reduced.matches || !image?.complete || !image.naturalWidth) {
        delete node.dataset.moving;
        return;
      }
      renderer.draw(frame, image);
      node.dataset.moving = "";
    }
    // Upload the plate and run the shader once, ahead of the trip.
    function prime() {
      const image = plate();
      if (near && view && image?.dataset.decoded === "" && !reduced.matches) void renderer?.prime(view, image);
    }
    function ready(value: boolean) {
      node.dataset.live = String(value);
      paint();
    }
    async function load() {
      if (!near || reduced.matches || requested) return;
      requested = true;
      try {
        const { mountMonitor } = await import("@/lib/monitor-renderer");
        if (events.signal.aborted) return;
        renderer = await mountMonitor(canvas, events.signal, ready);
        if (events.signal.aborted) return;
        ready(Boolean(renderer));
        prime();
      } catch (error) {
        if (events.signal.aborted) return;
        console.warn("监看器使用静帧", error);
        ready(false);
      }
    }
    // Loading or unloading a site in the middle of a cut drops frames. Do either
    // when the page comes to rest (see ExhibitionMotion). Until then a site that
    // has faded out stays, and one still to come is stood in for by the signal.
    let resting = false;
    function settle() {
      budget.apply();
      void load();
      prime();
    }
    const observer = new IntersectionObserver(([entry]) => {
      near = entry.isIntersecting;
      if (resting) settle();
    }, { rootMargin: innerHeight + "px 0px" });
    observer.observe(section);
    window.addEventListener("scroll", () => { resting = false; }, { ...options, passive: true });
    section.addEventListener("rest", event => {
      view = (event as CustomEvent<MonitorFrame>).detail;
      resting = true;
      settle();
    }, options);
    section.addEventListener("monitor", event => {
      const state = (event as CustomEvent<{ frame?: MonitorFrame; visible: boolean }>).detail;
      frame = state.frame;
      visible = state.visible;
      paint();
    }, options);
    node.addEventListener("load", paint, { ...options, capture: true });
    reduced.addEventListener("change", () => { void load(); paint(); }, options);
    return () => {
      events.abort();
      observer.disconnect();
      budget.disconnect();
    };
  }, [stage, observeBudget]);
  return live.length > 0;
}

export function LabMonitor({ projects, pending = false }: { projects: Project[]; pending?: boolean }) {
  const { stage, index, select, move } = useWorkSelection(projects);
  const gestures = useWorkGestures(projects.length, move);
  const active = useMonitor(stage);
  const project = projects[index];
  const url = project && new URL(project.url);
  const host = url?.host.replace(/^www\./, "");
  // Show the destination, not an alternate preview endpoint or a query string.
  const path = url?.pathname.replace(/\/$/, "");
  return <div ref={stage} className={styles.bench} data-bench="" data-index={index} data-count={projects.length}
    onDragStart={event => event.preventDefault()} {...gestures}>
    <ExhibitionScene room="lab">
      <div className={styles.glass} data-glass="" style={anchor(scenes.lab.anchors.screen)}>
        {project ? <div key={project.id} className={styles.picture} data-picture="">
          <ProjectPreview project={project} active={active} responsive fallback={<TestSignal label={host} />} />
          <ProjectLink project={project} />
        </div> : <TestSignal />}
      </div>
    </ExhibitionScene>
    <canvas aria-hidden="true" />
    <div className={styles.details} data-controls="" aria-busy={pending}>
      {project ? <>
        <div className={styles.copy} aria-live="polite" aria-atomic="true">
          {project.group && <p className={styles.group}>{project.group}</p>}
          <h3 title={project.title}>{project.title}</h3>
          <p className={styles.address} title={host + path}>{host}<wbr />{path}</p>
          {project.description && <p className={styles.description}>{project.description}</p>}
        </div>
        <div className={styles.actions}>
          <ProjectLink project={project}>
            {project.external ? "访问网站 " : "打开项目 "}<span aria-hidden="true">{project.external ? "↗" : "→"}</span>
          </ProjectLink>
          <WorkControls count={projects.length} index={index} unit="个项目" move={move} />
        </div>
        {projects.length > 1 && <div className={styles.choices}>
          {projects.map((item, i) => i !== index && <button key={item.id} type="button" data-selected="false"
            aria-label={"切换到 " + item.title} onClick={() => select(i)}>
            <span aria-hidden="true">{String(i+1).padStart(2, "0")}</span>
            <span>{item.title}</span>
          </button>)}
        </div>}
      </> : <>
        {!pending && <h3>暂无展示项目</h3>}
        <IntentLink href="/project" className={styles.action}>进入实验室 <span aria-hidden="true">→</span></IntentLink>
      </>}
    </div>
  </div>;
}
