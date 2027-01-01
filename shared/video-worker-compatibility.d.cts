export type WorkerCheck = { compatibility: "incompatible"; direct: false } | {
  compatibility: "full" | "partial";
  features: Record<"multiAudio" | "imf" | "dolbyVision" | "sdrTranscode" | "hdrToSdr", boolean | null>;
  direct: boolean;
  primaryProbe: boolean;
  maxBytes: number;
  busy: boolean;
  vulkan: boolean | null;
  zscale: boolean | null;
  ffmpegVersion?: string | null;
  ffprobeVersion?: string | null;
  hlsTiming?: boolean | null;
};

export type WorkerIssue = "protocol" | "size" | "direct" | "imf" | "dolbyVision" | "transcode" | "hdrToSdr" | "audioUnknown"
  | "multiAudio" | "audioProbe" | "encoder" | "rotation" | "resumeDirect" | "retryAudio";
type JobFields = { sourceKind: string; masterType: string; mode: string; uploadPath?: string; projectId?: string };
type JobFile = { field: string; size: number; name: string };
export function workerJobRequirements(
  fields: JobFields, files: JobFile[], generateSdr?: boolean
): { imf: boolean; paired: boolean; needsSdr: boolean };
export function workerJobIssue(
  status: WorkerCheck,
  fields: JobFields,
  files: JobFile[],
  generateSdr?: boolean
): WorkerIssue | null;
export const workerMessages: Record<"zh" | "en", Record<WorkerIssue, string>>;
