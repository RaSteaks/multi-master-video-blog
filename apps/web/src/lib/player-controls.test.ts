import { describe, expect, it, vi } from "vitest";
import {
  bufferedEnd,
  formatPlaybackTime,
  playerKeyAction,
  runPlayerKeyAction,
  seekBy,
  seekTarget,
  sliderKeyValue,
  spokenPlaybackTime,
  togglePlayback,
} from "./player-controls";

describe("playback time readouts", () => {
  it("shows m:ss under an hour and h:mm:ss from the hour on", () => {
    expect(formatPlaybackTime(0)).toBe("0:00");
    expect(formatPlaybackTime(65.9)).toBe("1:05");
    expect(formatPlaybackTime(65, 4000)).toBe("0:01:05");
    expect(formatPlaybackTime(3725)).toBe("1:02:05");
  });

  it("marks an unknown time instead of showing 0:00", () => {
    expect(formatPlaybackTime(Number.NaN)).toBe("--:--");
    expect(formatPlaybackTime(-1)).toBe("--:--");
  });

  it("speaks the position in Chinese units, dropping empty leading units", () => {
    expect(spokenPlaybackTime(5)).toBe("5 秒");
    expect(spokenPlaybackTime(65)).toBe("1 分 5 秒");
    expect(spokenPlaybackTime(3605)).toBe("1 小时 0 分 5 秒");
    expect(spokenPlaybackTime(Number.NaN)).toBe("未知");
  });
});

describe("buffered edge", () => {
  const ranges = (...pairs: [number, number][]) => ({
    length: pairs.length,
    start: (index: number) => pairs[index][0],
    end: (index: number) => pairs[index][1],
  });

  it("returns the end of the range around the playhead", () => {
    expect(bufferedEnd(ranges([0, 4], [10, 20]), 12)).toBe(20);
    expect(bufferedEnd(ranges([0, 4], [10, 20]), 2)).toBe(4);
  });

  it("accepts a range starting just after the playhead, and nothing further away", () => {
    expect(bufferedEnd(ranges([10.3, 18]), 10)).toBe(18);
    expect(bufferedEnd(ranges([0, 4]), 8)).toBe(8);
    expect(bufferedEnd(null, 3)).toBe(3);
  });
});

describe("slider keys", () => {
  it("steps, pages and jumps to the ends, clamped", () => {
    expect(sliderKeyValue("ArrowRight", 10, 60, 5, 6)).toBe(15);
    expect(sliderKeyValue("ArrowDown", 2, 60, 5, 6)).toBe(0);
    expect(sliderKeyValue("PageUp", 58, 60, 5, 6)).toBe(60);
    expect(sliderKeyValue("Home", 30, 60, 5, 6)).toBe(0);
    expect(sliderKeyValue("End", 30, 60, 5, 6)).toBe(60);
  });

  it("leaves other keys to the browser", () => {
    expect(sliderKeyValue("Tab", 10, 60, 5, 6)).toBeNull();
    expect(sliderKeyValue("k", 10, 60, 5, 6)).toBeNull();
  });
});

