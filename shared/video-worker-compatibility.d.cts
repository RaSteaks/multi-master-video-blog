export type WorkerCheck = { compatibility: "incompatible"; direct: false } | {
  compatibility: "full" | "partial";
  features: Record<"multiAudio" | "imf" | "dolbyVision" | "sdrTranscode" | "hdrToSdr", boolean | null>;
  direct: boolean;
  primaryProbe: boolean;
  maxBytes: number;
  busy: boolean;
  vulkan: boolean | null;
  zscale: boolean | null;
};

export type WorkerIssue = "protocol" | "size" | "direct" | "imf" | "dolbyVision" | "transcode" | "hdrToSdr" | "audioUnknown"
  | "multiAudio" | "audioProbe" | "encoder" | "resumeDirect" | "retryAudio";
export function workerJobIssue(
  status: WorkerCheck,
  fields: { sourceKind: string; masterType: string; mode: string; uploadPath?: string; projectId?: string },
  files: { field: string; size: number; name: string }[],
  generateSdr?: boolean
): WorkerIssue | null;
export const workerMessages: Record<"zh" | "en", Record<WorkerIssue, string>>;
