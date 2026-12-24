import type { VideoMaster } from "./directus";
import { isPlayableMaster } from "../../../../shared/video-versions.cjs";

export { embeddedVideo, isPlayableMaster } from "../../../../shared/video-versions.cjs";

type PlaybackMaster = Pick<VideoMaster,
  "id" | "type" | "is_default" | "verification_status" | "hls_url" | "derived_from_master_id"
> & Partial<Pick<VideoMaster, "hls_video_range" | "dolby_profile" | "dolby_rpu_present" | "processing_mode" | "file_url" | "status">>;

/** No local upload or processing stage is expected for an embedded video. */
export function unavailablePlayback(masters?: readonly Pick<VideoMaster, "processing_mode">[]) {
  if (!masters?.length) return { label: "还没有版本", message: "这个作品还没有添加播放版本。" };
  if (masters.some(master => master.processing_mode === "bilibili")) {
    return { label: "外链暂不可用", message: "Bilibili 链接或版本状态无效，暂时无法播放。" };
  }
  return { label: "版本处理中", message: "母版还在处理或验证中，暂时没有可以播放的版本。" };
}

export function hasDolbySignal(master: Pick<VideoMaster, "type"> & Partial<Pick<VideoMaster, "dolby_profile" | "dolby_rpu_present">>) {
  return master.type === "dolby_vision" ||
    (master.type === "custom" && Boolean(master.dolby_profile && master.dolby_rpu_present));
}

export function isSdrMaster(master: Pick<PlaybackMaster, "type" | "hls_video_range" | "dolby_profile" | "dolby_rpu_present">) {
  // Custom masters can be SDR; require an explicit range rather than guessing from their label.
  return master.type === "sdr" || (master.type === "custom" && master.hls_video_range === "SDR" && !hasDolbySignal(master));
}

export function playbackErrorMessage(error: unknown) {
  if (error && typeof error === "object") {
    if ("message" in error && typeof error.message === "string" && error.message.trim()) {
      return error.message;
    }
    if ("code" in error && typeof error.code === "number") {
      return `播放失败（Shaka 错误 ${error.code}）。`;
    }
  }
  return "这个母版播放失败。";
}

export function getDefaultMaster<T extends PlaybackMaster>(masters: T[]) {
  const playable = masters.filter(isPlayableMaster);
  return playable.find((master) => master.is_default === true || master.is_default === 1)
    ?? playable.find(isSdrMaster)
    ?? playable[0];
}

export function getSdrFallback<T extends PlaybackMaster>(masters: T[], failedMaster: T | null) {
  if (!failedMaster || isSdrMaster(failedMaster)) return undefined;
  const sdr = masters.filter((master) =>
    isSdrMaster(master) && master.id !== failedMaster.id && isPlayableMaster(master)
  );
  return sdr.find((master) => String(master.derived_from_master_id) === String(failedMaster.id))
    ?? getDefaultMaster(sdr);
}
