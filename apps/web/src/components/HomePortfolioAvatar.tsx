"use client";

import { useEffect, useId, useRef, type ReactNode } from "react";
import { portfolioMotion } from "@/lib/portfolio-motion";
import { PortfolioPlayback, readPortfolioFeed, type PlaybackCaption, type ViewingHistory } from "@/lib/portfolio-playback";
import styles from "./HomePortfolio.module.css";

type Mode = "" | "entering" | "showing" | "returning";
type EntrySource = "avatar" | "navigation";

// Mobile toolbars change only the height, by less than this.
const TOOLBAR_PX = 120;
// Wheel events have no gesture-end signal. A quiet interval separates a new scroll from its inertia.
const WHEEL_IDLE_MS = 140;
// After the entry the glass glides to a corner, keeping the avatar faintly visible,
// so it never covers the work's subject; a return glides it back first.
// A longer way takes a little longer, so the glide keeps about the same pace on a phone and a wide screen.
const GLIDE_MS = 240;
const GLIDE_MS_PER_PX = .2;
const GLIDE_MAX_MS = 400;
// The speed along the way follows this cubic Bézier: the glass starts from rest, picks up
// pace gently and lands softly, slowing over the last stretch.
const GLIDE_EASE = "cubic-bezier(.45,0,.2,1)";
const DOCKED_FACE = .6;
// How far the way bows from the straight line toward the corner below the higher end (0 straight, 1 a full quarter turn).
const GLIDE_BEND = .65;
const GLIDE_STEPS = 24;

/** Transform keyframes that carry the glass along a gentle arc from one drawn box to
 * another: sideways first, then settling down into the lower end, as if it were dropped.
 * `home` is the untransformed box the transforms apply to, with its origin at the top left. */
function arc(from: DOMRect, to: DOMRect, home: DOMRect): Keyframe[] {
  const center = (r: DOMRect) => [r.left + r.width / 2, r.top + r.height / 2];
  const [a, b] = [center(from), center(to)];
  const high = a[1] <= b[1] ? a : b, low = high === a ? b : a;
  // The bend point sits level with the higher end, above the lower one.
  const corner = [low[0], high[1]];
  const mid = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
  const c = [mid[0] + (corner[0] - mid[0]) * GLIDE_BEND, mid[1] + (corner[1] - mid[1]) * GLIDE_BEND];
  const point = (t: number) => {
    const u = 1 - t;
    return [u * u * a[0] + 2 * u * t * c[0] + t * t * b[0], u * u * a[1] + 2 * u * t * c[1] + t * t * b[1]];
  };
  // Keyframes sit at equal distances along the arc, not at equal steps of the curve's
  // parameter, so the effect's easing alone sets the speed along the way.
  const lengths = [0];
  let previous = a;
  for (let i = 1; i <= 128; i++) {
    const p = point(i / 128);
    lengths.push(lengths[i - 1] + Math.hypot(p[0] - previous[0], p[1] - previous[1]));
    previous = p;
  }
  const total = lengths[128];
  const at = (share: number) => {
    if (!total) return share;
    const want = share * total;
    let i = 1;
    while (i < 128 && lengths[i] < want) i++;
    const span = lengths[i] - lengths[i - 1];
    return (i - 1 + (span ? (want - lengths[i - 1]) / span : 0)) / 128;
  };
  const frames: Keyframe[] = [];
  for (let i = 0; i <= GLIDE_STEPS; i++) {
    const share = i / GLIDE_STEPS;
    const [x, y] = point(at(share));
    const size = from.width + (to.width - from.width) * share;
    frames.push({
      transformOrigin: "0 0",
      transform: `translate(${x - size / 2 - home.left}px,${y - size / 2 - home.top}px) scale(${size / home.width})`,
    });
  }
  return frames;
}

