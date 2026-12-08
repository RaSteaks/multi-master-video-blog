// Every track spans the same clock. Reversing an interrupted transition therefore
// retraces the displayed frame, including tracks still in their stagger delay.
const duration = 650;
const smooth = "cubic-bezier(.37,0,.63,1)";
const settle = "cubic-bezier(.22,1,.36,1)";
const selectors = ".profile-hub,.orbit-collection,.home-action-row > a,.home-contributions-slot,.home-diagram,.home-contact-slot,.site-header,.bg-control-floating,.author-menu-floating,.create-menu";

export function placePortfolioAvatar(anchor: HTMLElement, floating: HTMLElement) {
  const r = anchor.getBoundingClientRect();
  Object.assign(floating.style, { left: r.left + "px", top: r.top + "px", width: r.width + "px", height: r.height + "px" });
  // A partially visible avatar still exposes a touch target inside the viewport.
  const hitX = Math.min(Math.max(r.left, 0), innerWidth - Math.min(44, r.width));
  const hitY = Math.min(Math.max(r.top, 0), innerHeight - Math.min(44, r.height));
  floating.style.setProperty("--hit-x", (hitX - r.left) + "px");
  floating.style.setProperty("--hit-y", (hitY - r.top) + "px");
  // The dock shrinks this same box with a transform, so the avatar inside scales with it.
  // --dock-size is a px length (HomePortfolio.module.css); anything else would read as the wrong number.
  const size = getComputedStyle(floating).getPropertyValue("--dock-size").trim();
  const dock = /^\d+(\.\d+)?px$/.test(size) ? parseFloat(size) : 0;
  if (!dock && process.env.NODE_ENV !== "production") console.warn("--dock-size must be a px length, got " + JSON.stringify(size));
  floating.style.setProperty("--dock-scale", String(dock && r.width ? dock / r.width : 1));
  const home = anchor.closest<HTMLElement>(".orbital-home")!;
  const bounds = home.getBoundingClientRect();
  home.style.setProperty("--portfolio-hole", `${r.width / 2}px at ${r.left + r.width / 2 - bounds.left}px ${r.top + r.height / 2 - bounds.top}px`);
  return r;
}

/** `restingFace` is the avatar's opacity inside the glass when a return starts. */
export function portfolioMotion(anchor: HTMLElement, floating: HTMLElement, layer: HTMLElement, enter: boolean, reduced: boolean,
  restingFace = 0) {
  const animations: Animation[] = [];
  const total = reduced ? 100 : duration;
  function track(el: Element, frames: Keyframe[]) {
    const animation = el.animate(frames, { duration: total, fill: "both" });
    animations.push(animation);
  }
  function between(el: Element, a: Keyframe, b: Keyframe, start: number, end: number, ease: string) {
    track(el, [{ ...a, offset: 0 }, { ...a, offset: start / duration, easing: ease },
      { ...b, offset: end / duration }, { ...b, offset: 1 }]);
  }
  const center = placePortfolioAvatar(anchor, floating);
  const nodes = Array.from(document.querySelectorAll<HTMLElement>(selectors))
    .filter(el => !el.parentElement?.closest(selectors))
    .map(el => {
      const rect = el.getBoundingClientRect();
      const dx = center.left + center.width / 2 - rect.left - rect.width / 2;
      const dy = center.top + center.height / 2 - rect.top - rect.height / 2;
      return { el, rect, dx, dy, distance: Math.hypot(dx, dy) };
    });
  const visible = nodes.filter(({ rect }) => rect.width && rect.height && rect.bottom > 0 && rect.top < innerHeight);
  const max = Math.max(1, ...visible.map(n => n.distance));
  for (const n of nodes) {
    const { el, rect, dx, dy } = n;
    const shown = getComputedStyle(el).opacity;
    if (reduced) {
      track(el, [{ opacity: enter ? shown : 0 }, { opacity: enter ? 0 : shown }]);
      continue;
    }
    if (!visible.includes(n)) {
      // Off-screen components hide at once and reappear only when the return lands.
      track(el, enter ? [{ opacity: 0 }, { opacity: 0 }]
        : [{ opacity: 0, offset: 0 }, { opacity: 0, offset: .999 }, { opacity: shown, offset: 1 }]);
      continue;
    }
    if (el.classList.contains("home-contact-slot")) {
      const down = `0px ${innerHeight - rect.top + 8}px`;
      if (enter) between(el, { translate: "0px 0px" }, { translate: down }, 0, 250, "cubic-bezier(.4,0,1,1)");
      else track(el, [{ translate: down, offset: 0 }, { translate: down, offset: 400 / duration, easing: settle },
        { translate: `0px -${innerWidth <= 640 ? 4 : 6}px`, offset: 575 / duration, easing: smooth }, { translate: "0px 0px" }]);
      continue;
    }
    const personal = el.classList.contains("profile-hub");
    const start = enter ? (personal ? 160 : 120 * (1 - n.distance / max)) : (personal ? 0 : 60 + 120 * n.distance / max);
    // Add the viewport delta after any existing layout translation. Scaling
    // around a box's center preserves the original layout box for restoration.
    const original = getComputedStyle(el);
    const baseTransform = original.transform === "none" ? "" : original.transform;
    const scale = Math.min(1, .9 * center.width / Math.hypot(rect.width, rect.height));
    const base = { transform: baseTransform || "none", transformOrigin: "center" };
    const folded = { transform: `translate(${dx}px,${dy}px) ${baseTransform} scale(${scale})`, transformOrigin: "center" };
    between(el, enter ? base : folded, enter ? folded : base, start, start + 420, enter ? smooth : settle);
    between(el, { opacity: enter ? original.opacity : 0 }, { opacity: enter ? 0 : original.opacity },
      enter ? start + 252 : start, enter ? start + 420 : start + 168, "linear");
  }
  between(layer, { opacity: enter ? 0 : 1 }, { opacity: enter ? 1 : 0 }, reduced ? 0 : enter ? 100 : 120, reduced || enter ? 650 : 560, smooth);
  const face = floating.querySelector("[data-face]")!;
  const glass = floating.querySelector("[data-glass]")!;
  between(face, { opacity: enter ? 1 : restingFace }, { opacity: enter ? 0 : 1 }, reduced ? 0 : enter ? 80 : 0, reduced ? 650 : enter ? 520 : 260,
    reduced || enter ? "linear" : settle);
  between(glass, { opacity: enter ? 0 : 1 }, { opacity: enter ? 1 : 0 }, reduced ? 0 : enter ? 200 : 0, reduced || enter ? 650 : 260, "linear");
  return animations;
}
