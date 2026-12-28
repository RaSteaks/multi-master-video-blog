"use client";

import Link from "next/link";
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type ReactNode,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import type { VideoMaster } from "@/lib/directus";
import { MASTER_SHORTCUT_LIMIT, masterShortcutIndex } from "@/lib/master-switch";
import {
  SEEK_STEP_SECONDS,
  VOLUME_STEP,
  bufferedEnd,
  formatPlaybackTime,
  sliderKeyValue,
  spokenPlaybackTime,
  toggleMute,
  togglePlayback,
} from "@/lib/player-controls";
import { masterButtonDetail, playbackFormat } from "@/lib/video-format";

export type VideoClock = {
  time: number;
  duration: number;
  buffered: number;
  paused: boolean;
  ended: boolean;
  muted: boolean;
  volume: number;
  /** Has played at least once since the element mounted. */
  started: boolean;
};

const INITIAL_CLOCK: VideoClock = {
  time: 0, duration: Number.NaN, buffered: 0, paused: true, ended: false, muted: false, volume: 1, started: false,
};

const CLOCK_EVENTS = [
  "timeupdate", "durationchange", "progress", "play", "pause", "playing", "volumechange",
  "loadedmetadata", "seeking", "seeked", "ended", "emptied",
];

/**
 * Mirrors the element's position, buffer and volume. While a new master has no metadata
 * yet the last position and duration stay, so the bar does not drop to 0:00 mid-switch.
 */
export function useVideoClock(videoRef: RefObject<HTMLVideoElement | null>, bound: boolean) {
  const [clock, setClock] = useState(INITIAL_CLOCK);
  useEffect(() => {
    const video = videoRef.current;
    if (!bound || !video) return;
    const read = () => setClock((previous) => {
      const loaded = video.readyState >= 1 && Number.isFinite(video.duration);
      const time = loaded ? video.currentTime : previous.time;
      const next: VideoClock = {
        time,
        duration: loaded ? video.duration : previous.duration,
        buffered: loaded ? bufferedEnd(video.buffered, time) : previous.buffered,
        paused: video.paused,
        ended: video.ended,
        muted: video.muted,
        volume: video.volume,
        started: previous.started || !video.paused,
      };
      const same = (Object.keys(next) as (keyof VideoClock)[]).every((key) => Object.is(next[key], previous[key]));
      return same ? previous : next;
    });
    for (const event of CLOCK_EVENTS) video.addEventListener(event, read);
    read();
    return () => {
      for (const event of CLOCK_EVENTS) video.removeEventListener(event, read);
    };
  }, [bound, videoRef]);
  return clock;
}

/** Picture-in-picture and remote playback (AirPlay / Cast), offered only where the browser says they work. */
function useVideoExtras(videoRef: RefObject<HTMLVideoElement | null>) {
  const [pip, setPip] = useState({ supported: false, active: false });
  const [remote, setRemote] = useState(false);
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    const supported = document.pictureInPictureEnabled === true
      && typeof video.requestPictureInPicture === "function"
      && !video.disablePictureInPicture;
    const sync = () => setPip({ supported, active: document.pictureInPictureElement === video });
    sync();
    video.addEventListener("enterpictureinpicture", sync);
    video.addEventListener("leavepictureinpicture", sync);

    let cancelled = false;
    let watchId: number | null = null;
    const playback = video.remote;
    playback?.watchAvailability((available) => { if (!cancelled) setRemote(available); })
      .then((id) => {
        if (cancelled) void playback.cancelWatchAvailability(id).catch(() => {});
        else watchId = id;
      })
      .catch(() => { if (!cancelled) setRemote(false); });

    return () => {
      cancelled = true;
      video.removeEventListener("enterpictureinpicture", sync);
      video.removeEventListener("leavepictureinpicture", sync);
      if (watchId !== null) void playback?.cancelWatchAvailability(watchId).catch(() => {});
    };
  }, [videoRef]);
  return { pip, remote };
}