describe("player keys", () => {
  const key = (value: string, extra: Record<string, unknown> = {}) => ({ key: value, target: { tagName: "VIDEO" }, ...extra });

  it("maps Space, K, arrows, J, L and M", () => {
    expect(playerKeyAction(key(" "))).toEqual({ kind: "toggle" });
    expect(playerKeyAction(key("K"))).toEqual({ kind: "toggle" });
    expect(playerKeyAction(key("ArrowLeft"))).toEqual({ kind: "seek", by: -5 });
    expect(playerKeyAction(key("ArrowRight"))).toEqual({ kind: "seek", by: 5 });
    expect(playerKeyAction(key("j"))).toEqual({ kind: "seek", by: -10 });
    expect(playerKeyAction(key("l"))).toEqual({ kind: "seek", by: 10 });
    expect(playerKeyAction(key("m"))).toEqual({ kind: "mute" });
    expect(playerKeyAction(key("1"))).toBeNull();
  });

  it("lets a held arrow repeat but not a held toggle", () => {
    expect(playerKeyAction(key("ArrowRight", { repeat: true }))).toEqual({ kind: "seek", by: 5 });
    expect(playerKeyAction(key("k", { repeat: true }))).toBeNull();
  });

  it("holds a repeated Space so the page does not scroll, unless a button has it", () => {
    expect(playerKeyAction(key(" ", { repeat: true }))).toEqual({ kind: "hold" });
    expect(playerKeyAction(key(" ", { repeat: true, target: { tagName: "BUTTON" } }))).toBeNull();
  });

  it("leaves Space to a focused button or link, but K still plays", () => {
    expect(playerKeyAction(key(" ", { target: { tagName: "BUTTON" } }))).toBeNull();
    expect(playerKeyAction(key(" ", { target: { tagName: "A" } }))).toBeNull();
    expect(playerKeyAction(key("k", { target: { tagName: "BUTTON" } }))).toEqual({ kind: "toggle" });
  });

  it("never takes keys from fields, IME, modifiers or handled events", () => {
    expect(playerKeyAction(key(" ", { target: { tagName: "INPUT" } }))).toBeNull();
    expect(playerKeyAction(key("k", { target: { isContentEditable: true } }))).toBeNull();
    for (const extra of [{ ctrlKey: true }, { metaKey: true }, { altKey: true }, { shiftKey: true }, { isComposing: true }, { defaultPrevented: true }]) {
      expect(playerKeyAction(key("ArrowLeft", extra))).toBeNull();
    }
  });
});

describe("playback actions", () => {
  const video = (state: Partial<{ paused: boolean; ended: boolean; currentTime: number; duration: number; muted: boolean; volume: number }> = {}) => ({
    paused: true, ended: false, currentTime: 10, duration: 60, muted: false, volume: 0.4,
    play: vi.fn(() => Promise.resolve()), pause: vi.fn(), ...state,
  });

  it("plays when paused or ended and pauses when playing", () => {
    const paused = video();
    togglePlayback(paused);
    expect(paused.play).toHaveBeenCalledOnce();
    const ended = video({ paused: false, ended: true });
    togglePlayback(ended);
    expect(ended.play).toHaveBeenCalledOnce();
    const playing = video({ paused: false });
    togglePlayback(playing);
    expect(playing.pause).toHaveBeenCalledOnce();
  });

  it("swallows a refused play()", async () => {
    const refused = video();
    refused.play = vi.fn(() => Promise.reject(new Error("NotAllowedError")));
    expect(() => togglePlayback(refused)).not.toThrow();
    await Promise.resolve();
  });

  it("seeks inside the duration", () => {
    const element = video({ currentTime: 58 });
    seekBy(element, 5);
    expect(element.currentTime).toBe(60);
    seekBy(element, -100);
    expect(element.currentTime).toBe(0);
    const unknown = video({ duration: Number.NaN, currentTime: 3 });
    seekBy(unknown, 10);
    expect(unknown.currentTime).toBe(13);
  });

  it("aims a relative seek from any position, inside a known duration", () => {
    expect(seekTarget(58, 5, 60)).toBe(60);
    expect(seekTarget(3, -10, 60)).toBe(0);
    expect(seekTarget(3, 10, Number.NaN)).toBe(13);
  });

  it("toggles mute", () => {
    const element = video();
    runPlayerKeyAction(element, { kind: "mute" });
    expect(element.muted).toBe(true);
    runPlayerKeyAction(element, { kind: "mute" });
    expect(element.muted).toBe(false);
  });

  it("restores audible volume with M after the slider reaches zero", () => {
    const element = video({ volume: 0, muted: true });
    runPlayerKeyAction(element, { kind: "mute" });
    expect(element.muted).toBe(false);
    expect(element.volume).toBe(1);
  });

  it("does nothing for a held key", () => {
    const element = video({ paused: false });
    runPlayerKeyAction(element, { kind: "hold" });
    expect(element.pause).not.toHaveBeenCalled();
    expect(element.play).not.toHaveBeenCalled();
    expect(element.muted).toBe(false);
  });
});
