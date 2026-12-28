import { portfolioFit, portfolioImage, portfolioRound, type PortfolioFeed, type PortfolioFrame } from "./home-portfolio";

export async function readPortfolioFeed(signal: AbortSignal, gallery = false): Promise<PortfolioFeed & { allowAlbumCovers?: boolean }> {
  const response = await fetch(gallery ? "/api/home-portfolio?gallery=1" : "/api/home-portfolio", { signal, cache: "no-store" });
  if (!response.ok) throw new Error("作品暂时无法加载");
  return response.json();
}

/** One work on screen: the work itself and, behind it, a blurred copy that fills
 * the screen when the work is shown whole. Both use the same decoded file. */
type Slide = { frame: PortfolioFrame; element: HTMLElement; image: HTMLImageElement; fill: HTMLImageElement };
export type ViewingHistory = { seen: Set<number>; last?: number };

/** The docked caption: which work is shown, when it starts to change, and a
 * track whose bar counts down the current work's dwell. */
export type PlaybackCaption = { progress: HTMLElement; show(frame: PortfolioFrame): void; changing(): void };

// A list older than this is checked again before a viewing starts.
const CURRENT_MS = 2000;

const focus = (frame: PortfolioFrame) => frame.point.map(n => n + "%").join(" ");

/** Fill the screen when that hides little of the work, otherwise show it whole;
 * decided again whenever the window changes shape. */
function fit(slide: Slide) {
  const { image, fill, frame, element } = slide;
  const mode = portfolioFit(image.naturalWidth, image.naturalHeight, innerWidth, innerHeight);
  element.dataset.fit = mode;
  image.style.objectPosition = mode === "fill" ? focus(frame) : "50% 50%";
  fill.style.objectPosition = focus(frame);
}

/** The mounted homepage keeps history; each playback owns its playlist, image
 * decodes, dwell clock and dissolve. Leaving the view suspends it with the next
 * work kept ready; unmounting or a settings change disposes it. */
export class PortfolioPlayback {
  private queue: PortfolioFrame[] = [];
  private failed = new Set<number>();
  private requests = new AbortController();
  private decoding?: HTMLImageElement;
  private displayed?: Slide;
  private incoming?: Slide;
  private next?: Promise<Slide | null>;
  private timer = 0;
  private fade?: Animation;
  private deadline = 0;
  private remaining = 0;
  private running = false;
  private checkedAt = performance.now();
  private suspended = false;
  private dwell = 0;
  private bar?: Animation;

  constructor(private feed: PortfolioFeed, readonly layer: HTMLElement, private history: ViewingHistory,
    private onEmpty: () => void, private caption?: PlaybackCaption) {
    addEventListener("resize", this.refit);
  }

  /** Rotation or a resized window re-decides each work's fit at once, without animation. */
  private refit = () => {
    for (const slide of [this.displayed, this.incoming]) if (slide) fit(slide);
  };

  private has(id: number) {
    return this.feed.frames.some(frame => frame.id === id);
  }

  private get reducedMotion() {
    return matchMedia("(prefers-reduced-motion: reduce)").matches;
  }

  /** Re-read selection and publication. Withdrawn works leave the queue at once;
   * a failed read keeps the current list so the show can retry later. */
  private async refresh() {
    let feed: PortfolioFeed;
    try { feed = await readPortfolioFeed(this.requests.signal); }
    catch { return false; }
    if (this.requests.signal.aborted) return false;
    this.feed = feed;
    this.checkedAt = performance.now();
    this.suspended = false;
    const current = new Map(feed.frames.map(frame => [frame.id, frame]));
    this.queue = this.queue.flatMap(frame => current.get(frame.id) ?? []);
    // Retry works that failed during an outage in later rounds.
    this.failed.clear();
    for (const slide of [this.displayed, this.incoming]) {
      const frame = slide && current.get(slide.frame.id);
      if (slide && frame) { slide.frame = frame; fit(slide); }
    }
    return true;
  }

