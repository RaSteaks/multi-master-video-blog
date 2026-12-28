import type { parseBilibiliVideo } from "./bilibili-video.cjs";

type PlaybackVersion = {
  type: string;
  verification_status: string | null;
  hls_url: string | null;
  processing_mode?: string | null;
  status?: string | null;
  file_url?: string | null;
};

export function acceptsBilibiliLink(master: PlaybackVersion): boolean;
export function embeddedVideo(master: PlaybackVersion): ReturnType<typeof parseBilibiliVideo>;
export function isPlayableMaster(master: PlaybackVersion): boolean;
export function readVideoVersions<T extends { id: number; project_id: number; sort_order?: number | null }>(
  projectIds: number[], fields: string, read: (path: string) => Promise<T[]>,
): Promise<Map<number, T[]>>;