/** Phone widths, where the master menu drops down from the player on the page. */
const PHONE_QUERY = "(max-width: 640px)";
/** Space between the player and the dropped-down menu, and kept from the screen edge. */
const MENU_GAP = 8;
/** Room below the player that is always enough for the phone menu, however long it is. */
const MENU_MIN_BELOW = 240;

type MenuSide = "below" | "above";

function usePhoneLayout() {
  const subscribe = useCallback((onChange: () => void) => {
    const list = matchMedia(PHONE_QUERY);
    list.addEventListener("change", onChange);
    return () => list.removeEventListener("change", onChange);
  }, []);
  return useSyncExternalStore(subscribe, () => matchMedia(PHONE_QUERY).matches, () => false);
}

/**
 * Which way a phone page's menu `height` tall opens: under the player when that has
 * room for it (or at least as much room as above the trigger), otherwise upward.
 */
function anchoredRoom(frame: DOMRect, trigger: HTMLElement, height: number) {
  const viewportHeight = window.visualViewport?.height ?? window.innerHeight;
  const below = viewportHeight - frame.bottom - 2 * MENU_GAP;
  const triggerTop = trigger.getBoundingClientRect().top;
  const above = triggerTop - 2 * MENU_GAP;
  const side: MenuSide = below >= Math.min(height, MENU_MIN_BELOW) || below >= above ? "below" : "above";
  return { side, below, above, triggerTop };
}

/**
 * Pin a phone page's master menu to the player: the player's width, right under its
 * lower edge, so the options sit a short reach from the trigger and the picture stays
 * in view. With too little room below it opens upward from the trigger instead.
 */
function placeAnchoredMenu(menu: HTMLElement, trigger: HTMLElement) {
  const frame = trigger.closest(".player-frame")?.getBoundingClientRect();
  if (!frame) return null;
  menu.style.left = `${frame.left}px`;
  menu.style.width = `${frame.width}px`;
  // scrollHeight includes the clipped options. Lifting the height limit here would
  // clamp scrollTop to zero while the reader is scrolling through a long menu.
  const natural = menu.scrollHeight + menu.offsetHeight - menu.clientHeight;
  const { side, below, above, triggerTop } = anchoredRoom(frame, trigger, natural);
  if (side === "below") {
    menu.style.top = `${frame.bottom + MENU_GAP}px`;
    menu.style.maxHeight = `${Math.max(below, 0)}px`;
  } else {
    const height = Math.min(natural, above);
    menu.style.top = `${triggerTop - MENU_GAP - height}px`;
    menu.style.maxHeight = `${height}px`;
  }
  menu.dataset.side = side;
  return side;
}

/**
 * The side a closed phone menu will open on, so the trigger's chevron can point there.
 * The menu is shown unpainted for one synchronous measure at the player's width.
 */
function predictAnchoredSide(menu: HTMLElement, trigger: HTMLElement, knownHeight: number | null) {
  const frame = trigger.closest(".player-frame")?.getBoundingClientRect();
  if (!frame) return null;
  let height = knownHeight;
  if (height === null) {
    menu.style.width = `${frame.width}px`;
    menu.style.visibility = "hidden";
    menu.hidden = false;
    height = menu.scrollHeight;
    menu.hidden = true;
    menu.removeAttribute("style");
  }
  return { side: anchoredRoom(frame, trigger, height).side, height };
}

type SliderProps = {
  className: string;
  label: string;
  value: number;
  max: number;
  valueText: string;
  step: number;
  page: number;
  buffered?: number;
  /** Shows a readout above the pointer (fine pointers) and the drag position. */
  readout?: (value: number) => string;
  onChange(value: number, dragging: boolean): void;
  onDragEnd?(): void;
};

/**
 * A pointer- and keyboard-driven slider. It is a div with the slider role rather than an
 * <input type="range">, so the player's own keys (Space, F, 1–3) still work while it has focus.
 */
