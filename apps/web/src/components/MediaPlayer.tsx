"use client";

import Link from "next/link";
import type shaka from "shaka-player";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { trackAnalyticsEvent } from "@/components/AnalyticsTracker";
import type { VideoMaster } from "@/lib/directus";
import { masterResolution, mediaUrl } from "@/lib/directus";
import { embeddedVideo, getDefaultMaster, getSdrFallback, hasDolbySignal, isPlayableMaster, isSdrMaster, playbackErrorMessage, unavailablePlayback } from "@/lib/video-playback";
import { isHdrVideo, selectAutomaticMaster } from "@/lib/video-capabilities";
import { playbackFormat } from "@/lib/video-format";
import {
  LOADING_HINT_DELAY_MS,
  captureVideoFrame,
  masterShortcutIndex,
  releaseCanvas,
  waitForPresentedFrame,
} from "@/lib/master-switch";
import styles from "./MediaPlayer.module.css";
import { MediaSaveNotice } from "./MediaSaveNotice";
import { PlayGlyph, PlayerControls, useVideoClock } from "./PlayerControls";
import { playerKeyAction, runPlayerKeyAction, seekTarget, togglePlayback } from "@/lib/player-controls";
import { usePlayerViewing } from "@/lib/player-viewing";
import { useAuthorDevice, useAuthorSession } from "@/lib/author-session";

type MediaPlayerProps = {
  masters: VideoMaster[];
  poster?: string | null;
  videoProjectId?: number;
  startTime?: number;
  linkedMaster?: string;
  addMaster?: { href: string; label: string };
};

type PlaybackState = "idle" | "loading" | "ready" | "playing" | "paused" | "error";

/** How long the "switched to …" confirmation stays after the new master is on screen. */
const SWITCHED_HINT_MS = 1600;
/** A load reads a 0 target as "no seek", so a seek to the start mid-load lands just past it. */
const RETARGET_START_SECONDS = 0.001;
/** Give ordinary mouse double-clicks time to finish before starting or stopping the video. */
const SINGLE_CLICK_DELAY_MS = 500;

type PlaybackSnapshot = {
  targetMasterId: number;
  requestId: number;
  time: number;
  wasPlaying: boolean;
};

type DeviceCapabilities = {
  hdr: boolean;
  p3: boolean;
  rec2020: boolean;
  hevc: boolean;
  nativeHls: boolean;
  rangeLimit: boolean;
};

type ShakaPlayer = {
  configure(config: unknown): void;
  load(source: string, startTime?: number | null): Promise<void>;
  getLoadMode(): number;
  getVariantTracks(): shaka.extern.TrackList;
  getAudioTracks(): shaka.extern.AudioTrack[];
  selectAudioTrack(track: shaka.extern.AudioTrack): void;
  destroy(): Promise<void>;
  addEventListener(type: string, listener: (event: Event & { detail?: unknown }) => void): void;
};

type ShakaNamespace = {
  polyfill: {
    installAll(): void;
  };
  Player: {
    new (video: HTMLVideoElement): ShakaPlayer;
    isBrowserSupported(): boolean;
    LoadMode: { SRC_EQUALS: number; MEDIA_SOURCE: number };
  };
};

type VersionPickerProps = {
  versions: VideoMaster[];
  activeId?: number;
  onSelect: (master: VideoMaster) => void;
  addMaster: MediaPlayerProps["addMaster"];
};

function VersionPicker({ versions, activeId, onSelect, addMaster }: VersionPickerProps) {
  const device = useAuthorDevice();
  if (versions.length < 2 && !(device && addMaster)) return null;
  return <div className={styles.versions} role="group" aria-label="播放版本">
    {versions.length > 1 ? <>
      <span>播放版本</span>
      {versions.map(version => <button key={version.id} type="button"
        aria-pressed={version.id === activeId} onClick={() => onSelect(version)}>
        {version.label}
      </button>)}
    </> : null}
    {device && addMaster ? <Link href={addMaster.href}>{addMaster.label}</Link> : null}
  </div>;
}

export function VideoEditLink({ projectId }: { projectId: number }) {
  const device = useAuthorDevice();
  return device ? <Link className="video-edit-link" href={`/upload?projectId=${projectId}&edit=1`}>编辑视频</Link> : null;
}

export function MediaPlayer(props: MediaPlayerProps) {
  const versions = useMemo(() => props.masters.filter(isPlayableMaster), [props.masters]);
  const streams = useMemo(() => versions.filter(master => master.processing_mode !== "bilibili"), [versions]);
  const [chosen, setChosen] = useState<number>();
  // Only the local player can issue timed links. Old links without a master
  // (or with a retired one) still use automatic HLS selection, even if an
  // embed is now the default. An explicit switch takes precedence thereafter.
  const selected = chosen === undefined
    ? streams.find(master => String(master.id) === props.linkedMaster)
    : versions.find(version => version.id === chosen);
  const initial = selected || getDefaultMaster(props.startTime !== undefined && streams.length ? streams : versions);
  const link = initial && embeddedVideo(initial);
  // Switching engines unmounts the previous player, including its audio and in-flight loads.
  // Only self-hosted HLS streams enter capability probing and the verified SDR fallback path.
  if (initial && link) {
    return <section className="player-shell" aria-label="视频播放器">
      <div className="player-frame">
        <iframe className="video-embed" title={`视频：${initial.label}`} src={link.embedUrl}
          allow="fullscreen; picture-in-picture" allowFullScreen />
      </div>
      <VersionPicker versions={versions} activeId={initial.id} onSelect={version => setChosen(version.id)} addMaster={props.addMaster} />
    </section>;
  }
  return <HlsPlayer {...props} startTime={chosen === undefined ? props.startTime : undefined}
    versions={versions} playableMasters={streams} initialSelection={selected}
    openEmbed={setChosen} />;
}