export function HomePortfolioAvatar({ children }: { children: ReactNode }) {
  const trigger = useRef<HTMLButtonElement>(null);
  const modal = useRef<HTMLDialogElement>(null);
  const control = useRef<HTMLButtonElement>(null);
  const status = useRef<HTMLSpanElement>(null);
  const progress = useRef<HTMLSpanElement>(null);
  const label = useRef<HTMLDivElement>(null);
  const captionId = useId();
  useEffect(() => {
    const anchor = trigger.current!, dialog = modal.current!, floating = control.current!;
    const notice = status.current!, live = progress.current!, captionBox = label.current!;
    const face = floating.querySelector<HTMLElement>("[data-face]")!;
    const caption: PlaybackCaption = {
      progress: dialog.querySelector<HTMLElement>("[data-countdown]")!,
      show(frame) {
        captionBox.querySelector("[data-title]")!.textContent = frame.caption;
        captionBox.querySelector("[data-album]")!.textContent = frame.albumTitle ?? "";
        captionBox.toggleAttribute("data-untitled", !frame.caption && !frame.albumTitle);
        delete captionBox.dataset.changing;
      },
      // The words fade during a dissolve and return with the next work.
      changing() { captionBox.dataset.changing = ""; },
    };
    const root = document.documentElement;
    const reduced = matchMedia("(prefers-reduced-motion: reduce)");
    const layer = document.createElement("div");
    layer.className = styles.artwork;
    layer.setAttribute("aria-hidden", "true");
    const history: ViewingHistory = { seen: new Set() };
    // homeScroll is where the return lands; settled is the offset the glass avatar was placed for.
    let homeScroll = [0, 0], settled = [0, 0];
    let viewport = [innerWidth, innerHeight];
    let session: PortfolioPlayback | undefined;
    let pending: Promise<boolean> | undefined;
    let abort: AbortController | undefined;
    let available = false;
    let intents = 0;
    let waiting: EntrySource | null = null;
    let target = false, moving = false, active = false, escaping = false;
    let tracks: Animation[] = [];
    let glides: Animation[] = [];
    let reposition: Animation | undefined;
    let hover = 0, slow = 0, timeout = 0, hint = 0, frame = 0;
    const events = new AbortController();
    const options = { signal: events.signal };

    function setMode(mode: Mode) {
      if (mode) root.dataset.portfolio = mode;
      else delete root.dataset.portfolio;
      document.dispatchEvent(new Event("portfolio-mode"));
    }
    function setAvailable(hasWorks: boolean) {
      available = hasWorks;
      if (hasWorks) anchor.setAttribute("aria-keyshortcuts", "ArrowDown");
      else anchor.removeAttribute("aria-keyshortcuts");
    }
    function say(message: string) {
      clearTimeout(hint);
      notice.textContent = message;
      if (message) hint = window.setTimeout(() => { notice.textContent = ""; }, 4000);
    }
    function clearWait() {
      waiting = null;
      intents++;
      clearTimeout(slow); clearTimeout(timeout); clearTimeout(hover);
      anchor.removeAttribute("aria-busy");
      live.textContent = "";
    }
    function discard() {
      clearWait();
      abort?.abort();
      abort = undefined;
      pending = undefined;
      session?.dispose();
      session = undefined;
    }
    function prepare() {
      if (!pending) {
        abort?.abort(); // An explicit preparation supersedes the initial availability check.
        const request = new AbortController();
        abort = request;
        const attempt = (async () => {
          const feed = await readPortfolioFeed(request.signal);
          if (request.signal.aborted || !feed.frames.length) return false;
          const playback = new PortfolioPlayback(feed, layer, history, () => {
            setAvailable(false);
            leave();
          }, caption);
          session = playback;
          const ready = await playback.first();
          if (!ready && !request.signal.aborted) throw new Error("作品暂时无法加载");
          return ready;
        })();
        pending = attempt;
        // A warm-up that failed or found nothing must not answer a later click:
        // the next attempt reads the selection again.
        function prepared(ready: boolean) {
          if (pending !== attempt) return;
          setAvailable(ready);
          if (ready) return;
          pending = undefined;
          session?.dispose();
          session = undefined;
        }
        attempt.then(prepared, () => prepared(false));
      }
      return pending;
    }
    function clearTracks() {
      for (const animation of tracks) { animation.onfinish = null; animation.cancel(); }
      tracks = [];
    }
    function cancelGlide() {
      for (const animation of glides) { animation.onfinish = null; animation.cancel(); }
      glides = [];
      delete dialog.dataset.glide;
    }
    /** Glide the glass from where it is drawn to the corner dock or back onto the avatar. */
    function glide(dock: boolean) {
      reposition?.cancel();
      reposition = undefined;
      const from = floating.getBoundingClientRect();
      const faceFrom = getComputedStyle(face);
      const faceStart = { opacity: faceFrom.opacity, boxShadow: faceFrom.boxShadow };
      cancelGlide();
      // The dock is laid out by CSS; read where it lands, then draw the way there.
      dialog.dataset.docked = "";
      const docked = floating.getBoundingClientRect();
      delete dialog.dataset.docked;
      // The glide transforms the undocked box, so the avatar, its ring and its letters
      // shrink together without a relayout; only the avatar's fading shadow is repainted.
      const home = floating.getBoundingClientRect();
      const to = dock ? docked : home;
      const faceEnd = { opacity: String(DOCKED_FACE), boxShadow: dock ? "none" : getComputedStyle(face).boxShadow };
      dialog.dataset.glide = dock ? "dock" : "undock";
      const travel = Math.hypot(to.left - from.left, to.bottom - from.bottom);
      const timing = { duration: reduced.matches ? 0 : Math.min(GLIDE_MAX_MS, GLIDE_MS + travel * GLIDE_MS_PER_PX), easing: GLIDE_EASE, fill: "both" as const };
      glides = [floating.animate(arc(from, to, home), timing), face.animate([faceStart, faceEnd], timing)];
      glides[0].onfinish = land;
    }
    /** A glide ends docked when the visitor still wants the works, otherwise the return begins. */
    function land() {
      // A glide turned around before the dock ends with the avatar as faint as it was
      // when the glide began; the return starts from what is drawn, not from the dock.
      const resting = Number(getComputedStyle(face).opacity);
      cancelGlide();
      if (!target) { transition(false, resting); return; }
      dialog.dataset.docked = "";
      setMode("showing");
      session?.play();
    }
    // Browsers disagree on whether a scripted focus shows the keyboard ring
    // (Safari shows it after a click, Firefox hides it after Enter); follow the last input instead.
    function setInput(kind: "pointer" | "keyboard") {
      dialog.dataset.input = kind;
      anchor.dataset.input = kind;
    }
    function restore(focus: boolean) {
      cancelAnimationFrame(frame);
      reposition?.cancel();
      reposition = undefined;
      clearTracks();
      cancelGlide();
      delete dialog.dataset.docked;
      clearWait();
      const wasActive = active;
      active = moving = target = false;
      // Keep the work prepared during this viewing for the next one.
      if (session?.rewind()) pending = Promise.resolve(true);
      else discard();
      setMode("");
      anchor.closest<HTMLElement>(".orbital-home")?.style.removeProperty("--portfolio-hole");
      if (dialog.open) dialog.close();
      if (wasActive) window.scrollTo({ left: homeScroll[0], top: homeScroll[1], behavior: "instant" });
      layer.remove();
      anchor.setAttribute("aria-expanded", "false");
      if (focus && anchor.isConnected) anchor.focus({ preventScroll: true });
    }
    function finish() {
      moving = false;
      if (!target) { restore(true); return; }
      setMode("showing");
      session?.play();
      glide(true);
    }
    /** `resting` is how visible the avatar inside the glass is when a return starts. */
    function transition(enter: boolean, resting = DOCKED_FACE) {
      clearTracks();
      target = enter;
      moving = true;
      setMode(enter ? "entering" : "returning");
      tracks = portfolioMotion(anchor, floating, layer, enter, reduced.matches, resting);
      tracks[tracks.length - 1].onfinish = finish;
    }
    function leave() {
      if (!dialog.open || moving || !target) return;
      session?.pause();
      // A rotation can leave the page unable to reach its earlier offset. Settle
      // the offset now so the return is drawn where it lands, without a final jump.
      if (scrollX !== homeScroll[0] || scrollY !== homeScroll[1]) follow();
      homeScroll = [scrollX, scrollY];
      // Glide back onto the avatar first; the home page unfolds from there.
      target = false;
      setMode("returning");
      glide(false);
    }
    function enter() {
      homeScroll = [scrollX, scrollY];
      viewport = [innerWidth, innerHeight];
      active = true;
      document.body.append(layer);
      anchor.setAttribute("aria-expanded", "true");
      // Native modality excludes background controls from both tab order and the accessibility tree.
      dialog.showModal();
      floating.focus({ preventScroll: true });
      transition(true);
      settled = [scrollX, scrollY];
    }
    async function toggle(source: EntrySource = "avatar") {
      if (waiting) { discard(); say(""); return; }
      if (glides.length) {
        // Turn around from the drawn position, like the entry and return do.
        target = !target;
        setMode(target ? "showing" : "returning");
        if (target) session?.play(); else session?.pause();
        glides.forEach(animation => animation.reverse());
        return;
      }
      if (moving) {
        target = !target;
        setMode(target ? "entering" : "returning");
        tracks.forEach(animation => animation.reverse());
        return;
      }
      if (dialog.open) { leave(); return; }
      const intent = ++intents;
      waiting = source;
      say("");
      slow = window.setTimeout(() => {
        anchor.setAttribute("aria-busy", "true");
        live.textContent = "正在加载作品…";
      }, 300);
      // Release the user's intent after a long wait. A fresh request can reuse
      // the load if it finishes in the background.
      timeout = window.setTimeout(() => { clearWait(); say("网络较慢，作品仍在加载"); }, 10000);
      let ready = false, failed = false;
      try {
        ready = await prepare();
        if (ready && session) ready = await session.ready();
      } catch { failed = true; }
      if (intent !== intents) return;
      clearWait();
      setAvailable(ready && !failed);
      if (failed || !ready) {
        discard();
        say(failed ? "作品暂时无法加载，请重试" : "暂无可展示的作品");
        return;
      }
      enter();
    }
    /** Measure the unfolded home page in the current viewport, fold it again and
     * keep the glass avatar on the avatar. Returns the glass's previous box. */
    function relayout() {
      const previous = floating.getBoundingClientRect();
      for (let attempt = 0; attempt < 2; attempt++) {
        reposition?.cancel();
        clearTracks();
        if (scrollX !== homeScroll[0] || scrollY !== homeScroll[1]) {
          window.scrollTo({ left: homeScroll[0], top: homeScroll[1], behavior: "instant" });
        }
        const r = anchor.getBoundingClientRect();
        if (r.top < 0 || r.bottom > innerHeight) {
          const top = Math.max(12, Math.min(r.top, innerHeight - r.height - 12));
          window.scrollBy({ top: r.top - top, behavior: "instant" });
          // The return lands where the avatar is visible, so it ends without a jump.
          homeScroll = [scrollX, scrollY];
        }
        const measured = [scrollX, scrollY];
        tracks = portfolioMotion(anchor, floating, layer, true, reduced.matches);
        for (const a of tracks) a.finish();
        settled = measured;
        // WebKit can reset the locked offset while it lays out a resized page; place again.
        if (scrollX === measured[0] && scrollY === measured[1]) break;
      }
      return previous;
    }
    function follow() {
      if (!dialog.open || moving || !target) return;
      if (glides.length) land();
      const previous = relayout();
      const next = floating.getBoundingClientRect();
      if (reduced.matches || (previous.left === next.left && previous.top === next.top)) return;
      reposition = floating.animate([
        { translate: `${previous.left - next.left}px ${previous.top - next.top}px` }, { translate: "0px 0px" },
      ], { duration: 260, easing: "cubic-bezier(.22,1,.36,1)" });
    }
    function resize() {
      const size = [innerWidth, innerHeight];
      const toolbar = size[0] === viewport[0] && Math.abs(size[1] - viewport[1]) < TOOLBAR_PX;
      viewport = size;
      if (!dialog.open) return;
      if (glides.length) land();
      if (moving) {
        // A mobile toolbar settling mid-transition keeps the running motion.
        if (toolbar) return;
        if (!target) { restore(true); return; }
        relayout();
        moving = false;
        finish();
        return;
      }
      follow();
    }
    function settle() {
      if (!dialog.open) return;
      if (glides.length) land();
      if (moving) {
        for (const a of tracks) a.finish();
      } else if (reduced.matches) session?.complete();
      else session?.play();
    }
    function warm() { if (!dialog.open) void prepare(); }

    function canNavigate(event: KeyboardEvent | WheelEvent) {
      if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return false;
      const element = event.target;
      if (!(element instanceof Element)) return true;
      // The appearance panel is a scrollable ARIA dialog. Sliders (including
      // the pinned diagram outside the panel) need their native arrow keys.
      if ((element instanceof HTMLElement && element.isContentEditable) ||
        element.closest('input, textarea, select, [role="slider"], [role="textbox"]')) return false;
      const owner = element.closest('dialog[open], [role="dialog"]');
      return !owner || owner === dialog;
    }
    function navigate(showWorks: boolean) {
      // A pending load already targets the works. Another downward input must not cancel it
      // or reverse an entry animation, as a second click on the avatar would.
      if (showWorks !== (Boolean(waiting) || target)) void toggle("navigation");
    }
    let lastWheel = -Infinity;
    let ownsWheelGesture = false;
    document.addEventListener("wheel", event => {
      if ((!event.deltaX && !event.deltaY) || !canNavigate(event)) return;
      const continuing = event.timeStamp - lastWheel < WHEEL_IDLE_MS;
      lastWheel = event.timeStamp;
      if (!continuing) {
        // Keep the initial axis so a small vertical tail on a horizontal pan stays native.
        ownsWheelGesture = Math.abs(event.deltaY) > Math.abs(event.deltaX)
          && (dialog.open || (event.deltaY > 0 ? available : Boolean(waiting)));
      }
      if (!ownsWheelGesture) return;
      event.preventDefault();
      // Consume the tail even after returning, so inertia cannot move the restored homepage.
      if (continuing) return;
      setInput("pointer");
      navigate(event.deltaY > 0);
    }, { ...options, capture: true, passive: false });
    let ownsArrowUp = false;
    document.addEventListener("keydown", event => {
      if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
      if (event.isComposing || !canNavigate(event)) return;
      const down = event.key === "ArrowDown";
      if (down && !available && !dialog.open) return;
      if (!down) {
        // Repeats of a return key belong to the same press, including after the dialog closes.
        if (!event.repeat) ownsArrowUp = dialog.open || Boolean(waiting);
        if (!ownsArrowUp) return;
      }
      event.preventDefault();
      // Capture before the contribution calendar and the open tool menu move their focus.
      event.stopPropagation();
      if (event.repeat) return;
      setInput("keyboard");
      navigate(down);
    }, { ...options, capture: true });

    anchor.addEventListener("pointerenter", () => { hover = window.setTimeout(warm, 90); }, options);
    anchor.addEventListener("pointerleave", () => clearTimeout(hover), options);
    anchor.addEventListener("pointerdown", warm, options);
    anchor.addEventListener("focus", warm, options);
    for (const button of [anchor, floating]) {
      button.addEventListener("click", () => void toggle(), options);
      // iOS Safari applies :active press feedback only to elements with a touch listener.
      button.addEventListener("touchstart", () => {}, { ...options, passive: true });
    }
    // Other close requests (Android back, a browser gesture) mean "return home".
    dialog.addEventListener("cancel", event => {
      event.preventDefault();
      if (!escaping && target) void toggle();
    }, options);
    // A repeated request without user activation is not cancelable and closes the
    // dialog itself. Reopen it so the glass avatar stays put, then return.
    dialog.addEventListener("close", () => {
      if (!active || dialog.open) return;
      dialog.showModal();
      floating.focus({ preventScroll: true });
      if (target) void toggle();
    }, options);
    document.addEventListener("click", event => {
      if (waiting && event.target instanceof Element && event.target.closest("a[href]")) discard();
    }, { ...options, capture: true });
    document.addEventListener("pointerdown", () => setInput("pointer"), { ...options, capture: true });
    document.addEventListener("keydown", event => {
      if (!["Shift", "Control", "Alt", "Meta"].includes(event.key)) setInput("keyboard");
      if (event.key === "Escape") {
        if (waiting) { event.preventDefault(); discard(); say(""); return; }
        if (dialog.open) {
          // Handling Escape here keeps browsers from turning a second press into a forced close.
          event.preventDefault();
          escaping = true;
          setTimeout(() => { escaping = false; });
          if (target && !event.repeat) void toggle();
          return;
        }
      }
      if (event.key === "Tab" && dialog.open) {
        // The glass avatar is the only stop while the works are shown.
        event.preventDefault();
        floating.focus({ preventScroll: true });
        return;
      }
      if (event.repeat && (event.key === "Enter" || event.key === " ") && (event.target === floating || event.target === anchor)) event.preventDefault();
    }, options);
    document.addEventListener("visibilitychange", () => { if (document.hidden) settle(); session?.visibility(); }, options);
    document.addEventListener("scroll", event => {
      // Only a click on the avatar depends on it staying in view. Navigation can start anywhere.
      if (waiting === "avatar") {
        const r = anchor.getBoundingClientRect();
        if (r.bottom <= 0 || r.top >= innerHeight) discard();
        return;
      }
      // Browsers may clamp the locked page offset after a rotation, after the resize event.
      if (event.target === document && dialog.open && !moving && target && (scrollX !== settled[0] || scrollY !== settled[1])) {
        cancelAnimationFrame(frame);
        frame = requestAnimationFrame(follow);
      }
    }, { ...options, capture: true, passive: true });
    window.addEventListener("resize", resize, options);
    window.addEventListener("home-portfolio-saved", () => {
      if (active) return;
      discard();
      checkSelection();
    }, options);
    window.addEventListener("online", () => { if (!available) checkSelection(); }, options);
    reduced.addEventListener("change", settle, options);

    // Wheel and arrow cancellation must be synchronous. Check the list on each
    // visit, even after the one-time hint, and leave input native until it succeeds.
    let hinted = true;
    try { hinted = sessionStorage.getItem("home-portfolio-hint") === "1"; } catch { /* The label and title still expose the action. */ }
    function checkSelection() {
      if (active || pending) return;
      abort?.abort();
      const request = new AbortController();
      abort = request;
      setAvailable(false);
      readPortfolioFeed(request.signal).then(feed => {
        if (request.signal.aborted) return;
        setAvailable(feed.frames.length > 0);
        if (!available || hinted) return;
        hint = window.setTimeout(() => {
          if (!available || waiting || active || request.signal.aborted) return;
          say("点头像看作品");
          hinted = true;
          try { sessionStorage.setItem("home-portfolio-hint", "1"); } catch { /* Shown again next visit. */ }
        }, 600);
      }, () => { /* Clicking the avatar still retries a failed check. */ });
    }
    checkSelection();
    return () => {
      events.abort(); clearTimeout(hint);
      // Leaving the route: never scroll the next page to this page's offset.
      active = false;
      restore(false);
      discard();
    };
  }, []);
  return <>
    <button type="button" className={`profile-avatar ${styles.trigger}`} ref={trigger} aria-label="展示作品" aria-expanded="false" title="点头像看作品">{children}</button>
    <span className={styles.notice} role="status" ref={status} />
    <span className={styles.srOnly} role="status" ref={progress} />
    <dialog className={styles.dialog} aria-label="首页作品展示" ref={modal}>
      <button className={styles.floating} type="button" ref={control} aria-label="返回个人首页" title="返回个人首页"
        aria-keyshortcuts="ArrowUp Escape" aria-describedby={captionId}>
        <span className={styles.glass} data-glass="" />
        <span className={`profile-avatar ${styles.face}`} data-face="" aria-hidden="true">{children}</span>
      </button>
      <div className={styles.caption} id={captionId} ref={label} data-portfolio-caption="">
        <span className={styles.captionTitle} data-title="" />
        <span className={styles.captionAlbum} data-album="" />
      </div>
      {/* The time left on the work runs as a thin line along the top edge of the page. */}
      <span className={styles.countdown} data-countdown="" aria-hidden="true" hidden><span /></span>
    </dialog>
  </>;
}