function Slider({ className, label, value, max, valueText, step, page, buffered, readout, onChange, onDragEnd }: SliderProps) {
  const ref = useRef<HTMLDivElement | null>(null);
  const dragging = useRef(false);
  const [active, setActive] = useState(false);
  const [hover, setHover] = useState<number | null>(null);
  const usable = max > 0;
  const share = (part: number) => (usable ? Math.min(Math.max(part / max, 0), 1) : 0);
  const at = (clientX: number) => {
    const rect = ref.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0) return 0;
    return Math.min(Math.max((clientX - rect.left) / rect.width, 0), 1) * max;
  };
  const end = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!dragging.current) return;
    dragging.current = false;
    setActive(false);
    if (ref.current?.hasPointerCapture(event.pointerId)) ref.current.releasePointerCapture(event.pointerId);
    onDragEnd?.();
  };
  const shown = active ? value : hover;
  const style = {
    "--fill": share(value),
    "--buffer": share(buffered ?? 0),
    "--readout": shown === null ? 0 : share(shown),
  } as CSSProperties;

  return (
    <div
      ref={ref}
      className={className}
      role="slider"
      tabIndex={0}
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={usable ? max : 0}
      aria-valuenow={usable ? Math.min(Math.max(value, 0), max) : 0}
      aria-valuetext={valueText}
      aria-disabled={usable ? undefined : true}
      data-dragging={active || undefined}
      style={style}
      onPointerDown={(event) => {
        if (!usable || (event.pointerType === "mouse" && event.button !== 0)) return;
        // Keep text selection and touch scrolling out of a drag; focus follows the pointer.
        event.preventDefault();
        ref.current?.focus({ preventScroll: true });
        ref.current?.setPointerCapture(event.pointerId);
        dragging.current = true;
        setActive(true);
        onChange(at(event.clientX), true);
      }}
      onPointerMove={(event) => {
        if (readout && event.pointerType === "mouse") setHover(at(event.clientX));
        if (dragging.current) onChange(at(event.clientX), true);
      }}
      onPointerUp={end}
      onPointerCancel={end}
      onLostPointerCapture={end}
      onPointerLeave={() => setHover(null)}
      onKeyDown={(event) => {
        const next = usable ? sliderKeyValue(event.key, value, max, step, page) : null;
        if (next === null) return;
        event.preventDefault();
        onChange(next, false);
      }}
    >
      <span className="slider-track" aria-hidden="true">
        <span className="slider-buffer" />
        <span className="slider-fill" />
      </span>
      <span className="slider-thumb" aria-hidden="true" />
      {readout && shown !== null ? <span className="slider-readout" aria-hidden="true">{readout(shown)}</span> : null}
    </div>
  );
}

function Icon({ path, filled = false }: { path: string; filled?: boolean }) {
  return (
    <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" focusable="false"
      fill={filled ? "currentColor" : "none"} stroke={filled ? "none" : "currentColor"}
      strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <path d={path} />
    </svg>
  );
}

export const PLAY_PATH = "M8 5.5v13a1 1 0 0 0 1.5.86l10.4-6.5a1 1 0 0 0 0-1.72L9.5 4.64A1 1 0 0 0 8 5.5z";
const PAUSE_PATH = "M7 5h3.5v14H7zM13.5 5H17v14h-3.5z";
const VOLUME_PATH = "M4 9.5h3.5L12 5.5v13l-4.5-4H4zM15.5 9a4.2 4.2 0 0 1 0 6M18 6.5a8 8 0 0 1 0 11";
const MUTED_PATH = "M4 9.5h3.5L12 5.5v13l-4.5-4H4zM16 9.5l5 5M21 9.5l-5 5";
const INFO_PATH = "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM12 11v5.5M12 7.5v.01";
const PIP_PATH = "M3.5 5.5h17v13h-17zM12.5 12h6v4.5h-6z";
const REMOTE_PATH = "M6 17.5H3.5v-12h17v12H18M12 14l5 6H7z";
const ENTER_FULLSCREEN_PATH = "M8 3.5H3.5V8M16 3.5h4.5V8M3.5 16v4.5H8M20.5 16v4.5H16";
const EXIT_FULLSCREEN_PATH = "M3.5 8H8V3.5M20.5 8H16V3.5M3.5 16H8v4.5M20.5 16H16v4.5";
const CHEVRON_PATH = "M6.5 14.5 12 9l5.5 5.5";
const CHECK_PATH = "M5 12.5l4.5 4.5L19 7.5";