function HlsPlayer({ masters, poster, videoProjectId, addMaster, versions, playableMasters, initialSelection, openEmbed, startTime }:
  MediaPlayerProps & { versions: VideoMaster[]; playableMasters: VideoMaster[]; initialSelection?: VideoMaster; openEmbed: (id: number) => void }) {
  const mixed = versions.length !== playableMasters.length;
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const shellRef = useRef<HTMLElement | null>(null);
  const device = useAuthorDevice();
  const visitor = !useAuthorSession().author;
  const linkTimeConsumed = useRef(false);
  const playerRef = useRef<ShakaPlayer | null>(null);
  const playerVideoRef = useRef<HTMLVideoElement | null>(null);
  const currentMasterRef = useRef<VideoMaster | null>(null);
  const fallbackAttemptedRef = useRef(false);
  const mountedRef = useRef(true);
  const polyfillInstalledRef = useRef(false);
  const loadRequestIdRef = useRef(0);
  const pendingPlaybackRef = useRef<PlaybackSnapshot | null>(null);
  const lastLoadSnapshotRef = useRef<PlaybackSnapshot | null>(null);
  const loadingMasterRef = useRef(false);
  const trackedPlaysRef = useRef(new Set<number>());
  const playbackErrorHandlerRef = useRef<(error: unknown) => Promise<void>>(async () => {});
  const manualSelectionRef = useRef(false);
  const [selectionReady, setSelectionReady] = useState(Boolean(initialSelection));
  // Switch feedback. Everything is tied to a load request id so an older request can never
  // release a newer request's freeze frame or announce a switch that has not happened.
  const freezeRef = useRef<HTMLCanvasElement | null>(null);
  const freezeOwnerRef = useRef<number | null>(null);
  const settlingRequestRef = useRef<number | null>(null);
  const userSwitchRef = useRef<{ requestId: number; label: string; time: number } | null>(null);
  const switchedTimerRef = useRef<number | null>(null);
  const [userSwitch, setUserSwitch] = useState<typeof userSwitchRef.current>(null);
  const switchTarget = userSwitch?.label;
  const [switchedLabel, setSwitchedLabel] = useState<string | null>(null);
  const [loadingHint, setLoadingHint] = useState(false);
  const [statusChip, setStatusChip] = useState<{ text: string; kind: "busy" | "done" } | null>(null);

  const [activeMasterId, setActiveMasterId] = useState(() => initialSelection?.id ?? getDefaultMaster(playableMasters)?.id);
  // The latest requested master, updated synchronously so several switches inside one event
  // batch compare against each other rather than against the last rendered state.
  const intendedMasterIdRef = useRef(activeMasterId);
  const [playbackState, setPlaybackState] = useState<PlaybackState>("idle");
  const [error, setError] = useState<string | null>(null);
  const [playbackNotice, setPlaybackNotice] = useState<string | null>(null);
  const [capabilities, setCapabilities] = useState<DeviceCapabilities | null>(null);
  const [audioTracks, setAudioTracks] = useState<shaka.extern.AudioTrack[]>([]);
  const [loadPath, setLoadPath] = useState<string | null>(null);
  const [standardRange, setStandardRange] = useState(false);
  const [infoOpen, setInfoOpen] = useState(false);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [menuOpen, setMenuOpen] = useState(false);
  // A mouse that left the picture hides the bar while playing, as on other video sites.
  const [pointerAway, setPointerAway] = useState(false);
  const surfaceTapRef = useRef({ touch: false, hidden: false, menu: false });
  const surfaceClickTimerRef = useRef<number | null>(null);
  const appliedClickRef = useRef<{ paused: boolean; time: number } | null>(null);
  const frameRef = useRef<HTMLDivElement | null>(null);
  const menuOpenRef = useRef(false);

  const cancelSurfaceClick = useCallback(() => {
    if (surfaceClickTimerRef.current !== null) window.clearTimeout(surfaceClickTimerRef.current);
    surfaceClickTimerRef.current = null;
  }, []);
  useEffect(() => cancelSurfaceClick, [cancelSurfaceClick]);

  useLayoutEffect(() => {
    menuOpenRef.current = menuOpen;
  }, [menuOpen]);

  useEffect(() => {
    // How a tap on the picture started: the bar's state is read on window capture, before
    // the viewing timer or the menu's outside-press handler change it for this same press.
    const record = (event: PointerEvent) => {
      const frame = frameRef.current;
      if (!frame || !(event.target instanceof Node) || !frame.contains(event.target)) return;
      surfaceTapRef.current = {
        touch: event.pointerType !== "mouse",
        hidden: frame.dataset.controls === "hidden",
        menu: menuOpenRef.current,
      };
    };
    window.addEventListener("pointerdown", record, true);
    return () => window.removeEventListener("pointerdown", record, true);
  }, []);

  const activeMaster = useMemo(
    () => playableMasters.find((m) => m.id === activeMasterId),
    [activeMasterId, playableMasters],
  );
  // Capability rejection unmounts the video; manual selection mounts a new one.
  const viewing = usePlayerViewing(videoRef, shellRef, Boolean(activeMaster));
  const clock = useVideoClock(videoRef, Boolean(activeMaster));

  useEffect(() => {
    // Navigating to a different project starts a fresh automatic selection.
    linkTimeConsumed.current = false;
    manualSelectionRef.current = Boolean(initialSelection);
    fallbackAttemptedRef.current = false;
    setStandardRange(false);
  }, [videoProjectId, initialSelection]);

  useEffect(() => {
    if (manualSelectionRef.current) return;
    const controller = new AbortController();
    let cancelled = false;
    const probe = document.createElement("video");
    const device = detectCapabilities();
    // A slow manifest must use the same SDR fallback as completed capability detection.
    const fallback = getDefaultMaster(playableMasters.filter(isSdrMaster));
    setSelectionReady(false);
    setPlaybackState("loading");
    const timer = playableMasters.length > 1 ? setTimeout(() => {
      controller.abort();
      if (!cancelled && !manualSelectionRef.current) { setActiveMasterId(fallback?.id); setSelectionReady(true); }
    }, 5000) : undefined;
    void selectAutomaticMaster(playableMasters, {
      hdrDisplay: device.hdr, nativeHls: device.nativeHls,
      canPlayType: type => probe.canPlayType(type),
      mseSupports: type => typeof MediaSource !== "undefined" && MediaSource.isTypeSupported(type),
      decodingInfo: navigator.mediaCapabilities?.decodingInfo?.bind(navigator.mediaCapabilities),
      manifest: async (master, signal) => {
        const response = await fetch(mediaUrl(master.hls_url), { signal });
        if (!response.ok) throw new Error("无法读取播放清单。");
        const text = await response.text();
        if (text.length > 131072) throw new Error("播放清单过大。");
        return text;
      }
    }, controller.signal).then(selected => {
      if (cancelled || controller.signal.aborted || manualSelectionRef.current) return;
      setActiveMasterId(selected?.id); setSelectionReady(true);
    }).finally(() => clearTimeout(timer));
    return () => { cancelled = true; controller.abort(); clearTimeout(timer); };
  }, [playableMasters]);

  useEffect(() => {
    mountedRef.current = true;
    setCapabilities(detectCapabilities());
    return () => { mountedRef.current = false; };
  }, []);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;

    const onPlaying = () => {
      setPlaybackState("playing");
      if (lastLoadSnapshotRef.current) lastLoadSnapshotRef.current.wasPlaying = true;
      const master = currentMasterRef.current;
      if (!videoProjectId || !master || trackedPlaysRef.current.has(master.id)) {
        return;
      }

      trackedPlaysRef.current.add(master.id);
      trackAnalyticsEvent({
        eventType: "play",
        itemType: "video",
        itemId: videoProjectId,
        masterId: master.id,
        dedupeKey: `play:video:${videoProjectId}:${master.id}`,
        dedupeMs: 2000,
      });
    };
    const onPause = () => {
      setPlaybackState("paused");
      if (!video.error && !loadingMasterRef.current && lastLoadSnapshotRef.current) {
        lastLoadSnapshotRef.current.wasPlaying = false;
      }
    };
    const onWaiting = () =>
      setPlaybackState((s) => (s === "playing" ? "loading" : s));

    video.addEventListener("playing", onPlaying);
    video.addEventListener("pause", onPause);
    video.addEventListener("waiting", onWaiting);

    return () => {
      video.removeEventListener("playing", onPlaying);
      video.removeEventListener("pause", onPause);
      video.removeEventListener("waiting", onWaiting);
    };
  }, [videoProjectId, activeMaster?.id]);

  const capturePlaybackSnapshot = useCallback(
    (
      targetMasterId: number,
      sourceSnapshot?: PlaybackSnapshot | null,
    ): PlaybackSnapshot => {
      const video = videoRef.current;
      const requestId = loadRequestIdRef.current + 1;
      loadRequestIdRef.current = requestId;

      return {
        targetMasterId,
        requestId,
        time: sourceSnapshot?.time ?? playbackTime(video),
        wasPlaying: sourceSnapshot?.wasPlaying ?? Boolean(video && !video.paused && !video.ended),
      };
    },
    [],
  );

  /** Hold the outgoing SDR picture while `requestId` loads; HDR is never turned into an SDR still. */
  const holdFreezeFrame = useCallback((requestId: number) => {
    const canvas = freezeRef.current;
    const video = videoRef.current;
    if (!canvas || !video) return;
    if (freezeOwnerRef.current !== null) {
      // Already holding the last real picture: the newest request now owns it.
      freezeOwnerRef.current = requestId;
      return;
    }
    const outgoing = currentMasterRef.current;
    // A load still in flight has no trustworthy frame to hold.
    if (!outgoing || !isSdrMaster(outgoing) || settlingRequestRef.current !== null || video.error) return;
    if (!captureVideoFrame(video, canvas)) return;
    canvas.dataset.visible = "true";
    freezeOwnerRef.current = requestId;
  }, []);

  /** Release the held picture; with a request id, only if that request still owns it. */
  const releaseFreezeFrame = useCallback((requestId?: number) => {
    if (requestId !== undefined && freezeOwnerRef.current !== requestId) return;
    freezeOwnerRef.current = null;
    const canvas = freezeRef.current;
    if (!canvas) return;
    delete canvas.dataset.visible;
    releaseCanvas(canvas);
  }, []);

  const completeUserSwitch = useCallback((requestId: number) => {
    const pending = userSwitchRef.current;
    if (!pending || pending.requestId !== requestId) return;
    userSwitchRef.current = null;
    setUserSwitch(null);
    setSwitchedLabel(pending.label);
    if (switchedTimerRef.current !== null) window.clearTimeout(switchedTimerRef.current);
    switchedTimerRef.current = window.setTimeout(() => {
      switchedTimerRef.current = null;
      setSwitchedLabel(null);
    }, SWITCHED_HINT_MS);
  }, []);

  const handleFatalPlaybackError = useCallback(
    async (loadError: unknown) => {
      const failedMaster = currentMasterRef.current;
      const failedSnapshot = lastLoadSnapshotRef.current;
      const sdrFallback = getSdrFallback(playableMasters, failedMaster);
      if (!mountedRef.current) return;

      setPlaybackState("error");
      manualSelectionRef.current = true;
      // Errors are shown at once: no held picture, no pending "switching" claim.
      settlingRequestRef.current = null;
      releaseFreezeFrame();
      userSwitchRef.current = null;
      setUserSwitch(null);

      if (
        sdrFallback &&
        failedMaster &&
        sdrFallback.id !== failedMaster.id &&
        !fallbackAttemptedRef.current
      ) {
        fallbackAttemptedRef.current = true;
        const video = videoRef.current;
        const snapshot = failedSnapshot && video && video.readyState >= 1
          ? { ...failedSnapshot, time: playbackTime(video) }
          : failedSnapshot;
        pendingPlaybackRef.current = capturePlaybackSnapshot(sdrFallback.id, snapshot);
        setError(null);
        setPlaybackNotice(`${failedMaster.label} 无法播放，已改用 ${sdrFallback.label}。`);
        setActiveMasterId(sdrFallback.id);
        return;
      }

      setError(playbackErrorMessage(loadError));
    },
    [capturePlaybackSnapshot, playableMasters, releaseFreezeFrame],
  );

  useEffect(() => {
    playbackErrorHandlerRef.current = handleFatalPlaybackError;
  }, [handleFatalPlaybackError]);

  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();
    mountedRef.current = true;

    async function loadMaster() {
      const video = videoRef.current;
      if (!video || !activeMaster || !selectionReady) return;

      const pendingSnapshot = pendingPlaybackRef.current;
      const snapshot =
        pendingSnapshot?.targetMasterId === activeMaster.id
          ? pendingSnapshot
          : capturePlaybackSnapshot(activeMaster.id);
      // Feed deep-link seeks into the same bounded load/seek correction as master switches.
      if (!linkTimeConsumed.current) snapshot.time = startTime ?? 0;
      const source = mediaUrl(activeMaster.hls_url);

      if (pendingSnapshot?.targetMasterId === activeMaster.id) {
        pendingPlaybackRef.current = null;
      }

      lastLoadSnapshotRef.current = snapshot;
      currentMasterRef.current = activeMaster;
      loadingMasterRef.current = true;
      settlingRequestRef.current = snapshot.requestId;
      if (mountedRef.current) {
        setPlaybackState("loading");
        setLoadPath(null);
        setAudioTracks([]);
        setError(null);
      }

      try {
        const shakaModule = await import("shaka-player/dist/shaka-player.compiled.js");
        const shaka = (
          "default" in shakaModule ? shakaModule.default : shakaModule
        ) as ShakaNamespace;

        if (cancelled || !mountedRef.current) return;

        if (!polyfillInstalledRef.current) {
          shaka.polyfill.installAll();
          polyfillInstalledRef.current = true;
        }

        if (!shaka.Player.isBrowserSupported()) {
          throw new Error("这个浏览器不支持本站使用的 Shaka Player。");
        }

        if (playerRef.current && playerVideoRef.current !== video) {
          await playerRef.current.destroy();
          playerRef.current = null;
        }
        if (!playerRef.current) {
          const player = new shaka.Player(video);
          player.configure({
            streaming: {
              retryParameters: {
                maxAttempts: 2,
                baseDelay: 500,
                backoffFactor: 2,
                fuzzFactor: 0.5,
                timeout: 12000,
              },
            },
          });
          player.addEventListener("error", (event) => {
            if (playerRef.current !== player) return;
            const detail = "detail" in event ? event.detail : null;
            if (detail && typeof detail === "object" && "severity" in detail && detail.severity === 1) return;
            void playbackErrorHandlerRef.current(detail);
          });
          // Shaka reports the actual selection for both MSE and native HLS.
          const syncAudio = () => {
            if (playerRef.current === player && !loadingMasterRef.current) setAudioTracks(player.getAudioTracks());
          };
          player.addEventListener("audiotrackschanged", syncAudio);
          player.addEventListener("audiotrackchanged", syncAudio);
          playerRef.current = player;
          playerVideoRef.current = video;
        }

        const device = detectCapabilities();
        // An HEVC decoder can pass canPlayType yet fail when seeking into an
        // open GOP. Prefer the closed-GOP variant on MSE-only platforms.
        // This is a preference, so single-variant masters remain playable.
        const hevcSdr = isSdrMaster(activeMaster) &&
          (activeMaster.source_format?.codec === "hevc" || /hevc|h\.?265/i.test(activeMaster.codec ?? ""));
        playerRef.current.configure({
          preferredVideo: hevcSdr ? [{
            codec: device.nativeHls && device.hevc ? "hvc1" : "avc1", hdrLevel: "SDR", label: "", role: "", layout: ""
          }] : undefined,
          streaming: { preferNativeHls: isHdrVideo(activeMaster) && device.nativeHls },
          // Dolby fMP4 carries presentation timestamps. In MSE sequence mode a
          // muxed audio/video fragment can land one segment past the requested time.
          // Shaka restores its platform default on the next non-Dolby master.
          manifest: { hls: { sequenceMode: hasDolbySignal(activeMaster) ? false : undefined } },
        });
        // Native HLS can present its paused frame before load() resolves. Observe from
        // this source's metadata event so a refused play() does not lose that evidence.
        let firstPresented: ReturnType<typeof waitForPresentedFrame> | null = null;
        const observeFirstFrame = () => {
          firstPresented = waitForPresentedFrame(video, { signal: controller.signal });
        };
        video.addEventListener("loadedmetadata", observeFirstFrame, { once: true });
        try {
          await playerRef.current.load(source, snapshot.time > 0 ? snapshot.time : null);
        } finally {
          video.removeEventListener("loadedmetadata", observeFirstFrame);
        }
        if (
          cancelled ||
          !mountedRef.current ||
          snapshot.requestId !== loadRequestIdRef.current
        ) {
          return;
        }
        loadingMasterRef.current = false;
        setAudioTracks(playerRef.current.getAudioTracks());
        // Read the path Shaka actually loaded; preferNativeHls is only a request.
        const mode = playerRef.current.getLoadMode();
        if (mode === shaka.Player.LoadMode.SRC_EQUALS) setLoadPath("原生 HLS");
        if (mode === shaka.Player.LoadMode.MEDIA_SOURCE) {
          const playing = playerRef.current.getVariantTracks().find(track => track.active);
          const compatible = hevcSdr && activeMaster.processing_mode === "copy" && playing?.videoCodec?.startsWith("avc1");
          setLoadPath(compatible ? "Shaka / MSE · H.264 兼容播放" : "Shaka / MSE");
        }

        let correctedPosition = false;
        if (snapshot.time > 0 && Number.isFinite(snapshot.time)) {
          const nextTime = clampPlaybackTime(snapshot.time, video.duration);
          if (Math.abs(video.currentTime - nextTime) > 0.35) {
            video.currentTime = nextTime;
            correctedPosition = true;
          }
        }

        // Loaded is not shown: wait (bounded) until the new master presents a frame at the
        // target time, independently of play(), which may be refused or stall.
        const presented = !correctedPosition && firstPresented
          ? firstPresented
          : waitForPresentedFrame(video, { signal: controller.signal });

        if (snapshot.wasPlaying) {
          // play() can stay pending during a stall. It must never block the bounded
          // frame wait, and a late result from an abandoned load cannot update the UI.
          const stillCurrent = () => !cancelled && mountedRef.current && snapshot.requestId === loadRequestIdRef.current;
          void video.play().then(
            () => { if (stillCurrent()) setPlaybackState(video.paused ? "ready" : "playing"); },
            () => { if (stillCurrent()) setPlaybackState("ready"); },
          );
        }

        let frame = await presented;
        if (cancelled || !mountedRef.current || snapshot.requestId !== loadRequestIdRef.current) return;
        // An early seek, issued before any media data is buffered, can land at 0 (seen in
        // WebKit MSE). Check the presented position once and correct it before releasing.
        if (snapshot.time > 0 && video.readyState >= 2 && !video.seeking) {
          const target = clampPlaybackTime(snapshot.time, video.duration);
          if (Math.abs(video.currentTime - target) > 0.35) {
            video.currentTime = target;
            frame = await waitForPresentedFrame(video, { signal: controller.signal });
            if (cancelled || !mountedRef.current || snapshot.requestId !== loadRequestIdRef.current) return;
          }
        }
        if (settlingRequestRef.current === snapshot.requestId) settlingRequestRef.current = null;
        releaseFreezeFrame(snapshot.requestId);
        // A second seek can also fail: a picture at the wrong time is not a completed
        // switch. Release the hold without claiming success when position is unconfirmed.
        const positionConfirmed = snapshot.time <= 0 ||
          Math.abs(video.currentTime - clampPlaybackTime(snapshot.time, video.duration)) <= 0.35;
        if ((frame === "frame" || frame === "ready") && positionConfirmed) {
          // Failed/canceled loads must leave the deep-link position available to retry.
          linkTimeConsumed.current = true;
          setPlaybackState(video.paused ? "ready" : "playing");
          completeUserSwitch(snapshot.requestId);
        } else if (userSwitchRef.current?.requestId === snapshot.requestId) {
          userSwitchRef.current = null;
          setUserSwitch(null);
          // A conservative timeout is not a success claim, but a decoded, settled
          // paused image must not leave a permanent generic loading hint either.
          if (video.readyState >= 2 && !video.seeking) setPlaybackState(video.paused ? "ready" : "playing");
        }
      } catch (loadError) {
        if (
          cancelled ||
          !mountedRef.current ||
          snapshot.requestId !== loadRequestIdRef.current
        ) {
          return;
        }

        loadingMasterRef.current = false;
        if (settlingRequestRef.current === snapshot.requestId) settlingRequestRef.current = null;
        releaseFreezeFrame(snapshot.requestId);
        await handleFatalPlaybackError(loadError);
      }
    }

    void loadMaster();
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [activeMaster, capturePlaybackSnapshot, completeUserSwitch, handleFatalPlaybackError, releaseFreezeFrame, reloadNonce, selectionReady, startTime]);

  useEffect(() => {
    return () => {
      void playerRef.current?.destroy();
      playerRef.current = null;
      releaseFreezeFrame();
      if (switchedTimerRef.current !== null) window.clearTimeout(switchedTimerRef.current);
    };
  }, [releaseFreezeFrame]);

  // Loading feedback only for loads that outlast the threshold; errors replace it at once.
  useEffect(() => {
    if (playbackState !== "loading") {
      setLoadingHint(false);
      return;
    }
    const timer = window.setTimeout(() => setLoadingHint(true), LOADING_HINT_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [playbackState]);

  const statusText = loadingHint
    ? switchTarget ? `正在切换到 ${switchTarget}` : "正在加载"
    : switchedLabel ? `已切换到 ${switchedLabel}` : null;
  // Only switch progress is announced; buffering would make the live region chatty.
  const announcement = loadingHint && switchTarget
    ? `正在切换到 ${switchTarget}`
    : !loadingHint && switchedLabel ? `已切换到 ${switchedLabel}` : "";

  const statusKind = loadingHint ? "busy" : "done";
  // Remember the last text so the chip can fade out with it; while visible it renders live.
  useEffect(() => {
    if (statusText) setStatusChip({ text: statusText, kind: statusKind });
  }, [statusKind, statusText]);

  useLayoutEffect(() => {
    intendedMasterIdRef.current = activeMasterId;
    // A burst of switches that ends on the master already on screen starts no load, so the
    // held frame and pending hint are released here instead of by loadMaster.
    // Retry and SDR fallback snapshots are left to loadMaster.
    const pending = pendingPlaybackRef.current;
    if (
      !pending ||
      userSwitch?.requestId !== pending.requestId ||
      userSwitchRef.current?.requestId !== pending.requestId ||
      pending.targetMasterId !== activeMasterId ||
      pending.targetMasterId !== currentMasterRef.current?.id ||
      settlingRequestRef.current !== null
    ) {
      return;
    }
    pendingPlaybackRef.current = null;
    releaseFreezeFrame(pending.requestId);
    userSwitchRef.current = null;
    setUserSwitch(null);
  }, [activeMasterId, releaseFreezeFrame, userSwitch]);

  const switchMaster = useCallback((master: VideoMaster) => {
    if (master.processing_mode === "bilibili") {
      openEmbed(master.id);
      return;
    }
    // A slow automatic probe must never override an explicit user choice.
    manualSelectionRef.current = true;
    setSelectionReady(true);
    if (master.id === intendedMasterIdRef.current) return;
    intendedMasterIdRef.current = master.id;

    fallbackAttemptedRef.current = false;
    setPlaybackNotice(null);
    // Mid-switch, the element is between sources; keep the time and play intent of the
    // request in flight rather than reading the half-loaded video.
    const inFlight = settlingRequestRef.current !== null ? lastLoadSnapshotRef.current : null;
    const snapshot = capturePlaybackSnapshot(master.id, inFlight);
    pendingPlaybackRef.current = snapshot;
    holdFreezeFrame(snapshot.requestId);
    userSwitchRef.current = { requestId: snapshot.requestId, label: master.label, time: snapshot.time };
    setUserSwitch(userSwitchRef.current);
    setSwitchedLabel(null);
    // A batched B→A→B while B is still loading leaves activeMasterId unchanged,
    // but invalidates B's old request. Start its replacement even without an ID change.
    if (master.id === currentMasterRef.current?.id && settlingRequestRef.current !== null) {
      setReloadNonce((value) => value + 1);
    }
    setActiveMasterId(master.id);
  }, [capturePlaybackSnapshot, holdFreezeFrame, openEmbed]);

  const retry = useCallback(() => {
    if (activeMaster) {
      fallbackAttemptedRef.current = false;
      setPlaybackNotice(null);
      pendingPlaybackRef.current = capturePlaybackSnapshot(activeMaster.id);
      setReloadNonce((value) => value + 1);
    }
  }, [activeMaster, capturePlaybackSnapshot]);

  // While a load settles, the element is between sources and its own position is not the
  // one the viewer sees. A seek then retargets that load (and any switch queued behind
  // it), which seeks there itself once it can; the bar shows the new target meanwhile.
  const loadTargets = useCallback(() => [
    settlingRequestRef.current !== null ? lastLoadSnapshotRef.current : null,
    pendingPlaybackRef.current,
  ].filter((snapshot): snapshot is PlaybackSnapshot => snapshot !== null), []);

  const playbackPosition = useCallback(
    () => loadTargets().at(-1)?.time ?? playbackTime(videoRef.current),
    [loadTargets],
  );

  const seekTo = useCallback((time: number) => {
    const video = videoRef.current;
    if (!video || !Number.isFinite(time)) return;
    const targets = loadTargets();
    if (!targets.length) {
      video.currentTime = time;
      return;
    }
    const target = Math.max(time, RETARGET_START_SECONDS);
    for (const snapshot of targets) snapshot.time = target;
    // Past load(), the element can seek now; the load's check then finds it in place.
    if (settlingRequestRef.current !== null && !loadingMasterRef.current) video.currentTime = target;
    if (userSwitchRef.current) {
      userSwitchRef.current = { ...userSwitchRef.current, time: target };
      setUserSwitch(userSwitchRef.current);
    }
  }, [loadTargets]);

  if (!activeMaster) {
    return (
      <div className="player-shell empty-state" role="status">
        <p>
          {playableMasters.length
            ? "没有确认到这台设备能直接播放的母版，请手动选择一个版本。"
            : unavailablePlayback(masters).message}
        </p>
        {versions.map(master => <button key={master.id} type="button" onClick={() => switchMaster(master)}>{master.label}</button>)}
        {addMaster && device ? (
    <Link className="master-add" href={addMaster.href}>
      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.25" strokeLinecap="round" aria-hidden="true">
        <path d="M12 5v14M5 12h14" />
      </svg>
      {addMaster.label}
    </Link>
        ) : null}
      </div>
    );
  }

  const hdr = isHdrVideo(activeMaster);
  const hdrWarning =
    capabilities && hdr && !capabilities.hdr
      ? "浏览器未报告 HDR 显示能力。"
      : null;
  const dolby = hasDolbySignal(activeMaster);
  const localRangeControl = hdr && capabilities?.rangeLimit && viewing.surface === "page";
  const systemSurface = { page: "系统动态范围（同片对照不可用）", "native-fullscreen": "由系统全屏管理",
    "picture-in-picture": "由画中画窗口管理", remote: "由投放设备管理" }[viewing.surface];

  const resolutionLabel = masterResolution(activeMaster);
  const audioIndex = audioTracks.findIndex(track => track.active);
  const audioLabels = audioTracks.map((track, index) => [track.label || `音轨 ${index + 1}`,
    track.language !== "und" && track.language].filter(Boolean).join(" · "));
  const dolbyProfileVersion = formatDolbyProfileVersion(
    activeMaster.dolby_profile,
    activeMaster.dolby_compatibility_id,
  );

  // The bar stays while paused, while the master menu is open, while keyboard focus is
  // on a control in the player, and for 2.5 s after the last pointer or key activity
  // with the mouse over the picture.
  const controlsVisible = !viewing.playing || menuOpen || viewing.focusHeld || (!viewing.idle && !pointerAway);
  const trackPointer = (event: ReactPointerEvent) => {
    if (event.pointerType === "mouse") setPointerAway(false);
  };

  return (
    <section
      ref={shellRef}
      tabIndex={-1}
      className={`player-shell${viewing.immersive ? " player-immersive" : ""}`}
      data-player-fullscreen={viewing.fullscreen}
      data-media-save={visitor ? "viewer" : undefined}
      data-controls-idle={viewing.idle}
      data-playing={viewing.playing}
      aria-label="视频播放器"
      onKeyDown={(event) => {
        if (event.target instanceof Element && event.target.closest(".media-save-notice")) return;
        setPointerAway(false);
        // 1–3 pick a master while focus is inside the player, and close the menu as a
        // click on an option does (the menu itself returns focus it held to the trigger).
        const shortcut = masterShortcutIndex(event.nativeEvent, versions.length);
        if (shortcut !== null) {
          event.preventDefault();
          switchMaster(versions[shortcut]);
          setMenuOpen(false);
          return;
        }
        // The master menu owns its own arrows and Escape.
        if (event.target instanceof Element && event.target.closest(".player-version-menu")) return;
        const action = playerKeyAction(event.nativeEvent);
        if (!action) return;
        event.preventDefault();
        const video = videoRef.current;
        if (action.kind === "seek" && video) seekTo(seekTarget(playbackPosition(), action.by, video.duration));
        else runPlayerKeyAction(video, action);
      }}
    >
      <div className="player-layout">
        <div className="player-main">
          <div
            ref={frameRef}
            className="player-frame"
            data-state={playbackState}
            data-controls={controlsVisible ? "shown" : "hidden"}
            data-vt="cover"
            onPointerEnter={trackPointer}
            onPointerMove={trackPointer}
            onPointerLeave={(event) => { if (event.pointerType === "mouse") setPointerAway(true); }}
          >
            {/* The site draws its own controls, so no browser adds a second, video-only
                fullscreen button; whole-player fullscreen keeps the bar and the masters. */}
            <video
              ref={videoRef}
              data-master-id={mixed ? activeMaster.id : undefined}
              className="video-player"
              data-media-save={visitor ? "surface" : undefined}
              draggable={visitor || undefined}
              controlsList="nodownload"
              data-range-limit={localRangeControl && standardRange ? "standard" : "no-limit"}
              tabIndex={-1}
              x-webkit-airplay="allow"
              onClick={(event) => {
                const tap = surfaceTapRef.current;
                if (event.detail <= 1) appliedClickRef.current = null;
                // A tap that closed the master menu, or a touch that only brought the bar
                // back, does not also pause the picture.
                if (tap.menu || (tap.touch && tap.hidden)) return;
                if (tap.touch) {
                  togglePlayback(videoRef.current);
                  return;
                }
                cancelSurfaceClick();
                if (event.detail > 1) return;
                const video = event.currentTarget;
                surfaceClickTimerRef.current = window.setTimeout(() => {
                  surfaceClickTimerRef.current = null;
                  if (video !== videoRef.current) return;
                  appliedClickRef.current = { paused: video.paused || video.ended, time: video.currentTime };
                  togglePlayback(video);
                }, SINGLE_CLICK_DELAY_MS);
              }}
              onDoubleClickCapture={(event) => {
                event.preventDefault();
                event.stopPropagation();
                cancelSurfaceClick();
                // The OS double-click interval is not exposed to the page. A slow native
                // double-click can arrive after the first click acted. Restore its intent
                // and, for a paused frame, its position before switching the viewing mode.
                const applied = appliedClickRef.current;
                appliedClickRef.current = null;
                const video = event.currentTarget;
                if (!surfaceTapRef.current.touch && applied) {
                  if (applied.paused) {
                    video.pause();
                    if (video.currentTime !== applied.time) video.currentTime = applied.time;
                  } else if (video.paused) {
                    void video.play().catch(() => {});
                  }
                }
                void viewing.toggleFullscreen();
              }}
              onContextMenu={(event) => event.preventDefault()}
              playsInline
              poster={poster || undefined}
              aria-label={`视频：${activeMaster.label}`}
              preload="metadata"
              onError={event => {
                const failure = event.currentTarget.error;
                const mediaErrors: Record<number, string> = { 1: "媒体加载已中止。", 2: "读取媒体时发生网络错误。",
                  3: "浏览器无法解码这个视频流。", 4: "浏览器不支持该媒体来源或格式。" };
                void handleFatalPlaybackError(new Error(failure?.message || mediaErrors[failure?.code ?? 0] || "媒体加载失败。"));
              }}
            />
            <canvas ref={freezeRef} className={styles.freeze} aria-hidden="true" />
            <p
              className={styles.status}
              data-visible={Boolean(statusText)}
              data-kind={statusText ? statusKind : statusChip?.kind}
              aria-hidden="true"
            >
              {statusText ?? statusChip?.text}
            </p>
            {clock.paused && !clock.started && playbackState !== "error" ? (
              <span className="player-center-play" aria-hidden="true"><PlayGlyph /></span>
            ) : null}
            <PlayerControls
              videoRef={videoRef}
              clock={clock}
              heldTime={userSwitch?.time ?? null}
              onSeek={seekTo}
              visible={controlsVisible}
              audioControl={audioTracks.length > 1 && <label className="player-audio-picker">音轨
                <select aria-label="播放音轨" title={audioLabels[audioIndex]} value={audioIndex} onChange={event => {
                  const track = audioTracks[Number(event.target.value)];
                  if (track && !loadingMasterRef.current) playerRef.current?.selectAudioTrack(track);
                }}>
                  {audioLabels.map((label, index) => <option value={index} key={index}>{label}</option>)}
                </select>
              </label>}
              masters={versions}
              showMasterMenu={!mixed || viewing.fullscreen || viewing.immersive}
              activeMaster={activeMaster}
              hdrUnsupported={(master) => Boolean(capabilities && !capabilities.hdr && isHdrVideo(master))}
              onSelect={switchMaster}
              addMaster={addMaster && device ? addMaster : null}
              menuOpen={menuOpen}
              onMenuOpenChange={setMenuOpen}
              infoOpen={infoOpen}
              onToggleInfo={() => setInfoOpen((open) => !open)}
              fullscreen={viewing.fullscreen}
              onToggleFullscreen={() => void viewing.toggleFullscreen()}
            />
          </div>
          {mixed && !viewing.fullscreen && !viewing.immersive ? <VersionPicker
            versions={versions} activeId={activeMaster.id} onSelect={switchMaster} addMaster={addMaster} /> : null}
          <p className={styles.srOnly} role="status" aria-live="polite">
            {announcement}
          </p>

          {/* Playback Info shows stream/device details; source provenance stays in upload results. */}
          <aside
            className={infoOpen ? "player-info-panel open" : "player-info-panel"}
            id="player-info-panel"
            aria-hidden={!infoOpen}
          >
            <div className="info-panel-header">
              <div>
                <h2>播放信息</h2>
                <p className="info-panel-master">{activeMaster.label}</p>
              </div>
              <button
                className="info-close"
                onClick={() => setInfoOpen(false)}
                type="button"
                aria-label="关闭播放信息"
              >
                关闭
              </button>
            </div>

            <div className="info-panel-body">
              <div className="info-section info-section-master">
                <h3>当前母版</h3>
                <dl className="tech-grid" aria-label="当前母版的技术信息">
                  <div><dt>播放格式</dt><dd>{playbackFormat(activeMaster)}</dd></div>
                  <div><dt>编码</dt><dd>{activeMaster.codec || NOT_RECORDED}</dd></div>
                  <div><dt>分辨率</dt><dd>{resolutionLabel || NOT_RECORDED}</dd></div>
                  <div><dt>显示色域</dt><dd>{formatDisplayGamut(activeMaster)}</dd></div>
                  <div><dt>色彩空间</dt><dd>{activeMaster.color_space || NOT_RECORDED}</dd></div>
                  <div><dt>原色</dt><dd>{activeMaster.color_primaries || NOT_RECORDED}</dd></div>
                  <div><dt>传递函数</dt><dd>{activeMaster.color_transfer || activeMaster.transfer_function || NOT_RECORDED}</dd></div>
                  <div><dt>矩阵系数</dt><dd>{activeMaster.matrix_coefficients || NOT_RECORDED}</dd></div>
                  <div><dt>信号范围</dt><dd>{activeMaster.color_range || NOT_RECORDED}</dd></div>
                  <div><dt>HLS 范围</dt><dd>{activeMaster.hls_video_range || NOT_RECORDED}</dd></div>
                  <div><dt>像素格式</dt><dd>{activeMaster.pixel_format || NOT_RECORDED}</dd></div>
                  <div><dt>色度位置</dt><dd>{activeMaster.chroma_location || NOT_RECORDED}</dd></div>
                  <div>
                    <dt>位深</dt>
                    <dd>{activeMaster.bit_depth ? `${activeMaster.bit_depth}-bit` : NOT_RECORDED}</dd>
                  </div>
                  <div><dt>处理方式</dt><dd>{activeMaster.processing_mode || NOT_RECORDED}</dd></div>
                  <div><dt>验证状态</dt><dd>{activeMaster.verification_status || NOT_RECORDED}</dd></div>
                  {dolby ? (
                    <>
                      <div><dt>杜比视界 Profile</dt><dd>{dolbyProfileVersion || NOT_RECORDED}</dd></div>
                      <div><dt>杜比视界 Level</dt><dd>{activeMaster.dolby_level || NOT_RECORDED}</dd></div>
                      <div><dt>兼容 ID</dt><dd>{activeMaster.dolby_compatibility_id || NOT_RECORDED}</dd></div>
                      <div><dt>RPU</dt><dd>{formatPresent(activeMaster.dolby_rpu_present)}</dd></div>
                      <div><dt>EL</dt><dd>{formatPresent(activeMaster.dolby_el_present)}</dd></div>
                      <div><dt>BL</dt><dd>{formatPresent(activeMaster.dolby_bl_present)}</dd></div>
                    </>
                  ) : null}
                </dl>
              </div>

              {capabilities ? (
                <div className="info-section info-section-device">
                  <h3>本次播放</h3>
                  <dl className="capability-grid">
                    <div><dt>加载路径</dt><dd>{loadPath ?? "尚未确认"}</dd></div>
                    {hdr ? <div>
                      <dt>页面显示上限</dt>
                      <dd>{localRangeControl ? (
                        <select aria-label="页面显示上限" className={styles.rangeSelect}
                          value={standardRange ? "standard" : "no-limit"}
                          onChange={event => setStandardRange(event.target.value === "standard")}>
                          <option value="no-limit">系统动态范围</option>
                          <option value="standard">限制到标准动态范围</option>
                        </select>
                      ) : systemSurface}</dd>
                    </div> : null}
                    {dolby ? <div><dt>屏幕 Dolby Vision 状态</dt><dd>终端未报告</dd></div> : null}
                  </dl>
                  <h3>本机能力</h3>
                  <dl className="capability-grid" aria-label="这台设备的播放能力">
                    <div>
                      <dt>HDR 显示</dt>
                      <dd>{capabilities.hdr ? "可能支持" : "未检测到"}</dd>
                    </div>
                    <div>
                      <dt>P3 色域</dt>
                      <dd>{capabilities.p3 ? "支持" : "不支持"}</dd>
                    </div>
                    <div>
                      <dt>Rec.2020</dt>
                      <dd>{capabilities.rec2020 ? "支持" : "不支持"}</dd>
                    </div>
                    <div>
                      <dt>HEVC</dt>
                      <dd>{capabilities.hevc ? "可能支持" : "未知"}</dd>
                    </div>
                    <div>
                      <dt>原生 HLS</dt>
                      <dd>{capabilities.nativeHls ? "支持" : "不支持"}</dd>
                    </div>
                  </dl>
                  <a className="info-support-link" href="/support#playback-select" data-native-navigation>
                    本站如何按设备选择母版
                  </a>
                </div>
              ) : null}
            </div>
          </aside>

          {hdrWarning ? (
            <p className="player-warning" role="alert">
              {hdrWarning}{" "}
              <a href="/support#playback-select" data-native-navigation>为什么会这样</a>
            </p>
          ) : null}

          {error ? (
            <div
              className={playbackState === "error" ? "player-error" : "player-warning"}
              role="alert"
            >
              {/* Say what happened and what to do; the decoder's own message is the detail. */}
              <p>{versions.length > 1 ? "这个版本暂时无法播放。可以重试，或切换到其他版本。" : "这个母版暂时无法播放。可以重试。"}</p>
              <p className="player-error-detail">{error}</p>
              {playbackState === "error" ? (
                <button
                  type="button"
                  onClick={retry}
                  className="retry-button"
                  aria-label="重试播放"
                >
                  重试
                </button>
              ) : null}
            </div>
          ) : null}
          {playbackNotice ? (
            <p className="player-warning" role="status">
              {playbackNotice}{" "}
              <a href="/support#playback-recover" data-native-navigation>回退是怎么决定的</a>
            </p>
          ) : null}
        </div>

      </div>
      {visitor && <MediaSaveNotice scopeRef={shellRef} />}
    </section>
  );
}

function formatDisplayGamut(master: VideoMaster) {
  if (master.display_gamut === "bt2020") return "BT.2020";
  if (master.display_gamut === "p3_d65") return "P3-D65(smpte432)";
  if (master.display_gamut === "dci_p3") return "DCI-P3(smpte431)";
  if (master.display_gamut === "bt709") return "BT.709";
  return master.color_space || master.display_gamut || NOT_RECORDED;
}

/** A field the CMS never recorded for this master. */
const NOT_RECORDED = "—";

function formatPresent(value: boolean | number | null) {
  if (value === null || value === undefined) return NOT_RECORDED;
  return value === true || value === 1 ? "有" : "无";
}

function playbackTime(video: HTMLVideoElement | null) {
  if (!video || !Number.isFinite(video.currentTime)) return 0;
  return Math.max(video.currentTime, 0);
}

function clampPlaybackTime(time: number, duration: number) {
  if (!Number.isFinite(duration) || duration <= 0) return time;
  return Math.min(time, Math.max(duration - 0.25, 0));
}

function formatDolbyProfileVersion(profile: string | null, compatibilityId: string | null) {
  const normalizedProfile = normalizeNumberLabel(profile);
  if (!normalizedProfile) return null;

  if (normalizedProfile.includes(".")) {
    return normalizedProfile;
  }

  if (normalizedProfile === "8") {
    const normalizedCompatibility = normalizeNumberLabel(compatibilityId);
    if (normalizedCompatibility === "1") return "8.1";
    if (normalizedCompatibility === "2") return "8.2";
    if (normalizedCompatibility === "4") return "8.4";
  }

  return normalizedProfile;
}

function normalizeNumberLabel(value: string | number | null | undefined) {
  const text = String(value ?? "").trim();
  if (!text) return "";

  const match = text.match(/[0-9]+(?:\.[0-9]+)?/);
  if (!match) return text;

  return match[0]
    .split(".")
    .map((part) => String(Number(part)))
    .join(".");
}

function detectCapabilities(): DeviceCapabilities {
  if (typeof window === "undefined") {
    return { hdr: false, p3: false, rec2020: false, hevc: false, nativeHls: false, rangeLimit: false };
  }

  const video = document.createElement("video");

  return {
    hdr: Boolean(window.matchMedia?.("(video-dynamic-range: high)")?.matches ||
      window.matchMedia?.("(dynamic-range: high)")?.matches),
    p3: window.matchMedia?.("(color-gamut: p3)")?.matches ?? false,
    rec2020: window.matchMedia?.("(color-gamut: rec2020)")?.matches ?? false,
    hevc:
      video.canPlayType('video/mp4; codecs="hvc1.1.6.L93.B0"') !== "" ||
      video.canPlayType('video/mp4; codecs="hev1.1.6.L93.B0"') !== "",
    nativeHls: video.canPlayType("application/vnd.apple.mpegurl") !== "",
    rangeLimit: Boolean(window.CSS?.supports("dynamic-range-limit", "standard") && window.CSS.supports("dynamic-range-limit", "no-limit")),
  };
}
