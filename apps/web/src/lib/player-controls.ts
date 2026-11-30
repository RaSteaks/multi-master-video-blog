/**
 * Pure helpers behind the site's own player controls (`PlayerControls.tsx`): time
 * readouts, the buffered edge, slider keys and the player's keyboard shortcuts.
 */
import { isEditableTarget } from "./master-switch";

/** ← / → move by this much; J / L by the jump. */
export const SEEK_STEP_SECONDS = 5;
export const SEEK_JUMP_SECONDS = 10;
export const VOLUME_STEP = 0.05;

/** "1:05", or "1:02:05" once the reference (normally the duration) reaches an hour. */
export function formatPlaybackTime(seconds: number, reference = seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return "--:--";
  const whole = Math.floor(seconds);
  const pad = (value: number) => String(value).padStart(2, "0");
  if (reference >= 3600) {
    return `${Math.floor(whole / 3600)}:${pad(Math.floor((whole % 3600) / 60))}:${pad(whole % 60)}`;
  }
  return `${Math.floor(whole / 60)}:${pad(whole % 60)}`;
}

/** The same position as screen readers hear it: "1 分 5 秒". */
export function spokenPlaybackTime(seconds: number) {
  if (!Number.isFinite(seconds) || seconds < 0) return "未知";
  const whole = Math.floor(seconds);
  const hours = Math.floor(whole / 3600);
  const minutes = Math.floor((whole % 3600) / 60);
  return [hours ? `${hours} 小时` : "", hours || minutes ? `${minutes} 分` : "", `${whole % 60} 秒`]
    .filter(Boolean)
    .join(" ");
}

type TimeRanges = { length: number; start(index: number): number; end(index: number): number };

/** End of the buffered range holding `time` (or starting just after it); `time` when none does. */
export function bufferedEnd(ranges: TimeRanges | null | undefined, time: number) {
  if (!ranges) return time;
  for (let index = 0; index < ranges.length; index += 1) {
    if (ranges.start(index) <= time + 0.5 && ranges.end(index) >= time) return ranges.end(index);
  }
  return time;
}

/** The value a slider key moves to, clamped to [0, max]; null for keys the slider leaves alone. */
export function sliderKeyValue(key: string, value: number, max: number, step: number, page: number) {
  const next: Record<string, number> = {
    ArrowLeft: value - step,
    ArrowDown: value - step,
    ArrowRight: value + step,
    ArrowUp: value + step,
    PageDown: value - page,
    PageUp: value + page,
    Home: 0,
    End: max,
  };
  if (!(key in next)) return null;
  return Math.min(Math.max(next[key], 0), Math.max(max, 0));
}

/** `hold` takes a key without acting on it: a held Space must not scroll the page. */
export type PlayerKeyAction = { kind: "toggle" } | { kind: "seek"; by: number } | { kind: "mute" } | { kind: "hold" };

type KeyEventLike = {
  key: string;
  repeat?: boolean;
  isComposing?: boolean;
  altKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
  defaultPrevented?: boolean;
  target?: unknown;
};

/** Space and Enter belong to a focused button or link; the player must not take them. */
function activatesTarget(target: unknown) {
  if (!target || typeof target !== "object") return false;
  const tag = (target as { tagName?: string }).tagName?.toUpperCase();
  return tag === "BUTTON" || tag === "A" || tag === "SUMMARY";
}

/**
 * The playback action for a key pressed inside the player, or null to leave it to the
 * browser: Space / K play or pause, ← / → seek 5 s (held keys repeat), J / L seek 10 s,
 * M mutes. A held Space toggles once and is then only held, so the page does not
 * scroll under it. Fields, IME composition and modified keys are never taken.
 */
export function playerKeyAction(event: KeyEventLike): PlayerKeyAction | null {
  if (event.defaultPrevented || event.isComposing) return null;
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return null;
  if (isEditableTarget(event.target)) return null;
  const key = event.key.length === 1 ? event.key.toLowerCase() : event.key;
  if (key === "ArrowLeft") return { kind: "seek", by: -SEEK_STEP_SECONDS };
  if (key === "ArrowRight") return { kind: "seek", by: SEEK_STEP_SECONDS };
  if (key === " " && !activatesTarget(event.target)) return event.repeat ? { kind: "hold" } : { kind: "toggle" };
  if (event.repeat) return null;
  if (key === "j") return { kind: "seek", by: -SEEK_JUMP_SECONDS };
  if (key === "l") return { kind: "seek", by: SEEK_JUMP_SECONDS };
  if (key === "k") return { kind: "toggle" };
  if (key === "m") return { kind: "mute" };
  return null;
}

type PlayableVideo = {
  paused: boolean;
  ended: boolean;
  currentTime: number;
  duration: number;
  muted: boolean;
  volume: number;
  play(): Promise<void>;
  pause(): void;
};

/** Play when paused or ended, otherwise pause. A refused play() is the browser's call. */
export function togglePlayback(video: PlayableVideo | null) {
  if (!video) return;
  if (video.paused || video.ended) void video.play().catch(() => {});
  else video.pause();
}

/** `by` seconds from `from`, kept inside the duration when it is known. */
export function seekTarget(from: number, by: number, duration: number) {
  const end = Number.isFinite(duration) ? duration : Infinity;
  return Math.min(Math.max(from + by, 0), end);
}

/** Move by `by` seconds, kept inside the known duration. */
export function seekBy(video: PlayableVideo | null, by: number) {
  if (!video || !Number.isFinite(video.currentTime)) return;
  video.currentTime = seekTarget(video.currentTime, by, video.duration);
}

/** Both unmute controls restore full volume if the slider itself is at zero. */
export function toggleMute(video: PlayableVideo | null) {
  if (!video) return;
  if (video.volume === 0) {
    video.volume = 1;
    video.muted = false;
    return;
  }
  video.muted = !video.muted;
}

/** Apply a key action to the element. */
export function runPlayerKeyAction(video: PlayableVideo | null, action: PlayerKeyAction) {
  if (!video) return;
  if (action.kind === "toggle") togglePlayback(video);
  else if (action.kind === "seek") seekBy(video, action.by);
  else if (action.kind === "mute") toggleMute(video);
}