export function PlayGlyph() {
  return <Icon path={PLAY_PATH} filled />;
}

type PlayerControlsProps = {
  videoRef: RefObject<HTMLVideoElement | null>;
  clock: VideoClock;
  /** Position to show while a master switch is settling (the element is between sources). */
  heldTime: number | null;
  /** Move playback to a time; while a master loads, the player retargets that load. */
  onSeek(time: number): void;
  visible: boolean;
  masters: VideoMaster[];
  audioControl: ReactNode;
  showMasterMenu: boolean;
  activeMaster: VideoMaster;
  hdrUnsupported(master: VideoMaster): boolean;
  onSelect(master: VideoMaster): void;
  addMaster?: { href: string; label: string } | null;
  menuOpen: boolean;
  onMenuOpenChange(open: boolean): void;
  infoOpen: boolean;
  onToggleInfo(): void;
  fullscreen: boolean;
  onToggleFullscreen(): void;
};

/**
 * The site's own playback bar over the bottom of the picture: progress, play, volume and
 * time on the left; the master menu, picture-in-picture, casting, Playback Info and
 * fullscreen on the right. On a phone page the master menu is anchored to the picture.
 */
export function PlayerControls({
  videoRef, clock, heldTime, onSeek, visible, masters, audioControl, showMasterMenu, activeMaster, hdrUnsupported, onSelect, addMaster,
  menuOpen, onMenuOpenChange, infoOpen, onToggleInfo, fullscreen, onToggleFullscreen,
}: PlayerControlsProps) {
  const menuId = useId();
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [dragTime, setDragTime] = useState<number | null>(null);
  const pendingSeek = useRef<number | null>(null);
  const seekFrame = useRef<number | null>(null);
  const { pip, remote } = useVideoExtras(videoRef);
  // On a phone page the menu hangs under the player. The page shell is its own stacking
  // context, so it is rendered at the document root to sit above the page tools.
  // Fullscreen keeps it in the player, above the bar, the only part a fullscreen view shows.
  const anchored = usePhoneLayout() && !fullscreen;

  const duration = Number.isFinite(clock.duration) ? clock.duration : 0;
  const time = dragTime ?? heldTime ?? clock.time;
  const paused = clock.paused || clock.ended;
  const playLabel = paused ? "播放" : "暂停";
  const volume = clock.muted ? 0 : clock.volume;

  const applySeek = useCallback(() => {
    seekFrame.current = null;
    if (pendingSeek.current !== null) onSeek(pendingSeek.current);
    pendingSeek.current = null;
  }, [onSeek]);

  // Dragging seeks once per frame at most; keys and the release seek at once.
  const seek = useCallback((value: number, immediate: boolean) => {
    pendingSeek.current = value;
    if (immediate) {
      if (seekFrame.current !== null) cancelAnimationFrame(seekFrame.current);
      applySeek();
    } else if (seekFrame.current === null) {
      seekFrame.current = requestAnimationFrame(applySeek);
    }
  }, [applySeek]);

  useEffect(() => () => {
    if (seekFrame.current !== null) cancelAnimationFrame(seekFrame.current);
  }, []);

  const closeMenu = useCallback((focusTrigger: boolean) => {
    onMenuOpenChange(false);
    if (focusTrigger) triggerRef.current?.focus({ preventScroll: true });
  }, [onMenuOpenChange]);

  // The menu closes when the view it was opened in changes: entering or leaving
  // fullscreen (Esc included, which the browser consumes), or crossing the phone width,
  // which also moves it between the player and the document root. Focus that was in it
  // goes to the trigger; the hidden or moved option would otherwise drop it to the page,
  // out of reach of the player's keys.
  const view = `${fullscreen}:${anchored}`;
  const openedView = useRef(view);
  useLayoutEffect(() => {
    if (openedView.current === view) return;
    openedView.current = view;
    if (!menuOpen) return;
    const active = document.activeElement;
    closeMenu(!active || active === document.body || Boolean(menuRef.current?.contains(active)));
  }, [closeMenu, menuOpen, view]);

  useEffect(() => {
    if (!menuOpen) return;
    const outside = (event: PointerEvent) => {
      const target = event.target instanceof Node ? event.target : null;
      if (target && (menuRef.current?.contains(target) || triggerRef.current?.contains(target))) return;
      onMenuOpenChange(false);
    };
    document.addEventListener("pointerdown", outside, true);
    return () => document.removeEventListener("pointerdown", outside, true);
  }, [menuOpen, onMenuOpenChange]);

  useLayoutEffect(() => {
    if (!menuOpen) return;
    const menu = menuRef.current;
    (menu?.querySelector<HTMLElement>('[aria-pressed="true"]') ?? menu?.querySelector<HTMLElement>("button, a[href]"))
      ?.focus({ preventScroll: true });
  }, [menuOpen]);

  // Which way the phone menu opens, so the chevron points there before and while it is
  // open. Closed, it is predicted from the menu's measured height and kept current as the
  // page scrolls; open, it is the side the placement chose.
  const [phoneSide, setPhoneSide] = useState<MenuSide>("below");
  const menuHeight = useRef<number | null>(null);
  const hasAddMaster = Boolean(addMaster);
  useLayoutEffect(() => {
    const menu = menuRef.current;
    const trigger = triggerRef.current;
    // Re-measured after each close and whenever the options change.
    menuHeight.current = null;
    if (menuOpen || !anchored || !menu || !trigger) return;
    let frame: number | null = null;
    const predict = () => {
      frame = null;
      const predicted = predictAnchoredSide(menu, trigger, menuHeight.current);
      if (!predicted) return;
      menuHeight.current = predicted.height;
      setPhoneSide(predicted.side);
    };
    const schedule = () => {
      if (frame === null) frame = requestAnimationFrame(predict);
    };
    const resized = () => {
      menuHeight.current = null;
      schedule();
    };
    predict();
    window.addEventListener("scroll", schedule, { capture: true, passive: true });
    window.addEventListener("resize", resized);
    window.visualViewport?.addEventListener("resize", resized);
    return () => {
      if (frame !== null) cancelAnimationFrame(frame);
      window.removeEventListener("scroll", schedule, { capture: true });
      window.removeEventListener("resize", resized);
      window.visualViewport?.removeEventListener("resize", resized);
    };
  }, [anchored, menuOpen, masters.length, hasAddMaster]);

  // Placed before paint, then kept on the player while the page scrolls (the player
  // sticks to the top while playing) or the screen resizes.
  useLayoutEffect(() => {
    const menu = menuRef.current;
    const trigger = triggerRef.current;
    if (!menuOpen || !anchored || !menu || !trigger) return;
    let frame: number | null = null;
    const place = () => {
      const side = placeAnchoredMenu(menu, trigger);
      if (side) setPhoneSide(side);
    };
    const schedule = (event: Event) => {
      if (event.target instanceof Node && menu.contains(event.target)) return;
      if (frame === null) frame = requestAnimationFrame(() => { frame = null; place(); });
    };
    place();
    window.addEventListener("scroll", schedule, { capture: true, passive: true });
    window.addEventListener("resize", schedule);
    window.visualViewport?.addEventListener("resize", schedule);
    return () => {
      if (frame !== null) cancelAnimationFrame(frame);
      window.removeEventListener("scroll", schedule, { capture: true });
      window.removeEventListener("resize", schedule);
      window.visualViewport?.removeEventListener("resize", schedule);
      menu.removeAttribute("style");
      delete menu.dataset.side;
    };
  }, [anchored, menuOpen]);

  const togglePip = () => {
    const video = videoRef.current;
    if (!video) return;
    const request = document.pictureInPictureElement === video
      ? document.exitPictureInPicture()
      : video.requestPictureInPicture();
    void Promise.resolve(request).catch(() => {});
  };

  const menu = (
    <div
      ref={menuRef}
      id={menuId}
      className="player-version-menu"
      data-anchored={anchored || undefined}
      role="group"
      aria-label="母版切换"
      hidden={!menuOpen}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          closeMenu(true);
          return;
        }
        // A 1–3 choice closes the menu as a click does. The event goes on to the player,
        // whose handler makes the switch.
        if (masterShortcutIndex(event.nativeEvent, masters.length) !== null) {
          closeMenu(true);
          return;
        }
        if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
        const items = Array.from(menuRef.current?.querySelectorAll<HTMLElement>("button, a[href]") ?? []);
        if (!items.length) return;
        const index = items.indexOf(document.activeElement as HTMLElement);
        const next = event.key === "Home" ? 0
          : event.key === "End" ? items.length - 1
            : event.key === "ArrowDown" ? (index + 1) % items.length
              : (index - 1 + items.length) % items.length;
        event.preventDefault();
        items[next]?.focus();
      }}
    >
      <div className="player-version-heading" aria-hidden="true">
        <span>母版</span>
        {masters.length > 1 ? <span>按 1–{Math.min(masters.length, MASTER_SHORTCUT_LIMIT)} 切换</span> : null}
      </div>
      {masters.map((master, index) => {
        const active = master.id === activeMaster.id;
        // Detection is a hint, so the note says "may"; the master stays selectable.
        const caution = hdrUnsupported(master);
        return (
          <button
            key={master.id}
            type="button"
            className="master-option"
            aria-pressed={active}
            aria-keyshortcuts={index < MASTER_SHORTCUT_LIMIT ? String(index + 1) : undefined}
            aria-label={master.processing_mode === "bilibili" ? `切换到 ${master.label}` :
              `切换到 ${master.label}（${playbackFormat(master)}）${caution ? "，这块屏幕可能不支持 HDR" : ""}`}
            onClick={() => {
              onSelect(master);
              closeMenu(true);
            }}
          >
            <span className="master-option-check" aria-hidden="true">{active ? <Icon path={CHECK_PATH} /> : null}</span>
            <span className="master-option-label">
              <span><span className={`master-dot master-dot-${master.type}`} aria-hidden="true" />{master.label}</span>
              {master.processing_mode !== "bilibili" ? <small>{masterButtonDetail(master)}</small> : null}
              {caution ? <small className="master-caution">屏幕可能不支持 HDR</small> : null}
            </span>
            {index < MASTER_SHORTCUT_LIMIT ? <kbd aria-hidden="true">{index + 1}</kbd> : null}
          </button>
        );
      })}
      {addMaster ? (
        <Link className="master-add" href={addMaster.href} onClick={() => onMenuOpenChange(false)}>
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.25" strokeLinecap="round" aria-hidden="true">
            <path d="M12 5v14M5 12h14" />
          </svg>
          {addMaster.label}
        </Link>
      ) : null}
    </div>
  );

  return (
    <>
      <div className="player-controls" data-visible={visible || menuOpen}>
        <Slider
          className="player-scrub"
          label="播放进度"
          value={time}
          max={duration}
          buffered={Math.max(clock.buffered, time)}
          valueText={`${spokenPlaybackTime(time)}，共 ${spokenPlaybackTime(clock.duration)}`}
          step={SEEK_STEP_SECONDS}
          page={Math.max(duration / 10, SEEK_STEP_SECONDS)}
          readout={(value) => formatPlaybackTime(value, duration)}
          onChange={(value, dragging) => {
            if (dragging) setDragTime(value);
            seek(value, !dragging);
          }}
          onDragEnd={() => {
            if (pendingSeek.current !== null) seek(pendingSeek.current, true);
            setDragTime(null);
          }}
        />
        <div className="player-bar">
          <div className="player-bar-start">
            <button type="button" className="player-control player-play" aria-label={playLabel} aria-keyshortcuts="K"
              data-tip={`${playLabel}（K）`} onClick={() => togglePlayback(videoRef.current)}>
              <Icon path={paused ? PLAY_PATH : PAUSE_PATH} filled />
            </button>
            <div className="player-volume">
              <button type="button" className="player-control player-mute" aria-label={volume === 0 ? "取消静音" : "静音"}
                aria-keyshortcuts="M" data-tip={`${volume === 0 ? "取消静音" : "静音"}（M）`} onClick={() => toggleMute(videoRef.current)}>
                <Icon path={volume === 0 ? MUTED_PATH : VOLUME_PATH} />
              </button>
              <Slider
                className="player-volume-slider"
                label="音量"
                value={volume}
                max={1}
                step={VOLUME_STEP}
                page={0.1}
                valueText={`${Math.round(volume * 100)}%`}
                onChange={(value, dragging) => {
                  const video = videoRef.current;
                  if (!video) return;
                  // A muted slider reads 0, so its keys step from 0: an increase unmutes
                  // to the volume it had, and a decrease leaves it muted.
                  if (!dragging && video.muted && video.volume > 0) {
                    if (value > 0) {
                      video.volume = Math.max(video.volume, value);
                      video.muted = false;
                    }
                    return;
                  }
                  video.volume = value;
                  video.muted = value === 0;
                }}
              />
            </div>
            <span className="player-time" aria-hidden="true">
              <span className="player-time-now">{formatPlaybackTime(time, duration)}</span>
              <span className="player-time-total"> / {formatPlaybackTime(clock.duration)}</span>
            </span>
          </div>
          <div className="player-bar-end">
            {audioControl}
            {showMasterMenu ? <button
              ref={triggerRef}
              type="button"
              className="player-version-trigger"
              data-drop={anchored && phoneSide === "below" ? "down" : "up"}
              aria-expanded={menuOpen}
              aria-controls={menuId}
              aria-label={`母版：${activeMaster.label}，共 ${masters.length} 个`}
              onClick={() => onMenuOpenChange(!menuOpen)}
            >
              <span className={`master-dot master-dot-${activeMaster.type}`} aria-hidden="true" />
              <span className="player-version-label">{activeMaster.label}</span>
              <Icon path={CHEVRON_PATH} />
            </button> : null}
            {pip.supported ? (
              <button type="button" className="player-control player-pip" aria-pressed={pip.active}
                aria-label="画中画" data-tip={pip.active ? "退出画中画" : "画中画"} onClick={togglePip}>
                <Icon path={PIP_PATH} />
              </button>
            ) : null}
            {remote ? (
              <button type="button" className="player-control player-remote" aria-label="投屏" data-tip="投屏"
                onClick={() => void videoRef.current?.remote.prompt().catch(() => {})}>
                <Icon path={REMOTE_PATH} />
              </button>
            ) : null}
            <button type="button" className="player-control player-info" aria-label="播放信息" aria-expanded={infoOpen}
              aria-controls="player-info-panel" data-tip={infoOpen ? "收起播放信息" : "播放信息"} onClick={onToggleInfo}>
              <Icon path={INFO_PATH} />
            </button>
            <button type="button" className="player-control player-fullscreen-button"
              aria-label={fullscreen ? "退出全屏" : "全屏"} aria-keyshortcuts="F"
              data-tip={`${fullscreen ? "退出全屏" : "全屏"}（F）`} onClick={onToggleFullscreen}>
              <Icon path={fullscreen ? EXIT_FULLSCREEN_PATH : ENTER_FULLSCREEN_PATH} />
            </button>
          </div>
        </div>
      </div>

      {showMasterMenu && (anchored ? createPortal(menu, document.body) : menu)}
    </>
  );
}
