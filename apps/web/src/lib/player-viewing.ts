"use client";

import { useCallback, useEffect, useRef, useState, type RefObject } from "react";

const IDLE_MS = 2500;
const FULLSCREEN_EXIT_MS = 1000;
type LockableOrientation = ScreenOrientation & { lock?: (orientation: "landscape") => Promise<void> };
type PresentationSurface = "page" | "picture-in-picture" | "native-fullscreen" | "remote";
type PresentationVideo = HTMLVideoElement & {
  webkitPresentationMode?: string;
  webkitCurrentPlaybackTargetIsWireless?: boolean;
};

/** Owns surrounding UI only. Never transforms, filters or copies media pixels. */
export function usePlayerViewing(videoRef: RefObject<HTMLVideoElement | null>, shellRef: RefObject<HTMLElement | null>, enabled: boolean) {
  const [immersive, setImmersive] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const [idle, setIdle] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [surface, setSurface] = useState<PresentationSurface>("page");
  // Keyboard focus on a control inside the player, which keeps the controls shown.
  const [focusHeld, setFocusHeld] = useState(false);
  const autoImmersive = useRef(false);
  // Manual exit wins for the rest of this landscape session, including resize/play.
  const dismissedLandscape = useRef(false);
  const keyboardFocus = useRef(false);
  const savedScroll = useRef<number | null>(null);
  const nativeFullscreen = useRef(false);
  const promotedFullscreen = useRef(false);
  const exitingFullscreen = useRef(false);
  const expanded = useRef(false);
  const immersiveRef = useRef(false);
  const orientationLocked = useRef(false);

  const toggleFullscreen = useCallback(async () => {
    const shell = shellRef.current;
    if (!shell) return;
    autoImmersive.current = false;
    if (document.fullscreenElement) { dismissedLandscape.current = true; exitingFullscreen.current = true; await document.exitFullscreen(); return; }
    if (immersiveRef.current) { dismissedLandscape.current = true; setImmersive(false); return; }
    savedScroll.current = scrollY;
    if (shell.requestFullscreen) {
      try {
        await shell.requestFullscreen();
        const video = videoRef.current;
        if (/Android/i.test(navigator.userAgent) && video && video.videoWidth > video.videoHeight) {
          try { await (screen.orientation as LockableOrientation).lock?.("landscape"); orientationLocked.current = true; }
          catch { /* Orientation locking is optional on Android browsers. */ }
        }
        return;
      } catch { /* Element fullscreen may be unavailable; retain the entire player in-page. */ }
    }
    setImmersive(true);
  }, [shellRef, videoRef]);

  useEffect(() => {
    immersiveRef.current = immersive;
    const shell = shellRef.current;
    if (!shell || !immersive) return;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    // The fixed player takes the shell out of the page, which collapses behind it and
    // clamps the scroll to a few leftover pixels. Park the hidden page at the top: exit
    // restores the saved position, and a link followed from here (添加母版) opens the next
    // page at its top, where the router would otherwise keep the leftover offset.
    window.scrollTo({ top: 0, behavior: "instant" });
    // Keep keyboard users in the immersive surface; Esc and the button both exit.
    shell.focus({ preventScroll: true });
    return () => { document.body.style.overflow = previousOverflow; };
  }, [immersive, shellRef]);

  useEffect(() => {
    const video: PresentationVideo | null = videoRef.current;
    const shell = shellRef.current;
    if (!enabled || !video || !shell) return;
    let timer: ReturnType<typeof setTimeout>;
    // Pointer playback also focuses <video>, and immersion focuses the shell itself. Only
    // keyboard interaction on a control keeps the UI visible; a lingering mouse focus
    // must not pin it.
    const keyboardHold = () => keyboardFocus.current && document.activeElement !== shell && shell.contains(document.activeElement);
    function synchronize() {
      clearTimeout(timer);
      const full = Boolean(document.fullscreenElement || nativeFullscreen.current || immersiveRef.current);
      const running = !video!.paused && !video!.ended;
      setFullscreen(full); setPlaying(running); setIdle(false); setFocusHeld(keyboardHold());
      if (full && !expanded.current && savedScroll.current === null) savedScroll.current = scrollY;
      if (!full && expanded.current) {
        // Native Esc also counts as an explicit exit while still landscape.
        if (matchMedia("(orientation: landscape)").matches) dismissedLandscape.current = true;
        if (orientationLocked.current) { screen.orientation?.unlock(); orientationLocked.current = false; }
        if (savedScroll.current !== null) window.scrollTo({ top: savedScroll.current, behavior: "instant" });
        savedScroll.current = null;
      }
      expanded.current = full;
      if (full) document.documentElement.dataset.watching = "fullscreen";
      else if (running) document.documentElement.dataset.watching = "active";
      else delete document.documentElement.dataset.watching;
      if (!running) return;
      timer = setTimeout(() => {
        // Checked again: a focused control that was hidden or removed drops focus
        // without any focus event.
        if (keyboardHold()) return;
        setFocusHeld(false);
        setIdle(true);
        if (!full) document.documentElement.dataset.watching = "idle";
      }, IDLE_MS);
    }
    // Page CSS controls the inline picture and shell fullscreen. PiP and
    // receiver-managed playback have independent presentation surfaces.
    const updateSurface = () => {
      if (video.remote?.state === "connected" || video.webkitCurrentPlaybackTargetIsWireless) setSurface("remote");
      else if (document.pictureInPictureElement === video || video.webkitPresentationMode === "picture-in-picture") setSurface("picture-in-picture");
      else if (nativeFullscreen.current || document.fullscreenElement === video || video.webkitPresentationMode === "fullscreen") setSurface("native-fullscreen");
      else setSurface("page");
    };
    function begin() { nativeFullscreen.current = true; updateSurface(); synchronize(); }
    function end() { nativeFullscreen.current = false; updateSurface(); synchronize(); }
    function orientation() {
      if (matchMedia("(orientation: portrait)").matches) {
        dismissedLandscape.current = false;
        if (autoImmersive.current) { autoImmersive.current = false; setImmersive(false); }
        return;
      }
      // This behavior is phone-only. Landscape tablets should keep their page UI.
      const phoneLandscape = matchMedia("(pointer: coarse) and (orientation: landscape) and (max-height: 500px)").matches;
      if (phoneLandscape && !dismissedLandscape.current && !video!.paused && !document.fullscreenElement && !immersiveRef.current) {
        savedScroll.current = scrollY; autoImmersive.current = true; setImmersive(true);
      }
    }
    function pointerActivity() { keyboardFocus.current = false; synchronize(); }
    function keyboardActivity(event: KeyboardEvent) {
      if (!["Shift", "Control", "Alt", "Meta"].includes(event.key)) keyboardFocus.current = true;
      synchronize();
    }
    function play() { synchronize(); orientation(); }
    function keydown(event: KeyboardEvent) {
      const target = event.target;
      if (event.defaultPrevented || event.isComposing || event.repeat || event.ctrlKey || event.metaKey || event.altKey
        || document.querySelector('dialog[open], .author-menu[data-open="true"]')
        || (target instanceof HTMLElement && (target.isContentEditable || target.closest("input,textarea,select")))) return;
      if (event.key.toLowerCase() === "f") { event.preventDefault(); void toggleFullscreen(); }
      if (event.key === "Escape" && immersiveRef.current) { event.preventDefault(); dismissedLandscape.current = true; autoImmersive.current = false; setImmersive(false); }
      if (event.key === "Tab" && immersiveRef.current) {
        const controls = Array.from(shell!.querySelectorAll<HTMLElement>("button, a[href], [tabindex='0']")).filter(element => element.getClientRects().length);
        const first = controls[0]; const last = controls[controls.length - 1];
        if (event.shiftKey && (document.activeElement === first || document.activeElement === shell)) { event.preventDefault(); last?.focus(); }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
      }
    }
    function fullscreenChanged() {
      synchronize();
      // Firefox's privileged native controls can consume double-clicks before
      // page handlers. Promote their video fullscreen while its user activation
      // is still available; refusal keeps the synchronized native fallback.
      if (!document.fullscreenElement) {
        promotedFullscreen.current = false;
        exitingFullscreen.current = false;
      } else if (exitingFullscreen.current || (promotedFullscreen.current && document.fullscreenElement === video)) {
        // Promotion stacks two fullscreen elements in Firefox. One exit must
        // unwind both, including Esc exposing the underlying video layer.
        exitingFullscreen.current = true;
        void document.exitFullscreen().catch(() => { exitingFullscreen.current = false; });
      } else if (document.fullscreenElement === video && shell?.requestFullscreen) {
        promotedFullscreen.current = true;
        void shell.requestFullscreen().catch(() => { promotedFullscreen.current = false; });
      }
    }
    const fullscreenRequest = () => { void toggleFullscreen(); };
    const presentationEvents = ["enterpictureinpicture", "leavepictureinpicture", "webkitpresentationmodechanged", "webkitcurrentplaybacktargetiswirelesschanged"];
    for (const event of presentationEvents) video.addEventListener(event, updateSurface);
    video.remote?.addEventListener("connect", updateSurface);
    video.remote?.addEventListener("disconnect", updateSurface);
    document.addEventListener("fullscreenchange", updateSurface);
    updateSurface();
    for (const event of ["pause", "ended", "emptied"]) video.addEventListener(event, synchronize);
    video.addEventListener("play", play);
    video.addEventListener("webkitbeginfullscreen", begin); video.addEventListener("webkitendfullscreen", end);
    for (const event of ["pointermove", "focusin", "focusout"]) document.addEventListener(event, synchronize);
    document.addEventListener("pointerdown", pointerActivity, true);
    document.addEventListener("keydown", keyboardActivity, true);
    document.addEventListener("fullscreenchange", fullscreenChanged);
    document.addEventListener("keydown", keydown);
    window.addEventListener("player-fullscreen", fullscreenRequest); window.addEventListener("resize", orientation);
    synchronize();
    return () => {
      clearTimeout(timer);
      for (const event of presentationEvents) video.removeEventListener(event, updateSurface);
      video.remote?.removeEventListener("connect", updateSurface);
      video.remote?.removeEventListener("disconnect", updateSurface);
      document.removeEventListener("fullscreenchange", updateSurface);
      for (const event of ["pause", "ended", "emptied"]) video.removeEventListener(event, synchronize);
      video.removeEventListener("play", play);
      video.removeEventListener("webkitbeginfullscreen", begin); video.removeEventListener("webkitendfullscreen", end);
      for (const event of ["pointermove", "focusin", "focusout"]) document.removeEventListener(event, synchronize);
      document.removeEventListener("pointerdown", pointerActivity, true);
      document.removeEventListener("keydown", keyboardActivity, true);
      document.removeEventListener("fullscreenchange", fullscreenChanged);
      document.removeEventListener("keydown", keydown);
      window.removeEventListener("player-fullscreen", fullscreenRequest); window.removeEventListener("resize", orientation);
    };
  }, [enabled, immersive, shellRef, toggleFullscreen, videoRef]);

  useEffect(() => () => {
    delete document.documentElement.dataset.watching;
    if (orientationLocked.current) screen.orientation?.unlock();
    // Navigation owns scroll restoration after unmount, but removing a fullscreen
    // player ends fullscreen a moment later, and the browser then restores the
    // position saved on entry over the next page, after fullscreenchange. Undo
    // that one scroll and keep what navigation set.
    if (!expanded.current || immersiveRef.current) return;
    const top = scrollY;
    const keep = () => { window.scrollTo({ top, behavior: "instant" }); };
    window.addEventListener("scroll", keep, { once: true });
    setTimeout(() => window.removeEventListener("scroll", keep), FULLSCREEN_EXIT_MS);
  }, []);
  return { immersive, fullscreen, idle, playing, focusHeld, surface, toggleFullscreen };
}