  private async load(first = false): Promise<Slide | null> {
    if (!this.queue.length) {
      const frames = this.feed.frames.filter(frame => !this.failed.has(frame.id));
      const unseen = frames.filter(frame => !this.history.seen.has(frame.id));
      if (!unseen.length) this.history.seen.clear();
      this.queue = portfolioRound(unseen.length ? unseen : frames, this.history.last);
    }
    let attempts = 0;
    while (this.queue.length && !this.requests.signal.aborted) {
      const frame = this.queue.shift()!;
      const image = new Image();
      const pixels = Math.max(innerWidth, innerHeight) * devicePixelRatio;
      image.src = portfolioImage(frame, pixels <= 600 ? "small" : pixels <= 1200 ? "medium" : "large");
      image.alt = "";
      image.decoding = "async";
      image.dataset.work = "";
      this.decoding = image;
      try {
        await image.decode();
        if (this.requests.signal.aborted) return null;
        // The fill reuses the decoded file: no second download, nothing half drawn.
        const fill = new Image();
        fill.alt = "";
        fill.dataset.fill = "";
        fill.src = image.src;
        await fill.decode().catch(() => {});
        if (this.requests.signal.aborted) return null;
        const element = document.createElement("div");
        element.dataset.slide = "";
        element.append(fill, image);
        const slide = { frame, element, image, fill };
        fit(slide);
        return slide;
      } catch {
        if (this.requests.signal.aborted) return null;
        this.failed.add(frame.id);
        if (first && ++attempts >= 2) break;
      } finally {
        if (this.decoding === image) this.decoding = undefined;
      }
    }
    return null;
  }

  async first() {
    const slide = await this.load(true);
    if (!slide || this.requests.signal.aborted) return false;
    this.displayed = slide;
    this.layer.replaceChildren(slide.element);
    this.caption?.show(slide.frame);
    return true;
  }

  /** Make the first work of a viewing ready: the one prepared while away when it
   * is still published and selected, otherwise a fresh draw. */
  async ready() {
    if (this.requests.signal.aborted) return false;
    // A suspended show may hold a work deselected or withdrawn since it was prepared.
    if (this.suspended || performance.now() - this.checkedAt > CURRENT_MS) {
      if (!(await this.refresh())) throw new Error("作品暂时无法加载");
      if (!this.feed.frames.length) return false;
      if (this.displayed && !this.has(this.displayed.frame.id)) this.displayed = undefined;
    }
    if (!this.displayed && this.next) {
      const slide = await this.next;
      this.next = undefined;
      if (this.requests.signal.aborted) return false;
      if (slide && this.has(slide.frame.id)) this.displayed = slide;
    }
    if (!this.displayed) return this.first();
    // The window may have changed shape while the work waited.
    fit(this.displayed);
    this.layer.replaceChildren(this.displayed.element);
    this.caption?.show(this.displayed.frame);
    return true;
  }

  play() {
    if (!this.displayed || this.requests.signal.aborted || this.running) return;
    const shown = this.displayed.frame.id;
    this.history.seen.add(shown);
    this.history.last = shown;
    // Even a static slide rechecks publication after each dwell.
    this.running = true;
    this.remaining = (this.feed.minSeconds + Math.random() * (this.feed.maxSeconds - this.feed.minSeconds)) * 1000;
    this.dwell = this.remaining;
    if (!this.reducedMotion && this.feed.frames.length > 1 && !this.fade && !this.next) this.next = this.load();
    this.visibility();
  }

  visibility() {
    if (!this.running) return;
    if (document.hidden) {
      if (this.timer) this.remaining = Math.max(0, this.deadline - performance.now());
      clearTimeout(this.timer);
      this.timer = 0;
      this.fade?.pause();
      this.bar?.pause();
    } else if (this.fade) this.fade.play();
    else if (!this.timer) {
      this.deadline = performance.now() + this.remaining;
      this.timer = window.setTimeout(() => { this.timer = 0; this.remaining = 0; void this.advance(); }, this.remaining);
      this.countdown(!this.reducedMotion && this.feed.frames.length > 1);
    }
  }

  /** Draw the bar from the dwell already spent to full, on the same clock as the timer. */
  private countdown(on: boolean) {
    this.bar?.cancel();
    this.bar = undefined;
    if (!this.caption) return;
    const track = this.caption.progress;
    track.hidden = !on;
    const bar = track.firstElementChild;
    if (!on || !bar || !this.dwell) return;
    const spent = 1 - this.remaining / this.dwell;
    this.bar = bar.animate([{ transform: `scaleX(${spent})` }, { transform: "scaleX(1)" }],
      { duration: Math.max(1, this.remaining), easing: "linear", fill: "both" });
  }

  private waiting() {
    return this.running && !this.requests.signal.aborted && !document.hidden && !this.fade && !this.timer;
  }

  /** Keep the current work for a fresh dwell when there is no usable successor. */
  private retry() {
    this.next = undefined;
    this.running = false;
    this.play();
  }

  private async advance(): Promise<void> {
    const prepared = this.next;
    const slide = await prepared;
    if (!this.waiting()) return;
    // Confirm the prepared work is still public right before it appears.
    const fresh = await this.refresh();
    if (!this.waiting()) return;
    if (!fresh) {
      // Keep the decoded successor until a later read confirms it is still selected.
      this.running = false;
      this.play();
      return;
    }
    const currentSelected = this.displayed && this.has(this.displayed.frame.id);
    if (!this.feed.frames.length || (this.reducedMotion && !currentSelected)) {
      this.running = false;
      this.onEmpty();
      return;
    }
    if (this.reducedMotion || (this.feed.frames.length === 1 && currentSelected)) return this.retry();
    if (!prepared || (slide && !this.has(slide.frame.id))) {
      // A previously static selection may now have another work. Recheck it after decoding.
      slide?.image.removeAttribute("src");
      slide?.fill.removeAttribute("src");
      this.next = this.load();
      return this.advance();
    }
    if (!slide || slide.frame.id === this.displayed?.frame.id) return this.retry();
    this.next = undefined;
    this.incoming = slide;
    this.caption?.changing();
    fit(slide);
    this.layer.append(slide.element);
    const fade = slide.element.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 1200, easing: "cubic-bezier(.37,0,.63,1)", fill: "both" });
    this.fade = fade;
    fade.onfinish = () => {
      if (this.requests.signal.aborted || fade !== this.fade) return;
      this.layer.replaceChildren(slide.element);
      this.displayed = slide;
      this.caption?.show(slide.frame);
      this.incoming = undefined;
      this.fade = undefined;
      fade.cancel();
      this.running = false;
      this.play();
    };
  }

  pause() {
    this.running = false;
    clearTimeout(this.timer);
    this.timer = 0;
    this.bar?.pause();
    // The whole artwork layer can fade out with this exact mix. A reversed exit
    // resumes the same dissolve rather than stacking a third image above it.
    this.fade?.pause();
  }

  /** Reduced motion keeps one still: land a dissolve already in progress. */
  complete() {
    this.pause();
    if (this.fade) this.fade.finish();
    else this.play();
    this.countdown(false);
  }

  /** Suspend after the view closes; the next viewing starts on the work that was
   * dissolving in or already prepared. Returns false when nothing is worth keeping. */
  rewind() {
    if (this.requests.signal.aborted) return false;
    this.pause();
    if (this.fade && this.incoming) {
      const incoming = this.incoming;
      this.fade.onfinish = null;
      this.fade.cancel();
      this.fade = undefined;
      this.incoming = undefined;
      this.next = Promise.resolve(incoming);
    }
    // Reduced motion never prepares a successor during the viewing; draw it now.
    if (!this.next && this.feed.frames.length > 1) this.next = this.load();
    if (this.next) this.displayed = undefined;
    this.suspended = true;
    this.layer.replaceChildren();
    this.countdown(false);
    return true;
  }

  dispose() {
    this.pause();
    removeEventListener("resize", this.refit);
    this.bar?.cancel();
    this.requests.abort();
    this.decoding?.removeAttribute("src");
    this.fade?.cancel();
  }
}
